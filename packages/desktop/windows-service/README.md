# Running the recorder as a Windows service (optional)

By default the desktop app starts the recording service when the user signs in
(tray mode, no administrator rights). To record **before anyone signs in** or
**after the user signs out**, install the service with WinSW
(https://github.com/winsw/winsw, MIT licensed). Installing a service requires
an administrator once; normal operation does not.

1. Download `WinSW-x64.exe` (v2.12+) and save it next to this file as
   `FleetTrackerService.exe`.
2. Edit `FleetTrackerService.xml`: check the install path and choose the
   account. **Run it as the same Windows user who uses the desktop app**
   (`<serviceaccount>`), because camera credentials are protected with that
   user's DPAPI key and the data folder lives in that user's profile.
3. In an elevated PowerShell in this folder:
   `.\FleetTrackerService.exe install` then `.\FleetTrackerService.exe start`
4. Start the desktop app normally. It detects the running service on
   127.0.0.1:7480 and attaches to it instead of starting its own copy; quitting
   the desktop app then leaves recording running.

Uninstall: `.\FleetTrackerService.exe stop` and `.\FleetTrackerService.exe uninstall`.
