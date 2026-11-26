import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import type { AppContext } from '../app.js';
import { localAddresses } from '../security/tls.js';
import { errorHandler, HttpError, resolveSession, type Via } from './http.js';
import { RateLimiter } from './ratelimit.js';
import { adminRoutes } from './routes/admin.js';
import { authRoutes } from './routes/auth.js';
import { cameraRoutes } from './routes/cameras.js';
import { ingestRoutes } from './routes/ingest.js';
import { mediaRoutes } from './routes/media.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Endpoints that are reachable without a browser session (they authenticate differently). */
const CSRF_EXEMPT = new Set(['/api/auth/login', '/api/setup', '/api/pair']);

function allowedHost(ctx: AppContext, via: Via, hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.toLowerCase();
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(host);
  if (!m) return false;
  const name = m[1]!.replace(/^\[|\]$/g, '');
  if (via === 'loopback') {
    // Prevent DNS-rebinding: the local listener only answers to loopback names.
    return ['127.0.0.1', 'localhost', '::1'].includes(name) && (!m[2] || Number(m[2]) === port);
  }
  if (via === 'relay') return true; // relay authenticates the tunnel; Host is the public name
  const isIp = /^[\d.]+$/.test(name) || name.includes(':');
  if (isIp) return true;
  const hn = os.hostname().toLowerCase();
  const allowed = new Set([hn, `${hn}.local`, 'localhost', ...ctx.settings.get().network.extraHostnames.map((h) => h.toLowerCase())]);
  return allowed.has(name);
}

export async function buildServer(ctx: AppContext, via: Via, port: number, extra: Partial<FastifyServerOptions> = {}): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: ctx.logger.child({ listener: via }),
    disableRequestLogging: true,
    trustProxy: false,
    bodyLimit: 1024 * 1024,
    ...extra,
  });
  const limiter = new RateLimiter();

  await app.register(cookie);
  await app.register(websocket, { options: { maxPayload: 4 * 1024 * 1024 } });

  app.decorateRequest('user', null);
  app.decorateRequest('session', null);
  app.decorateRequest('via', via);

  app.addHook('onRequest', async (req, reply) => {
    req.via = via;
    if (!allowedHost(ctx, via, req.headers.host, port)) {
      return reply.status(421).send({ error: 'bad_host', message: 'Unrecognized host name. Add it under Settings → Network → extra host names.' });
    }
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    reply.header('Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
    if (req.protocol === 'https') reply.header('Strict-Transport-Security', 'max-age=31536000');
    if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
  });

  app.addHook('preHandler', async (req) => {
    if (!req.url.startsWith('/api/')) return;
    resolveSession(ctx, req);
    const urlPath = req.url.split('?')[0]!;
    if (urlPath === '/api/pair') limiter.hit(`pair:${req.ip}`, 10, 10 * 60_000);
    if (SAFE_METHODS.has(req.method) || CSRF_EXEMPT.has(urlPath)) return;
    // Cross-site request forgery protection: SameSite=Strict cookie + per-session token header + Origin check.
    const origin = req.headers.origin;
    if (origin && req.headers.host && new URL(origin).host !== req.headers.host && via !== 'relay') {
      throw new HttpError(403, 'Cross-origin request rejected.', 'csrf');
    }
    if (req.session && req.headers['x-ft-csrf'] !== req.session.csrf_token) {
      throw new HttpError(403, 'Security token mismatch. Reload the page and try again.', 'csrf');
    }
  });

  app.setErrorHandler(errorHandler(ctx));

  authRoutes(app, ctx, limiter);
  cameraRoutes(app, ctx);
  mediaRoutes(app, ctx);
  adminRoutes(app, ctx);
  ingestRoutes(app, ctx);

  app.get('/api/health', async () => ({ ok: true, time: Date.now() }));

  const webRoot = ctx.config.webRoot;
  if (webRoot && fs.existsSync(path.join(webRoot, 'index.html'))) {
    await app.register(fastifyStatic, { root: webRoot, prefix: '/', index: ['index.html'], cacheControl: false,
      setHeaders: (res, p) => res.setHeader('Cache-Control', /[\\/]assets[\\/]/.test(p) ? 'public, max-age=31536000, immutable' : 'no-cache') });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.status(404).send({ error: 'not_found', message: 'Not found' });
      return reply.header('Cache-Control', 'no-cache').sendFile('index.html');
    });
  } else {
    app.get('/', async (_req, reply) => reply.type('text/plain').send('DE-TECH-TIVE Fleet Tracker service is running. The web UI was not found (build packages/web).'));
  }
  void localAddresses;
  return app;
}
