# Security model

## Assets and threats

Protected: live and recorded video, camera credentials, user accounts, and the NVR machine itself. Main threats considered: other devices on the LAN, internet scanners (if someone exposes the NVR), malicious websites in the operator's browser (CSRF, DNS rebinding), stolen/leaked stream URLs, a lost phone, and secrets leaking via logs or crash reports.

## Exposure

- Default: only `127.0.0.1:7480`. LAN HTTPS (`:7443`) and the relay are opt-in. No UPnP, no port forwarding.
- Host-header allowlist: the loopback listener only answers to `127.0.0.1`/`localhost` (DNS-rebinding defense); the LAN listener answers to IPs, the machine name and configured extra host names.
- Administrative changes (cameras, users, storage, settings, pairing) are accepted only from the NVR computer unless *Allow remote administration* is enabled.

## Accounts and sessions

- No default credentials. First-run setup requires a random one-time code stored in the user's data folder (and shown by the desktop app); setup is impossible once completed.
- Passwords: scrypt (N=2^16, r=8, p=1, 16-byte salt), minimum 10 characters, rejects passwords containing the username or common patterns. Login is rate-limited per IP; accounts lock with exponential backoff after 5 failures. Failed logins are audited.
- Sessions: random 256-bit token in an `HttpOnly`, `SameSite=Strict` cookie (`Secure` over HTTPS); only its SHA-256 is stored. 12 h idle / 7 day absolute expiry. Password change signs out other sessions; role change/disable revokes all sessions.
- CSRF: SameSite=Strict + per-session token header (`X-FT-CSRF`) + Origin check on all state-changing requests.
- Roles: **admin** (everything, all cameras), **operator** (assigned cameras: live, playback, export, acknowledge alerts), **viewer** (assigned cameras: live and playback). Every camera-scoped endpoint checks the grant.

## Video access

- Live HLS, recording media and export downloads require a short-lived, camera-scoped HMAC token (`?st=`): 5 min for live (refreshed in the background), 60 min for recordings, 10 min for downloads. Tokens are bound to the session (logout/revocation invalidates them) and the signing key changes on every service start. The token is added to playlist segment URIs so even native HLS players never receive an unauthenticated URL.
- RTSP URLs, camera usernames and passwords are never sent to non-admin users; passwords are never sent to anyone. The browser only ever talks to the NVR.
- `Referrer-Policy: no-referrer`, strict CSP (`script-src 'self'`), `X-Frame-Options: DENY`, `nosniff`, HSTS on HTTPS.

## Secrets at rest

- A random 256-bit master key encrypts camera credentials, the TLS private key and the relay secret with AES-256-GCM (with per-record associated data).
- The master key is protected by **Windows DPAPI** (current user). On Linux it uses libsecret when available; otherwise a `0600` file — Diagnostics reports which protection is active.
- Android: the device token is encrypted with an Android Keystore AES-GCM key; app backups/device transfer are disabled.

## Transport

- LAN listener: TLS 1.2+ with a self-signed certificate (825 days) or your own certificate.
- Phones pin the NVR certificate's SHA-256 fingerprint received via QR code (or typed manually), so they connect only to that NVR even on hostile networks. Cleartext traffic is disabled in the app.
- Phone ingest uses a per-device bearer token (only its hash is stored on the NVR); revoke under *Cameras → Pair phone → Revoke*. Pairing codes are one-time, expire after 10 minutes and are rate-limited.

## Logging and privacy

- All log lines, diagnostics and audit entries pass through redaction (URL user-info, `password=`, bearer tokens, cookies). The per-camera log shown in the UI is redacted. Stream tokens are masked in request logs.
- Audit log: logins, setup, camera/user/settings changes, pairing, exports, downloads, manual deletions, automatic retention/low-space deletions, clock jumps.
- Privacy: audio is never recorded. The Android app shows a red "CAMERA ACTIVE" banner and a persistent notification while streaming (Android also shows its own camera indicator). Check local laws on video surveillance and signage before deployment.

## Known limitations

- ffmpeg receives the RTSP URL including credentials on its command line; other processes running as the **same Windows user** (or administrators) can read process command lines. Run the NVR under a dedicated account if that matters.
- The relay terminates TLS and can see traffic it forwards (it never sees camera credentials or password hashes). Prefer a VPN if you do not control the relay host.
- Self-signed certificates produce browser warnings; users must verify the fingerprint once or you should install a trusted certificate.
- No built-in 2FA yet; protect remote access with a VPN or a relay behind an identity-aware proxy if required.
- Footage files are not encrypted at rest; use BitLocker on the storage drive.
