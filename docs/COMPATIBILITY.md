# Camera, DVR/NVR compatibility and diagnostics

Fleet Tracker supports **protocols**, not specific models. A device works if it provides one of the following.

| Source | Requirement | Notes |
|---|---|---|
| IP camera (RTSP) | RTSP over TCP or UDP; H.264 (best) or H.265 | Credentials are entered separately, never in the URL. |
| IP camera (ONVIF) | ONVIF Profile S (Device + Media ver10 services), WS-Security digest auth | Discovery via WS-Discovery multicast on the local segment; otherwise enter IP + port. Stream URI refreshed on each connect. |
| DVR/NVR channel | Per-channel RTSP URL, or ONVIF profiles per channel | A DVR on the network does not by itself expose its channels; you need its RTSP path format or ONVIF enabled, plus a user with streaming rights. Add each channel as a camera. |
| USB/UVC webcam (Windows PC) | DirectShow device | Encoded to H.264 on the PC (hardware encoder if available). One app at a time can use a webcam. |
| Android phone | Fleet Tracker Camera app (Android 8+) | See ANDROID.md. |
| HTTP/MJPEG URLs | Accepted as a source URL and transcoded | Higher CPU; prefer RTSP. |

Not supported: proprietary cloud-only cameras without RTSP/ONVIF (many consumer Wi-Fi cameras), P2P/UID-only DVR access, analog cameras without a DVR, audio.

## Codecs

- **H.264**: recorded and played without transcoding — recommended. Configure cameras for H.264 main/high profile, constant or capped bitrate, keyframe (GOP/I-frame) interval 1–2 s (affects live latency and export cut precision).
- **H.265/HEVC**: recorded fine, but many browsers cannot play it. Use the camera's H.264 sub-stream, or enable *Transcode to H.264* (CPU/GPU cost). The camera test warns about this.
- Smart codecs (H.264+/H.265+, "Smart Codec") can produce very long GOPs; disable them if playback seeking or live start is slow.

## Common RTSP URL patterns

Consult the device manual — firmware differs. Commonly documented formats:

| Vendor (examples) | Main stream | Sub-stream |
|---|---|---|
| Hikvision cameras/NVRs | `rtsp://IP:554/Streaming/Channels/101` (channel 1) | `/Streaming/Channels/102` |
| Dahua / Amcrest | `rtsp://IP:554/cam/realmonitor?channel=1&subtype=0` | `subtype=1` |
| Reolink | `rtsp://IP:554/h264Preview_01_main` | `h264Preview_01_sub` |
| Uniview | `rtsp://IP:554/media/video1` | `video2` |
| Axis | `rtsp://IP/axis-media/media.amp` | `?resolution=640x360` |

On DVR/NVRs the channel number is part of the path (e.g. Hikvision channel 3 → `301`/`302`).

## Diagnosing problems

*Test connection* (when adding/editing) connects for up to 25 s, reports codec/resolution/fps, shows a snapshot, warns about browser compatibility, and classifies failures:

| Message | Typical cause / fix |
|---|---|
| Camera rejected the username or password | Wrong credentials, or the account lacks streaming/ONVIF rights (many devices need a separate ONVIF user). |
| Stream path is wrong | 404/DESCRIBE failure: wrong RTSP path or channel; try the ONVIF profile list. |
| Nothing is listening on that address/port | RTSP disabled, wrong port (554), or wrong IP. |
| Device did not respond | Powered off, different subnet/VLAN, firewall, Wi-Fi camera asleep. |
| Hostname could not be resolved | Use the IP address. |
| Codec not supported / could not be detected | Set the camera to H.264, or enable transcoding. |
| USB camera not available / in use | Reconnect, close other apps (Teams, Camera app), check Windows camera privacy settings. |
| ONVIF device clock is far off | Fix NTP on the camera; WS-Security may fail with large skew (the client compensates automatically). |

Cameras → **Log** shows the redacted ffmpeg log for a camera; Diagnostics shows reconnect counts and last errors. Use TCP transport if you see smearing/grey frames (UDP packet loss).

## Validating on real hardware

The automated tests use ffmpeg-generated test streams; real devices must be validated manually:

1. Add an RTSP camera by URL; verify *Test connection* shows the snapshot; save; tile goes **Live** and **REC** within ~10 s.
2. Discover an ONVIF camera; *Get media profiles* with credentials; pick the sub-stream; save.
3. Add a DVR channel by RTSP URL and by ONVIF profile.
4. Unplug the camera's network cable for 2 min: tile shows **Offline** with retry countdown, an alert after 2 min; reconnects automatically when restored; other tiles unaffected.
5. Add a USB webcam on Windows; check Diagnostics lists an H.264 encoder (h264_mf/nvenc/qsv/amf).
6. After 15 min, open Recordings: segments on the timeline, playback, camera switching at the same time, export with overlay.
