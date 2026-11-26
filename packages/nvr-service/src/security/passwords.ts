import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt) as (pw: crypto.BinaryLike, salt: crypto.BinaryLike, keylen: number, opts: crypto.ScryptOptions) => Promise<Buffer>;

// OWASP-recommended scrypt work factor (N=2^17, r=8, p=1) needs 128 MiB; we use
// N=2^16 (64 MiB) to keep login latency reasonable on modest NVR hardware.
const N = 1 << 16;
const R = 8;
const P = 1;
const KEYLEN = 32;
const MAXMEM = 256 * 1024 * 1024;

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password.normalize('NFKC'), salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, hashB64] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(hashB64, 'base64');
  const actual = await scrypt(password.normalize('NFKC'), Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: MAXMEM,
  });
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/** A dummy hash used to equalize timing when the username does not exist. */
let dummyHash: Promise<string> | null = null;
export function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword(crypto.randomBytes(16).toString('hex'));
  return dummyHash;
}

export function validatePasswordPolicy(password: string, username: string): string | null {
  if (password.length < 10) return 'Password must be at least 10 characters.';
  if (password.length > 256) return 'Password is too long.';
  if (password.toLowerCase().includes(username.toLowerCase()) && username.length >= 3) {
    return 'Password must not contain the username.';
  }
  const common = ['password', '1234567890', 'qwertyuiop', 'admin12345', 'letmein123'];
  if (common.some((c) => password.toLowerCase().includes(c))) return 'Password is too common.';
  return null;
}
