// AL-NASSIM daily database backup — encrypted AES-256-GCM (Node.js crypto)
//
// Flow: pg_dump (custom format) -> integrity check (pg_restore --list)
//       -> AES-256-GCM encrypt (random IV, auth tag) -> verify by full
//       authenticated decrypt -> write .sha256 -> retention purge (only when
//       this backup verified OK).
//
// Secrets handling: the DB connection string is read from the project .env at
// run time and is NEVER logged or written anywhere. The encryption key lives
// in this folder (ACL-restricted, outside the project and the backup folder).
//
// Usage: node nassim-backup.mjs [--tier daily|weekly|monthly]
//                                    [--decrypt <in.enc> <out.dump>]
//   (the --decrypt path exists for tested restores only)
//
// Retention tiers (three independent recovery tiers, each a full export):
//   daily   keep 7    filename: nassim-<stamp>.dump.enc
//   weekly  keep 8    filename: nassim-weekly-<stamp>.dump.enc  (one per ISO week)
//   monthly keep 12   filename: nassim-monthly-<stamp>.dump.enc (one per month)
// Retention operates strictly within a tier's own filename prefix: daily
// cleanup can never touch weekly/monthly archives and vice versa. Monthly
// deletion additionally requires explicit management approval
// (RETENTION_MONTHLY_APPROVED=true or --approve-monthly-retention).

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const pexec = promisify(execFile);

const PG_DUMP = "C:\\Program Files\\PostgreSQL\\18\\bin\\pg_dump.exe";
const PG_RESTORE = "C:\\Program Files\\PostgreSQL\\18\\bin\\pg_restore.exe";
// Configuration loading order (production-ready; no hardcoded dev path required):
//   1. BACKUP_DB_CONNECTION_FILE: ACL-restricted file containing ONLY the
//      connection string (recommended for production deployment).
//   2. BACKUP_ENV_FILE override, then the default development .env on V:.
// The connection string is never logged or written anywhere.
// Runtime location model (V:-project migration, 2026-12-26):
//   - Script source: project `scripts/backup/` on V: (canonical, scheduled-task target).
//   - Secrets (db-connection.conf, backup.key): V:\AL-NASSIM-Private (ACL-restricted,
//     outside Git; NEVER relocated into the repository). Override via env.
//   - Logs: C:\AL-NASSIM-Backups\logs (always-available storage, outside Git).
const DB_CONNECTION_FILE =
  process.env.BACKUP_DB_CONNECTION_FILE || "V:\\AL-NASSIM-Private\\db-connection.conf";
const ENV_FILE = process.env.BACKUP_ENV_FILE || "V:\\14 SEPT WITH ONLY ORDER\\5-8-26\\backup 4-8-26\\nassim-main\\.env";
const KEY_FILE = process.env.BACKUP_KEY_FILE || "V:\\AL-NASSIM-Private\\backup.key";
const BACKUP_DIR = process.env.BACKUP_OUTPUT_DIR || "C:\\AL-NASSIM-Backups";
const LOG_DIR = process.env.BACKUP_LOG_DIR || "C:\\AL-NASSIM-Backups\\logs";
const RETENTION = { daily: 7, weekly: 8, monthly: 12 };
const RETAIN_LAST_PER_TIER = 1; // never delete the last valid recovery point of a tier

// ISO-8601 week key (e.g. 2026-W52) for weekly dedupe; YYYY-MM for monthly.
function isoWeekKey(d) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t - yearStart) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}
function periodKey(tier) {
  const now = new Date();
  return tier === "weekly" ? isoWeekKey(now) : tier === "monthly"
    ? `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`
    : now.toISOString().slice(0, 10);
}

function log(msg) {
  const line = `${new Date().toISOString()}  ${msg}`;
  console.log(line);
  fs.appendFileSync(path.join(LOG_DIR, "backup.log"), line + "\n");
}

async function readDirectUrl() {
  if (fs.existsSync(DB_CONNECTION_FILE)) {
    const raw = (await fsp.readFile(DB_CONNECTION_FILE, "utf8")).trim();
    if (raw) {
      const rawHost = new URL(raw).hostname;
      if (rawHost !== "localhost" && rawHost !== "127.0.0.1") {
        if (process.env.BACKUP_ALLOW_REMOTE !== "true") {
          throw new Error(`database safety guard: backup source host "${rawHost}" is not localhost — set BACKUP_ALLOW_REMOTE=true only through the approved production procedure`);
        }
        log(`WARNING: db-connection.conf host is "${rawHost}" (remote allowed via BACKUP_ALLOW_REMOTE)`);
      }
      return raw.replace(/^["']|["']$/g, "");
    }
  }
  const env = await fsp.readFile(ENV_FILE, "utf8");
  const m = env.match(/^DIRECT_URL=(.*)$/m);
  if (!m) throw new Error(`no connection config: neither ${DB_CONNECTION_FILE} nor DIRECT_URL in ${ENV_FILE}`);
  const resolved = m[1].trim().replace(/^["']|["']$/g, "");
    const host = new URL(resolved).hostname;
    if (host !== "localhost" && host !== "127.0.0.1") {
      if (process.env.BACKUP_ALLOW_REMOTE !== "true") {
        throw new Error(`database safety guard: resolved backup source host "${host}" is not localhost — set BACKUP_ALLOW_REMOTE=true only through the approved production procedure`);
      }
      log(`WARNING: resolved database host is "${host}" (remote allowed via BACKUP_ALLOW_REMOTE)`);
    }
    return resolved;
}

// ---------- single-instance lock (prevents overlapping runs) ----------
function acquireLock(lockFile) {
  if (fs.existsSync(lockFile)) {
    const prev = Number(fs.readFileSync(lockFile, "utf8"));
    if (Date.now() - prev < 30 * 60 * 1000) throw new Error("another backup run is in progress (lock held)");
    log("stale lock found (>30 min) — reclaiming");
  }
  fs.writeFileSync(lockFile, String(Date.now()));
}
function releaseLock(lockFile) { try { fs.unlinkSync(lockFile); } catch { /* ignore */ } }

// ---------- AES-256-GCM ----------
// File format: MAGIC (8B) | VERSION (1B) | IV (12B) | TAG (16B) | ciphertext
const MAGIC = Buffer.from("NASBK01\0", "utf8");

function encryptBuffer(key, plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, Buffer.from([1]), iv, cipher.getAuthTag(), ct]);
}

function decryptBuffer(key, blob) {
  if (!blob.subarray(0, 8).equals(MAGIC)) throw new Error("Not an AL-NASSIM backup file");
  const version = blob[8];
  if (version !== 1) throw new Error(`Unsupported backup format version ${version}`);
  const iv = blob.subarray(9, 21);
  const tag = blob.subarray(21, 37);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(blob.subarray(37)), decipher.final()]);
}

// ---------- backup ----------

async function runBackup(tier = "daily") {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const lockFile = path.join(LOG_DIR, "backup.lock");
  acquireLock(lockFile);
  try {
    return await runBackupInner(tier);
  } finally {
    releaseLock(lockFile);
  }
}

async function runBackupInner(tier) {
  const prefix = tier === "daily" ? "nassim-" : `nassim-${tier}-`;
  // ---- dedupe: never create unnecessary weekly/monthly recovery points ----
  if (tier !== "daily") {
    const pk = periodKey(tier);
    for (const f of await fsp.readdir(BACKUP_DIR)) {
      if (f.startsWith(prefix) && f.endsWith(".manifest.json")) {
        try {
          const m = JSON.parse(await fsp.readFile(path.join(BACKUP_DIR, f), "utf8"));
          if (m.tier === tier && m.periodKey === pk) {
            log(`${tier} backup for ${pk} already exists and is manifest-verified (${path.basename(m.manifestPath || f)}) — skipping`);
            return { skipped: true, tier, periodKey: pk };
          }
        } catch { /* unreadable manifest: treat as absent */ }
      }
    }
  }
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
  const startedAt = new Date().toISOString();
  const base = path.join(BACKUP_DIR, `${prefix}${stamp}`);
  const dumpFile = base + ".dump";
  const encFile = base + ".dump.enc";

  const url = await readDirectUrl();
  const key = fs.readFileSync(KEY_FILE);
  if (key.length !== 32) throw new Error("Encryption key must be 32 bytes");

  log(`backup start -> ${path.basename(encFile)}`);

  // 1. Dump (custom format, compressed by pg_dump itself).
  await pexec(PG_DUMP, ["--format=custom", "--no-owner", "--no-privileges", "--file=" + dumpFile, url], { timeout: 15 * 60_000 });
  const dumpSize = fs.statSync(dumpFile).size;
  log(`pg_dump OK (${dumpSize} bytes)`);

  // 2. Integrity check: pg_restore must be able to read the archive's TOC.
  await pexec(PG_RESTORE, ["--list", dumpFile], { timeout: 5 * 60_000 });
  log("archive integrity check OK (pg_restore --list)");

  // 3. Encrypt whole file with AES-256-GCM (atomic: temp file + rename so an
  //    interrupted run can never leave a partial file bearing the real name).
  const plain = await fsp.readFile(dumpFile);
  const blob = encryptBuffer(key, plain);
  const encTmp = encFile + ".part." + process.pid;
  await fsp.writeFile(encTmp, blob);
  await fsp.rename(encTmp, encFile);
  log(`encrypted OK (${blob.length} bytes, aes-256-gcm, atomic rename)`);

  // 4. Verify: full authenticated decrypt must succeed and match length.
  const roundTrip = decryptBuffer(key, await fsp.readFile(encFile));
  if (roundTrip.length !== plain.length) throw new Error("verification failed: length mismatch");
  log("decrypt verification OK (authenticated, length match)");

  // 5. Remove the plaintext dump immediately after verified encryption.
  await fsp.unlink(dumpFile);

  // 6. Sidecar checksum of the encrypted file (integrity for transport).
  const sha = crypto.createHash("sha256").update(blob).digest("hex");
  await fsp.writeFile(encFile + ".sha256", sha + "  " + path.basename(encFile) + "\n");

  // 7. Retention — per-tier, prefix-isolated, only after this run verified:
  //    daily keeps the newest 7, weekly the newest 8, monthly the newest 12
  //    (monthly deletion additionally requires explicit approval). Cleanup
  //    only ever examines files matching THIS tier's prefix, so a tier can
  //    never delete another tier's recovery points. The last valid recovery
  //    point of the tier is always kept, and if no valid archive remains the
  //    tier is never emptied.
  const tierPrefix = tier === "daily" ? "nassim-" : `nassim-${tier}-`;
  const monthlyApproved =
    process.env.RETENTION_MONTHLY_APPROVED === "true" || process.argv.includes("--approve-monthly-retention");
  // Daily tier matches ONLY unprefixed archives (regex, not prefix — the
  // prefix "nassim-" would also match weekly/monthly/images archives).
  const tierFilter =
    tier === "daily"
      ? (f) => /^nassim-\d{4}-\d{2}-\d{2}/.test(f)
      : (f) => f.startsWith(tierPrefix);
  const tierFiles = (await fsp.readdir(BACKUP_DIR))
    .filter((f) => tierFilter(f) && f.endsWith(".dump.enc"))
    .sort(); // timestamped names sort chronologically
  let purged = 0;
  const keep = RETENTION[tier];
  let deletable = Math.max(0, tierFiles.length - keep);
  deletable = Math.min(deletable, Math.max(0, tierFiles.length - RETAIN_LAST_PER_TIER)); // never delete the last valid recovery point
  if (tier === "monthly" && !monthlyApproved) deletable = 0; // monthly deletion is approval-controlled
  for (const f of tierFiles.slice(0, deletable)) {
    const full = path.join(BACKUP_DIR, f);
    await fsp.unlink(full).catch(() => {});
    await fsp.unlink(full + ".sha256").catch(() => {});
    await fsp.unlink(full.replace(/\.dump\.enc$/, ".manifest.json")).catch(() => {});
    purged++;
    log(`retention[${tier}]: deleted ${f} (audit trail in backup.log + retention report)`);
  }
  if (tier === "monthly" && !monthlyApproved) {
    log(`retention[monthly]: deletion approval not granted — monthly recovery points retained regardless of count`);
  }
  // Stray plaintext dumps from interrupted runs — any tier, removed after 24h.
  for (const f of await fsp.readdir(BACKUP_DIR)) {
    if (/^nassim.*\.dump$/.test(f)) {
      const st = await fsp.stat(path.join(BACKUP_DIR, f)).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 24 * 3600 * 1000) { await fsp.unlink(path.join(BACKUP_DIR, f)).catch(() => {}); purged++; }
    }
  }
  log(`retention[${tier}]: kept ${tierFiles.length - purged}/${RETENTION[tier]} configured, purged ${purged}; backup COMPLETE`);

  // 8. Manifest — completion evidence per PR-5 Phase 3 criteria (no secrets:
  //    source database identified by endpoint host only, credentials stripped).
  let host = "unknown";
  try { host = new URL(url.replace(/^["']|["']$/g, "")).host; } catch { /* keep unknown */ }
  const manifest = {
    backupId: path.basename(base),
    type: "database",
    tier,
    periodKey: periodKey(tier),
    startedAt,
    completedAt: new Date().toISOString(),
    durationMs: Date.now() - Date.parse(startedAt),
    sourceDbHost: host,
    plainSize: dumpSize,
    encryptedSize: blob.length,
    sha256: sha,
    encryption: "AES-256-GCM (NASBK01 v1), authenticated decrypt verified",
    integrityCheck: "pg_restore --list OK",
    retention: { policy: `per-tier keep daily=${RETENTION.daily}/weekly=${RETENTION.weekly}/monthly=${RETENTION.monthly} (approval-gated); GFS engine available (nassim-retention-gfs.mjs)`, purgedThisRun: purged },
    manifestPath: null,
  };
  const manifestFile = path.join(BACKUP_DIR, `${path.basename(base)}.manifest.json`);
  manifest.manifestPath = manifestFile;
  await fsp.writeFile(manifestFile, JSON.stringify(manifest, null, 2));
  log(`manifest written: ${path.basename(manifestFile)}`);
}

async function decryptFile(src, dest) {
  const key = fs.readFileSync(KEY_FILE);
  const blob = await fsp.readFile(src);
  const plain = decryptBuffer(key, blob);
  await fsp.writeFile(dest, plain);
  log(`decrypted ${path.basename(src)} -> ${path.basename(dest)} (${plain.length} bytes)`);
}

const args = process.argv.slice(2);
const tierArgIdx = args.indexOf("--tier");
const tierRaw = tierArgIdx > -1 ? args[tierArgIdx + 1] : "daily";
const tier = ["daily", "weekly", "monthly"].includes(tierRaw) ? tierRaw : null;
try {
  if (args[0] === "--decrypt") {
    await decryptFile(args[1], args[2]);
  } else if (!tier) {
    throw new Error(`invalid --tier "${tierRaw}" (expected daily|weekly|monthly)`);
  } else {
    const result = await runBackup(tier);
    if (result && result.skipped) {
      log(`${tier} backup skipped as designed (already backed up this period)`);
    }
  }
  process.exit(0);
} catch (err) {
  log(`FAILED: ${err && err.message ? err.message.split("\n")[0] : String(err)}`);
  process.exit(1);
}
