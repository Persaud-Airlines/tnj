import { app, BrowserWindow, dialog, Menu, nativeImage, Notification, session, shell, Tray } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from './paths';
import { ServiceSupervisor } from './service';

const PRODUCT = 'DE-TECH-TIVE Fleet Tracker';
const PORT = Number(process.env.FT_HTTP_PORT ?? 7480);
const ORIGIN = `http://127.0.0.1:${PORT}`;

app.setName(PRODUCT);
if (process.platform === 'win32') app.setAppUserModelId('com.detechtive.fleettracker');
if (!app.requestSingleInstanceLock()) app.quit();

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let svc: ServiceSupervisor;

function resources(...p: string[]): string {
  return app.isPackaged ? path.join(process.resourcesPath, ...p) : path.join(__dirname, '..', ...p);
}

function serviceLaunch() {
  const data = dataDir();
  if (app.isPackaged) {
    const node = path.join(process.resourcesPath, 'node', process.platform === 'win32' ? 'node.exe' : 'node');
    return {
      nodePath: node,
      entry: path.join(process.resourcesPath, 'service', 'dist', 'index.js'),
      cwd: path.join(process.resourcesPath, 'service'),
      env: { ...process.env, FT_DATA_DIR: data, FT_HTTP_PORT: String(PORT), FT_WEB_ROOT: path.join(process.resourcesPath, 'web'), FT_RESOURCES_DIR: process.resourcesPath, ELECTRON_RUN_AS_NODE: undefined },
    };
  }
  // development: run the monorepo build with the system Node.js (>= 22.13)
  const root = path.join(__dirname, '..', '..');
  return {
    nodePath: process.env.FT_NODE ?? 'node',
    entry: path.join(root, 'nvr-service', 'dist', 'index.js'),
    cwd: path.join(root, 'nvr-service'),
    env: { ...process.env, FT_DATA_DIR: data, FT_HTTP_PORT: String(PORT), FT_WEB_ROOT: path.join(root, 'web', 'dist') },
  };
}

function trayIcon() {
  const f = resources(app.isPackaged ? 'icon.png' : 'build/icon.png');
  const img = fs.existsSync(f) ? nativeImage.createFromPath(f) : nativeImage.createEmpty();
  return img.isEmpty() ? img : img.resize({ width: 16, height: 16 });
}

function startUrl(): string {
  const tokenFile = path.join(dataDir(), 'setup-token.txt');
  if (fs.existsSync(tokenFile)) {
    // First run: hand the one-time setup code to the local setup page.
    return `${ORIGIN}/setup?token=${encodeURIComponent(fs.readFileSync(tokenFile, 'utf8').trim())}`;
  }
  return `${ORIGIN}/`;
}

function createWindow(): void {
  win = new BrowserWindow({
    title: PRODUCT,
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0b1119',
    show: false,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, spellcheck: false },
  });
  win.once('ready-to-show', () => win?.show());
  void win.loadURL(startUrl());
  // Only ever show the local Fleet Tracker UI inside the app.
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(ORIGIN)) { e.preventDefault(); if (/^https:\/\//.test(url)) void shell.openExternal(url); }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('close', (e) => {
    if (quitting || svc.attached) return;
    // Keep recording when the window is closed; the tray icon shows it is still running.
    e.preventDefault();
    win?.hide();
    if (Notification.isSupported()) new Notification({ title: PRODUCT, body: 'Still recording in the background. Use the tray icon to open or quit.' }).show();
  });
  win.on('closed', () => { win = null; });
}

function buildTray(): void {
  tray = new Tray(trayIcon());
  tray.setToolTip(`${PRODUCT} — recording service ${svc.attached ? '(Windows service)' : 'running'}`);
  const login = app.getLoginItemSettings();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Open ${PRODUCT}`, click: () => { if (!win) createWindow(); else { win.show(); win.focus(); } } },
    { type: 'separator' },
    { label: 'Start with Windows (keeps recording after sign-in)', type: 'checkbox', checked: login.openAtLogin, click: (i) => app.setLoginItemSettings({ openAtLogin: i.checked, args: ['--hidden'] }) },
    { label: 'Open data folder', click: () => void shell.openPath(dataDir()) },
    { type: 'separator' },
    { label: svc.attached ? 'Quit (service keeps running)' : 'Quit and stop recording', click: () => void quit() },
  ]));
  tray.on('double-click', () => { if (!win) createWindow(); else win.show(); });
}

async function quit(): Promise<void> {
  if (!svc.attached) {
    const r = await dialog.showMessageBox({
      type: 'warning', buttons: ['Cancel', 'Stop recording and quit'], defaultId: 0, cancelId: 0, title: PRODUCT,
      message: 'Quitting stops all recording.', detail: 'Cameras will not record until Fleet Tracker is started again. To keep recording, close the window instead (Fleet Tracker stays in the tray).',
    });
    if (r.response !== 1) return;
  }
  quitting = true;
  await svc.stop();
  app.quit();
}

app.on('second-instance', () => { if (!win) createWindow(); else { win.show(); win.focus(); } });
app.on('window-all-closed', () => { /* keep running in tray */ });
app.on('before-quit', () => { quitting = true; });

void app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  // Deny every permission except notifications (used for storage/camera alerts).
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'notifications'));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'notifications');
  svc = new ServiceSupervisor(serviceLaunch(), PORT, path.join(dataDir(), 'logs', 'service-console.log'));
  svc.on('crashed', ({ code, delay }: { code: number | null; delay: number }) => {
    if (Notification.isSupported()) new Notification({ title: PRODUCT, body: `The recording service stopped unexpectedly (code ${code}). Restarting in ${Math.round(delay / 1000)} s.` }).show();
  });
  try {
    await svc.start();
  } catch (e) {
    dialog.showErrorBox(PRODUCT, `${(e as Error).message}\n\nCommon causes: another program uses port ${PORT}, or the data folder is not writable.`);
    app.exit(1);
    return;
  }
  buildTray();
  if (!process.argv.includes('--hidden')) createWindow();
});
