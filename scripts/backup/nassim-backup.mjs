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
// Usage: node nassim-backup.mjs [--decrypt <in.enc> <out.dump>]
//   (the --decrypt path exists for tested restores only)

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
const RETENTION_DAYS = 30;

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
        log(`WARNING: db-connection.conf host is "${rawHost}"`);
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
      log(`WARNING: resolved database host is "${host}" — expected localhost for development`);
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

async function runBackup() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const lockFile = path.join(LOG_DIR, "backup.lock");
  acquireLock(lockFile);
  try {
    await runBackupInner();
  } finally {
    releaseLock(lockFile);
  }
}

async function runBackupInner() {
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
  const startedAt = new Date().toISOString();
  const base = path.join(BACKUP_DIR, `nassim-${stamp}`);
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

  // 3. Encrypt whole file with AES-256-GCM.
  const plain = await fsp.readFile(dumpFile);
  const blob = encryptBuffer(key, plain);
  await fsp.writeFile(encFile, blob);
  log(`encrypted OK (${blob.length} bytes, aes-256-gcm)`);

  // 4. Verify: full authenticated decrypt must succeed and match length.
  const roundTrip = decryptBuffer(key, await fsp.readFile(encFile));
  if (roundTrip.length !== plain.length) throw new Error("verification failed: length mismatch");
  log("decrypt verification OK (authenticated, length match)");

  // 5. Remove the plaintext dump immediately after verified encryption.
  await fsp.unlink(dumpFile);

  // 6. Sidecar checksum of the encrypted file (integrity for transport).
  const sha = crypto.createHash("sha256").update(blob).digest("hex");
  await fsp.writeFile(encFile + ".sha256", sha + "  " + path.basename(encFile) + "\n");

  // 7. Retention: purge >30-day-old backups, but ONLY because this run
  //    completed and verified (reaching this line proves it).
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let purged = 0;
  for (const f of await fsp.readdir(BACKUP_DIR)) {
    const full = path.join(BACKUP_DIR, f);
    if (/\.dump\.enc$/.test(f)) {
      const st = await fsp.stat(full);
      if (st.mtimeMs < cutoff) {
        await fsp.unlink(full).catch(() => {});
        await fsp.unlink(full + ".sha256").catch(() => {});
        purged++;
      }
    } else if (/\.dump$/.test(f)) {
      // Stray unencrypted dump from an interrupted run — remove after 24h.
      const st = await fsp.stat(full);
      if (Date.now() - st.mtimeMs > 24 * 3600 * 1000) { await fsp.unlink(full).catch(() => {}); purged++; }
    }
  }
  log(`retention: purged ${purged} old item(s); backup COMPLETE`);

  // 8. Manifest — completion evidence per PR-5 Phase 3 criteria (no secrets:
  //    source database identified by endpoint host only, credentials stripped).
  let host = "unknown";
  try { host = new URL(url.replace(/^["']|["']$/g, "")).host; } catch { /* keep unknown */ }
  const manifest = {
    backupId: path.basename(base),
    type: "database",
    startedAt,
    completedAt: new Date().toISOString(),
    durationMs: Date.now() - Date.parse(startedAt),
    sourceDbHost: host,
    plainSize: dumpSize,
    encryptedSize: blob.length,
    sha256: sha,
    encryption: "AES-256-GCM (NASBK01 v1), authenticated decrypt verified",
    integrityCheck: "pg_restore --list OK",
    retention: { policy: "30-day built-in purge + GFS engine (nassim-retention-gfs.mjs)", purgedThisRun: purged },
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
try {
  if (args[0] === "--decrypt") {
    await decryptFile(args[1], args[2]);
  } else {
    await runBackup();
  }
  process.exit(0);
} catch (err) {
  log(`FAILED: ${err && err.message ? err.message.split("\n")[0] : String(err)}`);
  process.exit(1);
}
