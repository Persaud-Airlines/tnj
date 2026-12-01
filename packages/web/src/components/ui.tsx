import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { CameraStatus, WorkerState } from '../lib/types';

export function Modal({ title, onClose, children, wide, footer }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean; footer?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // Keep the latest onClose without re-running the effects below on every render.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeRef.current(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // Focus the first form field once, when the dialog opens (never the close button, never again on re-render).
  useEffect(() => {
    const body = ref.current?.querySelector('.modal-body');
    (body?.querySelector<HTMLElement>('input,select,textarea,button') ?? ref.current?.querySelector<HTMLElement>('.modal-foot button'))?.focus();
  }, []);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`modal ${wide ? 'modal-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title} ref={ref}>
        <header className="modal-head">
          <h2>{title}</h2>
          <button className="btn ghost icon" onClick={onClose} aria-label="Close">✕</button>
        </header>
        <div className="modal-body">{children}</div>
        {footer && <footer className="modal-foot">{footer}</footer>}
      </div>
    </div>
  );
}

/** Destructive confirmation; optionally requires typing a phrase. */
export function ConfirmDialog({ title, message, confirmLabel, requireText, onConfirm, onClose, children }: {
  title: string; message: ReactNode; confirmLabel: string; requireText?: string; onConfirm: () => Promise<void> | void; onClose: () => void; children?: ReactNode;
}) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ok = !requireText || typed === requireText;
  return (
    <Modal title={title} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn danger" disabled={!ok || busy} onClick={async () => {
        setBusy(true); setErr(null);
        try { await onConfirm(); onClose(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
      }}>{busy ? 'Working…' : confirmLabel}</button>
    </>}>
      <div className="stack">
        <div>{message}</div>
        {children}
        {requireText && (
          <Field label={<>Type <strong>{requireText}</strong> to confirm</>}>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
          </Field>
        )}
        {err && <Banner level="critical">{err}</Banner>}
      </div>
    </Modal>
  );
}

export function Field({ label, hint, children, error }: { label: ReactNode; hint?: ReactNode; children: ReactNode; error?: string | null }) {
  const id = useId();
  // The control sits inside <label> so assistive tech (and tests) associate them implicitly.
  return (
    <div className="field">
      <label className="field-label-wrap" aria-describedby={hint ? `${id}-hint` : undefined}>
        <span className="field-label">{label}</span>
        {children}
      </label>
      {hint && <div className="hint" id={`${id}-hint`}>{hint}</div>}
      {error && <div className="field-error" role="alert">{error}</div>}
    </div>
  );
}

export function Banner({ level, children, action }: { level: 'info' | 'warning' | 'critical' | 'ok'; children: ReactNode; action?: ReactNode }) {
  return (
    <div className={`banner banner-${level}`} role={level === 'critical' ? 'alert' : 'status'}>
      <span className="banner-icon" aria-hidden>{level === 'critical' ? '⛔' : level === 'warning' ? '⚠' : level === 'ok' ? '✓' : 'ℹ'}</span>
      <div className="banner-text">{children}</div>
      {action}
    </div>
  );
}

const STATE_LABEL: Record<WorkerState, string> = {
  disabled: 'Disabled', idle: 'Idle', waiting: 'Waiting for phone', connecting: 'Connecting', online: 'Live', offline: 'Offline', error: 'Error',
};

export function StateBadge({ state }: { state: WorkerState | undefined }) {
  const s = state ?? 'idle';
  return <span className={`badge state-${s}`}>{STATE_LABEL[s]}</span>;
}

export function RecBadge({ status }: { status: CameraStatus | null | undefined }) {
  if (!status) return null;
  if (status.recording) return <span className="badge rec" title="Recording to disk"><span className="rec-dot" aria-hidden />REC</span>;
  if (status.state === 'online' || status.state === 'connecting') {
    return <span className="badge norec" title={status.recordingBlockedReason ?? 'Not recording'}>Not recording</span>;
  }
  return null;
}

export function Spinner({ label = 'Loading…' }: { label?: string }) {
  return <div className="spinner" role="status"><span className="spinner-dot" aria-hidden />{label}</div>;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty"><h3>{title}</h3>{children}</div>;
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; disabled?: boolean }) {
  return (
    <label className={`toggle ${disabled ? 'disabled' : ''}`}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="toggle-track" aria-hidden><span className="toggle-thumb" /></span>
      <span>{label}</span>
    </label>
  );
}

export function ProgressBar({ value, level }: { value: number; level?: 'ok' | 'warning' | 'critical' }) {
  return <div className={`progress ${level ?? ''}`} role="progressbar" aria-valuenow={Math.round(value * 100)} aria-valuemin={0} aria-valuemax={100}><div style={{ width: `${Math.max(0, Math.min(100, value * 100))}%` }} /></div>;
}
