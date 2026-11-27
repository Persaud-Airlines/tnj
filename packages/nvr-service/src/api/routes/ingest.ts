import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import type { Writable } from 'node:stream';
import { z } from 'zod';
import type { AppContext } from '../../app.js';
import { sha256 } from '../../security/tokens.js';

/**
 * Android camera ingest (phone → NVR, outbound from the phone so it works
 * behind NAT/carrier networks as long as it can reach the NVR or relay).
 *
 * Transport: WebSocket over TLS (wss://), authenticated with the per-device
 * token issued at pairing (Authorization: Bearer). Pairing pins the NVR
 * certificate fingerprint on the phone.
 *
 * Binary message: [flags:u8][ptsMicros:i64 BE][H.264 Annex-B access unit]
 *   flags bit0 = keyframe, bit1 = codec config (SPS/PPS)
 * Text messages (JSON): hello / ping / bye  ←→  config / ready / pong / state / requestKeyframe
 */
export const INGEST_HEADER = 9;
export const FLAG_KEY = 1;
export const FLAG_CONFIG = 2;

const Hello = z.object({
  type: z.literal('hello'),
  width: z.number().int().min(16).max(7680),
  height: z.number().int().min(16).max(4320),
  fps: z.number().min(1).max(60),
  bitrateKbps: z.number().int().min(50).max(50000).optional(),
  lens: z.enum(['back', 'front']).optional(),
  app: z.string().max(64).optional(),
  battery: z.number().min(0).max(100).optional(),
});

interface Device { id: number; camera_id: number; name: string; revoked_at: number | null }

export function ingestRoutes(app: FastifyInstance, ctx: AppContext): void {
  const active = new Map<number, { socket: WebSocket; deviceId: number }>();

  // A revoked device or re-paired camera disconnects immediately.
  app.server.on('ft:device-revoked', (deviceId: number, cameraId?: number) => {
    for (const [cam, a] of active) {
      if (a.deviceId === deviceId || cam === cameraId) a.socket.close(4401, 'Device access revoked');
    }
  });

  const authDevice = (req: FastifyRequest): Device | null => {
    const h = String(req.headers.authorization ?? '');
    const m = /^Bearer ([A-Za-z0-9_-]{20,})$/.exec(h);
    if (!m) return null;
    const d = ctx.db.get<Device>('SELECT id, camera_id, name, revoked_at FROM devices WHERE token_hash = ?', sha256(m[1]!));
    return d && !d.revoked_at ? d : null;
  };

  /** Lightweight check the phone uses after pairing / on network changes. */
  app.get('/api/device/whoami', async (req, reply) => {
    const d = authDevice(req);
    if (!d) return reply.status(401).send({ error: 'unauthorized', message: 'This phone is not paired (or was removed). Pair it again.' });
    const cam = ctx.cameras.get(d.camera_id);
    return { deviceId: d.id, cameraId: d.camera_id, cameraName: cam?.name ?? '', enabled: cam?.enabled ?? false, stream: cam ? { width: cam.source.width ?? 1280, height: cam.source.height ?? 720, fps: cam.source.fps ?? 15, bitrateKbps: cam.source.bitrateKbps ?? 2000, lens: cam.source.lens ?? 'back' } : null };
  });

  app.get('/api/ingest', {
    websocket: true,
    preValidation: async (req, reply) => {
      const d = authDevice(req);
      if (!d) return reply.status(401).send({ error: 'unauthorized', message: 'Unknown or revoked device token.' });
      const cam = ctx.cameras.get(d.camera_id);
      if (!cam || !cam.enabled) return reply.status(409).send({ error: 'camera_disabled', message: 'This camera is disabled in Fleet Tracker.' });
      (req as FastifyRequest & { device?: Device }).device = d;
    },
  }, (socket, req) => {
    const device = (req as FastifyRequest & { device?: Device }).device!;
    const cameraId = device.camera_id;
    const log = ctx.logger.child({ cameraId, deviceId: device.id });
    const prev = active.get(cameraId);
    if (prev) prev.socket.close(4409, 'Replaced by a newer connection');
    active.set(cameraId, { socket, deviceId: device.id });
    ctx.db.run('UPDATE devices SET last_seen_at = ? WHERE id = ?', Date.now(), device.id);

    let sink: Writable | null = null;
    let pipelineGeneration = 0;
    let starting = false;
    let config: Buffer | null = null;
    let synced = false;
    let dropping = false;
    let frames = 0;
    let bytes = 0;
    const send = (o: unknown) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(o)); };
    const worker = ctx.supervisor.worker(cameraId);
    if (!worker) { socket.close(1011, 'Camera worker unavailable'); return; }

    const stateTimer = setInterval(() => {
      const st = ctx.supervisor.statusOf(cameraId);
      send({ type: 'state', recording: st?.recording ?? false, state: st?.state, recordingBlockedReason: st?.recordingBlockedReason ?? null, framesReceived: frames, bytesReceived: bytes, serverTime: Date.now() });
      ctx.db.run('UPDATE devices SET last_seen_at = ? WHERE id = ?', Date.now(), device.id);
    }, 5000);

    socket.on('message', (data: Buffer, isBinary: boolean) => {
      if (!isBinary) {
        let msg: { type?: string; t?: number };
        try { msg = JSON.parse(data.toString('utf8')) as typeof msg; } catch { return; }
        if (msg.type === 'ping') return send({ type: 'pong', t: msg.t, serverTime: Date.now() });
        if (msg.type === 'hello' && !sink && !starting) {
          const hello = Hello.safeParse(msg);
          if (!hello.success) return socket.close(4400, 'Bad hello');
          starting = true;
          log.info({ hello: hello.data }, 'phone connected');
          const gen = ++pipelineGeneration;
          worker.attachIngest({ fps: hello.data.fps }).then((s) => {
            sink = s;
            // If the NVR restarts this camera's pipeline (schedule, storage, settings), ask the phone to reconnect.
            worker.once('ingest-ended', () => { if (gen === pipelineGeneration && socket.readyState === socket.OPEN) socket.close(1012, 'Pipeline restarted'); });
            starting = false;
            if (socket.readyState !== socket.OPEN) { void worker.detachIngest(); return; }
            const cam = ctx.cameras.get(cameraId);
            send({ type: 'ready', cameraName: cam?.name ?? '' });
            send({ type: 'requestKeyframe' });
          }).catch((e: Error) => {
            starting = false;
            log.error({ err: e }, 'could not start ingest pipeline');
            send({ type: 'error', message: 'The NVR could not start recording for this camera. Check Fleet Tracker diagnostics.' });
            socket.close(1011, 'pipeline failed');
          });
        }
        return;
      }
      if (data.length <= INGEST_HEADER) return;
      const flags = data[0]!;
      const payload = data.subarray(INGEST_HEADER);
      frames++;
      bytes += data.length;
      if (flags & FLAG_CONFIG) { config = Buffer.from(payload); return; }
      if (!sink) return;
      const isKey = (flags & FLAG_KEY) !== 0;
      if (!synced) {
        if (!isKey || !config) return; // wait for a decodable start
        synced = true;
        sink.write(config);
      }
      if (dropping) {
        if (!isKey) return;
        dropping = false;
        if (config) sink.write(config);
      }
      // Backpressure: if ffmpeg falls behind, drop until the next keyframe instead of buffering unboundedly.
      if (sink.writableLength > 8 * 1024 * 1024) {
        dropping = true;
        send({ type: 'requestKeyframe' });
        return;
      }
      sink.write(payload);
    });

    socket.on('close', (code) => {
      clearInterval(stateTimer);
      if (active.get(cameraId)?.socket === socket) active.delete(cameraId);
      log.info({ code, frames }, 'phone disconnected');
      sink = null;
      void worker.detachIngest();
    });
    socket.on('error', (e) => log.warn({ err: e }, 'ingest socket error'));
  });
}
