# Architecture

```
                   ┌──────────────────────── Windows PC ────────────────────────────┐
 IP cameras ─RTSP─▶│  NVR service (Node.js 22, single process)                      │
 ONVIF/DVR ──RTSP─▶│   ├─ Supervisor ── CameraWorker ×16 ── ffmpeg process each ─┐   │
 USB/UVC ─DShow──▶ │   │                    (isolated, auto-reconnect)            │   │
                   │   │        ffmpeg: tee ─▶ MPEG-TS segments (incoming/) ──────┤   │
 Android ─WSS────▶ │   │                    └▶ live HLS window (2 s parts)        │   │
  (H.264 frames)   │   ├─ SegmentFinalizer: TS ─remux▶ MP4 + SQLite index ◀───────┘   │
                   │   ├─ RetentionManager: retention / low-space / motion pruning   │
                   │   ├─ ExportManager: concat + optional overlay → MP4             │
                   │   ├─ HTTP API (Fastify) ─ loopback 127.0.0.1:7480 (always)      │
                   │   │                     └ LAN HTTPS :7443 (opt-in, self-signed) │
                   │   └─ RelayClient (opt-in) ── outbound WSS ──────────────┐       │
                   │  Desktop app (Electron) ─ supervises service, tray, UI  │       │
                   └─────────────────────────────────────────────────────────┼───────┘
                                                                             ▼
                        Remote viewers ── HTTPS ──▶ Relay (your server) ◀────┘
```

## Process model

- **One NVR service process** owns the database, API and supervision. It runs either as a child of the desktop app (default, per-user, no admin rights) or as a Windows service (optional, WinSW) so recording survives sign-out. The desktop app detects an already-running service and attaches to it.
- **One ffmpeg process per camera.** A camera that hangs, floods errors, or crashes affects only its own process. A stall watchdog (no frames for *N* seconds) kills and restarts it with exponential backoff (configurable per camera). The UI's tiles are likewise independent HLS players.
- **Stream copy whenever possible.** H.264 from cameras/phones is not re-encoded: recording costs almost no CPU. USB cameras, HEVC→H.264 transcoding and overlay exports use the best working encoder detected at startup (libx264, NVENC, QSV, AMF, Media Foundation, OpenH264).

## Recording pipeline

1. ffmpeg writes clock-aligned MPEG-TS segments (`segment_atclocktime`) named by their UTC start (`20261101T050000Z.ts`, process TZ forced to UTC). TS is append-only and survives power loss up to the last complete packet.
2. The finalizer remuxes each completed segment to a fast-start MP4 (stream copy), probes duration/codec, inserts a row in `recordings`, and deletes the TS. Startup runs the same step for anything left in `incoming/` — this is crash recovery. Unrecoverable segments move to `damaged/` (never silently deleted).
3. The same ffmpeg process feeds a short HLS window (`EXT-X-PROGRAM-DATE-TIME` on each part) for live view. The live branch uses the tee muxer's `onfail=ignore`, so a live-output problem cannot stop recording.
4. Motion detection (optional) decodes tiny 64×36 grayscale frames — keyframes only by default — and computes frame differences in Node. Events are stored and drawn on the timeline; "record on motion" keeps only segments with motion nearby. Because recording already uses independent segments plus an events table, richer detectors can be added without changing storage.

## Data

SQLite (Node's built-in `node:sqlite`, WAL mode) in the data folder (`%LOCALAPPDATA%\DE-TECH-TIVE Fleet Tracker` on Windows). Tables: `settings`, `users`, `sessions`, `cameras`, `user_cameras`, `recordings`, `events`, `alerts`, `audit_log`, `devices`, `pairing_codes`, `exports`. Migrations are forward-only and run at startup (`src/db/migrations.ts`). Recording file names encode their UTC range, so the index can be rebuilt from disk (*Storage → Rebuild index*).

## Time

All timestamps are UTC epoch milliseconds. Display uses an IANA timezone (system default for the NVR, overridable per user) via `Intl`, which handles DST. Specific cases:
- Schedules are evaluated in NVR-local wall time (skipped spring-forward times never occur; repeated fall-back times match twice).
- Day views on the Recordings page are local days (23/25 hours on DST days).
- Export overlays split the timeline at DST transitions and at gaps between segments so burned-in times stay correct.
- System clock jumps are detected by comparing wall-clock and monotonic time; an alert explains possible gaps/overlaps.

## Remote access boundary

The API is identical on all listeners; what changes is the trust boundary:
- `loopback` (desktop app, local browser): Host header must be a loopback name (DNS-rebinding defense).
- `lan` (HTTPS): enabled in Settings; required for phones and other devices.
- `relay`: requests arriving through the relay tunnel; the relay is a dumb pipe and the NVR performs all authentication and authorization.
Administrative changes are only accepted from `loopback` unless *Allow remote administration* is enabled.

## Technology choices

| Choice | Why |
|---|---|
| Node.js + TypeScript service | Strong process supervision and streaming I/O, one language with the UI, no native modules (built-in SQLite) → simple Windows packaging. |
| FFmpeg (external process) | Mature RTSP/DirectShow/HLS/MP4 support without custom codecs; process isolation per camera. |
| Electron desktop shell | Reuses the web UI exactly; Chromium plays H.264 HLS/MP4 via hls.js; tray and auto-start on Windows. The service runs outside Electron, so a UI crash never stops recording. |
| React + Vite UI | One UI for desktop, LAN and remote; role-based views. |
| HLS for live view | Works through the relay and in every modern browser (MSE, or native on Safari), short-lived tokens per request; ~2–6 s latency is acceptable for surveillance overview. WebRTC would lower latency but needs STUN/TURN infrastructure. |
| Android: Camera2 + MediaCodec + OkHttp WebSocket | Hardware encoding straight from the camera surface; outbound WSS works behind NAT/carrier networks and through the same TLS pinning as pairing. |
| Minimal ONVIF client | Only Device + Media (ver10) calls needed for Profile S streaming; avoids a large dependency tree and is unit-testable. |
