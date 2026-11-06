import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";

/**
 * On-disk webhook-secret cache with the same hardening as the PHP/Python SDKs:
 *  - refuses symlinks, files owned by another user, and group/world-writable files
 *    (a planted secret would let a local attacker forge signed webhooks);
 *  - writes atomically via an exclusive 0600 temp file + rename (never follows a symlink);
 *  - a ".miss" marker backs off failed fetches for 60s across processes.
 */

const FILE = "feedple-webhook-secret.json";
const MISS_BACKOFF_MS = 60_000;

export const cachePath = (dir: string): string => path.join(dir, FILE);

export function readCachedSecret(dir: string, log?: (m: string) => void): string | null {
  const file = cachePath(dir);
  try {
    if (process.platform !== "win32") {
      const st = fs.lstatSync(file);
      const uid = typeof process.geteuid === "function" ? process.geteuid() : st.uid;
      if (st.isSymbolicLink() || st.uid !== uid || (st.mode & 0o022) !== 0) {
        log?.(`Feedple: ignoring insecure webhook secret cache ${file} (symlink, not owned by this user, or group/world-writable)`);
        return null;
      }
    }
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    return parsed && typeof parsed.webhook_secret === "string" && parsed.webhook_secret ? parsed.webhook_secret : null;
  } catch {
    return null;
  }
}

export function saveCachedSecret(dir: string, secret: string): void {
  const file = cachePath(dir);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ webhook_secret: secret, updated_at: new Date().toISOString() }, null, 2));
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

export function recentlyMissed(dir: string, now = Date.now()): boolean {
  try {
    return now - fs.statSync(cachePath(dir) + ".miss").mtimeMs < MISS_BACKOFF_MS;
  } catch {
    return false;
  }
}

export function markMiss(dir: string): void {
  try { fs.writeFileSync(cachePath(dir) + ".miss", String(Date.now()), { mode: 0o600 }); } catch { /* ignore */ }
}

export function clearMiss(dir: string): void {
  try { fs.unlinkSync(cachePath(dir) + ".miss"); } catch { /* ignore */ }
}
