import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { hashPassword, validatePasswordPolicy, verifyPassword } from '../src/security/passwords.js';
import { normalizePairingCode, pairingCode, StreamTokenSigner } from '../src/security/tokens.js';
import { SecretBox } from '../src/security/secrets.js';
import { redactSecrets, stripUrlCredentials, withUrlCredentials } from '../src/util/redact.js';
import { inSchedule, offsetMinutes, offsetTransitions, parseUtcStamp, utcStamp, localParts } from '../src/time/tz.js';
import { buildFfmpegArgs } from '../src/media/args.js';
import { classifyFfmpegError, filterScriptArgs, parseFfmpegMajor, teeEscape } from '../src/media/ffmpeg.js';
import { MotionDetector, MOTION_FRAME_BYTES } from '../src/media/motion.js';
import { parseDshowList } from '../src/media/uvc.js';
import { StorageLayout } from '../src/storage/layout.js';
import { parseProbeMatch } from '../src/onvif/discovery.js';

describe('passwords', () => {
  it('hashes and verifies with scrypt', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('correct horse battery', h)).toBe(true);
    expect(await verifyPassword('wrong horse battery', h)).toBe(false);
  });
  it('enforces policy', () => {
    expect(validatePasswordPolicy('short', 'bob')).toMatch(/at least 10/);
    expect(validatePasswordPolicy('alice-is-great-123', 'alice')).toMatch(/username/);
    expect(validatePasswordPolicy('Password12345', 'bob')).toMatch(/common/);
    expect(validatePasswordPolicy('tangerine-river-42', 'bob')).toBeNull();
  });
});

describe('tokens', () => {
  it('signs and verifies stream tokens, rejects tampering and expiry', () => {
    const s = new StreamTokenSigner();
    const t = s.sign({ sid: 'abc', cam: 3, exp: Date.now() + 1000, scp: 'live' });
    expect(s.verify(t)?.cam).toBe(3);
    const [body, mac] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ sid: 'abc', cam: 4, exp: Date.now() + 1000, scp: 'live' })).toString('base64url');
    expect(s.verify(`${forged}.${mac}`)).toBeNull();
    expect(s.verify(`${body}.x${mac}`)).toBeNull();
    expect(s.verify(s.sign({ sid: 'a', cam: 1, exp: Date.now() - 1, scp: 'live' }))).toBeNull();
    expect(new StreamTokenSigner().verify(t)).toBeNull(); // key rotates per process
  });
  it('pairing codes are normalized', () => {
    const c = pairingCode();
    expect(c).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(normalizePairingCode(c.toLowerCase().replace('-', ' '))).toBe(c);
  });
});

describe('secret box', () => {
  it('round-trips and authenticates AAD', () => {
    const box = new SecretBox(crypto.randomBytes(32));
    const enc = box.encrypt('{"username":"u","password":"p@ss"}', 'camera:1');
    expect(enc).not.toContain('p@ss');
    expect(box.decrypt(enc, 'camera:1')).toContain('p@ss');
    expect(() => box.decrypt(enc, 'camera:2')).toThrow();
  });
});

describe('redaction', () => {
  it('removes credentials from URLs and key/value pairs', () => {
    const s = redactSecrets('ffmpeg -i rtsp://admin:hunter2@10.0.0.5:554/s1 password=abc Authorization: Bearer xyz.abc');
    expect(s).not.toContain('hunter2');
    expect(s).not.toContain('admin:');
    expect(s).not.toContain('abc ');
    expect(s).not.toContain('xyz');
    expect(stripUrlCredentials('rtsp://a:b@h/x')).toBe('rtsp://h/x');
    expect(withUrlCredentials('rtsp://h:554/x', 'us er', 'p@ss:w/d')).toBe('rtsp://us%20er:p%40ss%3Aw%2Fd@h:554/x');
  });
});

describe('timezones', () => {
  it('computes offsets across DST (America/New_York)', () => {
    expect(offsetMinutes('America/New_York', Date.UTC(2026, 0, 15, 12))).toBe(-300);
    expect(offsetMinutes('America/New_York', Date.UTC(2026, 6, 15, 12))).toBe(-240);
    const tr = offsetTransitions('America/New_York', Date.UTC(2026, 2, 7), Date.UTC(2026, 2, 10));
    expect(tr).toHaveLength(1);
    // 2026-03-08 02:00 EST = 07:00 UTC
    expect(tr[0]!.at).toBe(Date.UTC(2026, 2, 8, 7, 0, 0));
    expect(tr[0]!.offset).toBe(-240);
  });
  it('handles half-hour zones and no-DST zones', () => {
    expect(offsetMinutes('Asia/Kolkata', Date.now())).toBe(330);
    expect(offsetTransitions('Asia/Kolkata', Date.UTC(2026, 0, 1), Date.UTC(2026, 11, 31))).toHaveLength(0);
  });
  it('evaluates schedules in local time incl. crossing midnight', () => {
    const tz = 'Europe/London';
    // Mon 2026-06-01 23:30 BST = 22:30 UTC
    const monLate = Date.UTC(2026, 5, 1, 22, 30);
    expect(localParts(tz, monLate).weekday).toBe(1);
    expect(inSchedule([{ day: 1, start: '22:00', end: '06:00' }], tz, monLate)).toBe(true);
    // Tue 05:00 BST
    expect(inSchedule([{ day: 1, start: '22:00', end: '06:00' }], tz, Date.UTC(2026, 5, 2, 4, 0))).toBe(true);
    expect(inSchedule([{ day: 1, start: '22:00', end: '06:00' }], tz, Date.UTC(2026, 5, 2, 6, 0))).toBe(false);
    expect(inSchedule([{ day: 2, start: '09:00', end: '17:00' }], tz, Date.UTC(2026, 5, 2, 8, 0))).toBe(true); // 09:00 BST
  });
  it('round-trips UTC stamps', () => {
    const t = Date.UTC(2026, 10, 1, 1, 2, 3);
    expect(utcStamp(t)).toBe('20261101T010203Z');
    expect(parseUtcStamp('20261101T010203Z')).toBe(t);
  });
});

describe('ffmpeg arguments', () => {
  it('builds tee recording + isolated live output with copy', () => {
    const a = buildFfmpegArgs({
      input: { args: ['-i', 'rtsp://u:p@h/s'], mustEncode: false, stdin: false },
      encode: null, record: { incomingDir: 'C:\\NVR Data\\cam-1\\incoming', segmentSeconds: 300 }, live: { dir: '/live/cam-1' }, motion: null,
    });
    const tee = a[a.indexOf('tee') + 1]!;
    expect(a).toContain('copy');
    expect(tee).toContain('segment_time=300');
    expect(tee).toContain('C:/NVR Data/cam-1/incoming/%Y%m%dT%H%M%SZ.ts');
    expect(tee).toContain('onfail=ignore');
    expect(a).not.toContain('-skip_frame');
  });
  it('adds keyframe-only motion branch when copying', () => {
    const a = buildFfmpegArgs({ input: { args: ['-i', 'x'], mustEncode: false, stdin: false }, encode: null, record: null, live: { dir: '/l' }, motion: { keyframesOnly: true } });
    expect(a.slice(0, a.indexOf('-i'))).toContain('-skip_frame');
    expect(a.at(-1)).toBe('pipe:1');
    expect(a[a.indexOf('tee') + 1]).not.toContain('f=segment');
  });
  it('never skips frames when encoding', () => {
    const a = buildFfmpegArgs({ input: { args: ['-i', 'x'], mustEncode: true, stdin: false, fps: 30 }, encode: { encoder: 'libx264', bitrateKbps: 2000, maxWidth: 1280 }, record: null, live: { dir: '/l' }, motion: { keyframesOnly: true } });
    expect(a).not.toContain('-skip_frame');
    expect(a).toContain('libx264');
    expect(a[a.indexOf('-g') + 1]).toBe('60');
  });
  it('escapes tee special characters', () => {
    expect(teeEscape("C:\\a|b[c]'d")).toBe("C:/a\\|b\\[c\\]\\'d");
  });
  it('parses ffmpeg versions and picks the filter-script option', () => {
    expect(parseFfmpegMajor('ffmpeg version 6.1.1-3ubuntu5 Copyright')).toBe(6);
    expect(parseFfmpegMajor('ffmpeg version n8.1-12-gabc Copyright')).toBe(8);
    expect(parseFfmpegMajor('ffmpeg version N-118000-g123 Copyright')).toBe(99);
    expect(filterScriptArgs({ major: 6 }, 'f')).toEqual(['-filter_script:v', 'f']);
    expect(filterScriptArgs({ major: 8 }, 'f')).toEqual(['-/filter:v', 'f']);
  });
  it('classifies common failures', () => {
    expect(classifyFfmpegError('method DESCRIBE failed: 401 Unauthorized')?.code).toBe('auth');
    expect(classifyFfmpegError('Connection to tcp://10.0.0.9:554 failed: Connection refused')?.code).toBe('refused');
    expect(classifyFfmpegError('Could not find video device with name [X] among source devices')?.code).toBe('device_missing');
  });
});

describe('motion detector', () => {
  it('detects motion and ignores whole-scene changes', () => {
    const md = new MotionDetector(60, 1, 1000);
    const events: string[] = [];
    md.on('start', () => events.push('start'));
    md.on('end', () => events.push('end'));
    const base = Buffer.alloc(MOTION_FRAME_BYTES, 50);
    md.frame(base, 0);
    md.frame(Buffer.alloc(MOTION_FRAME_BYTES, 200), 100); // lights on: scene change
    expect(events).toEqual([]);
    const moved = Buffer.alloc(MOTION_FRAME_BYTES, 200);
    moved.fill(30, 0, 300); // ~13% of pixels change
    md.frame(moved, 200);
    expect(events).toEqual(['start']);
    md.frame(moved, 500);
    md.frame(moved, 2000);
    expect(events).toEqual(['start', 'end']);
  });
});

describe('parsers', () => {
  it('parses DirectShow device lists (old and new ffmpeg formats)', () => {
    const newer = '[dshow @ 0x1] "Integrated Camera" (video)\n[dshow @ 0x1]   Alternative name "@device_pnp_..."\n[dshow @ 0x1] "Microphone (Realtek)" (audio)';
    expect(parseDshowList(newer)).toEqual([{ id: '@device_pnp_...', name: 'Integrated Camera', api: 'dshow' }]);
    const older = '[dshow @ 0x1] DirectShow video devices (some may be both video and audio devices)\n[dshow @ 0x1]  "USB2.0 HD UVC WebCam"\n[dshow @ 0x1] DirectShow audio devices\n[dshow @ 0x1]  "Mic"';
    expect(parseDshowList(older).map((d) => d.id)).toEqual(['USB2.0 HD UVC WebCam']);
  });
  it('gives identical webcams unique ids and numbered names', () => {
    const out = [
      '[dshow @ 0x1] "USB Camera" (video)',
      '[dshow @ 0x1]   Alternative name "@device_pnp_\\\\?\\usb#vid_0c45&pid_6366&mi_00#7&aaa&0&0000#{65e8773d}\\global"',
      '[dshow @ 0x1] "USB Camera" (video)',
      '[dshow @ 0x1]   Alternative name "@device_pnp_\\\\?\\usb#vid_0c45&pid_6366&mi_00#7&bbb&0&0000#{65e8773d}\\global"',
      '[dshow @ 0x1] "Microphone (USB Camera)" (audio)',
      '[dshow @ 0x1]   Alternative name "@device_cm_{33D9A762}\\wave_{ABC}"',
    ].join('\r\n');
    const d = parseDshowList(out);
    expect(d.map((x) => x.name)).toEqual(['USB Camera #1', 'USB Camera #2']);
    expect(d[0]!.id).toContain('#7&aaa&');
    expect(d[1]!.id).toContain('#7&bbb&');
    expect(new Set(d.map((x) => x.id)).size).toBe(2);
    expect(classifyFfmpegError('[dshow @ 0x1] Could not run graph (sometimes caused by a device already in use by other application)')?.code).toBe('usb_bandwidth');
  });
  it('parses recording names', () => {
    expect(StorageLayout.parseRecordingName('20261101T010000Z_20261101T010500Z.mp4')).toEqual({ startMs: Date.UTC(2026, 10, 1, 1), endMs: Date.UTC(2026, 10, 1, 1, 5) });
    expect(StorageLayout.parseRecordingName('../../etc/passwd')).toBeNull();
  });
  it('blocks path traversal out of storage', () => {
    const l = new StorageLayout('/data/nvr', '/tmp/live');
    expect(() => l.abs('../etc/passwd')).toThrow();
    expect(l.abs('cameras/cam-1/x.mp4')).toBe('/data/nvr/cameras/cam-1/x.mp4');
  });
  it('parses WS-Discovery ProbeMatches', () => {
    const xml = `<?xml version="1.0"?><SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery"><SOAP-ENV:Body><d:ProbeMatches><d:ProbeMatch><d:Types>dn:NetworkVideoTransmitter</d:Types><d:Scopes>onvif://www.onvif.org/name/Front%20Door onvif://www.onvif.org/hardware/IPC-123</d:Scopes><d:XAddrs>http://192.168.1.20/onvif/device_service</d:XAddrs></d:ProbeMatch></d:ProbeMatches></SOAP-ENV:Body></SOAP-ENV:Envelope>`;
    const d = parseProbeMatch(xml, '192.168.1.20');
    expect(d?.name).toBe('Front Door');
    expect(d?.hardware).toBe('IPC-123');
    expect(d?.xaddrs).toEqual(['http://192.168.1.20/onvif/device_service']);
  });
});
