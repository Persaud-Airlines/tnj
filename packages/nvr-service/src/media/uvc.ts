import fs from 'node:fs';
import { run } from './ffmpeg.js';

export interface UvcDevice { id: string; name: string; api: 'dshow' | 'v4l2' | 'avfoundation' }

/** Enumerate locally attached USB/UVC cameras via ffmpeg (DirectShow on Windows). */
export async function listUvcDevices(ffmpegPath: string): Promise<{ devices: UvcDevice[]; error?: string }> {
  if (process.platform === 'win32') {
    const r = await run(ffmpegPath, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], { timeoutMs: 15000 });
    return { devices: parseDshowList(r.stderr) };
  }
  if (process.platform === 'linux') {
    try {
      const devs = fs.readdirSync('/dev').filter((n) => /^video\d+$/.test(n)).sort();
      const devices = devs.map((n) => {
        let name = n;
        try { name = fs.readFileSync(`/sys/class/video4linux/${n}/name`, 'utf8').trim(); } catch { /* ignore */ }
        return { id: `/dev/${n}`, name: `${name} (/dev/${n})`, api: 'v4l2' as const };
      });
      return { devices };
    } catch (e) {
      return { devices: [], error: (e as Error).message };
    }
  }
  if (process.platform === 'darwin') {
    const r = await run(ffmpegPath, ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''], { timeoutMs: 15000 });
    const devices: UvcDevice[] = [];
    let inVideo = false;
    for (const line of r.stderr.split('\n')) {
      if (/AVFoundation video devices/.test(line)) inVideo = true;
      else if (/AVFoundation audio devices/.test(line)) inVideo = false;
      const m = /\[(\d+)\] (.+)$/.exec(line);
      if (inVideo && m) devices.push({ id: m[1]!, name: m[2]!.trim(), api: 'avfoundation' });
    }
    return { devices };
  }
  return { devices: [], error: 'USB camera enumeration is not supported on this platform.' };
}

/**
 * Parse `ffmpeg -list_devices true -f dshow`. Identical webcams share the same
 * friendly name, so opening "video=<name>" always grabs the first one (the
 * second then reports "in use"). Each device also has a unique
 * "Alternative name" (@device_pnp_...) tied to its USB port; we use that as
 * the device id and number duplicate names so the user can tell them apart.
 */
export function parseDshowList(stderr: string): UvcDevice[] {
  const out: UvcDevice[] = [];
  let section: 'video' | 'audio' | null = null;
  let last: UvcDevice | null = null;
  for (const line of stderr.split(/\r?\n/)) {
    if (/DirectShow video devices/.test(line)) { section = 'video'; continue; }
    if (/DirectShow audio devices/.test(line)) { section = 'audio'; continue; }
    const alt = /Alternative name "([^"]+)"/.exec(line);
    if (alt) {
      if (last) last.id = alt[1]!;
      last = null;
      continue;
    }
    // ffmpeg >= 5: `"Integrated Camera" (video)`; older: section headers
    const m = /\]\s+"([^"]+)"(?:\s+\((video|audio|none)\))?/.exec(line);
    if (!m) continue;
    const kind = m[2] ?? section;
    if (kind === 'video') {
      last = { id: m[1]!, name: m[1]!, api: 'dshow' };
      out.push(last);
    } else {
      last = null;
    }
  }
  const counts = new Map<string, number>();
  for (const d of out) counts.set(d.name, (counts.get(d.name) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const d of out) {
    if ((counts.get(d.name) ?? 0) < 2) continue;
    const n = (seen.get(d.name) ?? 0) + 1;
    seen.set(d.name, n);
    d.name = `${d.name} #${n}`;
  }
  return out;
}

export function uvcInputArgs(device: string, opts: { width?: number; height?: number; fps?: number; inputFormat?: string }): string[] {
  const size = opts.width && opts.height ? ['-video_size', `${opts.width}x${opts.height}`] : [];
  const rate = opts.fps ? ['-framerate', String(opts.fps)] : [];
  if (process.platform === 'win32') {
    const fmt = opts.inputFormat ? (opts.inputFormat === 'mjpeg' ? ['-vcodec', 'mjpeg'] : ['-pixel_format', opts.inputFormat]) : [];
    return ['-f', 'dshow', '-rtbufsize', '64M', ...size, ...rate, ...fmt, '-i', `video=${device}`];
  }
  if (process.platform === 'darwin') return ['-f', 'avfoundation', ...size, ...rate, '-i', `${device}:none`];
  const fmt = opts.inputFormat ? ['-input_format', opts.inputFormat] : [];
  return ['-f', 'v4l2', '-thread_queue_size', '512', ...size, ...rate, ...fmt, '-i', device];
}
