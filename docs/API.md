# API and protocols

All endpoints are under `/api` on every listener. JSON in/out. Errors: `{ "error": "<code>", "message": "<human readable>" }`.

**Auth:** session cookie `ft_session` (HttpOnly, SameSite=Strict). State-changing requests must send `X-FT-CSRF: <csrf from /api/auth/me or login>`. Video endpoints use `?st=<stream token>` instead of cookies. Admin changes require role `admin` and (loopback or *remote admin* enabled).

## Session & setup

| Method | Path | Notes |
|---|---|---|
| GET | `/api/status` | public: product, version, setupRequired, signedIn, via |
| GET | `/api/setup/defaults` | before setup only |
| POST | `/api/setup` | `{token, username, password, displayName?, timezone, storageRoot, lanEnabled}` |
| POST | `/api/auth/login` | `{username, password}` → me (+cookie) |
| POST | `/api/auth/logout` | |
| GET | `/api/auth/me` | user, csrf, preferences, access `{via, canAdminister}` |
| PUT | `/api/auth/me/preferences` | `{timezone?, hour12?, timestampPosition?, layout?}` |
| POST | `/api/auth/me/password` | `{current, next}` |
| GET/DELETE | `/api/auth/sessions[/:id]` | own sessions |

## Cameras

| Method | Path | Role |
|---|---|---|
| GET | `/api/cameras` | visible cameras + live status; `source`/username only for admins |
| GET | `/api/cameras/:id` | |
| POST | `/api/cameras` | admin; 409 `camera_limit` at 16 |
| PUT | `/api/cameras/:id` | admin; `credentials`: omit = keep, `null` = clear |
| PATCH | `/api/cameras/:id` | admin; `{enabled}` |
| DELETE | `/api/cameras/:id?confirm=<name>&deleteFootage=true|false` | admin |
| POST | `/api/cameras/test` | admin; `{kind, source, credentials?, cameraId?}` → codec, resolution, warnings, classified error, snapshot |
| POST | `/api/cameras/:id/restart` | operator+ |
| GET | `/api/cameras/:id/logs` | admin; redacted ffmpeg log |
| POST | `/api/cameras/reorder` | admin |
| GET | `/api/discovery/onvif` | admin; WS-Discovery (3.5 s) |
| POST | `/api/onvif/probe` | admin; `{host,port}|{xaddr}, credentials?` → device info, profiles with stream URIs |
| GET | `/api/devices/uvc` | admin; local USB cameras |
| POST | `/api/cameras/:id/pairing` | admin; Android pairing code + QR payload (requires LAN HTTPS) |
| GET | `/api/cameras/:id/devices` / DELETE `/api/devices/:id` | admin; list / revoke phones |

## Video

| Method | Path | Notes |
|---|---|---|
| POST | `/api/cameras/:id/stream-token` | `{scope: live|rec}` → `{token, expiresAt}` |
| GET | `/api/live/:id/index.m3u8?st=` | HLS playlist (segment URIs carry the token) |
| GET | `/api/live/:id/indexN.ts?st=` | HLS part |
| GET | `/api/recordings?cameraId&from&to` | segments + events (max 15 days) |
| GET | `/api/recordings/summary?cameraId` | oldest/newest/count/bytes |
| GET | `/api/recordings/:id/media?st=` | MP4, HTTP Range supported |
| DELETE | `/api/recordings?cameraId&from&to&confirm=DELETE` | admin; whole segments inside range |
| POST/GET | `/api/exports` | operator+; `{cameraId, startMs, endMs, overlay}` (≤ 24 h) |
| GET/DELETE | `/api/exports/:id` | own exports (admins: all) |
| POST | `/api/exports/:id/token`, GET `/api/exports/:id/download?st=` | download |
| GET | `/api/events/stream` | Server-Sent Events: `hello`, `status`, `motion`, `alerts` |

## Administration

`GET/POST/PUT/DELETE /api/users`, `POST /api/users/:id/password`; `GET /api/settings`, `PUT /api/settings/{general|network|recording|relay}`; `PUT /api/relay/secret`, `GET /api/relay/status`; `GET /api/storage`, `PUT /api/storage/settings`, `POST /api/storage/{check-folder|cleanup|reindex}`; `GET /api/alerts[?all=true]`, `POST /api/alerts/:id/ack`; `GET /api/audit`; `GET /api/diagnostics`; `GET /api/health`.

## Android ingest protocol

1. `POST /api/pair` `{code, deviceName, model}` (HTTPS, certificate pinned by the app) → `{token, deviceId, cameraId, cameraName, stream:{width,height,fps,bitrateKbps,lens}}`.
2. `GET /api/device/whoami` with `Authorization: Bearer <token>` (optional check).
3. WebSocket `wss://nvr:7443/api/ingest` with `Authorization: Bearer <token>`:
   - phone → `{"type":"hello","width","height","fps","bitrateKbps","lens","app","battery"}`
   - NVR → `{"type":"ready","cameraName"}`, `{"type":"requestKeyframe"}`, every 5 s `{"type":"state","recording","state","recordingBlockedReason",...}`, `{"type":"pong","t"}`
   - phone → binary `[flags u8][pts i64 BE µs][H.264 Annex-B access unit]`; flags bit0 keyframe, bit1 SPS/PPS; `{"type":"ping","t"}`
   - Close codes: 4401 revoked, 4409 replaced by newer connection; HTTP 401 unknown token, 409 camera disabled.

## Relay tunnel protocol

NVR → `wss://relay/tunnel` with `Authorization: Bearer <secret>` and `X-FT-NVR-Id`. Multiplexed HTTP: text `{"t":"req",id,method,path,headers,ip}`, binary `[u32 id][body chunk]`, `{"t":"end",id}`, `{"t":"res",id,status,headers}`, `{"t":"abort",id}`, `{"t":"ping"}`. See `packages/nvr-service/src/relay/protocol.ts`.
