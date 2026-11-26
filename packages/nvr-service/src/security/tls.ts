import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import selfsigned from 'selfsigned';
import type { SecretBox } from './secrets.js';

export interface TlsMaterial {
  key: string;
  cert: string;
  /** SHA-256 of the DER certificate, lowercase hex (used for pinning by phones). */
  fingerprint: string;
  selfSigned: boolean;
  notAfter: string;
}

export function certFingerprint(certPem: string): string {
  const x = new crypto.X509Certificate(certPem);
  return crypto.createHash('sha256').update(x.raw).digest('hex');
}

export function localAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) {
      if (!ni.internal && (ni.family === 'IPv4' || ni.family === 'IPv6') && !ni.address.startsWith('fe80')) out.push(ni.address);
    }
  }
  return out;
}

/**
 * Loads a user-provided certificate (tls/custom.crt + tls/custom.key) if
 * present, otherwise a self-signed certificate generated on first use. The
 * private key is stored encrypted with the master key.
 */
export function loadOrCreateTls(dataDir: string, box: SecretBox, extraNames: string[] = []): TlsMaterial {
  const dir = path.join(dataDir, 'tls');
  fs.mkdirSync(dir, { recursive: true });
  const customCrt = path.join(dir, 'custom.crt');
  const customKey = path.join(dir, 'custom.key');
  if (fs.existsSync(customCrt) && fs.existsSync(customKey)) {
    const cert = fs.readFileSync(customCrt, 'utf8');
    const x = new crypto.X509Certificate(cert);
    return { cert, key: fs.readFileSync(customKey, 'utf8'), fingerprint: certFingerprint(cert), selfSigned: false, notAfter: x.validTo };
  }
  const crtFile = path.join(dir, 'selfsigned.crt');
  const keyFile = path.join(dir, 'selfsigned.key.enc');
  if (fs.existsSync(crtFile) && fs.existsSync(keyFile)) {
    const cert = fs.readFileSync(crtFile, 'utf8');
    const x = new crypto.X509Certificate(cert);
    if (new Date(x.validTo).getTime() > Date.now() + 30 * 86400000) {
      return { cert, key: box.decrypt(fs.readFileSync(keyFile, 'utf8'), 'tls'), fingerprint: certFingerprint(cert), selfSigned: true, notAfter: x.validTo };
    }
  }
  const hostname = os.hostname();
  const altNames: { type: number; value?: string; ip?: string }[] = [
    { type: 2, value: 'localhost' },
    { type: 2, value: hostname },
    { type: 7, ip: '127.0.0.1' },
    ...localAddresses().map((ip) => ({ type: 7, ip })),
    ...extraNames.map((value) => ({ type: 2, value })),
  ];
  const pems = selfsigned.generate([{ name: 'commonName', value: `DE-TECH-TIVE Fleet Tracker (${hostname})` }], {
    keySize: 2048,
    days: 825,
    algorithm: 'sha256',
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames },
    ],
  });
  fs.writeFileSync(crtFile, pems.cert);
  fs.writeFileSync(keyFile, box.encrypt(pems.private, 'tls'), { mode: 0o600 });
  const x = new crypto.X509Certificate(pems.cert);
  return { cert: pems.cert, key: pems.private, fingerprint: certFingerprint(pems.cert), selfSigned: true, notAfter: x.validTo };
}
