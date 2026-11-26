import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../app.js';
import { CameraInput, CredentialsSchema, SourceSchema, CameraKind, validateSourceForKind, type Camera, type Credentials } from '../../domain/cameras.js';
import { classifyFfmpegError, run } from '../../media/ffmpeg.js';
import { rtspInputArgs } from '../../media/supervisor.js';
import { listUvcDevices } from '../../media/uvc.js';
import { uvcInputArgs } from '../../media/uvc.js';
import { OnvifClient, onvifXaddrFor } from '../../onvif/client.js';
import { discover } from '../../onvif/discovery.js';
import { localAddresses } from '../../security/tls.js';
import { normalizePairingCode, pairingCode, sha256 } from '../../security/tokens.js';
import { MAX_CAMERAS } from '../../util/constants.js';
import { redactSecrets, withUrlCredentials } from '../../util/redact.js';
import { actor, HttpError, idParam, requireAdminChange, requireCameraAccess, requireRole, requireUser } from '../http.js';

export function cameraDto(ctx: AppContext, c: Camera, req: FastifyRequest) {
  const isAdmin = req.user?.role === 'admin';
  const s = c.source;
  return {
    id: c.id, name: c.name, description: c.description, labels: c.labels, kind: c.kind, enabled: c.enabled,
    recordMode: c.recordMode, retentionDays: c.retentionDays, segmentSeconds: c.segmentSeconds,
    motion: c.motion, schedule: c.schedule, sortOrder: c.sortOrder,
    status: ctx.supervisor.statusOf(c.id) ?? null,
    // Source details (never credentials) are only for administrators.
    ...(isAdmin ? {
      source: s, reconnect: c.reconnect, hasCredentials: c.hasCredentials, username: c.hasCredentials ? ctx.cameras.credentialUsername(c.id) : null,
    } : {}),
  };
}

const TestBody = z.object({
  kind: CameraKind,
  source: SourceSchema,
  credentials: CredentialsSchema.nullable().optional(),
  /** When editing: reuse stored credentials of this camera if none are supplied. */
  cameraId: z.number().int().optional(),
});

export interface TestResult {
  ok: boolean;
  codec: string | null; width: number | null; height: number | null; fps: number | null;
  browserPlayable: boolean | null;
  warnings: string[];
  error: { code: string; message: string } | null;
  snapshot: string | null;
  log: string[];
}

async function testSource(ctx: AppContext, kind: Camera['kind'], source: z.infer<typeof SourceSchema>, creds: Credentials | null): Promise<TestResult> {
  const res: TestResult = { ok: false, codec: null, width: null, height: null, fps: null, browserPlayable: null, warnings: [], error: null, snapshot: null, log: [] };
  if (!ctx.caps.available) {
    res.error = { code: 'ffmpeg_missing', message: 'ffmpeg is not available on this computer. See Diagnostics.' };
    return res;
  }
  let input: string[];
  let url = source.url;
  if (kind === 'android') {
    res.error = { code: 'not_testable', message: 'Phone cameras connect to the NVR themselves. Save the camera, then pair the phone.' };
    return res;
  }
  if (kind === 'uvc') {
    input = uvcInputArgs(source.device!, source);
  } else {
    if (source.xaddr && source.profileToken && (kind === 'onvif' || !url)) {
      const client = new OnvifClient(source.xaddr, creds);
      await client.syncClock();
      url = await client.streamUri(source.profileToken);
    }
    if (!url) {
      res.error = { code: 'config', message: 'No stream URL.' };
      return res;
    }
    input = rtspInputArgs(creds ? withUrlCredentials(url, creds.username, creds.password) : url, source.transport);
  }
  const r = await run(ctx.caps.path, ['-hide_banner', '-loglevel', 'info', ...input, '-map', '0:v:0', '-frames:v', '1', '-an', '-vf', "scale='min(640,iw)':-2", '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '6', 'pipe:1'], { timeoutMs: 25000 });
  const stderr = redactSecrets(r.stderr);
  res.log = stderr.split('\n').filter((l) => /Stream #|Input #|error|Error|fail|refused|401|404|timed/i.test(l)).slice(0, 30);
  const m = /Stream #0:\d+.*: Video: (\w+)[^,]*,.*?(\d{2,5})x(\d{2,5})(?:.*?([\d.]+) fps)?/.exec(stderr);
  if (m) {
    res.codec = m[1]!;
    res.width = Number(m[2]);
    res.height = Number(m[3]);
    res.fps = m[4] ? Number(m[4]) : null;
  }
  // stdout is binary JPEG; run() decodes as utf8 so re-run is avoided by checking for SOI marker presence.
  if (r.code === 0 && m) {
    res.ok = true;
  } else {
    const c = classifyFfmpegError(stderr);
    res.error = c ? { code: c.code, message: c.hint } : { code: r.timedOut ? 'timeout' : 'failed', message: r.timedOut ? 'No video was received within 25 seconds.' : 'Could not read video from this source. See the log below.' };
  }
  if (res.codec) {
    const copy = source.videoMode !== 'transcode' && kind !== 'uvc' && !/^https?:/i.test(url ?? '');
    res.browserPlayable = res.codec === 'h264' || !copy;
    if (res.codec === 'hevc' && copy) res.warnings.push('This stream is H.265/HEVC. Recording works, but many browsers cannot play it. Switch the camera (or its sub-stream) to H.264, or enable transcoding (uses CPU).');
    if (!['h264', 'hevc'].includes(res.codec) && copy) res.warnings.push(`Codec "${res.codec}" cannot be recorded without transcoding. Enable "Transcode to H.264".`);
    if ((res.width ?? 0) * (res.height ?? 0) > 2560 * 1440) res.warnings.push('High-resolution stream: consider using the camera\'s sub-stream for lower disk usage, or confirm storage capacity on the Storage page.');
  }
  return res;
}

/** Snapshot via a separate binary-safe call. */
async function snapshot(ctx: AppContext, args: string[]): Promise<string | null> {
  const { spawn } = await import('node:child_process');
  return new Promise((resolve) => {
    const c = spawn(ctx.caps.path, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    const t = setTimeout(() => c.kill('SIGKILL'), 20000);
    c.stdout.on('data', (d: Buffer) => chunks.push(d));
    c.on('error', () => resolve(null));
    c.on('close', (code) => {
      clearTimeout(t);
      const buf = Buffer.concat(chunks);
      resolve(code === 0 && buf.length > 100 ? `data:image/jpeg;base64,${buf.toString('base64')}` : null);
    });
  });
}

export function cameraRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/cameras', async (req) => {
    const u = requireUser(req);
    return { max: MAX_CAMERAS, cameras: ctx.cameras.list().filter((c) => ctx.users.canView(u, c.id)).map((c) => cameraDto(ctx, c, req)) };
  });

  app.get('/api/cameras/:id', async (req) => {
    const id = idParam(req);
    requireCameraAccess(ctx, req, id);
    return cameraDto(ctx, ctx.cameras.get(id)!, req);
  });

  app.post('/api/cameras', async (req) => {
    requireAdminChange(ctx, req);
    const input = CameraInput.parse(req.body);
    const err = validateSourceForKind(input.kind, input.source);
    if (err) throw new HttpError(400, err, 'validation');
    const cam = ctx.cameras.create(input);
    ctx.audit.write(actor(req), 'camera.created', `camera:${cam.id}`, { name: cam.name, kind: cam.kind });
    await ctx.supervisor.reload(cam.id);
    return cameraDto(ctx, cam, req);
  });

  app.put('/api/cameras/:id', async (req) => {
    requireAdminChange(ctx, req);
    const id = idParam(req);
    const existing = ctx.cameras.get(id);
    if (!existing) throw new HttpError(404, 'Camera not found.');
    const input = CameraInput.parse(req.body);
    if (input.kind !== existing.kind) throw new HttpError(400, 'The camera type cannot be changed. Add a new camera instead.');
    const err = validateSourceForKind(input.kind, input.source);
    if (err) throw new HttpError(400, err, 'validation');
    const cam = ctx.cameras.update(id, input);
    ctx.audit.write(actor(req), 'camera.updated', `camera:${id}`, { name: cam.name, credentialsChanged: input.credentials !== undefined });
    await ctx.supervisor.reload(id);
    return cameraDto(ctx, cam, req);
  });

  app.patch('/api/cameras/:id', async (req) => {
    requireAdminChange(ctx, req);
    const id = idParam(req);
    if (!ctx.cameras.get(id)) throw new HttpError(404, 'Camera not found.');
    const body = z.object({ enabled: z.boolean() }).parse(req.body);
    ctx.cameras.setEnabled(id, body.enabled);
    ctx.audit.write(actor(req), body.enabled ? 'camera.enabled' : 'camera.disabled', `camera:${id}`);
    await ctx.supervisor.reload(id);
    return cameraDto(ctx, ctx.cameras.get(id)!, req);
  });

  app.post('/api/cameras/reorder', async (req) => {
    requireAdminChange(ctx, req);
    const body = z.object({ ids: z.array(z.number().int()).max(MAX_CAMERAS) }).parse(req.body);
    ctx.cameras.reorder(body.ids);
    return { ok: true };
  });

  app.delete('/api/cameras/:id', async (req) => {
    requireAdminChange(ctx, req);
    const id = idParam(req);
    const cam = ctx.cameras.get(id);
    if (!cam) throw new HttpError(404, 'Camera not found.');
    const q = z.object({ deleteFootage: z.enum(['true', 'false']).default('false'), confirm: z.string() }).parse(req.query);
    if (q.confirm !== cam.name) throw new HttpError(400, 'Type the camera name exactly to confirm deletion.', 'confirm_required');
    await ctx.supervisor.remove(id);
    let removed = 0;
    if (q.deleteFootage === 'true') {
      for (;;) {
        const batch = ctx.recordings.range(id, 0, Number.MAX_SAFE_INTEGER).slice(0, 500);
        if (!batch.length) break;
        for (const r of batch) if (ctx.retention.deleteRecording(r)) removed++;
      }
    }
    ctx.cameras.delete(id);
    ctx.audit.write(actor(req), 'camera.deleted', `camera:${id}`, { name: cam.name, footageDeleted: q.deleteFootage === 'true', segmentsRemoved: removed });
    return { ok: true, segmentsRemoved: removed };
  });

  app.post('/api/cameras/:id/restart', async (req) => {
    const id = idParam(req);
    requireCameraAccess(ctx, req, id);
    requireRole(req, 'admin', 'operator');
    await ctx.supervisor.worker(id)?.restart('user request');
    ctx.audit.write(actor(req), 'camera.restarted', `camera:${id}`);
    return { ok: true };
  });

  app.get('/api/cameras/:id/logs', async (req) => {
    requireRole(req, 'admin');
    const id = idParam(req);
    return { lines: ctx.supervisor.logsOf(id) };
  });

  app.post('/api/cameras/test', async (req) => {
    requireAdminChange(ctx, req);
    const body = TestBody.parse(req.body);
    let creds: Credentials | null = body.credentials ?? null;
    if (body.credentials === undefined && body.cameraId) creds = ctx.cameras.credentials(body.cameraId);
    const err = validateSourceForKind(body.kind, body.source);
    if (err) throw new HttpError(400, err, 'validation');
    const result = await testSource(ctx, body.kind, body.source, creds);
    if (result.ok && body.kind !== 'android') {
      let input: string[];
      if (body.kind === 'uvc') input = uvcInputArgs(body.source.device!, body.source);
      else {
        let url = body.source.url!;
        if (body.source.xaddr && body.source.profileToken && (body.kind === 'onvif' || !url)) url = await new OnvifClient(body.source.xaddr, creds).streamUri(body.source.profileToken);
        input = rtspInputArgs(creds ? withUrlCredentials(url, creds.username, creds.password) : url, body.source.transport);
      }
      result.snapshot = await snapshot(ctx, ['-hide_banner', '-loglevel', 'error', ...input, '-map', '0:v:0', '-frames:v', '1', '-an', '-vf', "scale='min(640,iw)':-2", '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '6', 'pipe:1']);
    }
    return result;
  });

  // ---- discovery --------------------------------------------------------------
  app.get('/api/discovery/onvif', async (req) => {
    requireAdminChange(ctx, req);
    const devices = await discover(3500);
    const configured = new Set(ctx.cameras.list().map((c) => c.source.xaddr).filter(Boolean));
    return { devices: devices.map((d) => ({ ...d, alreadyAdded: d.xaddrs.some((x) => configured.has(x)) })), note: 'Discovery only finds ONVIF devices on this network segment. Add devices on other subnets/VLANs by IP address.' };
  });

  app.post('/api/onvif/probe', async (req) => {
    requireAdminChange(ctx, req);
    const body = z.object({
      xaddr: z.string().url().optional(), host: z.string().max(253).optional(), port: z.number().int().min(1).max(65535).default(80),
      credentials: CredentialsSchema.nullable().optional(), cameraId: z.number().int().optional(),
    }).parse(req.body);
    const xaddr = body.xaddr ?? (body.host ? onvifXaddrFor(body.host, body.port) : null);
    if (!xaddr) throw new HttpError(400, 'Enter the device address.');
    let creds: Credentials | null = body.credentials ?? null;
    if (body.credentials === undefined && body.cameraId) creds = ctx.cameras.credentials(body.cameraId);
    const client = new OnvifClient(xaddr, creds);
    await client.syncClock();
    const info = await client.deviceInfo();
    const profiles = await client.profiles();
    const withUris = await Promise.all(profiles.map(async (p) => {
      try { return { ...p, streamUri: await client.streamUri(p.token) }; } catch { return { ...p, streamUri: null }; }
    }));
    return {
      xaddr, deviceInfo: info, profiles: withUris, clockOffsetSec: Math.round(client.clockOffset / 1000),
      note: profiles.length > 1 ? 'DVR/NVR devices usually expose one or more profiles per channel. Add each channel as its own camera.' : undefined,
    };
  });

  app.get('/api/devices/uvc', async (req) => {
    requireAdminChange(ctx, req);
    if (!ctx.caps.available) return { devices: [], error: 'ffmpeg is not available.' };
    return listUvcDevices(ctx.caps.path);
  });

  // ---- Android pairing --------------------------------------------------------
  app.post('/api/cameras/:id/pairing', async (req) => {
    const u = requireAdminChange(ctx, req);
    const id = idParam(req);
    const cam = ctx.cameras.get(id);
    if (!cam || cam.kind !== 'android') throw new HttpError(400, 'Pairing is only available for Android phone cameras.');
    const net = ctx.settings.get().network;
    if (!net.lanEnabled || !ctx.tlsFingerprint) {
      throw new HttpError(409, 'Phones connect over the local network. Enable "LAN access (HTTPS)" in Settings → Network first.', 'lan_disabled');
    }
    const code = pairingCode();
    const expiresAt = Date.now() + 10 * 60_000;
    ctx.db.run('DELETE FROM pairing_codes WHERE camera_id = ?', id);
    ctx.db.run('INSERT INTO pairing_codes (code_hash, camera_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)', sha256(code.replace('-', '')), id, u.id, Date.now(), expiresAt);
    const port = ctx.config.httpsPort;
    const urls = [...localAddresses().filter((a) => !a.includes(':')).map((a) => `https://${a}:${port}`), ...net.extraHostnames.map((h) => `https://${h}:${port}`)];
    const payload = { v: 1, app: 'detechtive-fleet-tracker', urls, code, fp: ctx.tlsFingerprint, camera: cam.name };
    ctx.audit.write(actor(req), 'pairing.created', `camera:${id}`);
    return { code, expiresAt, urls, fingerprint: ctx.tlsFingerprint, qrPayload: JSON.stringify(payload) };
  });

  app.get('/api/cameras/:id/devices', async (req) => {
    requireRole(req, 'admin');
    const id = idParam(req);
    return ctx.db.all('SELECT id, name, model, created_at AS createdAt, last_seen_at AS lastSeenAt, revoked_at AS revokedAt FROM devices WHERE camera_id = ? ORDER BY id DESC', id);
  });

  app.delete('/api/devices/:id', async (req) => {
    requireAdminChange(ctx, req);
    const id = idParam(req);
    const dev = ctx.db.get<{ camera_id: number }>('SELECT camera_id FROM devices WHERE id = ?', id);
    if (!dev) throw new HttpError(404, 'Device not found.');
    ctx.db.run('UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', Date.now(), id);
    app.server.emit('ft:device-revoked', id);
    ctx.audit.write(actor(req), 'device.revoked', `device:${id}`, { cameraId: dev.camera_id });
    return { ok: true };
  });

  app.post('/api/pair', async (req) => {
    const body = z.object({ code: z.string().max(20), deviceName: z.string().trim().min(1).max(64), model: z.string().max(128).default('') }).parse(req.body);
    const norm = normalizePairingCode(body.code).replace('-', '');
    const row = ctx.db.get<{ code_hash: string; camera_id: number; expires_at: number; used_at: number | null }>(
      'SELECT code_hash, camera_id, expires_at, used_at FROM pairing_codes WHERE code_hash = ?', sha256(norm),
    );
    if (!row || row.used_at || row.expires_at < Date.now()) {
      ctx.audit.write({ ip: req.ip }, 'pairing.failed', '', { deviceName: body.deviceName });
      throw new HttpError(403, 'This pairing code is invalid or has expired. Create a new code in Fleet Tracker.', 'bad_code');
    }
    const cam = ctx.cameras.get(row.camera_id);
    if (!cam) throw new HttpError(404, 'Camera no longer exists.');
    const { randomToken } = await import('../../security/tokens.js');
    const token = randomToken(32);
    const deviceId = ctx.db.tx(() => {
      ctx.db.run('UPDATE pairing_codes SET used_at = ? WHERE code_hash = ?', Date.now(), row.code_hash);
      ctx.db.run('UPDATE devices SET revoked_at = ? WHERE camera_id = ? AND revoked_at IS NULL', Date.now(), cam.id);
      return ctx.db.run('INSERT INTO devices (camera_id, name, model, token_hash, created_at) VALUES (?, ?, ?, ?, ?)', cam.id, body.deviceName, body.model, sha256(token), Date.now()).lastInsertRowid;
    });
    app.server.emit('ft:device-revoked', -1, cam.id);
    ctx.audit.write({ ip: req.ip, username: `device:${body.deviceName}` }, 'pairing.completed', `camera:${cam.id}`, { deviceId, model: body.model });
    return {
      token, deviceId, cameraId: cam.id, cameraName: cam.name, product: 'DE-TECH-TIVE Fleet Tracker',
      stream: { width: cam.source.width ?? 1280, height: cam.source.height ?? 720, fps: cam.source.fps ?? 15, bitrateKbps: cam.source.bitrateKbps ?? 2000, lens: cam.source.lens ?? 'back' },
    };
  });
}
