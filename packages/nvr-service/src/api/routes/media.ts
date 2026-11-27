import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../app.js';
import type { StreamClaims } from '../../security/tokens.js';
import { DAY_MS } from '../../util/constants.js';
import { actor, HttpError, idParam, requireAdminChange, requireCameraAccess, requireRole, requireUser, type SessionRow } from '../http.js';

const TTL: Record<StreamClaims['scp'], number> = { live: 5 * 60_000, rec: 60 * 60_000, export: 10 * 60_000 };

/** Validate a short-lived stream token from ?st= and re-check session + camera access. */
function checkStreamToken(ctx: AppContext, req: FastifyRequest, cameraId: number, scope: StreamClaims['scp']): void {
  const st = (req.query as Record<string, string | undefined>).st;
  const claims = st ? ctx.streamTokens.verify(st) : null;
  if (!claims || claims.cam !== cameraId || claims.scp !== scope) throw new HttpError(401, 'Stream token missing, invalid or expired.', 'stream_token');
  const s = ctx.db.get<SessionRow>('SELECT * FROM sessions WHERE id_hash = ?', claims.sid);
  if (!s || s.expires_at < Date.now()) throw new HttpError(401, 'Session ended.', 'stream_token');
  const u = ctx.users.get(s.user_id);
  if (!u || u.disabled || !ctx.users.canView(u, cameraId)) throw new HttpError(403, 'No access to this camera.', 'forbidden');
}

/** Serve a file with HTTP Range support (for <video> seeking). */
function sendFileRange(req: FastifyRequest, reply: FastifyReply, file: string, contentType: string, disposition?: string) {
  let st: fs.Stats;
  try { st = fs.statSync(file); } catch { throw new HttpError(404, 'File not found (it may have been removed by retention).', 'not_found'); }
  const size = st.size;
  reply.header('Accept-Ranges', 'bytes').header('Content-Type', contentType).header('Cache-Control', 'private, max-age=0, no-store');
  if (disposition) reply.header('Content-Disposition', disposition);
  const range = req.headers.range;
  const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : size - Number(m[2]);
    let end = m[1] && m[2] ? Number(m[2]) : size - 1;
    start = Math.max(0, start);
    end = Math.min(size - 1, end);
    if (start > end) return reply.status(416).header('Content-Range', `bytes */${size}`).send();
    reply.status(206).header('Content-Range', `bytes ${start}-${end}/${size}`).header('Content-Length', end - start + 1);
    return reply.send(fs.createReadStream(file, { start, end }));
  }
  reply.header('Content-Length', size);
  return reply.send(fs.createReadStream(file));
}

export function mediaRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.post('/api/cameras/:id/stream-token', async (req) => {
    const id = idParam(req);
    requireCameraAccess(ctx, req, id);
    const { scope } = z.object({ scope: z.enum(['live', 'rec']).default('live') }).parse(req.body ?? {});
    const exp = Date.now() + TTL[scope];
    return { token: ctx.streamTokens.sign({ sid: req.session!.id_hash, cam: id, exp, scp: scope }), expiresAt: exp };
  });

  app.get('/api/live/:id/:file', async (req, reply) => {
    const id = idParam(req);
    const file = String((req.params as { file: string }).file);
    if (!/^index(\d{1,9})?\.(m3u8|ts)$/.test(file)) throw new HttpError(404, 'Not found');
    checkStreamToken(ctx, req, id, 'live');
    const p = path.join(ctx.layout.liveDir(id), file);
    let data: Buffer;
    try { data = await fs.promises.readFile(p); } catch {
      const st = ctx.supervisor.statusOf(id);
      throw new HttpError(404, st?.state === 'online' ? 'Live stream is starting…' : 'Camera is not streaming.', 'live_unavailable');
    }
    reply.header('Cache-Control', 'no-store');
    if (file.endsWith('.m3u8')) {
      // Carry the stream token on segment URIs so native HLS players (Safari/iOS) work too.
      const st = encodeURIComponent(String((req.query as Record<string, string>).st));
      const body = data.toString('utf8').replace(/^(index\d+\.ts)$/gm, `$1?st=${st}`);
      return reply.type('application/vnd.apple.mpegurl').send(body);
    }
    return reply.type('video/mp2t').send(data);
  });

  // ---- recordings ---------------------------------------------------------------
  const RangeQuery = z.object({ cameraId: z.coerce.number().int(), from: z.coerce.number(), to: z.coerce.number() });

  app.get('/api/recordings', async (req) => {
    const q = RangeQuery.parse(req.query);
    requireCameraAccess(ctx, req, q.cameraId);
    if (q.to <= q.from || q.to - q.from > 15 * DAY_MS) throw new HttpError(400, 'Invalid time range (max 15 days).');
    const segments = ctx.recordings.range(q.cameraId, q.from, q.to).map((r) => ({
      id: r.id, startMs: r.startMs, endMs: r.endMs, sizeBytes: r.sizeBytes, codec: r.codec, width: r.width, height: r.height, hasMotion: r.hasMotion,
    }));
    const events = ctx.recordings.events(q.cameraId, q.from, q.to).map((e) => ({ id: e.id, type: e.type, startMs: e.startMs, endMs: e.endMs }));
    return { segments, events };
  });

  /** Days (local, in the requested zone) that contain footage — for the date picker. */
  app.get('/api/recordings/summary', async (req) => {
    const q = z.object({ cameraId: z.coerce.number().int() }).parse(req.query);
    requireCameraAccess(ctx, req, q.cameraId);
    const s = ctx.recordings.stats().find((x) => x.cameraId === q.cameraId);
    return { oldest: s?.oldest ?? null, newest: s?.newest ?? null, count: s?.count ?? 0, bytes: s?.bytes ?? 0 };
  });

  app.get('/api/recordings/:id/media', async (req, reply) => {
    const id = idParam(req);
    const rec = ctx.recordings.get(id);
    if (!rec) throw new HttpError(404, 'Recording not found (it may have expired).', 'not_found');
    checkStreamToken(ctx, req, rec.cameraId, 'rec');
    return sendFileRange(req, reply, ctx.layout.abs(rec.relPath), 'video/mp4');
  });

  app.delete('/api/recordings', async (req) => {
    requireAdminChange(ctx, req);
    const q = RangeQuery.extend({ confirm: z.literal('DELETE') }).parse(req.query);
    let n = 0;
    let bytes = 0;
    for (const r of ctx.recordings.range(q.cameraId, q.from, q.to)) {
      // only whole segments fully inside the range are deleted
      if (r.startMs >= q.from && r.endMs <= q.to && ctx.retention.deleteRecording(r)) { n++; bytes += r.sizeBytes; }
    }
    ctx.audit.write(actor(req), 'recordings.deleted', `camera:${q.cameraId}`, { from: q.from, to: q.to, segments: n, bytes });
    return { deleted: n, bytes };
  });

  // ---- exports --------------------------------------------------------------------
  app.post('/api/exports', async (req) => {
    const u = requireRole(req, 'admin', 'operator');
    const body = z.object({ cameraId: z.number().int(), startMs: z.number(), endMs: z.number(), overlay: z.boolean().default(true) }).parse(req.body);
    requireCameraAccess(ctx, req, body.cameraId);
    const job = ctx.exports.create(body.cameraId, body.startMs, body.endMs, body.overlay, u.id);
    ctx.audit.write(actor(req), 'export.created', `camera:${body.cameraId}`, { from: body.startMs, to: body.endMs, overlay: body.overlay });
    return job;
  });

  app.get('/api/exports', async (req) => {
    const u = requireRole(req, 'admin', 'operator');
    return ctx.exports.list(u.role === 'admin' ? null : u.id).filter((j) => ctx.users.canView(u, j.cameraId));
  });

  const ownExport = (req: FastifyRequest) => {
    const u = requireRole(req, 'admin', 'operator');
    const job = ctx.exports.get(idParam(req));
    if (!job || (u.role !== 'admin' && job.createdBy !== u.id) || !ctx.users.canView(u, job.cameraId)) throw new HttpError(404, 'Export not found.');
    return job;
  };

  app.get('/api/exports/:id', async (req) => ownExport(req));

  app.post('/api/exports/:id/token', async (req) => {
    const job = ownExport(req);
    const exp = Date.now() + TTL.export;
    return { token: ctx.streamTokens.sign({ sid: req.session!.id_hash, cam: job.cameraId, exp, scp: 'export' }), expiresAt: exp };
  });

  app.get('/api/exports/:id/download', async (req, reply) => {
    const job = ctx.exports.get(idParam(req));
    if (!job || job.status !== 'done' || !job.relPath) throw new HttpError(404, 'Export not available.');
    checkStreamToken(ctx, req, job.cameraId, 'export');
    ctx.audit.write({ ip: req.ip }, 'export.downloaded', `export:${job.id}`);
    return sendFileRange(req, reply, ctx.layout.abs(job.relPath), 'video/mp4', `attachment; filename="${path.basename(job.relPath)}"`);
  });

  app.delete('/api/exports/:id', async (req) => {
    const job = ownExport(req);
    ctx.exports.delete(job.id);
    ctx.audit.write(actor(req), 'export.deleted', `export:${job.id}`);
    return { ok: true };
  });

  // ---- server-sent events: live status for visible cameras + alerts ----------------
  app.get('/api/events/stream', (req, reply) => {
    const u = requireUser(req);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const sessionId = req.session!.id_hash;
    const onStatus = (st: { cameraId: number }) => { if (ctx.users.canView(u, st.cameraId)) send('status', st); };
    const onMotion = (m: { cameraId: number }) => { if (ctx.users.canView(u, m.cameraId)) send('motion', m); };
    const onAlerts = () => send('alerts', ctx.alerts.open().filter((a) => a.cameraId === null || ctx.users.canView(u, a.cameraId)));
    ctx.supervisor.on('status', onStatus);
    ctx.supervisor.on('motion', onMotion);
    ctx.alerts.on('changed', onAlerts);
    send('hello', { serverTime: Date.now() });
    onAlerts();
    const hb = setInterval(() => {
      // end the stream if the session was revoked
      if (!ctx.db.get('SELECT 1 FROM sessions WHERE id_hash = ?', sessionId)) { res.end(); return; }
      res.write(`: hb ${Date.now()}\n\n`);
    }, 25_000);
    req.raw.on('close', () => {
      clearInterval(hb);
      ctx.supervisor.off('status', onStatus);
      ctx.supervisor.off('motion', onMotion);
      ctx.alerts.off('changed', onAlerts);
    });
  });
}
