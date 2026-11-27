// Assembles the files the Windows installer ships: the built NVR service
// with production dependencies, and the built web UI.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, '..');
const root = path.resolve(desktop, '../..');
const out = path.join(desktop, 'build', 'resources');

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'service'), { recursive: true });

execSync('npm run build -w packages/nvr-service', { cwd: root, stdio: 'inherit' });
execSync('npm run build -w packages/web', { cwd: root, stdio: 'inherit' });

const svcSrc = path.join(root, 'packages', 'nvr-service');
fs.cpSync(path.join(svcSrc, 'dist'), path.join(out, 'service', 'dist'), { recursive: true });
const pkg = JSON.parse(fs.readFileSync(path.join(svcSrc, 'package.json'), 'utf8'));
fs.writeFileSync(path.join(out, 'service', 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version, type: 'module', private: true, dependencies: pkg.dependencies }, null, 2));
// Pure-JS dependencies only (no native modules), so installing on Linux/macOS for a Windows target is safe.
execSync('npm install --omit=dev --no-audit --no-fund --ignore-scripts', { cwd: path.join(out, 'service'), stdio: 'inherit' });
fs.cpSync(path.join(root, 'packages', 'web', 'dist'), path.join(out, 'web'), { recursive: true });

for (const d of ['vendor/node', 'vendor/ffmpeg']) {
  const p = path.join(desktop, d);
  fs.mkdirSync(p, { recursive: true });
  const files = fs.readdirSync(p);
  if (!files.some((f) => /^(node|ffmpeg)(\.exe)?$/.test(f))) {
    console.warn(`WARNING: ${d} is empty. Run "npm run fetch:windows-runtime" (or place node.exe / ffmpeg.exe + ffprobe.exe there) before building the installer.`);
  }
}
console.log('resources prepared in', out);
