import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface ServiceConfig {
  dataDir: string;
  defaultStorageDir: string;
  httpHost: string;
  httpPort: number;
  httpsPort: number;
  ffmpegPath: string;
  ffprobePath: string;
  webRoot: string | null;
  logLevel: string;
  /** When true the service is being driven by automated tests. */
  testMode: boolean;
}

function defaultDataDir(): string {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'DE-TECH-TIVE Fleet Tracker');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'DE-TECH-TIVE Fleet Tracker');
  }
  const xdg = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share');
  return path.join(xdg, 'detechtive-fleet-tracker');
}

function findBinary(name: string, envVar: string): string {
  const fromEnv = process.env[envVar];
  if (fromEnv) return fromEnv;
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  // Bundled next to the packaged service (desktop installer places it in resources/ffmpeg).
  const candidates = [
    process.env.FT_RESOURCES_DIR ? path.join(process.env.FT_RESOURCES_DIR, 'ffmpeg', exe) : '',
    path.join(path.dirname(process.execPath), 'ffmpeg', exe),
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return exe; // resolve from PATH
}

function defaultWebRoot(): string | null {
  if (process.env.FT_WEB_ROOT) return process.env.FT_WEB_ROOT;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../web/dist'), // monorepo: packages/nvr-service/dist -> packages/web/dist
    path.resolve(here, '../../../web/dist'),
    path.resolve(here, '../web'), // packaged layout: service/dist + service/web
  ];
  for (const c of candidates) if (fs.existsSync(path.join(c, 'index.html'))) return c;
  return null;
}

export function loadConfig(overrides: Partial<ServiceConfig> = {}): ServiceConfig {
  const dataDir = overrides.dataDir ?? process.env.FT_DATA_DIR ?? defaultDataDir();
  const cfg: ServiceConfig = {
    dataDir,
    defaultStorageDir: path.join(dataDir, 'recordings'),
    // Loopback only by default. LAN/HTTPS access is opt-in from Settings.
    httpHost: process.env.FT_HTTP_HOST ?? '127.0.0.1',
    httpPort: Number(process.env.FT_HTTP_PORT ?? 7480),
    httpsPort: Number(process.env.FT_HTTPS_PORT ?? 7443),
    ffmpegPath: findBinary('ffmpeg', 'FT_FFMPEG'),
    ffprobePath: findBinary('ffprobe', 'FT_FFPROBE'),
    webRoot: defaultWebRoot(),
    logLevel: process.env.FT_LOG_LEVEL ?? 'info',
    testMode: process.env.FT_TEST_MODE === '1',
    ...overrides,
  };
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  return cfg;
}
