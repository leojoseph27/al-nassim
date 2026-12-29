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

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { retentionEligible } from "./retention-eligibility.mjs";
import { redactSecrets } from "./redact.mjs";

const pexec = promisify(execFile);

const PG_DUMP = "C:\\Program Files\\PostgreSQL\\18\\bin\\pg_dump.exe";
const PG_RESTORE = "C:\\Program Files\\PostgreSQL\\18\\bin\\pg_restore.exe";
const PSQL = "C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe";

// Source-identity detection (provider-independent): the manifest must record
// which server produced the dump, detected from the live connection — never a
// hardcoded provider name. Reads only non-sensitive facts (version + dbname).
async function detectSourceIdentity(url) {
  const clean = url.replace(/^["']|["']$/g, "");
  let dbName = "unknown", serverVersion = "unknown";
  try { dbName = new URL(clean).pathname.replace(/^\//, "") || "unknown"; } catch { /* keep unknown */ }
  try {
    const r = await pexec(PSQL, [clean, "--no-psqlrc", "--tuples-only", "--no-align", "--command", "SELECT current_setting('server_version') || '|' || current_database()"], { timeout: 20_000 });
    const [ver, db] = r.stdout.trim().split("|");
    if (ver) serverVersion = ver;
    if (db) dbName = db;
  } catch { /* keep unknown — restore-test reports it as such */ }
  return { dbName, serverVersion };
}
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
// Standalone ops (--decrypt) must never silently write into production logs.
// If BACKUP_LOG_DIR is explicitly supplied it is always respected; otherwise
// standalone runs log to an isolated OS-temp directory. Scheduled backup runs
// keep the production default (unchanged behaviour).
const IS_STANDALONE = process.argv.slice(2).includes("--decrypt");
const LOG_DIR = process.env.BACKUP_LOG_DIR
  || (IS_STANDALONE ? path.join(os.tmpdir(), "nassim-standalone-logs") : "C:\\AL-NASSIM-Backups\\logs");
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

// recursive helpers for the hierarchical archive layout
async function collectFilesRecursive(dir, out = []) {
  for (const f of await fsp.readdir(dir).catch(() => [])) {
    const full = path.join(dir, f);
    const st = await fsp.stat(full).catch(() => null);
    if (st?.isDirectory()) await collectFilesRecursive(full, out);
    else if (st?.isFile()) out.push(full);
  }
  return out;
}
async function collectTierArchives(tierRoot) {
  return (await collectFilesRecursive(tierRoot)).filter((f) => f.endsWith(".dump.enc"));
}
async function collectManifests(tierRoot) {
  const manifests = [];
  for (const f of await collectFilesRecursive(tierRoot)) {
    if (!f.endsWith(".manifest.json")) continue;
    try { manifests.push(JSON.parse(await fsp.readFile(f, "utf8"))); } catch { /* skip unreadable */ }
  }
  return manifests;
}

function log(msg) {
  // Credential redaction happens at the single log chokepoint so every
  // failure path (pg_dump/pg_restore/psql child errors, nested messages,
  // stdout/stderr diagnostics) is covered. Sanitization never changes the
  // values passed to PostgreSQL — only what is written to logs/console.
  const line = `${new Date().toISOString()}  ${redactSecrets(msg)}`;
  console.log(line);
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(path.join(LOG_DIR, "backup.log"), line + "\n");
  } catch (e) {
    throw new Error(`cannot write log directory "${LOG_DIR}": ${e.code || e.message} — set BACKUP_LOG_DIR to an accessible directory`);
  }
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
// Lock file format v2 (JSON): { pid, host, op, startMs, ts }
//   pid      — owning process id
//   host     — owning machine (os.hostname()); locks from other hosts can
//              never be liveness-verified here and are never reclaimed early
//   op       — operation name ("backup") so unrelated tools don't reclaim
//   startMs  — owning process start time (Date.now() - uptime*1000) to detect
//              PID reuse: a live process whose start time differs from the
//              recorded one is NOT the original owner
//   ts       — lock creation time
// Reclaim policy:
//   - A lock whose owner is verifiably ALIVE is never reclaimed, whatever its
//     age (fixes the 30-minute-blind-reclaim weakness).
//   - A dead owner on this host is reclaimed immediately (fast recovery after
//     crash/termination without waiting).
//   - PID reuse is handled via the recorded startMs (checked via PowerShell
//     only in the rare reclaim path; if verification is unavailable, the
//     conservative legacy 30-minute rule applies).
//   - Unparseable (legacy numeric) locks keep the legacy 30-minute rule.
//   - Concurrent reclaim attempts are resolved by atomic O_EXCL creation.
const LOCK_OP = "backup";
const HOST = os.hostname();

function processStartMs() { return Math.round(Date.now() - process.uptime() * 1000); }

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

function ownerStartMatches(pid, startMs) {
  // Returns true/false when verifiable, null when not verifiable on this host.
  if (process.platform !== "win32") return null;
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command",
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToFileTimeUtc()`],
      { encoding: "utf8", timeout: 15_000, windowsHide: true },
    ).trim();
    if (!/^\d+$/.test(out)) return null;
    // FILETIME -> epoch ms
    const createdMs = Math.round(Number(out) / 10000 - 11644473600000);
    return Math.abs(createdMs - startMs) < 5000;
  } catch { return null; }
}

function pidIsOriginalOwner(lock) {
  if (!pidAlive(lock.pid)) return false;
  // A live process holds this pid — but is it the same process that created
  // the lock (PID-reuse guard)? Compare process start times.
  const match = ownerStartMatches(lock.pid, lock.startMs);
  if (match === true) return true;
  if (match === false) return false; // pid reused by a different process
  return true; // cannot verify — trust the live pid conservatively
}

function createLockAtomic(lockFile, lock) {
  // O_EXCL-style atomic create: exactly one contender wins.
  try {
    fs.writeFileSync(lockFile, JSON.stringify(lock), { flag: "wx" });
    return true;
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  }
}

function acquireLock(lockFile) {
  const mine = { pid: process.pid, host: HOST, op: LOCK_OP, startMs: processStartMs(), ts: Date.now() };
  for (;;) {
    if (createLockAtomic(lockFile, mine)) return mine;
    // lock exists — inspect ownership
    let prev;
    try { prev = fs.readFileSync(lockFile, "utf8"); } catch { continue; } // vanished between checks — retry create
    let lock = null;
    try { lock = JSON.parse(prev); } catch { /* legacy numeric or garbage */ }
    if (lock && typeof lock.pid === "number" && lock.host && lock.op === LOCK_OP) {
      if (lock.host !== HOST) {
        // another machine — liveness can never be proven here: conservative rule
        if (Date.now() - lock.ts < 30 * 60 * 1000) throw new Error(`another backup run is in progress on host "${lock.host}" (lock held)`);
        log(`stale lock from foreign host "${lock.host}" (>30 min) — reclaiming`);
      } else if (pidIsOriginalOwner(lock)) {
        throw new Error(`another backup run is in progress (lock held by pid ${lock.pid} started ${new Date(lock.startMs).toISOString()})`);
      } else {
        log(`abandoned lock reclaimed — owner pid ${lock.pid} is not running (age ${Math.round((Date.now() - lock.ts) / 1000)}s)`);
      }
    } else {
      // legacy/garbage content: keep the legacy conservative 30-minute rule
      const legacyTs = Number(String(prev).trim());
      if (Number.isFinite(legacyTs) && Date.now() - legacyTs < 30 * 60 * 1000) {
        throw new Error("another backup run is in progress (lock held)");
      }
      log("stale legacy lock found (>30 min) — reclaiming");
    }
    // attempt reclaim via ATOMIC rename-over (never unlink-then-create: two
    // contenders could otherwise delete each other's fresh locks). The winner
    // is decided afterwards by re-reading: if the file no longer holds OUR
    // content, a concurrent contender won and we must treat it as the owner.
    const tmp = `${lockFile}.reclaim.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, JSON.stringify(mine));
    try { fs.renameSync(tmp, lockFile); } catch { try { fs.unlinkSync(tmp); } catch { /* gone */ } continue; }
    try {
      const nowLock = JSON.parse(fs.readFileSync(lockFile, "utf8"));
      if (nowLock && nowLock.pid === mine.pid && nowLock.host === mine.host && nowLock.ts === mine.ts) return mine; // we own it
    } catch { /* vanished — retry */ }
    // lost the race — loop and re-evaluate (the winner is a live process)
  }
}

function releaseLock(lockFile, mine) {
  try {
    const cur = fs.readFileSync(lockFile, "utf8");
    const lock = JSON.parse(cur);
    // only remove the lock if it is still OURS (never delete a successor's lock)
    if (lock && lock.pid === process.pid && lock.host === HOST && lock.op === LOCK_OP) fs.unlinkSync(lockFile);
  } catch { /* ignore */ }
}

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
  const mine = acquireLock(lockFile);
  try {
    return await runBackupInner(tier);
  } finally {
    releaseLock(lockFile, mine);
  }
}

async function runBackupInner(tier) {
  const prefix = tier === "daily" ? "nassim-" : `nassim-${tier}-`;
  const tierRoot = path.join(BACKUP_DIR, "database", tier);
  // ---- dedupe: never create unnecessary weekly/monthly recovery points ----
  if (tier !== "daily") {
    const pk = periodKey(tier);
    for (const m of await collectManifests(tierRoot)) {
      if (m.tier === tier && m.periodKey === pk) {
        log(`${tier} backup for ${pk} already exists and is manifest-verified (${m.backupId}) — skipping`);
        return { skipped: true, tier, periodKey: pk };
      }
    }
  }
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
  const startedAt = new Date().toISOString();
  // hierarchical layout: database/<tier>/<YYYY-MM-DD or YYYY-MM>/archive files
  const dateDir = tier === "monthly" ? stamp.slice(0, 7) : stamp.slice(0, 10);
  const targetDir = path.join(tierRoot, dateDir);
  fs.mkdirSync(targetDir, { recursive: true });
  const base = path.join(targetDir, `${prefix}${stamp}`);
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
  //
  //    AUDIT HARDENING (2026-12-27, premature-deletion finding):
  //    a) RUN-CLASS ISOLATION — runs flagged RETENTION_ENABLED=false
  //       (manual/verification jobs from the daemon) skip retention entirely.
  //    b) METADATA ELIGIBILITY — only archives whose sibling manifest exists,
  //       classifies them as a verified same-tier database recovery point and
  //       whose sha256 sidecar matches are ever deletable. Unverifiable
  //       archives are retained regardless of age (see retention-eligibility.mjs).
  const tierPrefix = tier === "daily" ? "nassim-" : `nassim-${tier}-`;
  const monthlyApproved =
    process.env.RETENTION_MONTHLY_APPROVED === "true" || process.argv.includes("--approve-monthly-retention");
  const retentionEnabled = process.env.RETENTION_ENABLED !== "false";
  let purged = 0;
  let tierFiles = [];
  if (!retentionEnabled) {
    log(`retention[${tier}]: disabled for this run (class=${process.env.BACKUP_RUN_CLASS || "manual"}) — no recovery point examined or deleted`);
  } else {
    // Daily tier matches ONLY unprefixed archives (regex, not prefix — the
    // prefix "nassim-" would also match weekly/monthly/images archives).
    const tierFilter =
      tier === "daily"
        ? (f) => /^nassim-\d{4}-\d{2}-\d{2}/.test(f)
        : (f) => f.startsWith(tierPrefix);
    const allTierFiles = (await collectTierArchives(path.join(BACKUP_DIR, "database", tier)))
      .filter((f) => tierFilter(path.basename(f)) && f.endsWith(".dump.enc"))
      .sort((a, b) => path.basename(a).localeCompare(path.basename(b))); // by archive name = chronological, regardless of subfolder layout
    const eligible = [];
    for (const full of allTierFiles) {
      const verdict = await retentionEligible(full, tier);
      if (verdict.eligible) eligible.push(full);
      else log(`retention[${tier}]: ${path.basename(full)} NOT deletable — ${verdict.reason}`);
    }
    const keep = RETENTION[tier];
    let deletable = Math.max(0, eligible.length - keep);
    deletable = Math.min(deletable, Math.max(0, eligible.length - RETAIN_LAST_PER_TIER)); // never delete the last valid recovery point
    if (tier === "monthly" && !monthlyApproved) deletable = 0; // monthly deletion is approval-controlled
    for (const full of eligible.slice(0, deletable)) {
      await fsp.unlink(full).catch(() => {});
      await fsp.unlink(full + ".sha256").catch(() => {});
      await fsp.unlink(full.replace(/\.dump\.enc$/, ".manifest.json")).catch(() => {});
      purged++;
      log(`retention[${tier}]: deleted ${path.basename(full)} (audit trail in backup.log + retention report)`);
    }
    if (tier === "monthly" && !monthlyApproved) {
      log(`retention[monthly]: deletion approval not granted — monthly recovery points retained regardless of count`);
    }
    tierFiles = allTierFiles; // for the summary log below
  }
  if (tier === "monthly" && !monthlyApproved) {
    log(`retention[monthly]: deletion approval not granted — monthly recovery points retained regardless of count`);
  }
  // Stray plaintext dumps from interrupted runs — any tier, removed after 24h.
  for (const full of await collectFilesRecursive(path.join(BACKUP_DIR, "database"))) {
    if (/^nassim.*\.dump$/.test(path.basename(full))) {
      const st = await fsp.stat(full).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 24 * 3600 * 1000) { await fsp.unlink(full).catch(() => {}); purged++; }
    }
  }
  log(`retention[${tier}]: kept ${tierFiles.length - purged}/${RETENTION[tier]} configured, purged ${purged}; backup COMPLETE`);

  // 8. Manifest — completion evidence per PR-5 Phase 3 criteria (no secrets:
  //    source database identified by endpoint host only, credentials stripped).
  let host = "unknown";
  try { host = new URL(url.replace(/^["']|["']$/g, "")).host; } catch { /* keep unknown */ }
  const identity = await detectSourceIdentity(url);
  const manifest = {
    backupId: path.basename(base),
    type: "database",
    tier,
    periodKey: periodKey(tier),
    startedAt,
    completedAt: new Date().toISOString(),
    durationMs: Date.now() - Date.parse(startedAt),
    sourceDbHost: host,
    sourceDbName: identity.dbName,
    sourceDbVersion: identity.serverVersion,
    plainSize: dumpSize,
    encryptedSize: blob.length,
    sha256: sha,
    encryption: "AES-256-GCM (NASBK01 v1), authenticated decrypt verified",
    integrityCheck: "pg_restore --list OK",
    retention: { policy: `per-tier keep daily=${RETENTION.daily}/weekly=${RETENTION.weekly}/monthly=${RETENTION.monthly} (approval-gated); GFS engine available (nassim-retention-gfs.mjs)`, purgedThisRun: purged },
    manifestPath: null,
  };
  const manifestFile = path.join(path.dirname(base), `${path.basename(base)}.manifest.json`);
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
