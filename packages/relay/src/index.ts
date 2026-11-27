import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRelay, hashSecret, type RelayConfig } from './server.js';

const cmd = process.argv[2];
if (cmd === 'gen-secret') {
  const secret = crypto.randomBytes(32).toString('base64url');
  console.log(`Relay secret (enter in Fleet Tracker → Settings → Remote relay):\n  ${secret}\n`);
  console.log(`Add to the relay config (secretSha256):\n  ${hashSecret(secret)}`);
  process.exit(0);
}

const file = process.env.RELAY_CONFIG ?? 'relay.config.json';
if (!fs.existsSync(file)) {
  console.error(`Config file ${file} not found. See packages/relay/relay.config.example.json`);
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(file, 'utf8')) as RelayConfig;
if (!cfg.tls) console.warn('WARNING: no TLS configured. Only run without TLS behind a reverse proxy that terminates HTTPS (e.g. Caddy).');
const relay = createRelay({ ...cfg, log: (m, e) => console.log(new Date().toISOString(), m, e ? JSON.stringify(e) : '') });
relay.server.listen(cfg.port, cfg.host, () => console.log(`DE-TECH-TIVE Fleet Tracker relay listening on ${cfg.host}:${cfg.port}`));
const stop = () => void relay.close().then(() => process.exit(0));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
