import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildServer } from '../src/api/server.js';
import { probeFile } from '../src/media/ffmpeg.js';
import { DAY_MS } from '../src/util/constants.js';
import { Client, ensureFixtures, startEnv, waitFor, type TestEnv } from './helpers.js';

const ADMIN = { username: 'owner', password: 'river-tangerine-77' };

let env: TestEnv;
let admin: Client;

const cameraBody = (name: string, url: string, extra: Record<string, unknown> = {}) => ({
  name, kind: 'rtsp', source: { url, transport: 'tcp' }, recordMode: 'continuous', retentionDays: 7, segmentSeconds: 60, ...extra,
});

async function shortSegments(id: number): Promise<void> {
  // Tests use 4 s segments (product minimum is 60 s) to keep run time short.
  env.ctx.db.run('UPDATE cameras SET segment_seconds = 4 WHERE id = ?', id);
  await env.ctx.supervisor.reload(id);
}

beforeAll(async () => {
  env = await startEnv();
  admin = new Client(env.app, env.port);
});

afterAll(async () => {
  await env?.close();
});

describe('first-run setup and authentication', () => {
  it('reports setup required and has no default account', async () => {
    const r = await admin.req('GET', '/api/status');
    expect(r.json()).toMatchObject({ product: 'DE-TECH-TIVE Fleet Tracker', setupRequired: true });
    expect((await admin.login('admin', 'admin')).statusCode).toBe(401);
  });

  it('rejects setup without the setup code', async () => {
    const r = await admin.req('POST', '/api/setup', { token: 'nope', ...ADMIN, timezone: 'America/New_York', storageRoot: env.storageDir });
    expect(r.statusCode).toBe(403);
  });

  it('rejects weak admin passwords', async () => {
    const r = await admin.req('POST', '/api/setup', { token: env.ctx.setupToken, username: 'owner', password: 'short', timezone: 'UTC', storageRoot: env.storageDir });
    expect(r.statusCode).toBe(400);
  });

  it('completes setup with the code and signs in', async () => {
    const r = await admin.req('POST', '/api/setup', { token: env.ctx.setupToken, ...ADMIN, timezone: 'America/New_York', storageRoot: env.storageDir });
    expect(r.statusCode).toBe(200);
    expect(fs.existsSync(path.join(env.storageDir, '.detechtive-fleet-tracker-storage'))).toBe(true);
    expect(fs.existsSync(path.join(env.dataDir, 'setup-token.txt'))).toBe(false);
    const again = await admin.req('POST', '/api/setup', { token: 'x', ...ADMIN, timezone: 'UTC', storageRoot: env.storageDir });
    expect(again.statusCode).toBe(409);
    expect((await admin.login(ADMIN.username, 'wrong-password-1')).statusCode).toBe(401);
    const ok = await admin.login(ADMIN.username, ADMIN.password);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().user.role).toBe('admin');
    expect(String(ok.headers['set-cookie'])).toMatch(/HttpOnly/i);
    expect(String(ok.headers['set-cookie'])).toMatch(/SameSite=Strict/i);
  });

  it('enforces CSRF token and Host allowlist', async () => {
    const noCsrf = await admin.req('POST', '/api/cameras', cameraBody('x', 'rtsp://fixture.test/copy'), { 'x-ft-csrf': 'bad' });
    expect(noCsrf.statusCode).toBe(403);
    const evil = await admin.req('GET', '/api/status', undefined, { host: 'evil.example:1234' });
    expect(evil.statusCode).toBe(421);
  });

  it('never returns password hashes', async () => {
    const r = await admin.req('GET', '/api/users');
    expect(r.body).not.toContain('scrypt');
  });
});

describe('recording pipeline (stream copy)', () => {
  let camId: number;

  it('rejects credentials embedded in the URL', async () => {
    const r = await admin.req('POST', '/api/cameras', cameraBody('Bad', 'rtsp://user:pass@10.0.0.1/s'));
    expect(r.statusCode).toBe(400);
  });

  it('creates a camera, stores credentials encrypted, and never returns them', async () => {
    const r = await admin.req('POST', '/api/cameras', { ...cameraBody('Front Gate', 'rtsp://fixture.test/copy'), credentials: { username: 'viewer', password: 'S3cret!pass' } });
    expect(r.statusCode).toBe(200);
    camId = r.json().id;
    expect(r.body).not.toContain('S3cret');
    const raw = env.ctx.db.get<{ secret_enc: string }>('SELECT secret_enc FROM cameras WHERE id = ?', camId)!;
    expect(raw.secret_enc).not.toContain('S3cret');
    expect(env.ctx.cameras.credentials(camId)?.password).toBe('S3cret!pass');
    await shortSegments(camId);
  });

  it('goes online and serves live HLS only with a valid stream token', async () => {
    await waitFor(() => env.ctx.supervisor.statusOf(camId)?.state === 'online', 20000, 'camera online');
    const st = env.ctx.supervisor.statusOf(camId)!;
    expect(st.codec).toBe('h264');
    expect(st.width).toBe(640);
    const noTok = await admin.req('GET', `/api/live/${camId}/index.m3u8`);
    expect(noTok.statusCode).toBe(401);
    const tok = (await admin.req('POST', `/api/cameras/${camId}/stream-token`, { scope: 'live' })).json().token as string;
    const pl = await waitFor(async () => {
      const r = await admin.req('GET', `/api/live/${camId}/index.m3u8?st=${tok}`);
      return r.statusCode === 200 ? r : null;
    }, 15000, 'live playlist');
    expect(pl.body).toContain('#EXTM3U');
    expect(pl.body).toContain('#EXT-X-PROGRAM-DATE-TIME');
    const seg = /^(index\d+\.ts)\?st=(.+)$/m.exec(pl.body)!;
    expect(decodeURIComponent(seg[2]!)).toBe(tok);
    const ts = await admin.req('GET', `/api/live/${camId}/${seg[1]}?st=${tok}`);
    expect(ts.statusCode).toBe(200);
    expect(ts.rawPayload.length).toBeGreaterThan(1000);
    // traversal attempts are rejected
    expect((await admin.req('GET', `/api/live/${camId}/..%2F..%2Ffleet-tracker.db?st=${tok}`)).statusCode).toBe(404);
  });

  it('finalizes segments into indexed MP4 files with correct times', async () => {
    const segs = await waitFor(async () => {
      const r = await admin.req('GET', `/api/recordings?cameraId=${camId}&from=${Date.now() - 3600_000}&to=${Date.now() + 60_000}`);
      const s = r.json().segments as { id: number; startMs: number; endMs: number }[];
      return s.length >= 2 ? s : null;
    }, 30000, 'two finalized segments');
    const first = segs[0]!;
    expect(first.endMs - first.startMs).toBeGreaterThan(500);
    expect(Math.abs(first.startMs - Date.now())).toBeLessThan(60_000);
    const rec = env.ctx.recordings.get(first.id)!;
    expect(rec.relPath).toMatch(/^cameras\/cam-\d+\/\d{4}\/\d{2}\/\d{2}\/\d{8}T\d{6}Z_\d{8}T\d{6}Z\.mp4$/);
    const info = await probeFile('ffprobe', env.ctx.layout.abs(rec.relPath));
    expect(info?.codec).toBe('h264');
    // media requires a recording-scoped token, supports Range
    const live = (await admin.req('POST', `/api/cameras/${camId}/stream-token`, { scope: 'live' })).json().token;
    expect((await admin.req('GET', `/api/recordings/${first.id}/media?st=${live}`)).statusCode).toBe(401);
    const tok = (await admin.req('POST', `/api/cameras/${camId}/stream-token`, { scope: 'rec' })).json().token;
    const r = await admin.req('GET', `/api/recordings/${first.id}/media?st=${tok}`, undefined, { range: 'bytes=0-99' });
    expect(r.statusCode).toBe(206);
    expect(r.rawPayload.length).toBe(100);
  });

  it('exports a time range with burned-in overlay', async () => {
    const segs = env.ctx.recordings.range(camId, 0, Date.now() + 1);
    const start = segs[0]!.startMs + 500;
    const end = segs[1]!.endMs - 500;
    const job = (await admin.req('POST', '/api/exports', { cameraId: camId, startMs: start, endMs: end, overlay: true })).json();
    expect(job.status).toBe('queued');
    const done = await waitFor(async () => {
      const j = (await admin.req('GET', `/api/exports/${job.id}`)).json();
      if (j.status === 'failed') throw new Error(j.error);
      return j.status === 'done' ? j : null;
    }, 60000, 'export');
    const file = env.ctx.layout.abs(done.relPath);
    const info = await probeFile('ffprobe', file);
    expect(info!.durationSec).toBeGreaterThan((end - start) / 1000 - 1.5);
    expect(info!.durationSec).toBeLessThan((end - start) / 1000 + 1.5);
    // originals untouched
    for (const s of segs.slice(0, 2)) expect(fs.existsSync(env.ctx.layout.abs(s.relPath))).toBe(true);
    const tok = (await admin.req('POST', `/api/exports/${job.id}/token`, {})).json().token;
    const dl = await admin.req('GET', `/api/exports/${job.id}/download?st=${tok}`, undefined, { range: 'bytes=0-15' });
    expect(dl.statusCode).toBe(206);
    expect(String(dl.headers['content-disposition'])).toMatch(/attachment; filename="Front_Gate_/);
  });

  it('rejects exports with no footage', async () => {
    const r = await admin.req('POST', '/api/exports', { cameraId: camId, startMs: 1000, endMs: 5000, overlay: false });
    expect(r.statusCode).toBe(400);
  });
});

describe('encode path (USB-camera style raw input) and failure isolation', () => {
  it('encodes raw input while a dead camera fails independently', async () => {
    const raw = (await admin.req('POST', '/api/cameras', cameraBody('Raw Encode', 'rtsp://fixture.test/raw'))).json();
    const dead = (await admin.req('POST', '/api/cameras', { ...cameraBody('Dead Cam', 'rtsp://fixture.test/dead'), reconnect: { initialDelaySec: 1, maxDelaySec: 5, stallTimeoutSec: 5 } })).json();
    await waitFor(() => env.ctx.supervisor.statusOf(raw.id)?.state === 'online', 20000, 'raw encode online');
    const ds = await waitFor(() => {
      const s = env.ctx.supervisor.statusOf(dead.id);
      return s && (s.state === 'offline' || s.state === 'error') && s.error ? s : null;
    }, 20000, 'dead camera offline');
    expect(ds.error!.message.length).toBeGreaterThan(5);
    expect(ds.nextRetryAt).toBeGreaterThan(Date.now() - 1000);
    // the other cameras are unaffected
    expect(env.ctx.supervisor.statusOf(raw.id)?.state).toBe('online');
    expect(env.ctx.supervisor.status().filter((s) => s.state === 'online').length).toBeGreaterThanOrEqual(2);
    await admin.req('PATCH', `/api/cameras/${dead.id}`, { enabled: false });
    expect(env.ctx.supervisor.statusOf(dead.id)?.state).toBe('disabled');
  });
});

describe('role-based access', () => {
  it('viewers only see granted cameras', async () => {
    const created = await admin.req('POST', '/api/users', { username: 'guard1', password: 'blue-lantern-9182', role: 'viewer' });
    expect(created.statusCode).toBe(200);
    const viewer = new Client(env.app, env.port);
    await viewer.login('guard1', 'blue-lantern-9182');
    expect((await viewer.req('GET', '/api/cameras')).json().cameras).toHaveLength(0);
    const camId = env.ctx.cameras.list()[0]!.id;
    expect((await viewer.req('POST', `/api/cameras/${camId}/stream-token`, {})).statusCode).toBe(403);
    expect((await viewer.req('GET', `/api/recordings?cameraId=${camId}&from=0&to=1000`)).statusCode).toBe(403);
    await admin.req('PUT', `/api/users/${created.json().id}`, { cameraIds: [camId] });
    // role/grant changes keep the session (only role/disable revoke); re-login to be explicit
    await viewer.login('guard1', 'blue-lantern-9182');
    const cams = (await viewer.req('GET', '/api/cameras')).json().cameras;
    expect(cams).toHaveLength(1);
    expect(cams[0].source).toBeUndefined(); // no stream URLs for non-admins
    expect((await viewer.req('POST', '/api/cameras', cameraBody('x', 'rtsp://h/x'))).statusCode).toBe(403);
    expect((await viewer.req('POST', '/api/exports', { cameraId: camId, startMs: 0, endMs: 1 })).statusCode).toBe(403);
  });

  it('blocks administrative changes from non-local listeners by default', async () => {
    const lan = await buildServer(env.ctx, 'lan', 7443);
    const c = new Client(lan, 7443, '192.168.1.50:7443');
    await c.login(ADMIN.username, ADMIN.password);
    expect((await c.req('GET', '/api/cameras')).statusCode).toBe(200);
    const r = await c.req('POST', '/api/cameras', cameraBody('Remote add', 'rtsp://h/x'));
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe('remote_admin_disabled');
    await lan.close();
  });

  it('cannot remove the last administrator', async () => {
    const me = (await admin.req('GET', '/api/auth/me')).json();
    expect((await admin.req('DELETE', `/api/users/${me.user.id}`)).statusCode).toBe(400);
  });
});

describe('Android phone ingest', () => {
  it('pairs with a one-time code and records the phone stream', async () => {
    const cam = (await admin.req('POST', '/api/cameras', { name: 'Phone Cam', kind: 'android', source: { width: 640, height: 360, fps: 15 } })).json();
    await shortSegments(cam.id);
    // pairing requires the LAN HTTPS listener
    expect((await admin.req('POST', `/api/cameras/${cam.id}/pairing`, {})).statusCode).toBe(409);
    const net = env.ctx.settings.get().network;
    env.ctx.settings.set('network', { ...net, lanEnabled: true });
    env.ctx.tlsFingerprint = 'ab'.repeat(32);
    const pair = (await admin.req('POST', `/api/cameras/${cam.id}/pairing`, {})).json();
    expect(pair.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(JSON.parse(pair.qrPayload).fp).toBe('ab'.repeat(32));

    const phone = new Client(env.app, env.port);
    expect((await phone.req('POST', '/api/pair', { code: 'AAAA-AAAA', deviceName: 'Pixel' })).statusCode).toBe(403);
    const paired = await phone.req('POST', '/api/pair', { code: pair.code.toLowerCase(), deviceName: 'Pixel', model: 'Pixel 8' });
    expect(paired.statusCode).toBe(200);
    const token = paired.json().token as string;
    expect((await phone.req('POST', '/api/pair', { code: pair.code, deviceName: 'Again' })).statusCode).toBe(403); // one-time

    // unauthenticated WebSocket is refused
    await expect(new Promise((res, rej) => {
      const w = new WebSocket(`ws://127.0.0.1:${env.port}/api/ingest`, { headers: { authorization: 'Bearer invalidinvalidinvalidinvalid' } });
      w.on('open', () => res('open'));
      w.on('unexpected-response', (_q, r) => rej(new Error(String(r.statusCode))));
      w.on('error', rej);
    })).rejects.toThrow('401');

    const ws = new WebSocket(`ws://127.0.0.1:${env.port}/api/ingest`, { headers: { authorization: `Bearer ${token}` } });
    const ready = new Promise<void>((resolve, reject) => {
      ws.on('message', (d, bin) => { if (!bin && JSON.parse(d.toString()).type === 'ready') resolve(); });
      ws.on('error', reject);
    });
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'hello', width: 640, height: 360, fps: 15, bitrateKbps: 1000, lens: 'back', app: 'test' }));
    await ready;

    // Split Annex-B into access units the way the Android app sends them.
    const data = fs.readFileSync(ensureFixtures().h264);
    const starts: number[] = [];
    for (let i = 0; i + 3 < data.length; i++) if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) { starts.push(i > 0 && data[i - 1] === 0 ? i - 1 : i); i += 2; }
    const nals = starts.map((s, k) => data.subarray(s, starts[k + 1] ?? data.length));
    const nalType = (n: Buffer) => n[(n[2] === 1 ? 3 : 4)]! & 0x1f;
    const frames: { flags: number; buf: Buffer }[] = [];
    let config: Buffer[] = [];
    let pending: Buffer[] = [];
    for (const n of nals) {
      const t = nalType(n);
      if (t === 7 || t === 8) { config.push(n); continue; }
      if (t === 5 || t === 1) {
        if (config.length) { frames.push({ flags: 2, buf: Buffer.concat(config) }); config = []; }
        frames.push({ flags: t === 5 ? 1 : 0, buf: Buffer.concat([...pending, n]) });
        pending = [];
      } else pending.push(n);
    }
    const header = (flags: number, i: number) => { const h = Buffer.alloc(9); h[0] = flags; h.writeBigInt64BE(BigInt(i * 66666), 1); return h; };
    const t0 = Date.now();
    for (let i = 0; i < Math.min(frames.length, 150); i++) {
      const f = frames[i]!;
      ws.send(Buffer.concat([header(f.flags, i), f.buf]));
      const due = t0 + i * 66;
      if (due > Date.now()) await new Promise((r) => setTimeout(r, due - Date.now()));
    }
    await waitFor(() => env.ctx.supervisor.statusOf(cam.id)?.state === 'online', 10000, 'android online');
    expect(env.ctx.supervisor.statusOf(cam.id)?.deviceConnected).toBe(true);
    // If the NVR restarts the pipeline (schedule/storage/settings), the phone is told to reconnect.
    const closed = new Promise<number>((r) => ws.once('close', (code) => r(code)));
    await env.ctx.supervisor.worker(cam.id)!.restart('test');
    expect(await closed).toBe(1012);
    await waitFor(() => env.ctx.supervisor.statusOf(cam.id)?.state === 'waiting', 15000, 'phone disconnected');
    const segs = await waitFor(() => { const s = env.ctx.recordings.range(cam.id, 0, Date.now() + 1); return s.length ? s : null; }, 20000, 'android segment');
    expect(segs[0]!.codec).toBe('h264');

    // revocation blocks the token
    const devs = (await admin.req('GET', `/api/cameras/${cam.id}/devices`)).json();
    await admin.req('DELETE', `/api/devices/${devs[0].id}`);
    expect((await phone.req('GET', '/api/device/whoami', undefined, { authorization: `Bearer ${token}` })).statusCode).toBe(401);
  });
});

describe('retention, recovery and limits', () => {
  it('deletes only footage older than the camera retention', async () => {
    const cam = env.ctx.cameras.list().find((c) => c.name === 'Front Gate')!;
    const layout = env.ctx.layout;
    const mk = (ageDays: number) => {
      const end = Date.now() - ageDays * DAY_MS;
      const rel = layout.recordingRelPath(cam.id, end - 60000, end);
      fs.mkdirSync(path.dirname(layout.abs(rel)), { recursive: true });
      fs.writeFileSync(layout.abs(rel), 'x'.repeat(100));
      env.ctx.recordings.insert({ cameraId: cam.id, startMs: end - 60000, endMs: end, relPath: rel, sizeBytes: 100, codec: 'h264', width: 1, height: 1, hasMotion: false, status: 'ok' });
      return rel;
    };
    const old = mk(cam.retentionDays + 1);
    const recent = mk(cam.retentionDays - 1);
    const res = env.ctx.retention.cleanupExpired();
    expect(res.count).toBe(1);
    expect(fs.existsSync(layout.abs(old))).toBe(false);
    expect(fs.existsSync(layout.abs(recent))).toBe(true);
    const audit = env.ctx.audit.list(50) as { action: string }[];
    expect(audit.some((a) => a.action === 'retention.expired')).toBe(true);
  });

  it('recovers a segment interrupted by a crash', async () => {
    const cam = (await admin.req('POST', '/api/cameras', cameraBody('Recovered', 'rtsp://fixture.test/copy', { enabled: false }))).json();
    const dir = env.ctx.layout.incomingDir(cam.id);
    fs.mkdirSync(dir, { recursive: true });
    const full = fs.readFileSync(ensureFixtures().ts);
    // truncate mid-packet to simulate power loss
    fs.writeFileSync(path.join(dir, '20260101T000000Z.ts'), full.subarray(0, Math.floor(full.length / 2) + 77));
    env.ctx.finalizer.scan(cam.id);
    await env.ctx.finalizer.drain();
    const segs = env.ctx.recordings.range(cam.id, 0, Date.now());
    expect(segs).toHaveLength(1);
    expect(segs[0]!.startMs).toBe(Date.UTC(2026, 0, 1));
    expect(segs[0]!.endMs - segs[0]!.startMs).toBeGreaterThan(5000);
    expect(fs.readdirSync(dir)).toHaveLength(0);
  });

  it('enforces the 16-camera limit', async () => {
    const n = env.ctx.cameras.count();
    for (let i = n; i < 16; i++) {
      const r = await admin.req('POST', '/api/cameras', cameraBody(`Spare ${i}`, 'rtsp://10.0.0.1/x', { enabled: false }));
      expect(r.statusCode).toBe(200);
    }
    const over = await admin.req('POST', '/api/cameras', cameraBody('Seventeen', 'rtsp://10.0.0.1/x', { enabled: false }));
    expect(over.statusCode).toBe(409);
    expect(over.json().message).toMatch(/up to 16 cameras/);
  });

  it('requires typing the camera name to delete', async () => {
    const cam = env.ctx.cameras.list().find((c) => c.name === 'Spare 15') ?? env.ctx.cameras.list().at(-1)!;
    expect((await admin.req('DELETE', `/api/cameras/${cam.id}?confirm=nope`)).statusCode).toBe(400);
    expect((await admin.req('DELETE', `/api/cameras/${cam.id}?confirm=${encodeURIComponent(cam.name)}`)).statusCode).toBe(200);
  });

  it('logs never contain camera passwords', async () => {
    const logs = env.ctx.supervisor.logsOf(env.ctx.cameras.list().find((c) => c.name === 'Front Gate')!.id).join('\n');
    expect(logs).not.toContain('S3cret');
  });
});

describe('diagnostics', () => {
  it('reports ffmpeg and storage health', async () => {
    const d = (await admin.req('GET', '/api/diagnostics')).json();
    expect(d.ffmpeg.available).toBe(true);
    expect(d.ffmpeg.h264Encoders).toContain('libx264');
    expect(d.storage.health.available).toBe(true);
    expect(JSON.stringify(d)).not.toContain('S3cret');
    expect(spawnSync('ffprobe', ['-version']).status).toBe(0);
  });
});
