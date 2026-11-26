import { offsetMinutes, offsetTransitions } from '../time/tz.js';

/** ffmpeg filtergraph escaping — see "Notes on filtergraph escaping" in ffmpeg-filters(1). */
const escText = (s: string) => s.replace(/[\\%]/g, (c) => `\\${c}`); // drawtext expansion level
const escOpt = (s: string) => s.replace(/[\\':]/g, (c) => `\\${c}`); // option-value level
const escGraph = (s: string) => s.replace(/[\\'[\],;]/g, (c) => `\\${c}`); // graph level

export interface OverlayPiece {
  /** Output timeline position (seconds) where this piece starts / ends. */
  outStart: number;
  outEnd: number;
  /** Wall-clock UTC ms of the frame at outStart. */
  wallStartMs: number;
}

export interface OverlayOptions {
  cameraName: string;
  timezone: string;
  hour12: boolean;
  position: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
  fontFile: string | null;
  /** Short zone label per offset, e.g. "EST"/"EDT". */
  zoneLabel: (epochMs: number) => string;
}

function pos(position: OverlayOptions['position'], line: 0 | 1): { x: string; y: string } {
  const margin = 'h/40';
  const lineH = `(h/22+h/30)`;
  const x = position.endsWith('left') ? margin : `w-tw-${margin}`;
  const y = position.startsWith('top') ? `${margin}+${line}*${lineH}` : `h-${margin}-${2 - line}*${lineH}`;
  return { x, y };
}

/**
 * Build a drawtext filter chain that burns the camera name and the correct
 * LOCAL wall-clock time into exported video. Because exports may span gaps
 * between segments and DST transitions, the output timeline is split into
 * pieces with a constant (wall − pts) offset; each piece gets its own
 * drawtext with `enable=between(t,a,b)`.
 */
export function buildOverlayFilter(pieces: OverlayPiece[], o: OverlayOptions): string {
  const font = o.fontFile ? `fontfile=${escOpt(o.fontFile)}:` : '';
  const style = 'fontsize=h/22:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=6';
  const filters: string[] = [];
  const p0 = pos(o.position, 0);
  filters.push(`drawtext=${font}${style}:x=${escOpt(p0.x)}:y=${escOpt(p0.y)}:text=${escOpt(escText(o.cameraName))}`);

  const p1 = pos(o.position, 1);
  const fmt = o.hour12 ? '%Y-%m-%d %I\\:%M\\:%S %p' : '%Y-%m-%d %H\\:%M\\:%S';
  for (const piece of pieces) {
    const startWall = piece.wallStartMs;
    const endWall = startWall + (piece.outEnd - piece.outStart) * 1000;
    // split the piece at DST/offset transitions
    const cuts = [{ at: startWall, offset: offsetMinutes(o.timezone, startWall) }, ...offsetTransitions(o.timezone, startWall, endWall)];
    cuts.forEach((c, i) => {
      const subWallEnd = cuts[i + 1]?.at ?? endWall;
      const a = piece.outStart + (c.at - startWall) / 1000;
      const b = piece.outStart + (subWallEnd - startWall) / 1000;
      // wall-local seconds = pts + (wallStart/1000 - outStart) + offset*60
      const base = startWall / 1000 - piece.outStart + c.offset * 60;
      const label = escText(o.zoneLabel(c.at));
      const text = `%{pts:gmtime:${base.toFixed(3)}:${fmt}} ${label}`;
      filters.push(`drawtext=${font}${style}:x=${escOpt(p1.x)}:y=${escOpt(p1.y)}:text=${escOpt(text)}:enable=${escOpt(`between(t,${a.toFixed(3)},${b.toFixed(3)})`)}`);
    });
  }
  return filters.map(escGraph).join(',');
}

/** Find a usable TrueType font for drawtext. */
export function defaultFontCandidates(): string[] {
  if (process.platform === 'win32') {
    const win = process.env.WINDIR ?? 'C:\\Windows';
    return [`${win}\\Fonts\\segoeui.ttf`, `${win}\\Fonts\\arial.ttf`].map((p) => p.replace(/\\/g, '/'));
  }
  if (process.platform === 'darwin') return ['/System/Library/Fonts/Supplemental/Arial.ttf', '/Library/Fonts/Arial.ttf'];
  return ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/TTF/DejaVuSans.ttf', '/usr/share/fonts/dejavu/DejaVuSans.ttf'];
}
