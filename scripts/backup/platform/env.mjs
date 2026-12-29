// platform/env.mjs — isolated platform adapters for the backup scheduler and
// worker. Everything operating-system-specific in the NEW application-level
// scheduler lives here (or behind these functions), so the rest of the
// scheduler/worker code stays platform-independent Node.js.
//
//   - loadAppEnv(): Next.js-compatible env loading for plain Node processes
//     (.env.local wins over .env, quoted values unquoted, no dotenv dep).
//   - resolvePaths(): default backup/log/config directories per-OS, always
//     overridable by the existing BACKUP_* environment variables.
//   - dbUrl(): the runtime PostgreSQL URL (DATABASE_URL), validated to be
//     present. The queue ALWAYS uses the same database the app uses.
//   - localPartsInTz(): timezone-safe wall-clock conversion (Asia/Kuwait).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Load .env.local (then .env) the way Next.js does, for plain node scripts. */
export function loadAppEnv(projectRoot) {
  const root = projectRoot || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  for (const name of [".env.local", ".env"]) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    try {
      // Node >= 20.6 (we run on 24). Throws if the file has CRLF issues; fall
      // back to manual parsing below in that case.
      process.loadEnvFile(file);
    } catch {
      for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
        if (!m) continue;
        let v = m[2].trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
        if (!(m[1] in process.env)) process.env[m[1]] = v;
      }
    }
    // .env.local wins: stop after the first file that exists and loaded.
    break;
  }
  return root;
}

/** OS-appropriate default directories, honouring existing BACKUP_* overrides. */
export function resolvePaths() {
  const isWindows = process.platform === "win32";
  const home = os.homedir();
  const base = process.env.BACKUP_OUTPUT_DIR || (isWindows ? "C:\\AL-NASSIM-Backups" : path.join(home, "AL-NASSIM-Backups"));
  return {
    platform: isWindows ? "win32" : process.platform,
    backupDir: base,
    logDir: process.env.BACKUP_LOG_DIR || path.join(base, "logs"),
    scheduleFile: process.env.BACKUP_SCHEDULE_FILE || path.join(base, "backup-schedule.json"),
    toolsDir: process.env.BACKUP_TOOLS_DIR || path.dirname(path.dirname(fileURLToPath(import.meta.url))),
  };
}

/** The PostgreSQL URL for the queue. Same database as the app (no fallback). */
export function dbUrl() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set — cannot reach the job queue database.");
  return url;
}

/**
 * Wall-clock parts of `when` in `timeZone` (IANA name, default Asia/Kuwait).
 * Kuwait has no DST; conversion still uses Intl so any future timezone works.
 */
export function localPartsInTz(when, timeZone = "Asia/Kuwait") {
  const d = new Date(when);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short",
  });
  const p = {};
  for (const part of fmt.formatToParts(d)) p[part.type] = part.value;
  return {
    year: Number(p.year), month: Number(p.month), day: Number(p.day),
    hour: p.hour === "24" ? 0 : Number(p.hour), minute: Number(p.minute), second: Number(p.second),
    weekday: p.weekday, // "Sun".."Sat"
  };
}

/** Build a UTC Date from a wall-clock time in `timeZone` (DST-safe enough
 * for fixed-offset zones; Kuwait is UTC+3 year-round). */
export function utcFromLocalInTz(y, mo, d, hh, mi, timeZone = "Asia/Kuwait") {
  // Guess by assuming the offset, then correct once via the formatted parts.
  let guess = Date.UTC(y, mo - 1, d, hh, mi);
  for (let i = 0; i < 2; i++) {
    const p = localPartsInTz(new Date(guess), timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const want = Date.UTC(y, mo - 1, d, hh, mi, 0);
    guess += want - asUtc;
  }
  return new Date(guess);
}
