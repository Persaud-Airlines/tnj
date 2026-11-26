import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import type { AppContext } from '../app.js';
import { randomToken } from '../security/tokens.js';
import { chunkFrame, HOP_HEADERS, parseChunk, type TunnelMsg } from './protocol.js';

export const RELAY_SECRET_HEADER = 'x-ft-relay-secret';
export const RELAY_CLIENT_IP_HEADER = 'x-ft-relay-client-ip';

export function relaySecretFile(dataDir: string): string {
  return path.join(dataDir, 'keys', 'relay-secret.enc');
}

export function readRelaySecret(ctx: AppContext): string | null {
  try { return ctx.box.decrypt(fs.readFileSync(relaySecretFile(ctx.config.dataDir), 'utf8'), 'relay'); } catch { return null; }
}

export function writeRelaySecret(ctx: AppContext, secret: string): void {
  fs.mkdirSync(path.dirname(relaySecretFile(ctx.config.dataDir)), { recursive: true });
  fs.writeFileSync(relaySecretFile(ctx.config.dataDir), ctx.box.encrypt(secret, 'relay'), { mode: 0o600 });
}

/**
 * Keeps an outbound, authenticated WebSocket to the relay and forwards
 * tunnelled HTTP requests to a private loopback listener (via = 'relay').
 * All normal authentication/authorization still happens in the NVR; the
 * relay never holds user credentials or camera secrets.
 */
export class RelayClient {
  private ws: WebSocket | null = null;
  private stopped = false;
  private backoff = 2000;
  private local: FastifyInstance | null = null;
  private localPort = 0;
  private readonly localSecret = randomToken(24);
  private inflight = new Map<number, http.ClientRequest>();
  status: { connected: boolean; lastError: string | null; since: number | null } = { connected: false, lastError: null, since: null };

  constructor(private readonly ctx: AppContext, private readonly url: string, private readonly makeServer: () => Promise<FastifyInstance>) {}

  start(): void {
    void this.boot();
  }

  private async boot(): Promise<void> {
    if (!this.local) {
      this.local = await this.makeServer();
      const secret = this.localSecret;
      this.local.addHook('onRequest', async (req, reply) => {
        if (req.headers[RELAY_SECRET_HEADER] !== secret) return reply.status(403).send({ error: 'forbidden' });
      });
      await this.local.listen({ host: '127.0.0.1', port: 0 });
      const addr = this.local.server.address();
      this.localPort = typeof addr === 'object' && addr ? addr.port : 0;
    }
    this.connect();
  }

  private connect(): void {
    if (this.stopped) return;
    const secret = readRelaySecret(this.ctx);
    const nvrId = this.ctx.settings.get().relay.nvrId;
    if (!secret || !nvrId) {
      this.status.lastError = 'Relay ID or secret not configured.';
      return;
    }
    const ws = new WebSocket(this.url, { headers: { authorization: `Bearer ${secret}`, 'x-ft-nvr-id': nvrId }, handshakeTimeout: 15000, maxPayload: 8 * 1024 * 1024 });
    this.ws = ws;
    let ping: NodeJS.Timeout | null = null;
    ws.on('open', () => {
      this.backoff = 2000;
      this.status = { connected: true, lastError: null, since: Date.now() };
      this.ctx.logger.info('relay tunnel connected');
      this.ctx.alerts.resolve('relay_down');
      ping = setInterval(() => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ t: 'ping' })), 20000);
    });
    ws.on('message', (data: Buffer, isBinary) => {
      if (isBinary) {
        const { id, data: chunk } = parseChunk(data);
        this.inflight.get(id)?.write(chunk);
        return;
      }
      let m: TunnelMsg;
      try { m = JSON.parse(data.toString('utf8')) as TunnelMsg; } catch { return; }
      if (m.t === 'req') this.forward(m);
      else if (m.t === 'end') this.inflight.get(m.id)?.end();
      else if (m.t === 'abort') { this.inflight.get(m.id)?.destroy(); this.inflight.delete(m.id); }
    });
    ws.on('close', (code, reason) => {
      if (ping) clearInterval(ping);
      for (const r of this.inflight.values()) r.destroy();
      this.inflight.clear();
      this.status.connected = false;
      this.status.lastError = `closed (${code}${reason.length ? `: ${reason.toString()}` : ''})`;
      if (!this.stopped) {
        this.ctx.alerts.raise('warning', 'relay_down', `Remote-access relay is disconnected (${this.status.lastError}). Retrying.`);
        setTimeout(() => this.connect(), this.backoff);
        this.backoff = Math.min(this.backoff * 2, 60000);
      }
    });
    ws.on('error', (e) => { this.status.lastError = e.message; });
  }

  private forward(m: Extract<TunnelMsg, { t: 'req' }>): void {
    const ws = this.ws;
    if (!ws) return;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(m.headers)) if (!HOP_HEADERS.has(k.toLowerCase())) headers[k] = v;
    headers[RELAY_SECRET_HEADER] = this.localSecret;
    headers[RELAY_CLIENT_IP_HEADER] = m.ip;
    headers.host = m.headers.host ?? 'relay';
    const req = http.request({ host: '127.0.0.1', port: this.localPort, method: m.method, path: m.path, headers }, (res) => {
      const h: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(res.headers)) if (v !== undefined && !HOP_HEADERS.has(k)) h[k] = v;
      ws.send(JSON.stringify({ t: 'res', id: m.id, status: res.statusCode ?? 502, headers: h } satisfies TunnelMsg));
      res.on('data', (c: Buffer) => {
        ws.send(chunkFrame(m.id, c));
        // simple flow control: pause the local response while the socket buffer is large
        if (ws.bufferedAmount > 4 * 1024 * 1024) {
          res.pause();
          const t = setInterval(() => { if (ws.bufferedAmount < 1024 * 1024 || ws.readyState !== ws.OPEN) { clearInterval(t); res.resume(); } }, 50);
        }
      });
      res.on('end', () => { ws.send(JSON.stringify({ t: 'end', id: m.id })); this.inflight.delete(m.id); });
    });
    req.on('error', () => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'abort', id: m.id })); this.inflight.delete(m.id); });
    this.inflight.set(m.id, req);
  }

  stop(): void {
    this.stopped = true;
    this.ws?.close(1000, 'stopping');
    void this.local?.close();
  }
}
