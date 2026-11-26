import type { FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import type { AppContext } from '../app.js';
import { CameraLimitError } from '../domain/cameras.js';
import { PolicyError, type User } from '../domain/users.js';
import { ExportError } from '../media/export.js';
import { OnvifError } from '../onvif/soap.js';
import { sha256 } from '../security/tokens.js';

export type Via = 'loopback' | 'lan' | 'relay';

export interface SessionRow { id_hash: string; user_id: number; csrf_token: string; created_at: number; expires_at: number; last_seen_at: number; via: string }

declare module 'fastify' {
  interface FastifyRequest {
    user: User | null;
    session: SessionRow | null;
    via: Via;
  }
}

export class HttpError extends Error {
  constructor(public readonly status: number, message: string, public readonly code = 'error', public readonly details?: unknown) {
    super(message);
  }
}

export const SESSION_COOKIE = 'ft_session';
export const SESSION_IDLE_MS = 12 * 3600_000;
export const SESSION_ABSOLUTE_MS = 7 * 24 * 3600_000;

export function resolveSession(ctx: AppContext, req: FastifyRequest): void {
  req.user = null;
  req.session = null;
  const raw = req.cookies?.[SESSION_COOKIE];
  if (!raw) return;
  const s = ctx.db.get<SessionRow>('SELECT * FROM sessions WHERE id_hash = ?', sha256(raw));
  const now = Date.now();
  if (!s || s.expires_at < now || now - s.last_seen_at > SESSION_IDLE_MS) return;
  const u = ctx.users.get(s.user_id);
  if (!u || u.disabled) return;
  if (now - s.last_seen_at > 60_000) ctx.db.run('UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?', now, s.id_hash);
  req.user = u;
  req.session = s;
}

export function requireUser(req: FastifyRequest): User {
  if (!req.user) throw new HttpError(401, 'Please sign in.', 'unauthenticated');
  return req.user;
}

export function requireRole(req: FastifyRequest, ...roles: User['role'][]): User {
  const u = requireUser(req);
  if (!roles.includes(u.role)) throw new HttpError(403, 'Your account does not have permission for this action.', 'forbidden');
  return u;
}

/** Administrative changes: admin role AND (local machine OR remote admin enabled). */
export function requireAdminChange(ctx: AppContext, req: FastifyRequest): User {
  const u = requireRole(req, 'admin');
  if (req.via !== 'loopback' && !ctx.settings.get().network.remoteAdmin) {
    throw new HttpError(403, 'Administrative changes are only allowed on the NVR computer itself. An administrator can enable "Allow remote administration" in Settings → Network.', 'remote_admin_disabled');
  }
  return u;
}

export function requireCameraAccess(ctx: AppContext, req: FastifyRequest, cameraId: number): User {
  const u = requireUser(req);
  if (!ctx.cameras.get(cameraId)) throw new HttpError(404, 'Camera not found.', 'not_found');
  if (!ctx.users.canView(u, cameraId)) throw new HttpError(403, 'You do not have access to this camera.', 'forbidden');
  return u;
}

/** Client IP for auditing; for relayed requests, the relay-reported client address. */
export function clientIp(req: FastifyRequest): string {
  if (req.via === 'relay') return `relay:${String(req.headers['x-ft-relay-client-ip'] ?? '').slice(0, 64)}`;
  return req.ip;
}

export function actor(req: FastifyRequest): { userId: number | null; username: string; ip: string } {
  return { userId: req.user?.id ?? null, username: req.user?.username ?? '', ip: clientIp(req) };
}

export function idParam(req: FastifyRequest, name = 'id'): number {
  const v = Number((req.params as Record<string, string>)[name]);
  if (!Number.isInteger(v) || v <= 0) throw new HttpError(400, `Invalid ${name}.`, 'bad_request');
  return v;
}

export function errorHandler(ctx: AppContext) {
  return (err: unknown, req: FastifyRequest, reply: FastifyReply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.code, message: err.message, details: err.details });
    if (err instanceof ZodError) return reply.status(400).send({ error: 'validation', message: err.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`).join('; '), details: err.issues });
    if (err instanceof PolicyError || err instanceof ExportError) return reply.status(400).send({ error: 'policy', message: err.message });
    if (err instanceof CameraLimitError) return reply.status(409).send({ error: 'camera_limit', message: err.message });
    if (err instanceof OnvifError) return reply.status(502).send({ error: `onvif_${err.kind}`, message: err.message });
    const e = err as { statusCode?: number; message?: string; code?: string };
    if (e.statusCode && e.statusCode < 500) return reply.status(e.statusCode).send({ error: e.code ?? 'bad_request', message: e.message });
    ctx.logger.error({ err, url: req.url }, 'unhandled API error');
    return reply.status(500).send({ error: 'internal', message: 'An internal error occurred. Details were written to the service log.' });
  };
}
