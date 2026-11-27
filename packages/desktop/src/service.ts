import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export interface ServiceLaunch {
  nodePath: string;
  entry: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export function probeHealth(port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', headers: { host: `127.0.0.1:${port}` }, timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

/**
 * Supervises the NVR service process. The service is a separate process so
 * a UI crash never interrupts recording, and a service crash is restarted
 * automatically. If a Windows Service instance is already listening, the
 * desktop app simply attaches to it.
 */
export class ServiceSupervisor extends EventEmitter {
  private child: ChildProcess | null = null;
  private stopping = false;
  private restarts = 0;
  attached = false;

  constructor(private readonly launch: ServiceLaunch, private readonly port: number, private readonly logFile: string) { super(); }

  async start(): Promise<void> {
    if (await probeHealth(this.port)) {
      this.attached = true;
      this.emit('ready');
      return;
    }
    this.spawn();
    const until = Date.now() + 60_000;
    while (Date.now() < until) {
      if (await probeHealth(this.port)) { this.emit('ready'); return; }
      if (!this.child) break;
      await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error(`The recording service did not start. See ${this.logFile}`);
  }

  private spawn(): void {
    fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
    const out = fs.openSync(this.logFile, 'a');
    const child = spawn(this.launch.nodePath, ['--disable-warning=ExperimentalWarning', this.launch.entry], {
      cwd: this.launch.cwd,
      env: this.launch.env,
      windowsHide: true,
      stdio: ['ignore', out, out, 'ipc'],
    });
    this.child = child;
    child.on('exit', (code, signal) => {
      fs.closeSync(out);
      this.child = null;
      if (this.stopping) return;
      this.restarts++;
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.restarts, 5));
      this.emit('crashed', { code, signal, delay });
      setTimeout(() => { if (!this.stopping) this.spawn(); }, delay);
    });
  }

  get running(): boolean { return this.attached || !!this.child; }

  /** Ask the service to finalize recordings and exit; force-kill after the grace period. */
  async stop(graceMs = 30_000): Promise<void> {
    this.stopping = true;
    const c = this.child;
    if (!c) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { c.kill(); resolve(); }, graceMs);
      c.once('exit', () => { clearTimeout(t); resolve(); });
      try { c.send('shutdown'); } catch { c.kill(); }
    });
  }
}
