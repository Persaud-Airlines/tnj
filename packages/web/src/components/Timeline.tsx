import { useMemo, useRef } from 'react';
import type { CamEvent, Segment } from '../lib/types';
import { formatTime, offsetMinutes, type TimePrefs } from '../lib/time';

interface Props {
  dayStart: number;
  dayEnd: number;
  segments: Segment[];
  events: CamEvent[];
  playhead: number | null;
  selection?: { from: number; to: number } | null;
  prefs: TimePrefs;
  onSeek: (t: number) => void;
}

/** 24-hour (23/25 on DST days) footage timeline for one local day. */
export function Timeline({ dayStart, dayEnd, segments, events, playhead, selection, prefs, onSeek }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const span = dayEnd - dayStart;
  const pct = (t: number) => `${(((Math.min(Math.max(t, dayStart), dayEnd) - dayStart) / span) * 100).toFixed(3)}%`;
  const ticks = useMemo(() => {
    // Choose a tick step giving ~8 labels, aligned to local wall-clock boundaries.
    const steps = [60_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000, 10_800_000];
    const step = steps.find((x) => span / x <= 10) ?? 10_800_000;
    const off = offsetMinutes(dayStart, prefs.timezone) * 60_000;
    const first = Math.ceil((dayStart + off) / step) * step - off;
    const out: { t: number; label: string; major: boolean }[] = [];
    for (let t = first, i = 0; t <= dayEnd && i < 200; t += step, i++) out.push({ t, label: formatTime(t, { ...prefs }, step < 60_000), major: true });
    return out;
  }, [dayStart, dayEnd, span, prefs]);
  const seekAt = (clientX: number) => {
    const r = ref.current!.getBoundingClientRect();
    onSeek(dayStart + ((clientX - r.left) / r.width) * span);
  };
  return (
    <div className="timeline" aria-label="Recording timeline">
      <div
        className="timeline-track"
        ref={ref}
        role="slider"
        tabIndex={0}
        aria-valuemin={dayStart}
        aria-valuemax={dayEnd}
        aria-valuenow={playhead ?? dayStart}
        aria-valuetext={playhead ? formatTime(playhead, prefs) : 'no position'}
        onClick={(e) => seekAt(e.clientX)}
        onKeyDown={(e) => {
          const base = playhead ?? dayStart;
          if (e.key === 'ArrowRight') onSeek(base + (e.shiftKey ? 600_000 : 30_000));
          if (e.key === 'ArrowLeft') onSeek(base - (e.shiftKey ? 600_000 : 30_000));
        }}
      >
        {segments.map((s) => (
          <div key={s.id} className={`tl-seg ${s.hasMotion ? 'motion' : ''}`} style={{ left: pct(s.startMs), width: `calc(${pct(s.endMs)} - ${pct(s.startMs)})` }} title={`${formatTime(s.startMs, prefs)} – ${formatTime(s.endMs, prefs)}`} />
        ))}
        {events.filter((e) => e.type === 'motion').map((e) => (
          <div key={e.id} className="tl-event" style={{ left: pct(e.startMs), width: `max(2px, calc(${pct(e.endMs ?? e.startMs + 1000)} - ${pct(e.startMs)}))` }} title={`Motion ${formatTime(e.startMs, prefs)}`} />
        ))}
        {selection && <div className="tl-selection" style={{ left: pct(selection.from), width: `calc(${pct(selection.to)} - ${pct(selection.from)})` }} />}
        {playhead !== null && playhead >= dayStart && playhead <= dayEnd && <div className="tl-playhead" style={{ left: pct(playhead) }} />}
      </div>
      <div className="timeline-ticks" aria-hidden>
        {ticks.map((t) => <span key={t.t} className={t.major ? 'major' : ''} style={{ left: pct(t.t) }}>{t.major ? t.label : ''}</span>)}
      </div>
      <div className="timeline-legend"><span className="lg seg" /> Recorded <span className="lg motion" /> Motion</div>
    </div>
  );
}
