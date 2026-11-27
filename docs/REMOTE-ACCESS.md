# Remote access

Fleet Tracker never exposes the NVR or cameras to the internet by itself. Choose one of these models.

## 1. Local only (default)

The UI is available only on the NVR computer (`http://127.0.0.1:7480`).

## 2. LAN (HTTPS)

Settings → Network → *LAN access*. Browsers and phones on the same network use `https://<nvr-ip>:7443`. Required for Android phone cameras.

## 3. VPN — recommended for remote viewing

Put the NVR and the viewing device on the same private network with WireGuard, Tailscale, ZeroTier, or your router's VPN server. Viewers open `https://<nvr-vpn-ip>:7443` exactly as on the LAN. Add the VPN host name (e.g. MagicDNS name) under Settings → Network → *Extra host names*. Advantages: end-to-end encryption to the NVR, no public endpoint, phones can also stream remotely over the VPN. This is the only mode in which **phone cameras outside the LAN** are supported.

## 4. Relay (reference implementation included)

For viewers who cannot use a VPN. The NVR keeps an outbound, authenticated WebSocket to a relay server; viewers browse to the relay's HTTPS name and sign in with their normal Fleet Tracker account.

```
viewer ──HTTPS──▶ Caddy (TLS, public name) ──▶ relay ◀──WSS (outbound)── NVR
```

Setup:

1. On a small VPS you control: build `packages/relay` (`npm run build -w packages/relay`), run `node packages/relay/dist/index.js gen-secret`, create `relay.config.json` from `relay.config.example.json` (NVR id, secret hash, public host name), and run it behind Caddy using `Caddyfile.example` (automatic Let's Encrypt certificate).
2. In Fleet Tracker → Settings → Remote relay: URL `wss://relay.example.com/tunnel`, the NVR ID, the secret; enable. Add the public host name under *Extra host names*.
3. Viewers open `https://cameras.example.com`.

Properties and limits:

- Authentication, authorization, stream tokens and the remote-admin restriction are all enforced by the NVR; the relay stores no accounts or camera credentials, only the SHA-256 of the NVR's tunnel secret.
- TLS terminates at the relay, so the relay operator can see forwarded traffic. Run it on infrastructure you trust.
- Viewer traffic only: live HLS, playback, export download and the event stream are tunnelled. **Phone cameras cannot stream through the relay** in this version (use LAN or VPN).
- Bandwidth: every remote viewer's video passes through the NVR's upload link and the relay. Live view of many cameras remotely needs real upload capacity; use sub-streams.
- The included relay is a reference implementation: single process, in-memory, no clustering, basic per-NVR concurrency limit. For production add process supervision (systemd), monitoring, request rate limiting at the proxy, and keep the host patched.

## What not to do

Do not forward ports 7443/7480 (or camera RTSP/HTTP ports) from your router to the internet, and do not disable *Host* checks. Camera and DVR firmware is a common target; keep cameras on a separate VLAN without internet access where possible.

## Production infrastructure checklist (relay mode)

- Public DNS name and TLS certificate (Caddy/Let's Encrypt).
- VPS with stable bandwidth sized for remote viewing (e.g. 2 Mbit/s per concurrently viewed camera).
- `relay.config.json` with one entry per NVR; secrets generated with `gen-secret`, rotated if leaked.
- Firewall: only 443 open publicly; relay listens on 127.0.0.1.
- Logs and uptime monitoring (`/relay/health`).
