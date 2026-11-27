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
// electron-builder never copies node_modules from extraResources, so the service is
// bundled with its dependencies into a single ESM file (all dependencies are pure JS).
const { build } = await import('esbuild');
await build({
  entryPoints: [path.join(svcSrc, 'dist', 'index.js')],
  outfile: path.join(out, 'service', 'dist', 'index.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // ws: optional native accelerators are loaded in try/catch
  external: ['bufferutil', 'utf-8-validate'],
  banner: { js: "import { createRequire as __ftCreateRequire } from 'node:module'; const require = __ftCreateRequire(import.meta.url);" },
  logLevel: 'warning',
});
fs.writeFileSync(path.join(out, 'service', 'package.json'), JSON.stringify({ name: '@ft/nvr-service-bundle', private: true, type: 'module' }, null, 2));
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
