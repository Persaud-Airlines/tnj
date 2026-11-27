# Storage, retention and recovery

## Layout

```
<storage>/.detechtive-fleet-tracker-storage     marker (detects a missing/swapped drive)
<storage>/cameras/cam-<id>/incoming/<UTC>.ts     segment being written / awaiting processing
<storage>/cameras/cam-<id>/<YYYY>/<MM>/<DD>/<startUTC>_<endUTC>.mp4
<storage>/cameras/cam-<id>/damaged/              segments that could not be processed (kept)
<storage>/exports/                               exported clips
```

Each finalized segment has a row in `recordings` (camera, start/end UTC, size, codec, resolution, motion flag). Segment length is per camera (1–15 min, default 5). Segments start on clock boundaries (e.g. :00, :05, …).

## What deletes footage

Only these, each written to the audit log with counts and bytes:

1. **Retention** (per camera, 1–14 days): segments whose end is older than the retention window are removed every 5 minutes. Footage of deleted cameras ("keep footage") expires after 14 days.
2. **Low-space policy**, when free space ≤ *Minimum free*:
   - *Delete oldest footage early* (default): the globally oldest segments are removed until free space is back above the minimum + margin. A critical alert states how many segments/GB were removed.
   - *Stop recording*: recording pauses (live view continues) until space is freed; footage is kept.
   Before that, a warning alert is raised when free space ≤ *Warn below*, stating what will happen at the minimum.
3. **Record on motion**: settled segments with no motion within the padding window are removed.
4. **User action**: deleting a camera with "also delete footage", or *Recordings → Delete this day's footage* (typed confirmation).

14 days is a target: if the disk cannot hold 14 days at the cameras' bitrates, the oldest footage is removed earlier (or recording stops, per policy). The Storage page compares *needed for retention* with available space.

## Safety

- If the storage folder disappears (USB/network drive unplugged) or its marker is missing, recording pauses with a critical alert instead of silently writing to another disk.
- Startup recovery: any `.ts` left in `incoming/` (crash, power loss, forced kill) is finalized; truncated files are recovered up to the last complete packet.
- Export never modifies originals.

## Capacity estimate

`projected days = (free space + current footage − minimum free) / (sum of each camera's bytes per day over the last 24 h)`. It needs at least a few segments per camera to be meaningful.

## Moving the storage folder

Stop Fleet Tracker, move the whole folder (including the marker file), start Fleet Tracker and select the new path in Storage settings. Changing to an unrelated empty folder while footage is indexed is refused, to avoid orphaning the index.
