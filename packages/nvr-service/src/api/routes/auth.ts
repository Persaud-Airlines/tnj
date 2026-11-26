import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { startPipeline, type AppContext } from '../../app.js';
import { UserPreferences } from '../../domain/users.js';
import { getDummyHash, verifyPassword } from '../../security/passwords.js';
import { randomToken, safeEqual, sha256 } from '../../security/tokens.js';
import { isValidTimeZone } from '../../time/tz.js';
import { PRODUCT_NAME, SERVICE_VERSION } from '../../util/constants.js';
import { StorageLayout } from '../../storage/layout.js';
import { actor, HttpError, requireUser, SESSION_ABSOLUTE_MS, SESSION_COOKIE } from '../http.js';
import type { RateLimiter } from '../ratelimit.js';

export function createSession(ctx: AppContext, req: FastifyRequest, reply: FastifyReply, userId: number): string {
  const token = randomToken(32);
  const csrf = randomToken(24);
  const now = Date.now();
  ctx.db.run(
    'INSERT INTO sessions (id_hash, user_id, csrf_token, created_at, expires_at, last_seen_at, ip, user_agent, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    sha256(token), userId, csrf, now, now + SESSION_ABSOLUTE_MS, now, req.ip, String(req.headers['user-agent'] ?? '').slice(0, 200), req.via,
  );
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true, sameSite: 'strict', path: '/', secure: req.protocol === 'https', maxAge: SESSION_ABSOLUTE_MS / 1000,
  });
  req.session = ctx.db.get('SELECT * FROM sessions WHERE id_hash = ?', sha256(token)) ?? null;
  req.user = ctx.users.get(userId) ?? null;
  return csrf;
}

function meResponse(ctx: AppContext, req: FastifyRequest) {
  const u = requireUser(req);
  const g = ctx.settings.get().general;
  return {
    user: { id: u.id, username: u.username, displayName: u.displayName, role: u.role, allCameras: u.allCameras, cameraIds: u.cameraIds },
    csrf: req.session!.csrf_token,
    preferences: {
      timezone: u.preferences.timezone ?? g.timezone,
      hour12: u.preferences.hour12 ?? g.hour12,
      timestampPosition: u.preferences.timestampPosition ?? g.timestampPosition,
      showTimezoneName: g.showTimezoneName,
      layout: u.preferences.layout ?? '4',
    },
    access: {
      via: req.via,
      canAdminister: u.role === 'admin' && (req.via === 'loopback' || ctx.settings.get().network.remoteAdmin),
    },
  };
}

export function authRoutes(app: FastifyInstance, ctx: AppContext, limiter: RateLimiter): void {
  app.get('/api/status', async (req) => ({
    product: PRODUCT_NAME,
    version: SERVICE_VERSION,
    setupRequired: !ctx.settings.get().setupCompleted,
    signedIn: !!req.user,
    via: req.via,
  }));

  const SetupBody = z.object({
    token: z.string().min(1),
    username: z.string(),
    password: z.string(),
    displayName: z.string().max(64).optional(),
    timezone: z.string().refine(isValidTimeZone, 'Unknown timezone'),
    storageRoot: z.string().min(1).max(1024),
    lanEnabled: z.boolean().default(false),
  });

  app.get('/api/setup/defaults', async () => {
    if (ctx.settings.get().setupCompleted) throw new HttpError(409, 'Setup is already complete.', 'setup_done');
    const s = ctx.settings.get();
    return { timezone: s.general.timezone, storageRoot: s.storage.root, timezones: Intl.supportedValuesOf('timeZone') };
  });

  app.post('/api/setup', async (req, reply) => {
    limiter.hit(`setup:${req.ip}`, 10, 60_000);
    if (ctx.settings.get().setupCompleted) throw new HttpError(409, 'Setup is already complete.', 'setup_done');
    const body = SetupBody.parse(req.body);
    if (!ctx.setupToken || !safeEqual(body.token.trim(), ctx.setupToken)) {
      throw new HttpError(403, 'The setup code is incorrect. It is shown by the desktop app and stored in setup-token.txt in the data folder.', 'bad_setup_token');
    }
    const root = path.resolve(body.storageRoot);
    const layout = new StorageLayout(root, path.join(ctx.config.dataDir, 'live'));
    const check = layout.check(true);
    if (!check.ok) throw new HttpError(400, check.reason ?? 'Storage folder is not usable.', 'storage');
    const user = await ctx.users.create({ username: body.username, password: body.password, displayName: body.displayName, role: 'admin', allCameras: true });
    const s = ctx.settings.get();
    ctx.settings.set('general', { ...s.general, timezone: body.timezone });
    ctx.settings.set('storage', { ...s.storage, root });
    ctx.settings.set('network', { ...s.network, lanEnabled: body.lanEnabled });
    ctx.settings.set('setupCompleted', true);
    ctx.setupToken = null;
    fs.rmSync(path.join(ctx.config.dataDir, 'setup-token.txt'), { force: true });
    ctx.audit.write({ userId: user.id, username: user.username, ip: req.ip }, 'setup.completed', '', { storageRoot: root, timezone: body.timezone, lanEnabled: body.lanEnabled });
    createSession(ctx, req, reply, user.id);
    await startPipeline(ctx);
    app.server.emit('ft:settings-changed');
    return { ok: true };
  });

  const LoginBody = z.object({ username: z.string().min(1).max(64), password: z.string().min(1).max(256) });
  app.post('/api/auth/login', async (req, reply) => {
    limiter.hit(`login:${req.ip}`, 10, 60_000);
    const body = LoginBody.parse(req.body);
    const row = ctx.users.authRow(body.username);
    const generic = new HttpError(401, 'Invalid username or password.', 'invalid_credentials');
    if (!row) {
      await verifyPassword(body.password, await getDummyHash());
      ctx.audit.write({ username: body.username.slice(0, 64), ip: req.ip }, 'auth.login_failed', '', { reason: 'unknown_user' });
      throw generic;
    }
    if (row.locked_until > Date.now()) {
      throw new HttpError(429, `Too many failed sign-in attempts. Try again in ${Math.ceil((row.locked_until - Date.now()) / 60000)} minute(s).`, 'locked');
    }
    const ok = await verifyPassword(body.password, row.password_hash);
    if (!ok || row.disabled) {
      if (!ok) ctx.users.recordFailure(row.id);
      ctx.audit.write({ userId: row.id, username: row.username, ip: req.ip }, 'auth.login_failed', '', { reason: ok ? 'disabled' : 'bad_password' });
      throw generic;
    }
    ctx.users.recordSuccess(row.id);
    createSession(ctx, req, reply, row.id);
    ctx.audit.write({ userId: row.id, username: row.username, ip: req.ip }, 'auth.login', '', { via: req.via });
    return meResponse(ctx, req);
  });

  app.post('/api/auth/logout', async (req, reply) => {
    if (req.session) {
      ctx.db.run('DELETE FROM sessions WHERE id_hash = ?', req.session.id_hash);
      ctx.audit.write(actor(req), 'auth.logout');
    }
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/me', async (req) => meResponse(ctx, req));

  app.put('/api/auth/me/preferences', async (req) => {
    const u = requireUser(req);
    const prefs = UserPreferences.parse(req.body);
    if (prefs.timezone && !isValidTimeZone(prefs.timezone)) throw new HttpError(400, 'Unknown timezone.');
    ctx.users.setPreferences(u.id, prefs);
    req.user = ctx.users.get(u.id)!;
    return meResponse(ctx, req);
  });

  app.post('/api/auth/me/password', async (req) => {
    const u = requireUser(req);
    const body = z.object({ current: z.string(), next: z.string() }).parse(req.body);
    const row = ctx.users.authRow(u.username)!;
    if (!(await verifyPassword(body.current, row.password_hash))) throw new HttpError(400, 'Current password is incorrect.', 'bad_password');
    await ctx.users.setPassword(u.id, body.next);
    // Sign out all other sessions.
    ctx.db.run('DELETE FROM sessions WHERE user_id = ? AND id_hash != ?', u.id, req.session!.id_hash);
    ctx.audit.write(actor(req), 'auth.password_changed');
    return { ok: true };
  });

  app.get('/api/auth/sessions', async (req) => {
    const u = requireUser(req);
    return ctx.db.all<{ id_hash: string; created_at: number; last_seen_at: number; ip: string; user_agent: string; via: string }>(
      'SELECT id_hash, created_at, last_seen_at, ip, user_agent, via FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC', u.id,
    ).map((s) => ({ id: s.id_hash.slice(0, 16), current: s.id_hash === req.session?.id_hash, createdAt: s.created_at, lastSeenAt: s.last_seen_at, ip: s.ip, userAgent: s.user_agent, via: s.via }));
  });

  app.delete('/api/auth/sessions/:id', async (req) => {
    const u = requireUser(req);
    const id = String((req.params as { id: string }).id);
    if (!/^[a-f0-9]{16}$/.test(id)) throw new HttpError(400, 'Invalid session id.');
    ctx.db.run("DELETE FROM sessions WHERE user_id = ? AND substr(id_hash, 1, 16) = ?", u.id, id);
    return { ok: true };
  });
}
