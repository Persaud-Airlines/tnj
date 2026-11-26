import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import pino from 'pino';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { createApp, type AppContext } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/api/server.js';
import type { Camera } from '../src/domain/cameras.js';
import type { InputSpec } from '../src/media/args.js';

export const FIXTURE_DIR = path.join(os.tmpdir(), 'ft-test-fixtures');

/**
 * Test fixtures are generated with ffmpeg's built-in test pattern. They are
 * used ONLY by automated tests to stand in for camera hardware.
 */
export function ensureFixtures(): { ts: string; h264: string } {
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  const ts = path.join(FIXTURE_DIR, 'fixture.ts');
  const h264 = path.join(FIXTURE_DIR, 'fixture.h264');
  const enc = ['-c:v', 'libx264', '-preset', 'veryfast', '-g', '15', '-keyint_min', '15', '-sc_threshold', '0', '-pix_fmt', 'yuv420p', '-x264-params', 'sliced-threads=0:slices=1'];
  if (!fs.existsSync(ts)) spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=15:duration=20', ...enc, '-f', 'mpegts', '-y', ts]);
  if (!fs.existsSync(h264)) spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=15:duration=20', ...enc, '-bsf:v', 'h264_mp4toannexb', '-f', 'h264', '-y', h264]);
  return { ts, h264 };
}

export function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

/** Map fake "camera" URLs to local test inputs. */
export function fixtureInput(cam: Camera): InputSpec | null {
  const url = cam.source.url ?? '';
  const { ts } = ensureFixtures();
  if (url.includes('fixture.test/copy')) {
    return { args: ['-re', '-stream_loop', '-1', '-i', ts], mustEncode: false, stdin: false, fps: 15 };
  }
  if (url.includes('fixture.test/raw')) {
    return { args: ['-re', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=15'], mustEncode: true, stdin: false, fps: 15 };
  }
  if (url.includes('fixture.test/dead')) {
    return { args: ['-rw_timeout', '2000000', '-i', 'tcp://127.0.0.1:9/never'], mustEncode: false, stdin: false };
  }
  return null;
}

export interface TestEnv {
  ctx: AppContext;
  app: FastifyInstance;
  port: number;
  dataDir: string;
  storageDir: string;
  close(): Promise<void>;
}

export async function startEnv(): Promise<TestEnv> {
  ensureFixtures();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-data-'));
  const storageDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ft-store-')), 'recordings');
  const port = await freePort();
  const config = loadConfig({ dataDir, httpPort: port, httpsPort: await freePort(), webRoot: null, testMode: true });
  const logger = pino({ level: process.env.FT_TEST_LOG ?? 'silent' });
  const ctx = await createApp(config, logger, { inputOverride: fixtureInput });
  const app = await buildServer(ctx, 'loopback', port);
  await app.listen({ host: '127.0.0.1', port });
  return {
    ctx, app, port, dataDir, storageDir,
    async close() {
      await app.close();
      await ctx.close();
    },
  };
}

/** Minimal cookie-jar client around fastify.inject. */
export class Client {
  cookie = '';
  csrf = '';
  constructor(private readonly app: FastifyInstance, private readonly port: number, private readonly host = `127.0.0.1:${port}`) {}

  async req(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
    const res = await this.app.inject({
      method: method as 'GET', url,
      headers: { host: this.host, ...(this.cookie ? { cookie: this.cookie } : {}), ...(this.csrf && method !== 'GET' ? { 'x-ft-csrf': this.csrf } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      payload: body === undefined ? undefined : JSON.stringify(body),
    });
    const sc = res.headers['set-cookie'];
    const list = Array.isArray(sc) ? sc : sc ? [sc] : [];
    for (const c of list) if (c.startsWith('ft_session=')) this.cookie = c.split(';')[0]!;
    return res;
  }

  async login(username: string, password: string): Promise<LightMyRequestResponse> {
    const r = await this.req('POST', '/api/auth/login', { username, password });
    if (r.statusCode === 200) this.csrf = r.json().csrf;
    return r;
  }
}

export async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 30000, label = 'condition'): Promise<NonNullable<T>> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}
