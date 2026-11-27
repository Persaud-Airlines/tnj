# DE-TECH-TIVE Fleet Tracker

A self-hosted video surveillance system:

| Component | What it does | Where |
|---|---|---|
| **NVR service** | Connects up to 16 cameras, records 1–14 days per camera in time-indexed segments, live view (HLS), playback, export, retention, users/roles, Android ingest, relay client | [`packages/nvr-service`](packages/nvr-service) |
| **Windows NVR app** | Desktop app (Electron) that runs and supervises the NVR service, tray icon, start-with-Windows, safe shutdown; installer via electron-builder | [`packages/desktop`](packages/desktop) |
| **Web viewer / UI** | The same React UI serves the desktop app, LAN browsers and remote viewers (role-limited): Live, Recordings, Cameras, Storage, Users & Access, Settings, Diagnostics | [`packages/web`](packages/web) |
| **Android camera app** | Turns a phone into a camera: QR pairing with certificate pinning, Camera2 + hardware H.264, foreground-service streaming over WSS | [`android`](android) |
| **Relay (optional)** | Reference remote-access relay: the NVR connects *out* to it, so viewers can reach the NVR over HTTPS without router port forwarding | [`packages/relay`](packages/relay) |

Supported sources: RTSP IP cameras, ONVIF Profile S cameras (WS-Discovery + media profiles), DVR/NVR channels that expose RTSP or ONVIF, USB/UVC webcams on the Windows PC, and Android phones running the companion app. See [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) — compatibility is protocol-based, not universal.

## Quick start

**Windows (end user):** install `DE-TECH-TIVE Fleet Tracker Setup x.y.z.exe` (built by CI or `npm run dist:win -w packages/desktop` on Windows), start it, and follow the first-run setup (administrator account, storage folder, timezone). Details: [docs/SETUP-WINDOWS.md](docs/SETUP-WINDOWS.md).

**Developers (any OS with Node.js ≥ 22.13 and ffmpeg on PATH):**

```bash
npm install
```

```bash
npm run build
```

```bash
npm start
```

Then open `http://127.0.0.1:7480/` and enter the setup code printed in the terminal. More in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

**Android:** build `android/` with Android Studio or `./gradlew assembleDebug` (JDK 17, Android SDK 35) and pair from *Cameras → Add camera → Android phone*. See [docs/ANDROID.md](docs/ANDROID.md).

## Documentation

- [Architecture](docs/ARCHITECTURE.md) — components, process model, data flow, technology choices
- [Windows setup, backup & restore, firewall](docs/SETUP-WINDOWS.md)
- [Storage, retention and recovery](docs/STORAGE.md)
- [Security model](docs/SECURITY.md)
- [Remote access (VPN / relay)](docs/REMOTE-ACCESS.md)
- [Android camera app](docs/ANDROID.md)
- [Camera & DVR compatibility, diagnostics](docs/COMPATIBILITY.md)
- [API & protocols](docs/API.md)
- [Project status: complete / partial / blocked, verification](docs/STATUS.md)
- [Third-party licenses & codec notes](THIRD_PARTY_NOTICES.md)

## Design principles

- Nothing is exposed beyond the local computer by default; LAN HTTPS and remote access are opt-in.
- No default credentials. First-run setup requires a one-time code that only the local user can read.
- Footage is deleted only by retention, the configured low-space policy, motion-only pruning, or a confirmed user action — always audited.
- 14 days is a *target*: the Storage page shows whether the disk can actually hold it.
- Android streaming continues in the background within Android's rules; it cannot survive force-stop, reboot, permission revocation or aggressive vendor battery management, and the app says so.

## Screenshots

Taken from the development harness (ffmpeg test pattern stands in for cameras; see docs/DEVELOPMENT.md).

| Live grid with offline diagnostics | Cameras | Mobile web viewer |
|---|---|---|
| ![Live](docs/screenshots/live-grid.png) | ![Cameras](docs/screenshots/cameras.png) | ![Mobile](docs/screenshots/mobile-live.png) |
