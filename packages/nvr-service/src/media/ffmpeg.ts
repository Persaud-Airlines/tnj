import { spawn, type SpawnOptions } from 'node:child_process';
import { redactSecrets } from '../util/redact.js';

export interface RunResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }

/** Run a short-lived process and collect output (bounded). */
export function run(cmd: string, args: string[], opts: { timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const so: SpawnOptions = { windowsHide: true, env: opts.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] };
    let child;
    try {
      child = spawn(cmd, args, so);
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: String(e), timedOut: false });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const cap = 2 * 1024 * 1024;
    child.stdout?.on('data', (d: Buffer) => { if (stdout.length < cap) stdout += d.toString('utf8'); });
    child.stderr?.on('data', (d: Buffer) => { if (stderr.length < cap) stderr += d.toString('utf8'); });
    const t = opts.timeoutMs ? setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, opts.timeoutMs) : null;
    child.on('error', (e) => { stderr += String(e); });
    child.on('close', (code) => {
      if (t) clearTimeout(t);
      resolve({ code, stdout, stderr, timedOut });
    });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();
  });
}

export interface FfmpegCapabilities {
  available: boolean;
  path: string;
  version: string;
  /** H.264 encoders that passed a functional test, best first. */
  h264Encoders: string[];
  hasDrawtext: boolean;
  devices: string[];
  /** Major version (99 for git/master builds), 0 if unknown. */
  major: number;
  error?: string;
}

export function parseFfmpegMajor(versionLine: string): number {
  const m = /ffmpeg version n?(\d+)\./i.exec(versionLine);
  if (m) return Number(m[1]);
  return /ffmpeg version N-/i.test(versionLine) ? 99 : 0;
}

/** Read a filtergraph from a file; the option name changed in FFmpeg 7. */
export function filterScriptArgs(caps: Pick<FfmpegCapabilities, 'major'>, file: string): string[] {
  return caps.major >= 7 ? ['-/filter:v', file] : ['-filter_script:v', file];
}

const ENCODER_PREFERENCE = ['libx264', 'h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_mf', 'libopenh264', 'h264_vaapi', 'h264_videotoolbox'];

export async function detectCapabilities(ffmpegPath: string): Promise<FfmpegCapabilities> {
  const v = await run(ffmpegPath, ['-hide_banner', '-version'], { timeoutMs: 10000 });
  if (v.code !== 0) {
    return { available: false, path: ffmpegPath, version: '', h264Encoders: [], hasDrawtext: false, devices: [], major: 0, error: redactSecrets(v.stderr.trim() || 'ffmpeg not found') };
  }
  const version = v.stdout.split('\n')[0]?.trim() ?? '';
  const [enc, filt, dev] = await Promise.all([
    run(ffmpegPath, ['-hide_banner', '-encoders'], { timeoutMs: 10000 }),
    run(ffmpegPath, ['-hide_banner', '-filters'], { timeoutMs: 10000 }),
    run(ffmpegPath, ['-hide_banner', '-devices'], { timeoutMs: 10000 }),
  ]);
  const listed = ENCODER_PREFERENCE.filter((e) => new RegExp(`\\s${e}\\s`).test(enc.stdout));
  // Hardware encoders are often compiled in but unusable on this machine: test each one.
  const working: string[] = [];
  for (const e of listed) {
    const t = await run(ffmpegPath, ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x240:r=10:d=0.5', '-pix_fmt', 'yuv420p', '-c:v', e, '-f', 'null', '-'], { timeoutMs: 15000 });
    if (t.code === 0) working.push(e);
  }
  const devices = dev.stdout.split('\n').map((l) => /^\s*D\S*\s+(\S+)/.exec(l)?.[1]).filter((x): x is string => !!x && x !== '=');
  return { available: true, path: ffmpegPath, version, h264Encoders: working, hasDrawtext: /\sdrawtext\s/.test(filt.stdout), devices, major: parseFfmpegMajor(version) };
}

/** Encoder-specific arguments for low-latency H.264. */
export function h264EncoderArgs(encoder: string, bitrateKbps: number, gop: number): string[] {
  const common = ['-c:v', encoder, '-b:v', `${bitrateKbps}k`, '-maxrate', `${Math.round(bitrateKbps * 1.5)}k`, '-bufsize', `${bitrateKbps * 2}k`, '-g', String(gop), '-pix_fmt', 'yuv420p'];
  switch (encoder) {
    case 'libx264':
      return [...common, '-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'main'];
    case 'h264_nvenc':
      return [...common, '-preset', 'p3', '-tune', 'll'];
    case 'h264_qsv':
      return [...common, '-preset', 'veryfast'];
    case 'h264_mf':
      return [...common, '-rate_control', 'cbr', '-scenario', 'camera_record'];
    default:
      return common;
  }
}

export interface ProbeInfo { codec: string; width: number; height: number; durationSec: number; startSec: number }

export async function probeFile(ffprobePath: string, file: string): Promise<ProbeInfo | null> {
  const r = await run(ffprobePath, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height:format=duration,start_time', '-of', 'json', file], { timeoutMs: 60000 });
  if (r.code !== 0) return null;
  try {
    const j = JSON.parse(r.stdout) as { streams?: { codec_name?: string; width?: number; height?: number }[]; format?: { duration?: string; start_time?: string } };
    const s = j.streams?.[0];
    const durationSec = Number(j.format?.duration ?? 0);
    if (!s || !Number.isFinite(durationSec)) return null;
    return { codec: s.codec_name ?? '', width: s.width ?? 0, height: s.height ?? 0, durationSec, startSec: Number(j.format?.start_time ?? 0) || 0 };
  } catch {
    return null;
  }
}

/** Convert a filesystem path to a form ffmpeg's tee/segment muxers accept on every OS. */
export function ffPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Escape a path for use inside a tee muxer slave specification. */
export function teeEscape(p: string): string {
  return ffPath(p).replace(/([|[\]'\\])/g, '\\$1');
}

/** Classify ffmpeg stderr into an actionable diagnostic. */
export function classifyFfmpegError(stderr: string): { code: string; hint: string } | null {
  const s = stderr;
  const rules: [RegExp, string, string][] = [
    [/401 Unauthorized|Unauthorized|authorization failed/i, 'auth', 'The camera rejected the username or password. Check the credentials and that the account has streaming permission.'],
    [/404 Not Found|Stream not found|method DESCRIBE failed: 4\d\d/i, 'not_found', 'The camera answered but the stream path is wrong. Check the RTSP path or pick a different ONVIF profile/channel.'],
    [/Connection refused/i, 'refused', 'Nothing is listening on that address/port. Check the IP, the RTSP port (usually 554) and that RTSP is enabled on the device.'],
    [/Connection timed out|timed out|No route to host|Network is unreachable|Operation timed out/i, 'unreachable', 'The device did not respond. Check that it is powered, on the same network/VLAN, and not blocked by a firewall.'],
    [/Name or service not known|getaddrinfo|Temporary failure in name resolution|No such host/i, 'dns', 'The hostname could not be resolved. Use the device IP address or fix DNS.'],
    [/Could not find video device|Could not enumerate video devices|No such file or directory.*video|Cannot open video device/i, 'device_missing', 'The USB camera is not available. Reconnect it, close other apps using it, and check Windows camera privacy settings.'],
    [/Could not run graph|Could not set video options|real-time buffer .* too full/i, 'usb_bandwidth', 'The USB camera could not start. Several webcams on the same USB controller can run out of bandwidth: in camera settings choose Input format "MJPEG" and/or a lower resolution, or plug cameras into different USB ports (e.g. front and back of the PC).'],
    [/Device or resource busy|already in use/i, 'device_busy', 'The camera is in use by another application (or by another Fleet Tracker camera set to the same device).'],
    [/Unsupported codec|Decoder .* not found|Could not find codec parameters|unspecified size/i, 'codec', 'The stream codec is not supported or could not be detected. Configure the camera for H.264 (or H.265 with transcoding).'],
    [/Invalid data found when processing input/i, 'invalid_data', 'The device sent data that is not a valid stream. Check the URL points to a video stream (not a web page).'],
    [/No space left on device|ENOSPC/i, 'disk_full', 'The storage drive is full.'],
    [/Permission denied|Access is denied/i, 'permission', 'Permission denied writing to storage or opening the device.'],
  ];
  for (const [re, code, hint] of rules) if (re.test(s)) return { code, hint };
  return null;
}
