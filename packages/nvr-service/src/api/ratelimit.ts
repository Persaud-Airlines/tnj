import { HttpError } from './http.js';

/** Fixed-window in-memory rate limiter (per process). */
export class RateLimiter {
  private hits = new Map<string, { n: number; reset: number }>();

  hit(key: string, max: number, windowMs: number): void {
    const now = Date.now();
    const h = this.hits.get(key);
    if (!h || h.reset < now) {
      this.hits.set(key, { n: 1, reset: now + windowMs });
      if (this.hits.size > 10000) this.sweep(now);
      return;
    }
    h.n++;
    if (h.n > max) throw new HttpError(429, 'Too many requests. Please wait a moment and try again.', 'rate_limited');
  }

  private sweep(now: number): void {
    for (const [k, v] of this.hits) if (v.reset < now) this.hits.delete(k);
  }
}
