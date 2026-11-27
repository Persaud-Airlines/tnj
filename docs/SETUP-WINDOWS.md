# Windows NVR: installation and operation

## Requirements

- Windows 10 22H2 or Windows 11, 64-bit.
- CPU: stream-copy recording of 16 H.264 cameras needs little CPU; USB cameras, transcoding and motion detection need more (see Diagnostics → Video engine for the available hardware encoders).
- A dedicated data drive is strongly recommended. Rough sizing: a 1080p camera at 4 Mbit/s ≈ 43 GB/day; 16 such cameras × 14 days ≈ 9.6 TB. Use camera sub-streams (e.g. 1 Mbit/s) to reduce this. The Storage page shows real rates.
- No administrator rights are needed for normal use. (Only the optional Windows-service mode needs an admin once to install.)

## Install

1. Run `DE-TECH-TIVE Fleet Tracker Setup <version>.exe` (per-user install into `%LOCALAPPDATA%\Programs`). It bundles the Node.js runtime and an LGPL FFmpeg build.
2. Start **DE-TECH-TIVE Fleet Tracker**. On first start the app opens the setup page with the one-time setup code already filled in.
3. Create the administrator account (there are no default accounts), choose the timezone and the **storage folder**, and decide whether to enable **LAN access** (needed for phone cameras and viewing from other devices).

Building the installer yourself: on Windows run `npm ci`, `npm run fetch:windows-runtime -w packages/desktop`, `npm run dist:win -w packages/desktop` (output in `packages/desktop/release`). Code signing is not configured; unsigned installers trigger SmartScreen warnings — sign releases with your organization's certificate.

## Everyday operation

- Closing the window keeps recording; Fleet Tracker stays in the tray. **Quit** from the tray stops recording (you are asked to confirm).
- Tray → *Start with Windows* starts Fleet Tracker hidden at sign-in. To record even when nobody is signed in, use [service mode](../packages/desktop/windows-service/README.md).
- Recording indicators: the top bar shows *n/m recording*; each tile shows **REC** or *Not recording* with the reason (schedule, storage, low space, mode off).
- Alerts (storage low, camera offline > 2 min, footage removed early, damaged segment, clock jump) appear as banners and as Windows notifications.

## Network and firewall

| Listener | Default | Purpose |
|---|---|---|
| `127.0.0.1:7480` HTTP | on | desktop app and browsers on this PC only |
| `0.0.0.0:7443` HTTPS | **off** | phones, LAN browsers, VPN clients (Settings → Network) |
| outbound to relay | off | optional remote access |

When LAN access is first enabled Windows Defender Firewall may ask to allow `node.exe`; allow it on **Private** networks only. Equivalent manual rule (admin PowerShell):

```powershell
New-NetFirewallRule -DisplayName "DE-TECH-TIVE Fleet Tracker (LAN HTTPS)" -Direction Inbound -Protocol TCP -LocalPort 7443 -Profile Private -Action Allow
```

The NVR also needs outbound access to cameras (RTSP 554/TCP, ONVIF HTTP 80/8000/8080, plus RTP/UDP if UDP transport is selected) and UDP 3702 multicast for ONVIF discovery on the local segment. Do **not** forward ports from the internet to the NVR or the cameras; see [REMOTE-ACCESS.md](REMOTE-ACCESS.md).

The LAN certificate is self-signed; browsers warn once. Compare the SHA-256 fingerprint shown in Settings → Network before accepting, or place your own certificate as `tls\custom.crt` + `tls\custom.key` in the data folder and restart.

## Files and folders

| Path | Contents |
|---|---|
| `%LOCALAPPDATA%\DE-TECH-TIVE Fleet Tracker\fleet-tracker.db` | settings, users (scrypt hashes), cameras, index, audit log |
| `…\keys\masterkey.dpapi` | master key protected by Windows DPAPI (current user) |
| `…\tls\` | LAN certificate (private key encrypted with the master key) |
| `…\logs\service.log` | service log (rotated at 10 MB, secrets redacted) |
| `<storage folder>\cameras\cam-N\YYYY\MM\DD\*.mp4` | recordings (UTC-named) |
| `<storage folder>\exports\` | exported clips |

## Backup and restore

- **Configuration:** stop Fleet Tracker (tray → Quit) and copy the whole data folder. Restore by copying it back for the **same Windows user on the same PC**. DPAPI-protected secrets (camera passwords, TLS key, relay secret) cannot be decrypted by another user or computer — after restoring on a different machine, re-enter camera passwords (Cameras → Edit) and delete `tls\selfsigned.*` to regenerate the certificate (re-pair phones afterwards).
- **Footage:** copy the storage folder. After restoring footage to a new location, select it in Storage settings (it is recognized by its marker file) and click *Rebuild index from disk* if needed.
- Database files are in WAL mode; copy `fleet-tracker.db`, `-wal` and `-shm` together, or stop the service first.

## Upgrading and uninstalling

Install a newer version over the old one; the database migrates automatically at startup. Uninstalling keeps the data and storage folders (delete them manually to remove footage and accounts).

## Troubleshooting

- **Diagnostics** page: ffmpeg version and working encoders, per-camera state and last error, storage health, alerts history, audit log, *Copy report* (contains no passwords).
- **Cameras → Log** shows the redacted ffmpeg log for one camera.
- Service won't start: check `logs\service-console.log` and whether port 7480 is in use (`netstat -ano | findstr 7480`).
- Camera errors are classified (wrong password, wrong path, refused, unreachable, DNS, unsupported codec, USB device busy/missing) with a suggested fix; see [COMPATIBILITY.md](COMPATIBILITY.md).
