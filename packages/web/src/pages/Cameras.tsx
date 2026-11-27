import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import QRCode from 'qrcode';
import { del, get, patch, post, put, errorMessage } from '../lib/api';
import { useMe } from '../lib/auth';
import { useLive } from '../lib/live';
import type { Camera, CameraKind, MotionConfig, ReconnectConfig, ScheduleWindow, Source } from '../lib/types';
import { ago, formatDateTime } from '../lib/time';
import { Banner, ConfirmDialog, Empty, Field, Modal, RecBadge, Spinner, StateBadge, Toggle } from '../components/ui';

const KIND_LABEL: Record<CameraKind, string> = {
  rtsp: 'IP camera (RTSP URL)', onvif: 'IP camera (ONVIF)', dvr: 'DVR/NVR channel', uvc: 'USB camera (this PC)', android: 'Android phone',
};

export function CamerasPage() {
  const me = useMe();
  const { cameras, max, statuses, reloadCameras } = useLive();
  const [params, setParams] = useSearchParams();
  const [editing, setEditing] = useState<Camera | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Camera | null>(null);
  const [deleteFootage, setDeleteFootage] = useState(false);
  const [pairing, setPairing] = useState<Camera | null>(null);
  const [logs, setLogs] = useState<{ cam: Camera; lines: string[] } | null>(null);
  const canAdmin = me.access.canAdminister;
  const full = cameras.length >= max;

  useEffect(() => {
    const id = Number(params.get('edit'));
    const c = cameras.find((x) => x.id === id);
    if (c) { setEditing(c); setParams({}, { replace: true }); }
  }, [params, cameras, setParams]);

  return (
    <div>
      <div className="toolbar">
        <h1>Cameras</h1>
        <span className="muted">{cameras.length} of {max} configured</span>
        <div className="spacer" />
        <button className="btn primary" disabled={!canAdmin || full} onClick={() => setEditing('new')} title={full ? `Fleet Tracker supports up to ${max} cameras` : undefined}>+ Add camera</button>
      </div>
      {full && <Banner level="info">The maximum of {max} cameras is configured. Remove or reuse a camera to add another.</Banner>}
      {!canAdmin && <Banner level="info">Camera changes are only allowed on the NVR computer (remote administration is disabled in Settings → Network).</Banner>}
      {!cameras.length ? <Empty title="No cameras configured">Add an IP camera, ONVIF device, DVR/NVR channel, USB camera, or pair an Android phone.</Empty> : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Name</th><th>Type</th><th>Status</th><th>Recording</th><th>Last frame</th><th>Retention</th><th aria-label="Actions" /></tr></thead>
            <tbody>
              {cameras.map((c) => {
                const st = statuses[c.id];
                return (
                  <tr key={c.id} className={c.enabled ? '' : 'dim'}>
                    <td><strong>{c.name}</strong>{c.description && <div className="hint">{c.description}</div>}{c.labels.length > 0 && <div className="labels">{c.labels.map((l) => <span key={l} className="label">{l}</span>)}</div>}</td>
                    <td>{KIND_LABEL[c.kind]}{c.source?.channel ? ` · ch ${c.source.channel}` : ''}</td>
                    <td><StateBadge state={c.enabled ? st?.state : 'disabled'} />{st?.error && c.enabled && st.state !== 'online' && <div className="hint err">{st.error.message}</div>}</td>
                    <td><RecBadge status={c.enabled ? st : null} />{!st?.recording && c.enabled && st?.recordingBlockedReason && <div className="hint">{st.recordingBlockedReason}</div>}<div className="hint">{c.recordMode}</div></td>
                    <td>{ago(st?.lastFrameAt ?? null)}</td>
                    <td>{c.retentionDays} d</td>
                    <td className="actions">
                      <button className="btn small" disabled={!canAdmin} onClick={() => setEditing(c)}>Edit</button>
                      {c.kind === 'android' && <button className="btn small" disabled={!canAdmin} onClick={() => setPairing(c)}>Pair phone</button>}
                      <button className="btn small" disabled={!canAdmin} onClick={async () => { await patch(`/api/cameras/${c.id}`, { enabled: !c.enabled }); await reloadCameras(); }}>{c.enabled ? 'Disable' : 'Enable'}</button>
                      <button className="btn small ghost" onClick={async () => setLogs({ cam: c, lines: (await get<{ lines: string[] }>(`/api/cameras/${c.id}/logs`)).lines })}>Log</button>
                      <button className="btn small danger" disabled={!canAdmin} onClick={() => { setDeleteFootage(false); setDeleting(c); }}>Delete</button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {editing && <CameraEditor camera={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={async (c) => { setEditing(null); await reloadCameras(); if (c.kind === 'android' && editing === 'new') setPairing(c); }} />}
      {pairing && <PairingDialog camera={pairing} onClose={() => setPairing(null)} />}
      {logs && (
        <Modal title={`Connection log — ${logs.cam.name}`} wide onClose={() => setLogs(null)}>
          <p className="hint">Credentials are removed from this log.</p>
          <pre className="log">{logs.lines.join('\n') || 'No log lines yet.'}</pre>
        </Modal>
      )}
      {deleting && (
        <ConfirmDialog
          title={`Delete camera "${deleting.name}"`}
          message={<p>The camera configuration and stored credentials are removed. {deleteFootage ? <strong>All recorded footage for this camera will be permanently deleted.</strong> : 'Existing footage is kept until it expires (14 days at most).'}</p>}
          confirmLabel="Delete camera"
          requireText={deleting.name}
          onClose={() => setDeleting(null)}
          onConfirm={async () => { await del(`/api/cameras/${deleting.id}?deleteFootage=${deleteFootage}&confirm=${encodeURIComponent(deleting.name)}`); await reloadCameras(); }}
        >
          <Toggle checked={deleteFootage} onChange={setDeleteFootage} label="Also delete this camera's recorded footage now" />
        </ConfirmDialog>
      )}
    </div>
  );
}

interface TestResult {
  ok: boolean; codec: string | null; width: number | null; height: number | null; fps: number | null; browserPlayable: boolean | null;
  warnings: string[]; error: { code: string; message: string } | null; snapshot: string | null; log: string[];
}
interface Profile { token: string; name: string; encoding: string; width: number; height: number; fps: number | null; bitrateKbps: number | null; streamUri: string | null }
interface Discovered { xaddrs: string[]; address: string; name: string; hardware: string; alreadyAdded: boolean }

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const defaultSource: Source = { transport: 'tcp', videoMode: 'copy', transcodeBitrateKbps: 2500, transcodeMaxWidth: 1920 };

function CameraEditor({ camera, onClose, onSaved }: { camera: Camera | null; onClose: () => void; onSaved: (c: Camera) => void }) {
  const [kind, setKind] = useState<CameraKind>(camera?.kind ?? 'rtsp');
  const [name, setName] = useState(camera?.name ?? '');
  const [description, setDescription] = useState(camera?.description ?? '');
  const [labels, setLabels] = useState((camera?.labels ?? []).join(', '));
  const [enabled, setEnabled] = useState(camera?.enabled ?? true);
  const [source, setSource] = useState<Source>({ ...defaultSource, ...(camera?.source ?? {}) });
  const [username, setUsername] = useState(camera?.username ?? '');
  const [password, setPassword] = useState('');
  const [changeCreds, setChangeCreds] = useState(!camera?.hasCredentials);
  const [recordMode, setRecordMode] = useState<Camera['recordMode']>(camera?.recordMode ?? 'continuous');
  const [schedule, setSchedule] = useState<ScheduleWindow[]>(camera?.schedule ?? []);
  const [motion, setMotion] = useState<MotionConfig>(camera?.motion ?? { enabled: false, sensitivity: 50, keyframesOnly: true, paddingSeconds: 30 });
  const [retentionDays, setRetentionDays] = useState(camera?.retentionDays ?? 14);
  const [segmentSeconds, setSegmentSeconds] = useState(camera?.segmentSeconds ?? 300);
  const [reconnect, setReconnect] = useState<ReconnectConfig>(camera?.reconnect ?? { initialDelaySec: 2, maxDelaySec: 60, stallTimeoutSec: 20 });
  const [test, setTest] = useState<TestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // ONVIF helpers
  const [host, setHost] = useState(() => { try { return camera?.source?.xaddr ? new URL(camera.source.xaddr).hostname : ''; } catch { return ''; } });
  const [port, setPort] = useState(80);
  const [profiles, setProfiles] = useState<Profile[] | null>(null);
  const [deviceInfo, setDeviceInfo] = useState<Record<string, string> | null>(camera?.source?.deviceInfo ?? null);
  const [discovered, setDiscovered] = useState<Discovered[] | null>(null);
  const [busyMsg, setBusyMsg] = useState<string | null>(null);
  const [uvc, setUvc] = useState<{ id: string; name: string }[] | null>(null);

  const creds = () => (changeCreds ? (username ? { username, password } : null) : undefined);
  const set = (p: Partial<Source>) => setSource((s) => ({ ...s, ...p }));

  useEffect(() => {
    if (kind === 'uvc' && !uvc) get<{ devices: { id: string; name: string }[]; error?: string }>('/api/devices/uvc').then((r) => { setUvc(r.devices); if (r.error) setError(r.error); }).catch((e) => setError(errorMessage(e)));
  }, [kind, uvc]);

  const probe = async (xaddr?: string) => {
    setBusyMsg('Querying device…'); setError(null);
    try {
      const r = await post<{ xaddr: string; deviceInfo: Record<string, string>; profiles: Profile[]; note?: string; clockOffsetSec: number }>('/api/onvif/probe', {
        ...(xaddr ? { xaddr } : { host, port }), credentials: creds(), cameraId: camera?.id,
      });
      setProfiles(r.profiles);
      setDeviceInfo(r.deviceInfo);
      set({ xaddr: r.xaddr, deviceInfo: r.deviceInfo });
      if (!name) setName(r.deviceInfo.model || 'Camera');
      if (Math.abs(r.clockOffsetSec) > 120) setError(`The device clock is ${Math.round(r.clockOffsetSec / 60)} min off. Recording times use this PC's clock, but consider fixing the camera's NTP settings.`);
    } catch (e) { setError(errorMessage(e)); } finally { setBusyMsg(null); }
  };

  const body = () => ({
    name, description, labels: labels.split(',').map((l) => l.trim()).filter(Boolean), kind, enabled, source, credentials: creds(),
    recordMode, schedule, motion, retentionDays, segmentSeconds, reconnect,
  });

  const runTest = async () => {
    setTesting(true); setTest(null); setError(null);
    try { setTest(await post<TestResult>('/api/cameras/test', { kind, source, credentials: creds(), cameraId: camera?.id })); } catch (e) { setError(errorMessage(e)); } finally { setTesting(false); }
  };

  const save = async () => {
    setSaving(true); setError(null);
    try {
      const c = camera ? await put<Camera>(`/api/cameras/${camera.id}`, body()) : await post<Camera>('/api/cameras', body());
      onSaved(c);
    } catch (e) { setError(errorMessage(e)); } finally { setSaving(false); }
  };

  const needsTest = kind !== 'android';
  return (
    <Modal title={camera ? `Edit ${camera.name}` : 'Add camera'} wide onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      {needsTest && <button className="btn" onClick={() => void runTest()} disabled={testing}>{testing ? 'Testing…' : 'Test connection'}</button>}
      <button className="btn primary" onClick={() => void save()} disabled={saving || !name}>{saving ? 'Saving…' : camera ? 'Save' : test?.ok || !needsTest ? 'Add camera' : 'Add without test'}</button>
    </>}>
      <div className="editor">
        <section>
          <h3>Source</h3>
          {!camera && (
            <div className="kind-picker" role="radiogroup">
              {(Object.keys(KIND_LABEL) as CameraKind[]).map((k) => (
                <button key={k} role="radio" aria-checked={kind === k} className={kind === k ? 'active' : ''} onClick={() => { setKind(k); setTest(null); }}>{KIND_LABEL[k]}</button>
              ))}
            </div>
          )}
          {kind === 'rtsp' && <>
            <Field label="RTSP URL" hint="e.g. rtsp://192.168.1.20:554/Streaming/Channels/101 — enter credentials below, not in the URL.">
              <input value={source.url ?? ''} onChange={(e) => set({ url: e.target.value.trim() })} placeholder="rtsp://" />
            </Field>
          </>}
          {kind === 'dvr' && <>
            <Banner level="info">A DVR/NVR being on the network does not by itself give access to its channels. Add each channel as a camera using its RTSP URL (from the DVR manual or web UI) or via ONVIF if the DVR supports it.</Banner>
            <div className="grid2">
              <Field label="Channel"><input value={source.channel ?? ''} onChange={(e) => set({ channel: e.target.value })} placeholder="1" /></Field>
              <Field label="Channel RTSP URL" hint="Leave empty to use ONVIF below."><input value={source.url ?? ''} onChange={(e) => set({ url: e.target.value.trim() || undefined })} placeholder="rtsp://dvr-ip:554/..." /></Field>
            </div>
          </>}
          {(kind === 'onvif' || (kind === 'dvr' && !source.url)) && <>
            <div className="row">
              <button className="btn small" onClick={async () => { setBusyMsg('Searching the local network…'); try { setDiscovered((await get<{ devices: Discovered[] }>('/api/discovery/onvif')).devices); } catch (e) { setError(errorMessage(e)); } finally { setBusyMsg(null); } }}>Discover ONVIF devices</button>
              <span className="hint">Discovery only reaches this network segment; otherwise enter the address.</span>
            </div>
            {discovered && (discovered.length ? (
              <ul className="pick-list">
                {discovered.map((d) => (
                  <li key={d.xaddrs[0] ?? d.address}>
                    <button className="btn small" onClick={() => { setHost(d.address); if (d.xaddrs[0]) set({ xaddr: d.xaddrs[0] }); if (!name && d.name) setName(d.name); }}>{d.name || d.hardware || d.address}</button>
                    <span className="hint">{d.address} {d.hardware}{d.alreadyAdded ? ' · already added' : ''}</span>
                  </li>
                ))}
              </ul>
            ) : <Banner level="info">No ONVIF devices answered. Check that ONVIF is enabled on the device, or enter its IP address.</Banner>)}
            <div className="grid2">
              <Field label="Device address (IP or hostname)"><input value={host} onChange={(e) => setHost(e.target.value.trim())} placeholder="192.168.1.20" /></Field>
              <Field label="ONVIF port"><input type="number" value={port} onChange={(e) => setPort(Number(e.target.value))} /></Field>
            </div>
          </>}
          {kind === 'uvc' && <>
            {uvc === null ? <Spinner label="Looking for USB cameras…" /> : uvc.length === 0 ? <Banner level="warning">No USB cameras were found. Connect one, close other apps that use it, and check Windows Settings → Privacy → Camera.</Banner> : (
              <Field label="USB camera">
                <select value={source.device ?? ''} onChange={(e) => set({ device: e.target.value })}>
                  <option value="">Select…</option>
                  {uvc.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select>
              </Field>
            )}
            <div className="grid3">
              <Field label="Resolution"><select value={source.width ? `${source.width}x${source.height}` : ''} onChange={(e) => { const [w, h] = e.target.value.split('x').map(Number); set({ width: w || undefined, height: h || undefined }); }}>
                <option value="">Camera default</option><option value="640x480">640×480</option><option value="1280x720">1280×720</option><option value="1920x1080">1920×1080</option>
              </select></Field>
              <Field label="Frame rate"><select value={source.fps ?? ''} onChange={(e) => set({ fps: Number(e.target.value) || undefined })}><option value="">Default</option>{[5, 10, 15, 20, 25, 30].map((f) => <option key={f} value={f}>{f}</option>)}</select></Field>
              <Field label="Input format" hint="MJPEG allows higher resolutions over USB 2.0."><select value={source.inputFormat ?? ''} onChange={(e) => set({ inputFormat: e.target.value || undefined })}><option value="">Auto</option><option value="mjpeg">MJPEG</option><option value="yuyv422">YUYV</option></select></Field>
            </div>
            <p className="hint">USB video is encoded to H.264 on this PC (uses CPU/GPU).</p>
          </>}
          {kind === 'android' && <>
            <Banner level="info">The phone connects to this NVR over HTTPS on your network (or VPN). After saving, you will get a pairing QR code to scan in the DE-TECH-TIVE Fleet Tracker camera app.</Banner>
            <div className="grid3">
              <Field label="Resolution"><select value={`${source.width ?? 1280}x${source.height ?? 720}`} onChange={(e) => { const [w, h] = e.target.value.split('x').map(Number); set({ width: w, height: h }); }}>
                <option value="640x480">640×480</option><option value="1280x720">1280×720</option><option value="1920x1080">1920×1080</option>
              </select></Field>
              <Field label="Frame rate"><select value={source.fps ?? 15} onChange={(e) => set({ fps: Number(e.target.value) })}>{[10, 15, 20, 25, 30].map((f) => <option key={f}>{f}</option>)}</select></Field>
              <Field label="Bitrate (kbit/s)"><input type="number" min={300} max={8000} value={source.bitrateKbps ?? 2000} onChange={(e) => set({ bitrateKbps: Number(e.target.value) })} /></Field>
            </div>
            <Field label="Default lens"><select value={source.lens ?? 'back'} onChange={(e) => set({ lens: e.target.value as 'back' | 'front' })}><option value="back">Rear</option><option value="front">Front</option></select></Field>
          </>}
          {kind !== 'uvc' && kind !== 'android' && <>
            <h4>Credentials</h4>
            {camera?.hasCredentials && !changeCreds ? (
              <div className="row"><span>Stored securely for <strong>{camera.username}</strong>.</span><button className="btn small" onClick={() => setChangeCreds(true)}>Change</button></div>
            ) : (
              <div className="grid2">
                <Field label="Username"><input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" /></Field>
                <Field label="Password" hint="Encrypted at rest; never shown again or written to logs."><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" /></Field>
              </div>
            )}
            {(kind === 'onvif' || (kind === 'dvr' && !source.url)) && (
              <div className="row">
                <button className="btn" onClick={() => void probe(source.xaddr && !host ? source.xaddr : undefined)} disabled={!host && !source.xaddr}>Get media profiles</button>
                {deviceInfo && <span className="hint">{deviceInfo.manufacturer} {deviceInfo.model} · fw {deviceInfo.firmware}</span>}
              </div>
            )}
            {profiles && (
              <Field label="Stream profile" hint="Main streams give best quality; sub-streams save disk space and bandwidth. DVRs list profiles per channel.">
                <select value={source.profileToken ?? ''} onChange={(e) => { const p = profiles.find((x) => x.token === e.target.value); set({ profileToken: p?.token, profileName: p?.name, url: p?.streamUri ?? undefined }); }}>
                  <option value="">Select…</option>
                  {profiles.map((p) => <option key={p.token} value={p.token}>{p.name} — {p.encoding} {p.width}×{p.height}{p.fps ? ` ${p.fps}fps` : ''}{p.bitrateKbps ? ` ${p.bitrateKbps}kbps` : ''}</option>)}
                </select>
              </Field>
            )}
            <div className="grid2">
              <Field label="RTSP transport" hint="TCP is most reliable through firewalls/Wi-Fi."><select value={source.transport} onChange={(e) => set({ transport: e.target.value as Source['transport'] })}><option value="tcp">TCP</option><option value="udp">UDP</option><option value="auto">Auto</option></select></Field>
              <Field label="Video handling" hint="Keep H.264 as-is (no CPU). Transcode H.265 or other codecs for browser playback."><select value={source.videoMode} onChange={(e) => set({ videoMode: e.target.value as Source['videoMode'] })}><option value="copy">Keep original (recommended)</option><option value="transcode">Transcode to H.264</option></select></Field>
            </div>
          </>}
          {busyMsg && <Spinner label={busyMsg} />}
          {test && (
            <div className={`test-result ${test.ok ? 'ok' : 'fail'}`}>
              {test.ok ? <Banner level="ok">Connected: {test.codec?.toUpperCase()} {test.width}×{test.height}{test.fps ? ` @ ${test.fps} fps` : ''}{test.browserPlayable === false ? ' — not playable in browsers without transcoding' : ''}</Banner> : <Banner level="critical">{test.error?.message}</Banner>}
              {test.warnings.map((w) => <Banner key={w} level="warning">{w}</Banner>)}
              {test.snapshot && <img className="snapshot" src={test.snapshot} alt="Test snapshot from camera" />}
              {test.log.length > 0 && <details><summary>Technical details</summary><pre className="log">{test.log.join('\n')}</pre></details>}
            </div>
          )}
        </section>
        <section>
          <h3>Details</h3>
          <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} maxLength={64} required /></Field>
          <Field label="Location / description"><input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} /></Field>
          <Field label="Labels" hint="Comma-separated, e.g. yard, entrance"><input value={labels} onChange={(e) => setLabels(e.target.value)} /></Field>
          <Toggle checked={enabled} onChange={setEnabled} label="Enabled" />
          <h3>Recording</h3>
          <Field label="Mode">
            <select value={recordMode} onChange={(e) => setRecordMode(e.target.value as Camera['recordMode'])}>
              <option value="continuous">Continuous</option>
              <option value="schedule">On schedule</option>
              <option value="motion">On motion (keeps segments with motion)</option>
              <option value="off">Off (live view only)</option>
            </select>
          </Field>
          {recordMode === 'schedule' && <ScheduleEditor value={schedule} onChange={setSchedule} />}
          <div className="grid2">
            <Field label={`Retention: ${retentionDays} day${retentionDays > 1 ? 's' : ''}`} hint="Target, not a guarantee: footage may be removed earlier if the disk fills (see Storage).">
              <input type="range" min={1} max={14} value={retentionDays} onChange={(e) => setRetentionDays(Number(e.target.value))} />
            </Field>
            <Field label="Segment length" hint="Recordings are split into files of this length.">
              <select value={segmentSeconds} onChange={(e) => setSegmentSeconds(Number(e.target.value))}>{[60, 120, 300, 600, 900].map((s) => <option key={s} value={s}>{s / 60} min</option>)}</select>
            </Field>
          </div>
          <Toggle checked={motion.enabled || recordMode === 'motion'} disabled={recordMode === 'motion'} onChange={(v) => setMotion({ ...motion, enabled: v })} label="Motion detection (marks activity on the timeline)" />
          {(motion.enabled || recordMode === 'motion') && (
            <div className="grid2">
              <Field label={`Sensitivity: ${motion.sensitivity}`}><input type="range" min={1} max={100} value={motion.sensitivity} onChange={(e) => setMotion({ ...motion, sensitivity: Number(e.target.value) })} /></Field>
              <Toggle checked={motion.keyframesOnly} onChange={(v) => setMotion({ ...motion, keyframesOnly: v })} label="Low-CPU mode (analyze keyframes only)" />
            </div>
          )}
          <details>
            <summary>Reconnect behavior</summary>
            <div className="grid3">
              <Field label="First retry (s)"><input type="number" min={1} max={60} value={reconnect.initialDelaySec} onChange={(e) => setReconnect({ ...reconnect, initialDelaySec: Number(e.target.value) })} /></Field>
              <Field label="Max retry interval (s)"><input type="number" min={5} max={600} value={reconnect.maxDelaySec} onChange={(e) => setReconnect({ ...reconnect, maxDelaySec: Number(e.target.value) })} /></Field>
              <Field label="Stall timeout (s)"><input type="number" min={5} max={300} value={reconnect.stallTimeoutSec} onChange={(e) => setReconnect({ ...reconnect, stallTimeoutSec: Number(e.target.value) })} /></Field>
            </div>
          </details>
        </section>
      </div>
      {error && <Banner level="critical">{error}</Banner>}
    </Modal>
  );
}

function ScheduleEditor({ value, onChange }: { value: ScheduleWindow[]; onChange: (v: ScheduleWindow[]) => void }) {
  const me = useMe();
  return (
    <div className="schedule">
      <p className="hint">Times are local to the NVR timezone ({me.preferences.timezone}). A window may cross midnight (e.g. 22:00–06:00).</p>
      {value.map((w, i) => (
        <div className="row" key={i}>
          <select value={w.day} onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, day: Number(e.target.value) } : x)))}>{DAYS.map((d, k) => <option key={d} value={k}>{d}</option>)}</select>
          <input type="time" value={w.start} onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)))} aria-label="Start" />
          <span>to</span>
          <input type="time" value={w.end} onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)))} aria-label="End" />
          <button className="btn small ghost" onClick={() => onChange(value.filter((_, j) => j !== i))}>Remove</button>
        </div>
      ))}
      <div className="row">
        <button className="btn small" onClick={() => onChange([...value, { day: 1, start: '08:00', end: '18:00' }])}>+ Window</button>
        <button className="btn small ghost" onClick={() => onChange([1, 2, 3, 4, 5].map((day) => ({ day, start: '08:00', end: '18:00' })))}>Weekdays 08–18</button>
        <button className="btn small ghost" onClick={() => onChange([0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: '20:00', end: '07:00' })))}>Every night 20–07</button>
      </div>
    </div>
  );
}

function PairingDialog({ camera, onClose }: { camera: Camera; onClose: () => void }) {
  const me = useMe();
  const [data, setData] = useState<{ code: string; expiresAt: number; urls: string[]; fingerprint: string; qrPayload: string } | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [devices, setDevices] = useState<{ id: number; name: string; model: string; createdAt: number; lastSeenAt: number | null; revokedAt: number | null }[]>([]);
  const loadDevices = async () => setDevices(await get(`/api/cameras/${camera.id}/devices`));
  const create = async () => {
    setError(null);
    try {
      const d = await post<typeof data & object>(`/api/cameras/${camera.id}/pairing`);
      setData(d);
      setQr(await QRCode.toDataURL(d.qrPayload, { errorCorrectionLevel: 'M', margin: 2, width: 280 }));
    } catch (e) { setError(errorMessage(e)); }
  };
  useEffect(() => {
    void create();
    void loadDevices();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once when the dialog opens
  }, []);
  return (
    <Modal title={`Pair a phone — ${camera.name}`} onClose={onClose}>
      {error && <Banner level="warning">{error}</Banner>}
      {data && (
        <div className="pairing">
          {qr && <img src={qr} alt="Pairing QR code" className="qr" />}
          <ol>
            <li>Install and open the <strong>DE-TECH-TIVE Fleet Tracker</strong> camera app on the phone.</li>
            <li>Tap <em>Pair with NVR</em> and scan this code, or enter the code manually.</li>
          </ol>
          <div className="pair-code" aria-label="Pairing code">{data.code}</div>
          <div className="hint">One-time code, expires {formatDateTime(data.expiresAt, me.preferences)}. Pairing again replaces the previously paired phone.</div>
          <details><summary>Manual entry details</summary>
            <div className="facts compact">
              <div><span>NVR address</span>{data.urls.join(' or ') || 'No LAN address found'}</div>
              <div><span>Certificate fingerprint</span><code className="wrap">{data.fingerprint.match(/.{1,4}/g)?.join(' ')}</code></div>
            </div>
            <p className="hint">The app verifies this fingerprint so it only ever streams to this NVR.</p>
          </details>
          <button className="btn small" onClick={() => void create()}>New code</button>
        </div>
      )}
      <h3>Paired phones</h3>
      {devices.length === 0 ? <p className="muted">None yet.</p> : (
        <ul className="pick-list">
          {devices.map((d) => (
            <li key={d.id}>
              <span>{d.name} {d.model && <span className="hint">({d.model})</span>}</span>
              <span className="hint">{d.revokedAt ? 'revoked' : `last seen ${ago(d.lastSeenAt)}`}</span>
              {!d.revokedAt && <button className="btn small danger" onClick={async () => { await del(`/api/devices/${d.id}`); await loadDevices(); }}>Revoke</button>}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
