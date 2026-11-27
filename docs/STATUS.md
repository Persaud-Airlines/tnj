# Project status

State as of version 0.1.0. "Verified" means exercised by automated tests or a scripted browser run in the development environment (Linux container, no camera hardware, no Android device, no Windows machine). Screenshots in `docs/screenshots/` were taken from the development harness (synthetic test pattern in place of cameras).

## Complete

**NVR service** (`packages/nvr-service`)
- Camera management: add/edit/enable/disable/delete (typed-name confirmation, optional footage deletion), 16-camera limit with clear message, names/descriptions/labels, per-camera reconnect settings. *Verified (e2e).*
- Sources: RTSP (TCP/UDP), ONVIF (WS-Discovery, device info, media profiles, stream URIs, WS-Security digest with clock-offset compensation, NAT host fix-up), DVR/NVR channels via RTSP or ONVIF, USB/UVC via DirectShow (v4l2/avfoundation for development), Android ingest. *ONVIF parsing and discovery parsing unit-tested; live RTSP/ONVIF/UVC devices not available — see "Requires hardware validation".*
- Connection test with codec/resolution detection, snapshot, browser-compatibility warnings and classified errors. *Verified in browser (error classification path).*
- Per-camera isolated ffmpeg workers, stall watchdog, exponential backoff, offline alerts after 2 min. *Verified (dead camera fails while others stay online).*
- Recording: clock-aligned MPEG-TS segments → indexed fast-start MP4, UTC-named per-camera folders, SQLite index, startup crash recovery, damaged-segment quarantine. *Verified (finalization, truncated-file recovery).*
- Retention 1–14 days, low-space warning + policy (delete-oldest or stop-recording), storage-missing protection, motion-only pruning, audit of every automatic deletion. *Retention verified; low-space logic covered by code review, not by filling a disk.*
- Schedules (local wall time, cross-midnight, DST-aware) and keyframe-only motion detection with timeline events. *Schedule logic and detector unit-tested.*
- Live view: HLS with program-date-time, short-lived camera-scoped tokens (also on segment URIs). *Verified (e2e + browser).*
- Playback (Range requests), export with optional burned-in name/local time (DST-split, gap-aware, frame-accurate trim), export progress/cancel/download. *Verified (e2e + browser; overlay rendering inspected across a DST change).*
- Users/roles (admin/operator/viewer, per-camera grants), sessions, CSRF, Host allowlist, login rate limiting/lockout, remote-admin restriction, audit log, alerts, diagnostics. *Verified (e2e).*
- Secrets: AES-256-GCM with master key under DPAPI (Windows) / libsecret / 0600 file; TLS cert generation; log redaction. *Verified except DPAPI (Windows-only code path, not executable here).*
- Clock-jump detection (monotonic vs. wall clock) and overlap detection.

**Web UI** (`packages/web`) — Live grid (1/4/9/16, paging, filter), single view, configurable timestamp position/12-24 h/timezone, offline/connecting/disabled/error tiles, REC/motion badges; Recordings (day timeline with zoom, DST-length days, playback, camera switch at same time, export, delete day); Cameras (wizard with discovery, profiles, USB list, test, schedule editor, Android pairing QR, devices/revoke, logs); Storage; Users & Access; Settings (preferences, password, sessions, network/LAN, relay, defaults); Diagnostics (overview, alerts history, audit). Responsive mobile layout. Desktop notifications for new alerts. *Verified by scripted Chromium run (no console errors) + unit tests of time conversion.*

**Relay** (`packages/relay`) — outbound NVR tunnel, host-based routing, offline page, streaming responses, concurrency limit, secret hash only. *Verified (relay.test.ts through the real NVR).*

**Android app** (`android/`) — QR/manual pairing, certificate pinning, Keystore-encrypted token, Camera2 + MediaCodec H.264, WSS streaming with backpressure and adaptive bitrate, reconnect with network callbacks and address rotation, foreground service (type camera) with Stop action, wake/Wi-Fi locks, CAMERA ACTIVE banner + preview, lens/resolution/fps/quality/torch, resume notifications after process death/reboot, battery-optimization guidance. *Builds (debug + minified release), lint passes, unit tests pass; pairing/pinning/streaming code verified against a live NVR on the JVM (`scripts/android-e2e.sh`).*

**Windows desktop** (`packages/desktop`) — Electron shell supervising the service (auto-restart, attach to an existing Windows service, graceful finalize on quit), tray with start-with-Windows, close-to-tray, locked-down BrowserWindow (sandbox, no node integration, navigation restricted), first-run setup-code hand-off, WinSW service-mode config, runtime fetch script (Node.js checksum-verified, LGPL FFmpeg). *`electron-builder --win --dir` succeeds on Linux (unpacked Windows app with bundled node.exe/ffmpeg.exe).*

## Partial

- **Windows installer (NSIS):** configured; building it on Linux fails because NSIS needs to execute a Windows stub under Wine, which does not work headless here. Build it on Windows or via the `windows-installer` CI job. Not code-signed.
- **Desktop app runtime on Windows:** not executed on Windows in this environment (DPAPI, DirectShow enumeration, Media Foundation encoder, tray). Code paths follow documented APIs; validate with the checklist below.
- **Motion detection:** basic frame differencing, no masks/zones or object classification.
- **Phone orientation:** video is sent in sensor (landscape) orientation; no rotation option.
- **Relay:** reference implementation (single process, in-memory). Phone ingest through the relay is not supported (use LAN/VPN).
- **ffmpeg pinning for release builds:** `FT_FFMPEG_SHA256` should be set when fetching the Windows FFmpeg build; the script warns if not.

## Blocked by unavailable hardware/infrastructure (needs validation)

| Item | Why blocked here | How to validate |
|---|---|---|
| Real RTSP/ONVIF cameras and DVR/NVR channels | No devices or RTSP server in the environment (download of a test RTSP server was not permitted) | docs/COMPATIBILITY.md → "Validating on real hardware" |
| USB webcams (DirectShow) | No Windows/webcam | Add a USB camera; Diagnostics lists a working H.264 encoder |
| Android Camera2/MediaCodec/foreground service on devices | No device/emulator | docs/ANDROID.md → manual device test matrix |
| Windows installer, DPAPI, tray, auto-start, WinSW service | No Windows machine | Run CI `windows-installer`, install, follow docs/SETUP-WINDOWS.md |
| Public relay with TLS | No public host/DNS | docs/REMOTE-ACCESS.md → relay setup + checklist |

## Verification commands and results (this environment)

| Command | Result |
|---|---|
| `npm run typecheck` | pass (service, web, desktop, relay) |
| `npm run lint` | pass |
| `npm run build` | pass |
| `npm test` | **53 passed**: service 49 (unit 21, overlay 1, relay 4, e2e 23 with real ffmpeg), web 4 |
| `cd android && ./gradlew assembleDebug testDebugUnitTest lintDebug` | pass; 7 unit tests; lint 0 errors (remaining warnings: dependency update notices, `ObsoleteSdkInt` on the adaptive-icon folder, inlined API constants guarded by SDK checks) |
| `cd android && ./gradlew assembleRelease` | pass (unsigned, R8-minified) |
| `bash scripts/android-e2e.sh` | pass: wrong fingerprint rejected, paired, 150 frames streamed, NVR recorded a 10 s H.264 640×360 segment |
| `npx electron-builder --win --x64 --dir` (packages/desktop) | pass (unpacked Windows app) |
| `npx electron-builder --win nsis` on Linux | fail (Wine cannot run the NSIS stub headless) — build on Windows/CI |
| Scripted Chromium walkthrough (setup → add cameras → live → single → recordings/export → storage → diagnostics → settings → mobile) | pass, no console errors |

## Next steps (suggested)

1. Run the hardware validation checklists; tune default reconnect/stall timeouts with real cameras.
2. Code-sign Windows and Android release builds.
3. Add camera sub-stream selection for live tiles (record main stream, view sub-stream) to reduce browser load on 16-tile grids.
4. Motion zones, 2FA for remote users, encrypted-at-rest footage option, and relay support for phone ingest.
