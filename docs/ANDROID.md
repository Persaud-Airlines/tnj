# Android camera app

Package `com.detechtive.fleettracker.camera` — app name **DE-TECH-TIVE Fleet Tracker Camera**. Source in [`android/`](../android).

## Requirements

- Android 8.0 (API 26) or newer; tested build target API 35 (Android 15).
- A camera with a hardware H.264 encoder (virtually all phones).
- Network path to the NVR's LAN HTTPS listener: same Wi-Fi, or a VPN (see [REMOTE-ACCESS.md](REMOTE-ACCESS.md)). The phone always connects **out** to the NVR, so it works behind NAT; it does not accept inbound connections.

## Build and install

```bash
cd android && ./gradlew assembleDebug
```

Output: `android/app/build/outputs/apk/debug/app-debug.apk` — install with `adb install` or by copying it to the phone (allow "install unknown apps"). CI publishes the debug APK as an artifact.

Release builds: `./gradlew assembleRelease` produces an unsigned, R8-minified APK; sign it with your own keystore (`apksigner sign --ks your.jks app-release-unsigned.apk`). Never commit keystores.

## Pairing

1. NVR: enable *LAN access* (Settings → Network), then *Cameras → Add camera → Android phone*, choose resolution/fps/bitrate, save. A QR code appears.
2. Phone: open the app, tap **Scan pairing QR code**. The QR contains the NVR's addresses, a one-time code (10 min) and the TLS certificate fingerprint. Manual entry is available (address, code, fingerprint).
3. The app verifies the certificate fingerprint, exchanges the code for a per-device token (stored encrypted with the Android Keystore), and is ready. Re-pairing replaces the previous phone for that camera; *Revoke* in the NVR disconnects the phone immediately.

## Streaming

- **Start camera** asks for camera permission (and notification permission on Android 13+), then starts a foreground service of type `camera` with a persistent notification that has a **Stop camera** action.
- While active, the app shows a red **CAMERA ACTIVE** banner and the live preview; Android shows its own camera privacy indicator.
- Settings: rear/front lens, 480p/720p/1080p, 10–30 fps, quality (bitrate), flashlight (if the lens has a flash). Changing settings while streaming restarts the stream (new recording segment).
- Status: NVR address, resolution/fps/bitrate, network quality (from round-trip time and send backlog), whether the NVR is recording.
- Mount the phone in **landscape**: frames are sent in sensor orientation (no rotation in this version).

### Transport and trade-offs

| Choice | Reason / trade-off |
|---|---|
| Camera2 → MediaCodec input surface | Zero-copy hardware H.264, low battery use. |
| WebSocket over TLS (wss) with framed Annex-B access units | Outbound, NAT-friendly, uses the same pinned TLS as pairing, simple to authenticate. TCP means head-of-line blocking on bad links; mitigated below. |
| Backpressure | If the send queue exceeds 2 MB, non-key frames are dropped until the next keyframe; the bitrate adapts down (−25 %) when the backlog grows and back up slowly. Latency stays bounded instead of growing. |
| Timestamps | The NVR timestamps frames on arrival (wall clock) — simplest and robust to phone clock skew; network jitter can make playback slightly uneven. |
| Not RTSP/RTMP push | Would need extra servers/ports and separate credentials; WebRTC would need STUN/TURN infrastructure. |

### Reconnect behavior

Network loss or NVR restarts trigger reconnects with exponential backoff (1 s → 30 s, jittered); a new default network (Wi-Fi ↔ mobile data) reconnects immediately. The camera stays on while reconnecting (the notification says so). If the NVR reports the token revoked, the app stops and asks to pair again. The phone tries each NVR address from the QR code in turn.

## Background operation and limits

- The foreground service, a partial wake lock and a Wi-Fi lock keep streaming with the screen off and with other apps in front. Keep the phone on a charger.
- Android only lets a camera foreground service start while the app is visible. If Android kills and later re-creates the service in the background, camera access is refused on Android 11+/14+; the app then posts **"Camera streaming stopped — tap to resume"** instead of silently failing.
- After a reboot the app does not start the camera by itself (not permitted for camera services on recent Android versions); it posts a "tap to resume" notification if it was streaming before.
- Streaming **cannot** continue after: force-stop, power-off/reboot, camera permission revoked, the user stopping the service, or a manufacturer battery manager killing the app. The **Background & battery** screen links to the battery-optimization settings and lists vendor-specific steps (Samsung, Xiaomi, Huawei/Honor, OnePlus/OPPO/realme) and dontkillmyapp.com.

## Permissions

| Permission | Why |
|---|---|
| CAMERA | capture video |
| INTERNET, ACCESS_NETWORK_STATE | stream to the NVR, react to network changes |
| ACCESS_WIFI_STATE, WAKE_LOCK | keep Wi-Fi and CPU awake while streaming with the screen off |
| FOREGROUND_SERVICE, FOREGROUND_SERVICE_CAMERA | ongoing, user-visible camera service |
| POST_NOTIFICATIONS | the persistent "camera active" notification and resume prompts |
| RECEIVE_BOOT_COMPLETED | only to show the "tap to resume" notification after reboot |

No location, microphone, contacts or storage permissions. Audio is not captured.

## Verification performed

- `./gradlew assembleDebug testDebugUnitTest lintDebug` (unit tests: wire format, backoff, link quality, QR/manual pairing parsing, SHA-256 pin helper).
- `scripts/android-e2e.sh`: runs the app's real pairing (`NvrApi`), certificate pinning (`PinnedTrustManager`, including rejection of a wrong fingerprint) and streaming client (`StreamClient`) on the JVM against a live NVR over HTTPS, then checks that the NVR recorded the stream.
- Camera2/MediaCodec/foreground-service behavior requires a physical device — see the manual test matrix below.

## Manual device test matrix

Run on at least one Pixel (stock Android 14/15) and one Samsung or Xiaomi device:

| Case | Expected |
|---|---|
| Pair via QR; pair via manual entry; wrong fingerprint | Pairs; pairs; refuses with certificate error |
| Start → screen off for 30 min | NVR tile stays live; recording continuous |
| App to background / open other camera app | Stream continues / camera taken → app reports error and resume prompt |
| Toggle Wi-Fi off → mobile data (VPN) → Wi-Fi | "Reconnecting…", then streaming resumes within ~30 s |
| Stop NVR service for 2 min, start it | Phone reconnects automatically |
| Revoke the phone in the NVR | App stops, asks to pair again |
| Notification "Stop camera" | Stream stops, banner/notification disappear |
| Swipe app from recents | Stream continues (foreground service) |
| Force-stop in Settings | Stream ends (expected); no auto-restart |
| Reboot while streaming | "Tap to resume" notification; tapping resumes after Start |
| Revoke camera permission while streaming | Stream stops with an error message |
| Flashlight, lens switch, 1080p/30 fps | Work where the hardware supports them |
