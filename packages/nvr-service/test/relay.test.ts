import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { RelayClient, writeRelaySecret } from '../src/relay/client.js';
import { createRelay, hashSecret } from '../../relay/src/server.js';
import { freePort, startEnv, waitFor, type TestEnv } from './helpers.js';

const SECRET = 'relay-secret-for-tests-0123456789abcdef';
const HOST = 'cameras.test';
let env: TestEnv;
let relay: ReturnType<typeof createRelay>;
let relayPort: number;
let client: RelayClient;

function req(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: relayPort, method, path, headers: { host: HOST, ...(opts.body ? { 'content-type': 'application/json' } : {}), ...opts.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    if (opts.body) r.end(JSON.stringify(opts.body)); else r.end();
  });
}

beforeAll(async () => {
  env = await startEnv();
  relayPort = await freePort();
  relay = createRelay({ host: '127.0.0.1', port: relayPort, nvrs: [{ id: 'nvr1', secretSha256: hashSecret(SECRET), hostnames: [HOST] }] });
  await new Promise<void>((r) => relay.server.listen(relayPort, '127.0.0.1', () => r()));
  // first-run setup locally
  await env.app.inject({ method: 'POST', url: '/api/setup', headers: { host: `127.0.0.1:${env.port}`, 'content-type': 'application/json' }, payload: JSON.stringify({ token: env.ctx.setupToken, username: 'owner', password: 'river-tangerine-77', timezone: 'UTC', storageRoot: env.storageDir }) });
});

afterAll(async () => {
  client?.stop();
  await relay?.close();
  await env?.close();
});

describe('remote relay', () => {
  it('shows an offline page while no NVR is connected', async () => {
    const r = await req('GET', '/');
    expect(r.status).toBe(503);
    expect(r.body.toString()).toContain('DE-TECH-TIVE Fleet Tracker');
  });

  it('rejects NVR tunnels with a wrong secret', async () => {
    env.ctx.settings.set('relay', { enabled: true, url: `ws://127.0.0.1:${relayPort}/tunnel`, nvrId: 'nvr1' });
    writeRelaySecret(env.ctx, 'wrong-secret-wrong-secret-wrong-secret');
    const bad = new RelayClient(env.ctx, `ws://127.0.0.1:${relayPort}/tunnel`, () => buildServer(env.ctx, 'relay', 0));
    bad.start();
    await waitFor(() => bad.status.lastError, 10000, 'tunnel rejection');
    expect(bad.status.connected).toBe(false);
    expect(relay.tunnels()).toHaveLength(0);
    bad.stop();
  });

  it('proxies authenticated viewer traffic through the outbound tunnel', async () => {
    writeRelaySecret(env.ctx, SECRET);
    client = new RelayClient(env.ctx, `ws://127.0.0.1:${relayPort}/tunnel`, () => buildServer(env.ctx, 'relay', 0));
    client.start();
    await waitFor(() => client.status.connected, 10000, 'tunnel connected');

    expect((await req('GET', '/api/cameras')).status).toBe(401); // NVR still enforces auth
    const login = await req('POST', '/api/auth/login', { body: { username: 'owner', password: 'river-tangerine-77' } });
    expect(login.status).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const { csrf, access } = JSON.parse(login.body.toString());
    expect(access.via).toBe('relay');
    expect(access.canAdminister).toBe(false); // remote admin disabled by default

    const h = { cookie, 'x-ft-csrf': csrf };
    const add = await req('POST', '/api/cameras', { body: { name: 'x', kind: 'rtsp', source: { url: 'rtsp://h/x' } }, headers: h });
    expect(add.status).toBe(403);

    // a camera added locally is viewable remotely
    const local = await env.app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: `127.0.0.1:${env.port}`, 'content-type': 'application/json' }, payload: JSON.stringify({ username: 'owner', password: 'river-tangerine-77' }) });
    const lc = String(local.headers['set-cookie']).split(';')[0]!;
    const cam = await env.app.inject({ method: 'POST', url: '/api/cameras', headers: { host: `127.0.0.1:${env.port}`, cookie: lc, 'x-ft-csrf': local.json().csrf, 'content-type': 'application/json' }, payload: JSON.stringify({ name: 'Remote View', kind: 'rtsp', source: { url: 'rtsp://fixture.test/copy' } }) });
    const camId = cam.json().id as number;
    await waitFor(() => env.ctx.supervisor.statusOf(camId)?.liveAvailable, 20000, 'live output');

    const tok = JSON.parse((await req('POST', `/api/cameras/${camId}/stream-token`, { body: { scope: 'live' }, headers: h })).body.toString()).token;
    const pl = await waitFor(async () => { const r = await req('GET', `/api/live/${camId}/index.m3u8?st=${encodeURIComponent(tok)}`); return r.status === 200 ? r : null; }, 15000, 'playlist via relay');
    const seg = /^(index\d+\.ts\?st=\S+)$/m.exec(pl.body.toString())![1]!;
    const ts = await req('GET', `/api/live/${camId}/${seg}`);
    expect(ts.status).toBe(200);
    expect(ts.body.length).toBeGreaterThan(1000);
    expect(ts.body[0]).toBe(0x47); // MPEG-TS sync byte — binary passes through intact
  });

  it('keeps streaming responses open (server-sent events)', async () => {
    const login = await req('POST', '/api/auth/login', { body: { username: 'owner', password: 'river-tangerine-77' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const first = await new Promise<string>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: relayPort, path: '/api/events/stream', headers: { host: HOST, cookie } }, (res) => {
        res.once('data', (c: Buffer) => { resolve(c.toString()); r.destroy(); });
      });
      r.on('error', (e) => { if (!String(e).includes('socket hang up')) reject(e); });
      r.end();
    });
    expect(first).toContain('event: hello');
  });
});
