# Development

## Prerequisites

- Node.js ≥ 22.13 (built-in `node:sqlite`), npm 10.
- ffmpeg + ffprobe on PATH (tests need libx264 and the drawtext filter, e.g. Ubuntu's `ffmpeg` package and `fonts-dejavu-core`).
- Android: JDK 17, Android SDK platform 35 (`ANDROID_HOME`), Gradle wrapper included.

## Layout

```
packages/nvr-service   NVR service (TypeScript, Fastify, node:sqlite, ffmpeg supervision)
packages/web           React UI (Vite)
packages/desktop       Electron shell + Windows packaging scripts
packages/relay         Remote-access relay (reference)
android/               Android camera app (Kotlin, Compose, Camera2, MediaCodec, OkHttp)
scripts/               Android↔NVR integration test driver
docs/                  Documentation
```

## Commands

```bash
npm install
```

```bash
npm run typecheck && npm run lint && npm test && npm run build
```

- `npm run dev:service` — service with auto-reload on `127.0.0.1:7480` (data in your user data folder, or set `FT_DATA_DIR`).
- `npm run dev:web` — Vite dev server on `:5173`, proxying `/api` to the service.
- `npm start -w packages/desktop` — Electron app using the monorepo builds (Linux/macOS/Windows).
- `cd android && ./gradlew assembleDebug testDebugUnitTest lintDebug`
- `bash scripts/android-e2e.sh` — Android networking code ↔ live NVR over HTTPS.

Environment variables: `FT_DATA_DIR`, `FT_HTTP_PORT` (7480), `FT_HTTPS_PORT` (7443), `FT_HTTP_HOST` (127.0.0.1), `FT_FFMPEG`, `FT_FFPROBE`, `FT_WEB_ROOT`, `FT_LOG_LEVEL`, `FT_MASTER_KEY` (base64 32 bytes; for containers/CI only).

## Test harness (development only)

`packages/nvr-service/test/harness.ts` runs the real service but maps camera URLs on the reserved host `fixture.test` (`rtsp://fixture.test/copy`, `/raw`, `/dead`) to ffmpeg's synthetic test pattern, so the UI can be exercised without cameras. It is not a product feature and is not shipped.

```bash
cd packages/nvr-service && FT_DATA_DIR=/tmp/ft-dev npx tsx test/harness.ts
```

## Tests

- `packages/nvr-service/test/unit.test.ts` — crypto, tokens, redaction, timezones/DST, schedules, ffmpeg argument building, motion detector, parsers.
- `test/overlay.test.ts` — export overlay accepted by ffmpeg across a DST transition with hostile camera names.
- `test/e2e.test.ts` — real ffmpeg pipelines: setup/auth/CSRF/Host checks, live HLS with tokens, segment finalization, Range playback, overlay export, encode path, failure isolation, RBAC, remote-admin restriction, Android pairing + ingest, retention, crash recovery, 16-camera limit, log redaction.
- `test/relay.test.ts` — relay tunnel end-to-end.
- `packages/web/src/lib/time.test.ts` — wall-clock ↔ UTC conversion incl. DST gaps/overlaps.
- Android JVM tests + `NvrIntegrationTest` (via `scripts/android-e2e.sh`).
