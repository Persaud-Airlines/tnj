import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { chunkFrame, HOP_HEADERS, parseChunk, type TunnelMsg } from './protocol.js';

export interface RelayNvr {
  id: string;
  /** SHA-256 (hex) of the NVR's relay secret. The secret itself is never stored on the relay. */
  secretSha256: string;
  /** Public host names viewers use for this NVR, e.g. "cameras.example.com". */
  hostnames: string[];
}

export interface RelayConfig {
  host: string;
  port: number;
  /** TLS certificate/key paths. Omit only when a reverse proxy in front terminates TLS. */
  tls?: { cert: string; key: string };
  nvrs: RelayNvr[];
  /** Max simultaneous proxied requests per NVR. */
  maxConcurrent?: number;
  /** Trust X-Forwarded-For from a reverse proxy on this host. */
  trustProxy?: boolean;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

interface Tunnel { ws: WebSocket; nvr: RelayNvr; nextId: number; pending: Map<number, http.ServerResponse>; connectedAt: number }

const MAX_BODY = 2 * 1024 * 1024;

function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ab.length === bb.length && ab.length > 0 && crypto.timingSafeEqual(ab, bb);
}

export function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

/**
 * Relay: NVRs connect out to /tunnel over WSS; viewers' HTTPS requests for a
 * configured host name are forwarded through that NVR's tunnel. The relay
 * holds no user accounts or camera credentials — the NVR authenticates and
 * authorizes every request itself. It does see decrypted traffic (TLS ends
 * here), so run it on infrastructure you control.
 */
export function createRelay(cfg: RelayConfig): { server: http.Server; close: () => Promise<void>; tunnels: () => string[] } {
  const log = cfg.log ?? (() => undefined);
  const tunnels = new Map<string, Tunnel>();
  const byHost = new Map<string, RelayNvr>();
  for (const n of cfg.nvrs) for (const h of n.hostnames) byHost.set(h.toLowerCase(), n);
  const maxConcurrent = cfg.maxConcurrent ?? 256;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });

  const clientIp = (req: http.IncomingMessage) => {
    const fwd = cfg.trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0]?.trim() : '';
    return fwd || req.socket.remoteAddress || '';
  };

  const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.url === '/relay/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, tunnels: tunnels.size }));
      return;
    }
    const host = String(req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
    const nvr = byHost.get(host);
    if (!nvr) { res.writeHead(404, { 'content-type': 'text/plain' }).end('Unknown host'); return; }
    const t = tunnels.get(nvr.id);
    if (!t) {
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'retry-after': '30', 'cache-control': 'no-store' })
        .end('<!doctype html><title>DE-TECH-TIVE Fleet Tracker</title><body style="font-family:system-ui;background:#0b1119;color:#e6edf5;padding:2rem"><h1>DE-TECH-TIVE Fleet Tracker</h1><p>The NVR is currently offline or not connected to the relay. Check the NVR computer\'s internet connection.</p></body>');
      return;
    }
    if (t.pending.size >= maxConcurrent) { res.writeHead(503, { 'retry-after': '5' }).end('Busy'); return; }
    const id = t.nextId++ % 0xffffffff;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || HOP_HEADERS.has(k) || k.startsWith('x-ft-relay') || k === 'x-forwarded-for') continue;
      headers[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    headers.host = String(req.headers.host ?? host);
    t.pending.set(id, res);
    t.ws.send(JSON.stringify({ t: 'req', id, method: req.method ?? 'GET', path: req.url ?? '/', headers, ip: clientIp(req) } satisfies TunnelMsg));
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { req.destroy(); return; }
      t.ws.send(chunkFrame(id, c));
    });
    req.on('end', () => t.ws.send(JSON.stringify({ t: 'end', id } satisfies TunnelMsg)));
    res.on('close', () => {
      if (t.pending.delete(id) && !res.writableEnded && t.ws.readyState === t.ws.OPEN) t.ws.send(JSON.stringify({ t: 'abort', id } satisfies TunnelMsg));
    });
  };

  const server = cfg.tls
    ? https.createServer({ cert: fs.readFileSync(cfg.tls.cert), key: fs.readFileSync(cfg.tls.key), minVersion: 'TLSv1.2' }, handler)
    : http.createServer(handler);

  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    if ((req.url ?? '').split('?')[0] !== '/tunnel') { socket.end('HTTP/1.1 501 Not Implemented\r\n\r\n'); return; }
    const id = String(req.headers['x-ft-nvr-id'] ?? '');
    const m = /^Bearer (.{24,256})$/.exec(String(req.headers.authorization ?? ''));
    const nvr = cfg.nvrs.find((n) => n.id === id);
    if (!nvr || !m || !safeEqualHex(hashSecret(m[1]!), nvr.secretSha256)) {
      log('tunnel auth failed', { id, ip: req.socket.remoteAddress });
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const old = tunnels.get(nvr.id);
      if (old) old.ws.close(4000, 'replaced');
      const t: Tunnel = { ws, nvr, nextId: 1, pending: new Map(), connectedAt: Date.now() };
      tunnels.set(nvr.id, t);
      log('tunnel connected', { id: nvr.id });
      ws.on('message', (data: Buffer, isBinary) => {
        if (isBinary) {
          const { id: rid, data: chunk } = parseChunk(data);
          const res = t.pending.get(rid);
          if (res && !res.writableEnded) res.write(chunk);
          return;
        }
        let msg: TunnelMsg;
        try { msg = JSON.parse(data.toString('utf8')) as TunnelMsg; } catch { return; }
        if (msg.t === 'ping') { ws.send(JSON.stringify({ t: 'pong' })); return; }
        if (msg.t === 'res') {
          const res = t.pending.get(msg.id);
          if (!res || res.headersSent) return;
          const h: Record<string, string | string[]> = {};
          for (const [k, v] of Object.entries(msg.headers)) if (!HOP_HEADERS.has(k.toLowerCase())) h[k] = v;
          res.writeHead(msg.status, h);
          res.flushHeaders();
        } else if (msg.t === 'end' || msg.t === 'abort') {
          const res = t.pending.get(msg.id);
          t.pending.delete(msg.id);
          if (res) { if (msg.t === 'abort' && !res.headersSent) res.writeHead(502); res.end(); }
        }
      });
      ws.on('close', () => {
        if (tunnels.get(nvr.id) === t) tunnels.delete(nvr.id);
        for (const res of t.pending.values()) { if (!res.headersSent) res.writeHead(502); res.end(); }
        log('tunnel closed', { id: nvr.id });
      });
    });
  });

  return {
    server,
    tunnels: () => [...tunnels.keys()],
    close: () => new Promise((resolve) => {
      for (const t of tunnels.values()) t.ws.terminate();
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}
