import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from 'pino';
import type { ServiceConfig } from './config.js';
import { Db } from './db/index.js';
import { AlertCenter } from './domain/alerts.js';
import { AuditLog } from './domain/audit.js';
import { CameraRepo } from './domain/cameras.js';
import { RecordingRepo } from './domain/recordings.js';
import { UserRepo } from './domain/users.js';
import { ExportManager } from './media/export.js';
import { detectCapabilities, type FfmpegCapabilities } from './media/ffmpeg.js';
import { Supervisor, type SupervisorDeps } from './media/supervisor.js';
import { loadOrCreateMasterKey, SecretBox, type KeyProtection } from './security/secrets.js';
import { randomToken, StreamTokenSigner } from './security/tokens.js';
import { defaultSettings, SettingsStore } from './settings.js';
import { SegmentFinalizer } from './storage/finalizer.js';
import { StorageLayout } from './storage/layout.js';
import { RetentionManager } from './storage/retention.js';
import { DAY_MS } from './util/constants.js';

/** All long-lived services, created once and shared by every listener. */
export interface AppContext {
  config: ServiceConfig;
  logger: Logger;
  db: Db;
  box: SecretBox;
  keyProtection: KeyProtection;
  settings: SettingsStore;
  users: UserRepo;
  cameras: CameraRepo;
  recordings: RecordingRepo;
  audit: AuditLog;
  alerts: AlertCenter;
  layout: StorageLayout;
  caps: FfmpegCapabilities;
  finalizer: SegmentFinalizer;
  retention: RetentionManager;
  supervisor: Supervisor;
  exports: ExportManager;
  streamTokens: StreamTokenSigner;
  setupToken: string | null;
  startedAt: number;
  tlsFingerprint: string | null;
  close(): Promise<void>;
}

export async function createApp(config: ServiceConfig, logger: Logger, opts: { inputOverride?: SupervisorDeps['inputOverride'] } = {}): Promise<AppContext> {
  const db = new Db(path.join(config.dataDir, 'fleet-tracker.db'));
  const schema = db.migrate();
  logger.info({ schema }, 'database ready');

  const mk = loadOrCreateMasterKey(config.dataDir);
  if (mk.protection === 'file') logger.warn('master key is stored in a file protected only by filesystem permissions (no OS keystore available)');
  const box = new SecretBox(mk.key);
  const settings = new SettingsStore(db, defaultSettings(config.defaultStorageDir));
  const users = new UserRepo(db);
  const cameras = new CameraRepo(db, box);
  const recordings = new RecordingRepo(db);
  const audit = new AuditLog(db);
  const alerts = new AlertCenter(db);
  const caps = await detectCapabilities(config.ffmpegPath);
  if (!caps.available) {
    logger.error({ error: caps.error }, 'ffmpeg is not available — live view and recording are disabled');
    alerts.raise('critical', 'ffmpeg_missing', `ffmpeg was not found or failed to start (${config.ffmpegPath}). Live view, recording and export are unavailable until it is installed.`);
  } else {
    alerts.resolve('ffmpeg_missing');
    logger.info({ version: caps.version, encoders: caps.h264Encoders }, 'ffmpeg detected');
  }

  const layout = new StorageLayout(settings.get().storage.root, path.join(config.dataDir, 'live'));
  // Only initialize (create) the storage folder during/after first-run setup.
  if (settings.get().setupCompleted) layout.check(false);

  const ctx = {} as AppContext;
  const retention = new RetentionManager(() => ctx.layout, recordings, settings, alerts, audit, logger, () => cameras.list());
  const finalizer = new SegmentFinalizer(() => ctx.layout, recordings, alerts, logger, config.ffmpegPath, config.ffprobePath,
    (id) => ctx.supervisor.isWriting(id), () => undefined);
  const supervisor = new Supervisor({
    cameras, recordings, settings, layout: () => ctx.layout, retention, finalizer: () => ctx.finalizer, alerts, caps: () => ctx.caps, logger,
    inputOverride: opts.inputOverride,
  });
  const exportsMgr = new ExportManager(db, cameras, recordings, settings, () => ctx.layout, () => ctx.caps, logger);

  let setupToken: string | null = null;
  const tokenFile = path.join(config.dataDir, 'setup-token.txt');
  if (!settings.get().setupCompleted) {
    setupToken = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : randomToken(18);
    fs.writeFileSync(tokenFile, setupToken, { mode: 0o600 });
  } else {
    fs.rmSync(tokenFile, { force: true });
  }

  const timers: NodeJS.Timeout[] = [];
  Object.assign(ctx, {
    config, logger, db, box, keyProtection: mk.protection, settings, users, cameras, recordings, audit, alerts, layout, caps,
    finalizer, retention, supervisor, exports: exportsMgr, streamTokens: new StreamTokenSigner(), setupToken, startedAt: Date.now(),
    tlsFingerprint: null,
    async close() {
      for (const t of timers) clearInterval(t);
      await supervisor.stopAll();
      finalizer.scanAll(cameras.list().map((c) => c.id));
      await finalizer.drain(30000);
      db.close();
    },
  } satisfies Omit<AppContext, never>);

  settings.onChange((s, key) => {
    if (key === 'storage' && s.storage.root !== ctx.layout.root) {
      ctx.layout = new StorageLayout(s.storage.root, path.join(config.dataDir, 'live'));
      void retention.checkSpace().then(() => supervisor.reevaluate());
    }
  });

  // Background maintenance.
  const housekeeping = async () => {
    try {
      if (!settings.get().setupCompleted) return;
      await retention.runAll();
      supervisor.reevaluate();
      db.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
      db.run('DELETE FROM pairing_codes WHERE expires_at < ?', Date.now() - DAY_MS);
      recordings.pruneEvents(Date.now() - 15 * DAY_MS);
      audit.prune(Date.now() - 365 * DAY_MS);
    } catch (e) {
      logger.error({ err: e }, 'housekeeping failed');
    }
  };
  timers.push(setInterval(() => void housekeeping(), 5 * 60_000));

  // Detect wall-clock jumps (manual change, NTP step, sleep/resume) by comparing
  // against the monotonic clock. Timestamps stay UTC; this only informs the user.
  let lastWall = Date.now();
  let lastMono = performance.now();
  timers.push(setInterval(() => {
    const wall = Date.now();
    const mono = performance.now();
    const drift = (wall - lastWall) - (mono - lastMono);
    if (Math.abs(drift) > 30_000) {
      const dir = drift > 0 ? 'forward' : 'backward';
      logger.warn({ driftMs: Math.round(drift) }, 'system clock jump detected');
      audit.write({ username: 'system' }, 'system.clock_jump', '', { driftMs: Math.round(drift) });
      alerts.raise('warning', 'clock_change', `The system clock jumped ${dir} by ${Math.round(Math.abs(drift) / 1000)} s. Recording continues; footage around ${new Date(wall).toISOString()} may show a time gap${dir === 'backward' ? ' or overlap' : ''}. Keep Windows time synchronization (NTP) enabled.`);
    }
    lastWall = wall;
    lastMono = mono;
  }, 10_000));
  timers.push(setInterval(() => { if (settings.get().setupCompleted) void retention.checkSpace().then(() => supervisor.reevaluate()); }, 60_000));

  return ctx;
}

/** Start recording pipeline: recover interrupted segments, then start cameras. */
export async function startPipeline(ctx: AppContext): Promise<void> {
  if (!ctx.settings.get().setupCompleted) return;
  await ctx.retention.checkSpace();
  // Crash/power-loss recovery: anything left in incoming/ is finalized now.
  const ids = new Set(ctx.cameras.list().map((c) => c.id));
  try {
    const camRoot = path.join(ctx.layout.root, 'cameras');
    for (const d of fs.existsSync(camRoot) ? fs.readdirSync(camRoot) : []) {
      const m = /^cam-(\d+)$/.exec(d);
      if (m) ids.add(Number(m[1]));
    }
  } catch { /* storage unavailable */ }
  ctx.finalizer.scanAll([...ids]);
  if (ctx.caps.available) await ctx.supervisor.startAll();
  void ctx.retention.runAll();
}
