// Downloads the Windows runtime components bundled by the installer and
// verifies them against published SHA-256 checksums:
//   vendor/node/node.exe                  Node.js LTS (runs the NVR service)
//   vendor/ffmpeg/{ffmpeg,ffprobe}.exe    FFmpeg (LGPL build by default — see THIRD_PARTY_NOTICES.md)
//
// Override sources with FT_NODE_VERSION, FT_FFMPEG_ZIP_URL and FT_FFMPEG_SHA256.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE_VERSION = process.env.FT_NODE_VERSION ?? 'v22.20.0';
// BtbN "lgpl" builds exclude GPL components (no libx264). On Windows, H.264
// encoding for USB cameras then uses Media Foundation (h264_mf) or a GPU encoder.
const FFMPEG_ZIP = process.env.FT_FFMPEG_ZIP_URL ?? 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n8.1-latest-win64-lgpl-8.1.zip';

async function download(url, dest) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}
const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-runtime-'));

// Node.js
const nodeDir = path.join(desktop, 'vendor', 'node');
fs.mkdirSync(nodeDir, { recursive: true });
const nodeUrl = `https://nodejs.org/dist/${NODE_VERSION}/win-x64/node.exe`;
const sums = await (await fetch(`https://nodejs.org/dist/${NODE_VERSION}/SHASUMS256.txt`)).text();
const expected = sums.split('\n').find((l) => l.endsWith(' win-x64/node.exe'))?.split(/\s+/)[0];
await download(nodeUrl, path.join(tmp, 'node.exe'));
if (!expected || sha256(path.join(tmp, 'node.exe')) !== expected) throw new Error('node.exe checksum mismatch');
fs.copyFileSync(path.join(tmp, 'node.exe'), path.join(nodeDir, 'node.exe'));
console.log('node.exe', NODE_VERSION, 'verified');

// FFmpeg
const ffDir = path.join(desktop, 'vendor', 'ffmpeg');
fs.mkdirSync(ffDir, { recursive: true });
const zip = path.join(tmp, 'ffmpeg.zip');
await download(FFMPEG_ZIP, zip);
if (process.env.FT_FFMPEG_SHA256 && sha256(zip) !== process.env.FT_FFMPEG_SHA256) throw new Error('ffmpeg zip checksum mismatch');
if (!process.env.FT_FFMPEG_SHA256) console.warn('WARNING: FT_FFMPEG_SHA256 not set; pin the checksum for reproducible, verified release builds.');
execFileSync(process.platform === 'win32' ? 'tar' : 'unzip', process.platform === 'win32' ? ['-xf', zip, '-C', tmp] : ['-q', zip, '-d', tmp]);
const find = (dir, name) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const r = find(p, name); if (r) return r; } else if (e.name === name) return p;
  }
  return null;
};
for (const exe of ['ffmpeg.exe', 'ffprobe.exe']) {
  const f = find(tmp, exe);
  if (!f) throw new Error(`${exe} not found in archive`);
  fs.copyFileSync(f, path.join(ffDir, exe));
}
const lic = find(tmp, 'LICENSE.txt');
if (lic) fs.copyFileSync(lic, path.join(ffDir, 'LICENSE.txt'));
console.log('ffmpeg.exe / ffprobe.exe extracted from', FFMPEG_ZIP);
