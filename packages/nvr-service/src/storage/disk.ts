import fs from 'node:fs';

export interface DiskUsage { totalBytes: number; freeBytes: number; usedBytes: number }

export async function diskUsage(dir: string): Promise<DiskUsage | null> {
  try {
    const s = await fs.promises.statfs(dir);
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    return { totalBytes: total, freeBytes: free, usedBytes: total - s.bfree * s.bsize };
  } catch {
    return null;
  }
}

export const GB = 1024 ** 3;
