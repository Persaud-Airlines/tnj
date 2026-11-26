import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * Secret storage.
 *
 * A random 256-bit master key encrypts camera credentials, the TLS private key
 * and other secrets with AES-256-GCM before they are written to the database.
 * The master key itself is protected by the OS:
 *   - Windows: DPAPI (CurrentUser scope) via Windows PowerShell's ProtectedData.
 *   - Linux:   libsecret (secret-tool) when available.
 *   - Fallback: a file readable only by the service account (0600), flagged
 *     in Diagnostics as weaker protection.
 */
export type KeyProtection = 'dpapi' | 'libsecret' | 'file' | 'env';

export interface MasterKey {
  key: Buffer;
  protection: KeyProtection;
}

function runPowerShell(script: string, input: string): string {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    input,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  if (r.status !== 0) throw new Error(`DPAPI call failed: ${(r.stderr || '').trim().slice(0, 300)}`);
  return r.stdout.trim();
}

const PS_PROTECT =
  "Add-Type -AssemblyName System.Security; $in=[Console]::In.ReadToEnd().Trim(); " +
  "[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect([Convert]::FromBase64String($in),$null,'CurrentUser'))";
const PS_UNPROTECT =
  "Add-Type -AssemblyName System.Security; $in=[Console]::In.ReadToEnd().Trim(); " +
  "[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($in),$null,'CurrentUser'))";

function hasSecretTool(): boolean {
  const r = spawnSync('secret-tool', ['--version'], { encoding: 'utf8' });
  return r.status === 0 && !!process.env.DBUS_SESSION_BUS_ADDRESS;
}

export function loadOrCreateMasterKey(dataDir: string): MasterKey {
  if (process.env.FT_MASTER_KEY) {
    const key = Buffer.from(process.env.FT_MASTER_KEY, 'base64');
    if (key.length !== 32) throw new Error('FT_MASTER_KEY must be 32 bytes, base64-encoded');
    return { key, protection: 'env' };
  }
  const dir = path.join(dataDir, 'keys');
  fs.mkdirSync(dir, { recursive: true });

  if (process.platform === 'win32') {
    const file = path.join(dir, 'masterkey.dpapi');
    if (fs.existsSync(file)) {
      const key = Buffer.from(runPowerShell(PS_UNPROTECT, fs.readFileSync(file, 'utf8')), 'base64');
      return { key, protection: 'dpapi' };
    }
    const key = crypto.randomBytes(32);
    fs.writeFileSync(file, runPowerShell(PS_PROTECT, key.toString('base64')), { mode: 0o600 });
    return { key, protection: 'dpapi' };
  }

  if (hasSecretTool()) {
    const attrs = ['application', 'detechtive-fleet-tracker', 'datadir', dataDir];
    const got = spawnSync('secret-tool', ['lookup', ...attrs], { encoding: 'utf8' });
    if (got.status === 0 && got.stdout.trim()) return { key: Buffer.from(got.stdout.trim(), 'base64'), protection: 'libsecret' };
    const key = crypto.randomBytes(32);
    const st = spawnSync('secret-tool', ['store', '--label=DE-TECH-TIVE Fleet Tracker master key', ...attrs], {
      input: key.toString('base64'), encoding: 'utf8',
    });
    if (st.status === 0) return { key, protection: 'libsecret' };
  }

  const file = path.join(dir, 'masterkey.bin');
  if (fs.existsSync(file)) return { key: fs.readFileSync(file), protection: 'file' };
  const key = crypto.randomBytes(32);
  fs.writeFileSync(file, key, { mode: 0o600 });
  return { key, protection: 'file' };
}

export class SecretBox {
  constructor(private readonly key: Buffer) {}

  encrypt(plain: string, aad = ''): string {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    if (aad) c.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
  }

  decrypt(blob: string, aad = ''): string {
    const [v, ivB, tagB, ctB] = blob.split(':');
    if (v !== 'v1' || !ivB || !tagB || ctB === undefined) throw new Error('Unsupported secret format');
    const d = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(ivB, 'base64'));
    if (aad) d.setAAD(Buffer.from(aad));
    d.setAuthTag(Buffer.from(tagB, 'base64'));
    return Buffer.concat([d.update(Buffer.from(ctB, 'base64')), d.final()]).toString('utf8');
  }
}
