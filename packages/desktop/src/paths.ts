import os from 'node:os';
import path from 'node:path';

/** Must match packages/nvr-service/src/config.ts defaultDataDir(). */
export function dataDir(): string {
  if (process.env.FT_DATA_DIR) return process.env.FT_DATA_DIR;
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'DE-TECH-TIVE Fleet Tracker');
  }
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'DE-TECH-TIVE Fleet Tracker');
  return path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share'), 'detechtive-fleet-tracker');
}
