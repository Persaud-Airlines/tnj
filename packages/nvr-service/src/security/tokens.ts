import crypto from 'node:crypto';

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** Human-friendly pairing code: 8 chars from an unambiguous alphabet, shown as XXXX-XXXX. */
const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function pairingCode(): string {
  const bytes = crypto.randomBytes(8);
  let s = '';
  for (const b of bytes) s += PAIR_ALPHABET[b % PAIR_ALPHABET.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
export function normalizePairingCode(code: string): string {
  const s = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : s;
}

export interface StreamClaims {
  /** session id hash */
  sid: string;
  /** camera id */
  cam: number;
  /** expiry, epoch ms */
  exp: number;
  /** scope */
  scp: 'live' | 'rec' | 'export';
}

/**
 * Short-lived, camera-scoped stream tokens (HMAC-SHA256). They are bound to a
 * session, so logging out or revoking the session invalidates them, and the
 * signing key is regenerated each time the service starts.
 */
export class StreamTokenSigner {
  private readonly key = crypto.randomBytes(32);

  sign(claims: StreamClaims): string {
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const mac = crypto.createHmac('sha256', this.key).update(body).digest('base64url');
    return `${body}.${mac}`;
  }

  verify(token: string, now = Date.now()): StreamClaims | null {
    const [body, mac] = token.split('.');
    if (!body || !mac) return null;
    const expected = crypto.createHmac('sha256', this.key).update(body).digest('base64url');
    if (!safeEqual(mac, expected)) return null;
    try {
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as StreamClaims;
      if (typeof claims.exp !== 'number' || claims.exp < now) return null;
      return claims;
    } catch {
      return null;
    }
  }
}
