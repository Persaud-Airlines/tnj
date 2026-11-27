# Third-party components and licensing notes

DE-TECH-TIVE Fleet Tracker bundles or depends on the following. Review these
before distributing builds.

| Component | Used by | License | Notes |
|---|---|---|---|
| FFmpeg (Windows build from BtbN/FFmpeg-Builds, **LGPL variant**) | NVR service: capture, recording, remux, export | LGPL-2.1+ | Shipped as separate executables (`ffmpeg.exe`, `ffprobe.exe`) invoked as processes; not linked. The LGPL build omits GPL encoders such as libx264, so H.264 encoding for USB cameras/transcoding uses Windows Media Foundation (`h264_mf`) or a GPU encoder (NVENC/QSV/AMF). Using a GPL build (with libx264) makes the distributed FFmpeg binary GPL; include its source offer/license. Ship FFmpeg's `LICENSE.txt` (copied to `resources/ffmpeg`). |
| H.264 / H.265 codecs | Cameras, phones, browser playback | Patent-encumbered | Fleet Tracker mostly stream-copies the camera's own H.264. Encoding (USB cameras, transcoding, overlay export) uses OS/GPU encoders where possible. Commercial distributors should evaluate H.264/HEVC patent-pool obligations (e.g. Via LA) for their market. |
| Node.js runtime | Runs the NVR service | MIT (+ bundled deps) | `node.exe` shipped in `resources/node`. |
| Electron / Chromium | Windows desktop shell | MIT / BSD-style | Chromium in Electron includes proprietary codecs for H.264 playback. |
| Fastify, @fastify/*, pino, ws, zod, fast-xml-parser, selfsigned (node-forge) | NVR service | MIT / BSD-3 | |
| React, React Router, hls.js, qrcode | Web UI | MIT / Apache-2.0 | |
| AndroidX, Kotlin stdlib, OkHttp, ZXing (journeyapps embedded) | Android app | Apache-2.0 | |
| WinSW (optional, not bundled) | Windows service wrapper | MIT | Download separately if using service mode. |
