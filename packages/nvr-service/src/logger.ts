import fs from 'node:fs';
import path from 'node:path';
import pino, { type Logger } from 'pino';
import { redactSecrets } from './util/redact.js';

const MAX_LOG_BYTES = 10 * 1024 * 1024;

function rotate(file: string): void {
  try {
    const st = fs.statSync(file);
    if (st.size < MAX_LOG_BYTES) return;
    for (let i = 4; i >= 1; i--) {
      const from = `${file}.${i}`;
      if (fs.existsSync(from)) fs.renameSync(from, `${file}.${i + 1}`);
    }
    fs.renameSync(file, `${file}.1`);
  } catch {
    /* no file yet */
  }
}

/**
 * Structured logger. Secrets are removed both by key (pino redact) and by
 * pattern (rtsp://user:pass@, Bearer tokens, password=...) in every message.
 */
export function createLogger(dataDir: string, level: string, toFile = true): Logger {
  const streams: pino.StreamEntry[] = [{ stream: process.stdout }];
  if (toFile) {
    const dir = path.join(dataDir, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'service.log');
    rotate(file);
    streams.push({ stream: pino.destination({ dest: file, sync: false, mkdir: true }) });
  }
  return pino(
    {
      level,
      redact: {
        paths: [
          'password', '*.password', 'token', '*.token', 'secret', '*.secret',
          'req.headers.authorization', 'req.headers.cookie', 'headers.authorization', 'headers.cookie',
          'res.headers["set-cookie"]',
        ],
        censor: '***',
      },
      hooks: {
        logMethod(args, method) {
          const cleaned = args.map((a) => (typeof a === 'string' ? redactSecrets(a) : a));
          return method.apply(this, cleaned as Parameters<typeof method>);
        },
      },
      serializers: {
        err: (e: Error) => ({ type: e.name, message: redactSecrets(e.message), stack: e.stack ? redactSecrets(e.stack) : undefined }),
        req: (req: { method?: string; url?: string; ip?: string }) => ({ method: req.method, url: redactSecrets((req.url ?? '').replace(/([?&]st=)[^&]+/, '$1***')), ip: req.ip }),
      },
    },
    pino.multistream(streams),
  );
}
