/**
 * DEVELOPMENT/TEST HARNESS — NOT A PRODUCT FEATURE.
 *
 * Runs the real NVR service (real API, recording pipeline, storage and UI)
 * but maps camera URLs on the reserved host "fixture.test" to ffmpeg's
 * synthetic test pattern so the UI can be exercised without camera hardware.
 * Any other camera URL is handled normally. Never ship or document this as a
 * camera source.
 *
 *   FT_DATA_DIR=/tmp/ft-dev npx tsx test/harness.ts
 */
import pino from 'pino';
import { buildServer } from '../src/api/server.js';
import { createApp, startPipeline } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { fixtureInput } from './helpers.js';
import { loadOrCreateTls } from '../src/security/tls.js';

const config = loadConfig();
const logger = pino({ level: process.env.FT_LOG_LEVEL ?? 'info' });
const ctx = await createApp(config, logger, { inputOverride: fixtureInput });
const app = await buildServer(ctx, 'loopback', config.httpPort);
await app.listen({ host: '127.0.0.1', port: config.httpPort });
if (ctx.setupToken) process.stdout.write(`SETUP_TOKEN=${ctx.setupToken}\n`);
process.stdout.write(`HARNESS_READY http://127.0.0.1:${config.httpPort}/\n`);
if (process.env.FT_HARNESS_LAN === '1') {
  // Also serve HTTPS like the real service does when "LAN access" is enabled (used by the Android integration test).
  const tls = loadOrCreateTls(config.dataDir, ctx.box, []);
  ctx.tlsFingerprint = tls.fingerprint;
  const lan = await buildServer(ctx, 'lan', config.httpsPort, { https: { key: tls.key, cert: tls.cert } } as never);
  await lan.listen({ host: '127.0.0.1', port: config.httpsPort });
  process.stdout.write(`HARNESS_LAN https://127.0.0.1:${config.httpsPort} fp=${tls.fingerprint}\n`);
}
await startPipeline(ctx);
const stop = async () => { await app.close(); await ctx.close(); process.exit(0); };
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
