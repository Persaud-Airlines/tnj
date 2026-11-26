import { z } from 'zod';
import type { Db } from '../db/index.js';
import { hashPassword, validatePasswordPolicy } from '../security/passwords.js';

export const Role = z.enum(['admin', 'operator', 'viewer']);
export type Role = z.infer<typeof Role>;

export const UserPreferences = z.object({
  timezone: z.string().optional(),
  hour12: z.boolean().optional(),
  timestampPosition: z.enum(['top-left', 'top-right', 'bottom-left', 'bottom-right']).optional(),
  layout: z.enum(['1', '4', '9', '16']).optional(),
}).strict();
export type UserPreferences = z.infer<typeof UserPreferences>;

export interface User {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  /** Admins always see all cameras; others only see granted cameras unless allCameras is set. */
  allCameras: boolean;
  disabled: boolean;
  preferences: UserPreferences;
  cameraIds: number[];
  createdAt: number;
  lastLoginAt: number | null;
}

interface UserRow {
  id: number; username: string; display_name: string; password_hash: string; role: Role; all_cameras: number; disabled: number;
  preferences: string; failed_attempts: number; locked_until: number; password_changed_at: number; created_at: number; last_login_at: number | null;
}

export class PolicyError extends Error {}

export class UserRepo {
  constructor(private readonly db: Db) {}

  private toUser(r: UserRow): User {
    const cams = this.db.all<{ camera_id: number }>('SELECT camera_id FROM user_cameras WHERE user_id = ? ORDER BY camera_id', r.id);
    let prefs: UserPreferences = {};
    try { prefs = UserPreferences.parse(JSON.parse(r.preferences)); } catch { /* reset invalid */ }
    return {
      id: r.id, username: r.username, displayName: r.display_name, role: r.role, allCameras: !!r.all_cameras || r.role === 'admin',
      disabled: !!r.disabled, preferences: prefs, cameraIds: cams.map((c) => c.camera_id), createdAt: r.created_at, lastLoginAt: r.last_login_at,
    };
  }

  count(): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')?.n ?? 0;
  }

  adminCount(): number {
    return this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0")?.n ?? 0;
  }

  list(): User[] {
    return this.db.all<UserRow>('SELECT * FROM users ORDER BY username').map((r) => this.toUser(r));
  }

  get(id: number): User | undefined {
    const r = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', id);
    return r ? this.toUser(r) : undefined;
  }

  authRow(username: string): UserRow | undefined {
    return this.db.get<UserRow>('SELECT * FROM users WHERE username = ?', username);
  }

  async create(input: { username: string; displayName?: string; password: string; role: Role; allCameras?: boolean; cameraIds?: number[] }): Promise<User> {
    const username = input.username.trim();
    if (!/^[A-Za-z0-9._@-]{3,64}$/.test(username)) throw new PolicyError('Username must be 3–64 characters: letters, digits, . _ @ -');
    const policy = validatePasswordPolicy(input.password, username);
    if (policy) throw new PolicyError(policy);
    if (this.authRow(username)) throw new PolicyError('That username is already in use.');
    const hash = await hashPassword(input.password);
    const now = Date.now();
    const { lastInsertRowid: id } = this.db.run(
      'INSERT INTO users (username, display_name, password_hash, role, all_cameras, password_changed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      username, input.displayName ?? '', hash, input.role, input.allCameras ? 1 : 0, now, now,
    );
    this.setCameras(id, input.cameraIds ?? []);
    return this.get(id)!;
  }

  update(id: number, patch: { displayName?: string; role?: Role; allCameras?: boolean; disabled?: boolean; cameraIds?: number[] }): User {
    const u = this.get(id);
    if (!u) throw new PolicyError('User not found');
    const demoting = (patch.role && patch.role !== 'admin') || patch.disabled;
    if (u.role === 'admin' && !u.disabled && demoting && this.adminCount() <= 1) {
      throw new PolicyError('At least one enabled administrator account is required.');
    }
    this.db.run(
      'UPDATE users SET display_name = COALESCE(?, display_name), role = COALESCE(?, role), all_cameras = COALESCE(?, all_cameras), disabled = COALESCE(?, disabled) WHERE id = ?',
      patch.displayName ?? null, patch.role ?? null,
      patch.allCameras === undefined ? null : patch.allCameras ? 1 : 0,
      patch.disabled === undefined ? null : patch.disabled ? 1 : 0, id,
    );
    if (patch.cameraIds) this.setCameras(id, patch.cameraIds);
    if (patch.disabled || patch.role) this.db.run('DELETE FROM sessions WHERE user_id = ?', id);
    return this.get(id)!;
  }

  async setPassword(id: number, password: string): Promise<void> {
    const u = this.get(id);
    if (!u) throw new PolicyError('User not found');
    const policy = validatePasswordPolicy(password, u.username);
    if (policy) throw new PolicyError(policy);
    this.db.run('UPDATE users SET password_hash = ?, password_changed_at = ?, failed_attempts = 0, locked_until = 0 WHERE id = ?', await hashPassword(password), Date.now(), id);
  }

  setPreferences(id: number, prefs: UserPreferences): void {
    this.db.run('UPDATE users SET preferences = ? WHERE id = ?', JSON.stringify(UserPreferences.parse(prefs)), id);
  }

  setCameras(id: number, cameraIds: number[]): void {
    this.db.tx(() => {
      this.db.run('DELETE FROM user_cameras WHERE user_id = ?', id);
      for (const c of new Set(cameraIds)) {
        if (this.db.get('SELECT 1 FROM cameras WHERE id = ?', c)) this.db.run('INSERT INTO user_cameras (user_id, camera_id) VALUES (?, ?)', id, c);
      }
    });
  }

  delete(id: number): void {
    const u = this.get(id);
    if (u?.role === 'admin' && !u.disabled && this.adminCount() <= 1) throw new PolicyError('Cannot delete the last administrator.');
    this.db.run('DELETE FROM users WHERE id = ?', id);
  }

  recordFailure(id: number): void {
    const r = this.db.get<{ failed_attempts: number }>('SELECT failed_attempts FROM users WHERE id = ?', id);
    const n = (r?.failed_attempts ?? 0) + 1;
    // Lock after 5 failures; lock duration doubles per further failure, capped at 1h.
    const lockMs = n >= 5 ? Math.min(3600_000, 60_000 * 2 ** (n - 5)) : 0;
    this.db.run('UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?', n, lockMs ? Date.now() + lockMs : 0, id);
  }

  recordSuccess(id: number): void {
    this.db.run('UPDATE users SET failed_attempts = 0, locked_until = 0, last_login_at = ? WHERE id = ?', Date.now(), id);
  }

  canView(user: User, cameraId: number): boolean {
    return user.role === 'admin' || user.allCameras || user.cameraIds.includes(cameraId);
  }
}
