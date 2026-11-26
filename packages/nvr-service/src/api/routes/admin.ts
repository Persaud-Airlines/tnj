import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../app.js';
import { Role } from '../../domain/users.js';
import { probeFile } from '../../media/ffmpeg.js';
import { GeneralSettings, NetworkSettings, RecordingDefaults, RelaySettings, StorageSettings } from '../../settings.js';
import { diskUsage } from '../../storage/disk.js';
import { STORAGE_MARKER, StorageLayout } from '../../storage/layout.js';
import { localAddresses } from '../../security/tls.js';
import { PRODUCT_NAME, SERVICE_VERSION } from '../../util/constants.js';
import { readRelaySecret, writeRelaySecret } from '../../relay/client.js';
import { actor, HttpError, idParam, requireAdminChange, requireRole, requireUser } from '../http.js';

export function adminRoutes(app: FastifyInstance, ctx: AppContext): void {
  // ---- users ---------------------------------------------------------------------
  app.get('/api/users', async (req) => {
    requireRole(req, 'admin');
    return ctx.users.list();
  });

  const UserCreate = z.object({
    username: z.string(), password: z.string(), displayName: z.string().max(64).default(''), role: Role,
    allCameras: z.boolean().default(false), cameraIds: z.array(z.number().int()).default([]),
  });
  app.post('/api/users', async (req) => {
    requireAdminChange(ctx, req);
    const body = UserCreate.parse(req.body);
    const u = await ctx.users.create(body);
    ctx.audit.write(actor(req), 'user.created', `user:${u.id}`, { username: u.username, role: u.role });
    return u;
  });

  app.put('/api/users/:id', async (req) => {
    requireAdminChange(ctx, req);
    const id = idParam(req);
    const body = z.object({
      displayName: z.string().max(64).optional(), role: Role.optional(), allCameras: z.boolean().optional(),
      disabled: z.boolean().optional(), cameraIds: z.array(z.number().int()).optional(),
    }).parse(req.body);
    if (id === req.user!.id && (body.disabled || (body.role && body.role !== 'admin'))) throw new HttpError(400, 'You cannot disable or demote your own account.');
    const u = ctx.users.update(id, body);
    ctx.audit.write(actor(req), 'user.updated', `user:${id}`, body);
    return u;
  });

  app.post('/api/users/:id/password', async (req) => {
    requireAdminChange(ctx, req);
    const id = idParam(req);
    const body = z.object({ password: z.string() }).parse(req.body);
    await ctx.users.setPassword(id, body.password);
    ctx.db.run('DELETE FROM sessions WHERE user_id = ?', id);
    ctx.audit.write(actor(req), 'user.password_reset', `user:${id}`);
    return { ok: true };
  });

  app.delete('/api/users/:id', async (req) => {
    requireAdminChange(ctx, req);
    const id = idParam(req);
    if (id === req.user!.id) throw new HttpError(400, 'You cannot delete your own account.');
    ctx.users.delete(id);
    ctx.audit.write(actor(req), 'user.deleted', `user:${id}`);
    return { ok: true };
  });

  // ---- settings ------------------------------------------------------------------
  app.get('/api/settings', async (req) => {
    const u = requireUser(req);
    const s = ctx.settings.get();
    if (u.role !== 'admin') return { general: s.general };
    return { ...s, timezones: Intl.supportedValuesOf('timeZone'), tlsFingerprint: ctx.tlsFingerprint, httpsPort: ctx.config.httpsPort, lanAddresses: localAddresses() };
  });

  const settingSchemas = { general: GeneralSettings, network: NetworkSettings, recording: RecordingDefaults, relay: RelaySettings } as const;
  app.put('/api/settings/:key', async (req) => {
    requireAdminChange(ctx, req);
    const key = String((req.params as { key: string }).key) as keyof typeof settingSchemas;
    const schema = settingSchemas[key];
    if (!schema) throw new HttpError(404, 'Unknown settings group.');
    const value = schema.parse(req.body);
    ctx.settings.set(key, value as never);
    ctx.audit.write(actor(req), 'settings.updated', key, value as Record<string, unknown>);
    if (key === 'network') app.server.emit('ft:settings-changed');
    return ctx.settings.get()[key];
  });

  app.put('/api/relay/secret', async (req) => {
    requireAdminChange(ctx, req);
    const { secret } = z.object({ secret: z.string().min(24).max(256) }).parse(req.body);
    writeRelaySecret(ctx, secret);
    ctx.audit.write(actor(req), 'relay.secret_updated');
    return { ok: true, configured: true };
  });

  app.get('/api/relay/status', async (req) => {
    requireRole(req, 'admin');
    return { configured: !!readRelaySecret(ctx), settings: ctx.settings.get().relay };
  });

  // ---- storage -------------------------------------------------------------------
  app.get('/api/storage', async (req) => {
    requireRole(req, 'admin', 'operator');
    const s = ctx.settings.get().storage;
    const stats = ctx.recordings.stats();
    const cams = ctx.cameras.list();
    const est = ctx.retention.estimate();
    const exportsBytes = (() => {
      try { return fs.readdirSync(ctx.layout.exportsDir()).reduce((a, f) => a + fs.statSync(path.join(ctx.layout.exportsDir(), f)).size, 0); } catch { return 0; }
    })();
    return {
      settings: s,
      health: ctx.retention.health,
      footageBytes: stats.reduce((a, x) => a + (x.bytes ?? 0), 0),
      exportsBytes,
      estimate: est,
      finalizer: { ...ctx.finalizer.stats, pending: ctx.finalizer.pending },
      cameras: cams.map((c) => {
        const st = stats.find((x) => x.cameraId === c.id);
        const per = est.perCamera.find((p) => p.cameraId === c.id);
        return {
          id: c.id, name: c.name, retentionDays: c.retentionDays, recordMode: c.recordMode,
          segments: st?.count ?? 0, bytes: st?.bytes ?? 0, oldest: st?.oldest ?? null, newest: st?.newest ?? null,
          bytesPerDay: per?.bytesPerDay ?? 0, neededBytes: per?.neededBytes ?? 0,
          recording: ctx.supervisor.statusOf(c.id)?.recording ?? false,
          recordingBlockedReason: ctx.supervisor.statusOf(c.id)?.recordingBlockedReason ?? null,
        };
      }),
      orphanCameraIds: stats.map((x) => x.cameraId).filter((id) => !cams.some((c) => c.id === id)),
    };
  });

  app.put('/api/storage/settings', async (req) => {
    requireAdminChange(ctx, req);
    const body = StorageSettings.parse(req.body);
    if (body.minFreeGB >= body.warnFreeGB) throw new HttpError(400, 'The warning level must be higher than the minimum free space.');
    const current = ctx.settings.get().storage;
    const newRoot = path.resolve(body.root);
    if (newRoot !== path.resolve(current.root)) {
      const hasFootage = ctx.recordings.stats().some((s) => s.count > 0);
      const moved = fs.existsSync(path.join(newRoot, STORAGE_MARKER));
      if (hasFootage && !moved) {
        throw new HttpError(409, `Existing footage is indexed under ${current.root}. To change location, stop Fleet Tracker, move the whole folder to the new location, then select it here (it will be recognized by its marker file). Alternatively remove all footage first.`, 'storage_has_footage');
      }
      const check = new StorageLayout(newRoot, path.join(ctx.config.dataDir, 'live')).check(true);
      if (!check.ok) throw new HttpError(400, check.reason ?? 'Folder not usable.');
    }
    ctx.settings.set('storage', { ...body, root: newRoot });
    ctx.audit.write(actor(req), 'storage.settings_updated', '', { ...body, root: newRoot });
    await ctx.retention.checkSpace();
    ctx.supervisor.reevaluate();
    return ctx.settings.get().storage;
  });

  app.post('/api/storage/check-folder', async (req) => {
    requireAdminChange(ctx, req);
    const { root } = z.object({ root: z.string().min(1) }).parse(req.body);
    const p = path.resolve(root);
    const exists = fs.existsSync(p);
    const du = exists ? await diskUsage(p) : await diskUsage(path.dirname(p));
    return { path: p, exists, isFleetTrackerStorage: fs.existsSync(path.join(p, STORAGE_MARKER)), disk: du };
  });

  app.post('/api/storage/cleanup', async (req) => {
    requireAdminChange(ctx, req);
    const h = await ctx.retention.runAll();
    ctx.supervisor.reevaluate();
    return h;
  });

  /** Rebuild the index from files on disk (after restore, or manual file copies). */
  app.post('/api/storage/reindex', async (req) => {
    requireAdminChange(ctx, req);
    const known = ctx.recordings.allPaths();
    let added = 0;
    let removed = 0;
    const camRoot = path.join(ctx.layout.root, 'cameras');
    const walk = (dir: string, out: string[]) => {
      for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
        const p = path.join(dir, e.name);
        if (e.isDirectory() && e.name !== 'incoming' && e.name !== 'damaged') walk(p, out);
        else if (e.isFile() && e.name.endsWith('.mp4')) out.push(p);
      }
    };
    const files: string[] = [];
    walk(camRoot, files);
    for (const f of files) {
      const rel = path.relative(ctx.layout.root, f).split(path.sep).join('/');
      if (known.has(rel)) { known.delete(rel); continue; }
      const m = /^cameras\/cam-(\d+)\//.exec(rel);
      const t = StorageLayout.parseRecordingName(path.basename(f));
      if (!m || !t) continue;
      const info = await probeFile(ctx.config.ffprobePath, f);
      ctx.recordings.insert({ cameraId: Number(m[1]), startMs: t.startMs, endMs: t.endMs, relPath: rel, sizeBytes: fs.statSync(f).size, codec: info?.codec ?? '', width: info?.width ?? 0, height: info?.height ?? 0, hasMotion: false, status: 'ok' });
      added++;
    }
    for (const rel of known) {
      if (!fs.existsSync(ctx.layout.abs(rel))) {
        ctx.db.run('DELETE FROM recordings WHERE rel_path = ?', rel);
        removed++;
      }
    }
    ctx.audit.write(actor(req), 'storage.reindexed', '', { added, removedMissing: removed });
    return { added, removedMissing: removed };
  });

  // ---- alerts / audit / diagnostics ------------------------------------------------
  app.get('/api/alerts', async (req) => {
    const u = requireUser(req);
    const q = z.object({ all: z.enum(['true', 'false']).default('false') }).parse(req.query);
    const list = q.all === 'true' ? ctx.alerts.recent() : ctx.alerts.open();
    return list.filter((a) => a.cameraId === null || ctx.users.canView(u, a.cameraId));
  });

  app.post('/api/alerts/:id/ack', async (req) => {
    requireRole(req, 'admin', 'operator');
    ctx.alerts.acknowledge(idParam(req));
    return { ok: true };
  });

  app.get('/api/audit', async (req) => {
    requireRole(req, 'admin');
    const q = z.object({ before: z.coerce.number().int().optional(), limit: z.coerce.number().int().min(1).max(500).default(200) }).parse(req.query);
    return ctx.audit.list(q.limit, q.before);
  });

  app.get('/api/diagnostics', async (req) => {
    requireRole(req, 'admin');
    const du = await diskUsage(ctx.layout.root);
    const net = ctx.settings.get().network;
    return {
      product: PRODUCT_NAME, version: SERVICE_VERSION,
      runtime: { node: process.version, platform: `${process.platform} ${os.release()}`, arch: process.arch, uptimeSec: Math.round((Date.now() - ctx.startedAt) / 1000), pid: process.pid, memoryMB: Math.round(process.memoryUsage().rss / 1048576), cpus: os.cpus().length, loadavg: os.loadavg() },
      dataDir: ctx.config.dataDir,
      ffmpeg: ctx.caps,
      security: { keyProtection: ctx.keyProtection, tlsFingerprint: ctx.tlsFingerprint, remoteAdmin: net.remoteAdmin },
      network: { loopback: `http://127.0.0.1:${ctx.config.httpPort}`, lanEnabled: net.lanEnabled, lanUrls: net.lanEnabled ? localAddresses().map((a) => `https://${a.includes(':') ? `[${a}]` : a}:${ctx.config.httpsPort}`) : [], extraHostnames: net.extraHostnames },
      storage: { root: ctx.layout.root, disk: du, health: ctx.retention.health, finalizer: { ...ctx.finalizer.stats, pending: ctx.finalizer.pending } },
      cameras: ctx.cameras.list().map((c) => ({ id: c.id, name: c.name, kind: c.kind, status: ctx.supervisor.statusOf(c.id) ?? null })),
      alerts: ctx.alerts.open(),
      clock: { serverTimeUtc: new Date().toISOString(), timezone: ctx.settings.get().general.timezone, systemTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    };
  });
}
