import type { FastifyInstance } from 'fastify';
import { buildServer } from './api/server.js';
import { createApp, startPipeline, type AppContext } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { loadOrCreateTls } from './security/tls.js';
import { PRODUCT_NAME, SERVICE_VERSION } from './util/constants.js';
import { RelayClient } from './relay/client.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.dataDir, config.logLevel);
  logger.info({ version: SERVICE_VERSION, dataDir: config.dataDir }, `${PRODUCT_NAME} service starting`);
  const ctx = await createApp(config, logger);

  const loopback = await buildServer(ctx, 'loopback', config.httpPort);
  await loopback.listen({ host: config.httpHost, port: config.httpPort });
  logger.info(`local UI: http://127.0.0.1:${config.httpPort}/`);

  if (ctx.setupToken) {
    // Printed to the console only (not the log file) so the person installing can complete first-run setup.
    process.stdout.write(`\n  First-run setup code: ${ctx.setupToken}\n  Open http://127.0.0.1:${config.httpPort}/ on this computer to finish setup.\n\n`);
  }

  let lan: FastifyInstance | null = null;
  let relay: RelayClient | null = null;
  const applyNetwork = async (): Promise<void> => {
    const net = ctx.settings.get().network;
    if (net.lanEnabled && !lan) {
      const tls = loadOrCreateTls(config.dataDir, ctx.box, net.extraHostnames);
      ctx.tlsFingerprint = tls.fingerprint;
      lan = await buildServer(ctx, 'lan', config.httpsPort, { https: { key: tls.key, cert: tls.cert } } as never);
      await lan.listen({ host: net.lanBindAddress, port: config.httpsPort });
      logger.info({ fingerprint: tls.fingerprint }, `LAN HTTPS listener on port ${config.httpsPort}`);
    } else if (!net.lanEnabled && lan) {
      await lan.close();
      lan = null;
      ctx.tlsFingerprint = null;
      logger.info('LAN HTTPS listener stopped');
    }
    const r = ctx.settings.get().relay;
    if (r.enabled && r.url && !relay) {
      relay = new RelayClient(ctx, r.url, async () => buildServer(ctx, 'relay', 0));
      relay.start();
    } else if ((!r.enabled || !r.url) && relay) {
      relay.stop();
      relay = null;
    }
  };
  await applyNetwork();
  const onSettings = () => { applyNetwork().catch((e: Error) => logger.error({ err: e }, 'failed to apply network settings')); };
  loopback.server.on('ft:settings-changed', onSettings);
  ctx.settings.onChange((_s, key) => { if (key === 'network' || key === 'relay') onSettings(); });

  await startPipeline(ctx);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down — finalizing recordings');
    try {
      relay?.stop();
      await Promise.allSettled([loopback.close(), lan?.close()]);
      await ctx.close();
    } finally {
      logger.flush?.();
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  // Windows service wrappers and the desktop app request a stop via stdin "stop" or IPC.
  process.on('message', (m) => { if (m === 'shutdown') void shutdown('ipc'); });
  process.on('uncaughtException', (e) => { logger.fatal({ err: e }, 'uncaught exception'); void shutdown('uncaughtException'); });
  exportCtx = ctx;
}

export let exportCtx: AppContext | null = null;

main().catch((e: unknown) => {
  process.stderr.write(`Fatal: ${(e as Error).stack ?? String(e)}\n`);
  process.exit(1);
});
