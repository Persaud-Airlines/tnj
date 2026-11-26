import { h264EncoderArgs, teeEscape, ffPath } from './ffmpeg.js';
import { MOTION_H, MOTION_W } from './motion.js';

export interface InputSpec {
  /** Arguments up to and including `-i <url>`. May contain credentials — never log unredacted. */
  args: string[];
  /** Input is raw/compressed-but-not-H.264 (UVC) and must be encoded. */
  mustEncode: boolean;
  /** Input is fed through stdin (Android ingest). */
  stdin: boolean;
  /** Nominal frame rate if known (for GOP sizing). */
  fps?: number;
}

export interface BuildOptions {
  input: InputSpec;
  /** Set when re-encoding: encoder name and parameters. */
  encode: { encoder: string; bitrateKbps: number; maxWidth: number } | null;
  record: { incomingDir: string; segmentSeconds: number } | null;
  live: { dir: string };
  motion: { keyframesOnly: boolean } | null;
}

/**
 * Build the per-camera ffmpeg command:
 *  - one input (RTSP/UVC/stdin)
 *  - H.264 copied (preferred) or encoded once
 *  - tee'd to (a) clock-aligned MPEG-TS recording segments and (b) a short
 *    live HLS window; the live branch is "onfail=ignore" so a live-output
 *    problem can never stop recording
 *  - optional tiny grayscale frames on stdout for motion detection
 */
export function buildFfmpegArgs(o: BuildOptions): string[] {
  const pre = ['-hide_banner', '-loglevel', 'level+info', '-nostats', '-progress', 'pipe:2', '-stats_period', '2'];
  // Decoder-only option: lets the motion branch decode keyframes only. Does not
  // affect stream copy. Never combined with encoding (it would starve the encoder).
  const decoderOpts = o.motion?.keyframesOnly && !o.encode && !o.input.mustEncode ? ['-skip_frame', 'nokey'] : [];
  const args = [...pre, ...decoderOpts, ...o.input.args];

  const gop = Math.max(10, Math.round((o.input.fps ?? 15) * 2));
  args.push('-map', '0:v:0', '-an', '-sn', '-dn');
  if (o.encode) {
    args.push('-vf', `scale='min(${o.encode.maxWidth},iw)':-2:flags=bilinear,format=yuv420p`);
    args.push(...h264EncoderArgs(o.encode.encoder, o.encode.bitrateKbps, gop));
  } else {
    args.push('-c:v', 'copy');
  }

  const slaves: string[] = [];
  if (o.record) {
    const dir = ffPath(o.record.incomingDir).replace(/%/g, '%%');
    slaves.push(
      `[f=segment:segment_time=${o.record.segmentSeconds}:segment_atclocktime=1:strftime=1:reset_timestamps=1:segment_format=mpegts]` +
        teeEscape(`${dir}/%Y%m%dT%H%M%SZ.ts`),
    );
  }
  slaves.push(
    '[f=hls:hls_time=2:hls_list_size=6:hls_flags=delete_segments+program_date_time+omit_endlist+temp_file:onfail=ignore]' +
      teeEscape(`${ffPath(o.live.dir)}/index.m3u8`),
  );
  args.push('-f', 'tee', slaves.join('|'));

  if (o.motion) {
    const sparse = o.motion.keyframesOnly && !o.encode && !o.input.mustEncode;
    const vf = `${sparse ? '' : 'fps=2,'}scale=${MOTION_W}:${MOTION_H}:flags=area,format=gray`;
    args.push('-map', '0:v:0', '-an', '-vf', vf, '-f', 'rawvideo', 'pipe:1');
  }
  return args;
}
