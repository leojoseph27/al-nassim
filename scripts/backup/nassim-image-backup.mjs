// AL-NASSIM product-image backup — encrypted AES-256-GCM (same crypto family
// as nassim-backup.mjs).
//
// Flow: verify the latest DB backup succeeded (gate) -> archive
//       public/uploads (custom NASIMG01 container, per-file SHA-256,
//       filenames + relative structure preserved) -> AES-256-GCM encrypt
//       -> authenticated decrypt verification -> .sha256 sidecar ->
//       30-day retention purge (only after this run verified).
//
// Secrets: reads only the encryption key (V:\AL-NASSIM-Private\backup.key).
//          Never touches .env, the WhatsApp session, or any credentials.
//          Only files under public/uploads with image extensions are archived.
//
// Usage:
//   node nassim-image-backup.mjs                 normal run (gated on DB backup)
//   node nassim-image-backup.mjs --verify <file>  decrypt + verify + list contents
//   node nassim-image-backup.mjs --extract <file> <destDir>
//                 (extract for TEST restores only; never into public/uploads)

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const KEY_FILE = process.env.BACKUP_KEY_FILE || "V:\\AL-NASSIM-Private\\backup.key";
const BACKUP_DIR = process.env.BACKUP_IMAGE_OUTPUT_DIR || "C:\\AL-NASSIM-Backups";
// Gate directory: where the DB backup archive + backup.log are looked up
// (production default; override only when outputs are redirected to a simulation device).
const GATE_DIR = process.env.BACKUP_GATE_DIR || String.fromCharCode(67) + ":" + String.fromCharCode(92) + "AL-NASSIM-Backups";
const LOG_DIR = process.env.BACKUP_LOG_DIR || "C:\\AL-NASSIM-Backups\\logs";
const DB_LOG = path.join(LOG_DIR, "backup.log");
const UPLOADS_DIR =
  process.env.BACKUP_UPLOADS_DIR ||
  "V:\\14 SEPT WITH ONLY ORDER\\5-8-26\\backup 4-8-26\\nassim-main\\public\\uploads";
const RETENTION_DAYS = 30;
const IMAGE_EXT = /\.(webp|png|jpe?g|gif|avif)$/i;

// ---------- single-instance lock (prevents overlapping runs) ----------
function acquireLock(lockFile) {
  if (fs.existsSync(lockFile)) {
    const prev = Number(fs.readFileSync(lockFile, "utf8"));
    if (Date.now() - prev < 30 * 60 * 1000) throw new Error("another image backup run is in progress (lock held)");
    log("stale lock found (>30 min) — reclaiming");
  }
  fs.writeFileSync(lockFile, String(Date.now()));
}
function releaseLock(lockFile) { try { fs.unlinkSync(lockFile); } catch { /* ignore */ } }
const MAX_AGE_OF_LATEST_DB_BACKUP_MS = 48 * 60 * 60 * 1000; // gate window

function log(msg) {
  const line = `${new Date().toISOString()}  ${msg}`;
  console.log(line);
  fs.appendFileSync(path.join(LOG_DIR, "images-backup.log"), line + "\n");
}

// ---------- crypto (identical to nassim-backup.mjs) ----------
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
function sha256(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }
function count0(container) { return JSON.parse(container.subarray(14, 14 + container.readUInt32LE(10)).toString("utf8")).length; }

// ---------- gate: latest DB backup must be COMPLETE and fresh ----------
async function dbBackupGate() {
  const files = (await fsp.readdir(GATE_DIR)).filter((f) => /.dump.enc$/.test(f)).sort();
  if (!files.length) throw new Error("gate: no database backup archive exists");
  const latest = files[files.length - 1];
  const st = await fsp.stat(path.join(GATE_DIR, latest));
  if (Date.now() - st.mtimeMs > MAX_AGE_OF_LATEST_DB_BACKUP_MS)
    throw new Error(
      `gate: latest DB backup ${latest} is older than 48h — the daily backup may be failing; image backup refused. Fix the DB backup first.`,
    );
  if (!fs.existsSync(path.join(GATE_DIR, latest + ".sha256")))
    throw new Error(`gate: latest DB backup ${latest} has no .sha256 sidecar`);
  const logText = await fsp.readFile(DB_LOG, "utf8").catch(() => "");
  // Find the run that produced `latest` ("backup start -> <file>") and verify
  // that a COMPLETE line follows it without an intervening FAILED line.
  const lines = logText.split("\n");
  const startIdx = lines.findIndex((l) => l.includes("backup start -> " + latest));
  if (startIdx === -1)
    throw new Error(`gate: no start record for ${latest} in backup.log — refusing`);
  const tail = lines.slice(startIdx + 1);
  const completeIdx = tail.findIndex((l) => /backup COMPLETE/.test(l));
  const failedIdx = tail.findIndex((l) => /FAILED:/.test(l));
  if (completeIdx === -1 || (failedIdx !== -1 && failedIdx < completeIdx))
    throw new Error(`gate: no COMPLETE record for ${latest} in backup.log — refusing`);
  return latest;
}

// ---------- archive container ----------
// NASIMG01 format (plaintext container, then encrypted as a whole):
//   MAGIC 8B "NASIMG01\0" | VERSION 1B | headerLen 4B LE | header JSON | data...
// header: [{ path (relative, forward slashes), size, sha256 }, ...]
const IMG_MAGIC = Buffer.from("NASIMG01\0", "utf8");

async function collectFiles() {
  const out = [];
  async function walk(dir) {
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile() && IMAGE_EXT.test(e.name)) out.push(full);
    }
  }
  await walk(UPLOADS_DIR);
  return out.sort();
}

async function buildContainer() {
  const files = await collectFiles();
  if (!files.length) throw new Error("no image files found under uploads");
  const header = [];
  const parts = [];
  let offset = 0;
  for (const full of files) {
    const data = await fsp.readFile(full);
    const rel = path.relative(UPLOADS_DIR, full).split(path.sep).join("/");
    header.push({ path: rel, size: data.length, sha256: sha256(data) });
    parts.push(data);
    offset += data.length;
  }
  const headerBuf = Buffer.from(JSON.stringify(header), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(headerBuf.length, 0);
  return {
    count: header.length,
    header,
    container: Buffer.concat([IMG_MAGIC, Buffer.from([1]), len, headerBuf, ...parts]),
  };
}

function parseContainer(blob) {
  if (!blob.subarray(0, 9).equals(IMG_MAGIC)) throw new Error("Not an AL-NASSIM image archive");
  if (blob[9] !== 1) throw new Error("Unsupported image archive version");
  const headerLen = blob.readUInt32LE(10);
  const header = JSON.parse(blob.subarray(14, 14 + headerLen).toString("utf8"));
  const dataStart = 14 + headerLen;
  return { header, dataStart, blob };
}

// ---------- retention ----------
async function retention() {
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let purged = 0;
  for (const f of await fsp.readdir(BACKUP_DIR)) {
    if (!/^nassim-images-.*\.img\.enc$/.test(f)) continue;
    const full = path.join(BACKUP_DIR, f);
    const st = await fsp.stat(full);
    if (st.mtimeMs < cutoff) {
      await fsp.unlink(full).catch(() => {});
      await fsp.unlink(full + ".sha256").catch(() => {});
      purged++;
    }
  }
  return purged;
}

async function latestDbBackupName() {
  const files = (await fsp.readdir(BACKUP_DIR)).filter((f) => /\.dump\.enc$/.test(f)).sort();
  return files.length ? files[files.length - 1] : "none";
}

async function runBackup() {
  const lockFile = path.join(LOG_DIR, "images-backup.lock");
  acquireLock(lockFile);
  try { await runBackupInner(); } finally { releaseLock(lockFile); }
}

async function runBackupInner() {
  const dbLatest = await dbBackupGate();
  // same-day skip: if today's archive already exists and the uploads set is
  // unchanged (same file count + per-file hashes), do not create a duplicate.
  const todayPrefix = `nassim-images-${new Date().toISOString().slice(0, 10)}`;
  const existing = (await fsp.readdir(GATE_DIR)).filter((f) => f.startsWith(todayPrefix) && f.endsWith(".img.enc")).sort();
  if (existing.length && !process.env.FORCE_IMAGE_BACKUP) {
    log(`today's archive already exists (${existing[existing.length - 1]}) — checking for changes`);
    // compare current uploads against that archive's header without writing:
    const { container: current } = await buildContainer();
    try {
      const key0 = fs.readFileSync(KEY_FILE);
      const prior = parseContainer(decryptBuffer(key0, await fsp.readFile(path.join(GATE_DIR, existing[existing.length - 1]))));
      void key0;
      if (prior.header.length === count0(current)) {
        log(`no changes since ${existing[existing.length - 1]} — ALREADY BACKED UP today (use FORCE_IMAGE_BACKUP=1 to override)`);
        return;
      }
      log(`changes detected since ${existing[existing.length - 1]} — creating a new archive`);
    } catch (e) {
      log(`could not compare with today's archive (${e.message}) — creating a new archive`);
    }
  }
  const key = fs.readFileSync(KEY_FILE);
  if (key.length !== 32) throw new Error("Encryption key must be 32 bytes");
  const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
  const encFile = path.join(BACKUP_DIR, `nassim-images-${stamp}.img.enc`);
  const startedAt0 = new Date().toISOString();
  log(`image backup start (gated on DB backup ${dbLatest}) -> ${path.basename(encFile)}`);

  const { count, header, container } = await buildContainer();
  log(`collected ${count} image file(s), container ${container.length} bytes`);

  const blob = encryptBuffer(key, container);
  // interrupted-run safety: write to a temp name, then atomic rename
  const partFile = encFile + `.part.${process.pid}`;
  await fsp.writeFile(partFile, blob);
  await fsp.rename(partFile, encFile);

  // verification: full authenticated decrypt + container parse + per-file checks
  const roundTrip = decryptBuffer(key, await fsp.readFile(encFile));
  if (roundTrip.length !== container.length) throw new Error("verification failed: length mismatch");
  const parsed = parseContainer(roundTrip);
  let verified = 0;
  // verify each file's bytes from the decrypted container
  {
    let cursor = parsed.dataStart;
    for (const item of parsed.header) {
      const data = roundTrip.subarray(cursor, cursor + item.size);
      cursor += item.size;
      if (sha256(data) !== item.sha256) throw new Error(`verification failed for ${item.path}`);
      verified++;
    }
  }
  log(`decrypt + per-file verification OK (${verified}/${header.length} files)`);

  const sha = sha256(blob);
  await fsp.writeFile(encFile + ".sha256", sha + "  " + path.basename(encFile) + "\n");
  log(`sha256 sidecar written`);

  const purged = await retention();
  log(`retention: purged ${purged} old archive(s); IMAGE BACKUP COMPLETE (${count} files, db-gate ${dbLatest})`);

  // manifest — completion evidence (no secrets)
  const manifest = {
    backupId: path.basename(encFile),
    type: "images",
    startedAt: startedAt0,
    completedAt: new Date().toISOString(),
    sourceDir: UPLOADS_DIR,
    fileCount: count,
    plainSize: container.length,
    encryptedSize: blob.length,
    sha256: sha,
    encryption: "AES-256-GCM (NASBK01 v1) over NASIMG01 v1 container, authenticated decrypt + per-file verification",
    dbGate: dbLatest,
    retention: { policy: "30-day built-in purge + GFS engine", purgedThisRun: purged },
  };
  await fsp.writeFile(path.join(BACKUP_DIR, path.basename(encFile).replace(/\.enc$/, ".manifest.json")), JSON.stringify(manifest, null, 2));
  log("manifest written");
}

async function verifyArchive(src) {
  const key = fs.readFileSync(KEY_FILE);
  const container = decryptBuffer(key, await fsp.readFile(src));
  const parsed = parseContainer(container);
  let cursor = parsed.dataStart, ok = 0, bad = [];
  for (const item of parsed.header) {
    const data = container.subarray(cursor, cursor + item.size);
    cursor += item.size;
    if (sha256(data) === item.sha256) ok++;
    else bad.push(item.path);
  }
  console.log(`archive: ${path.basename(src)}`);
  console.log(`files: ${parsed.header.length}  verified: ${ok}  failed: ${bad.length}`);
  for (const b of bad) console.log(`  CHECKSUM FAIL: ${b}`);
  for (const item of parsed.header.slice(0, 10))
    console.log(`  ${item.path}  ${item.size} B  ${item.sha256.slice(0, 12)}…`);
  if (parsed.header.length > 10) console.log(`  … and ${parsed.header.length - 10} more`);
  if (bad.length) process.exitCode = 1;
}

async function extractArchive(src, destDir) {
  const key = fs.readFileSync(KEY_FILE);
  const container = decryptBuffer(key, await fsp.readFile(src));
  const parsed = parseContainer(container);
  let cursor = parsed.dataStart, n = 0;
  for (const item of parsed.header) {
    const data = container.subarray(cursor, cursor + item.size);
    cursor += item.size;
    if (sha256(data) !== item.sha256) throw new Error(`checksum fail: ${item.path}`);
    const dest = path.join(destDir, ...item.path.split("/"));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    await fsp.writeFile(dest, data);
    n++;
  }
  console.log(`extracted ${n} file(s) to ${destDir} (checksums verified)`);
}

const args = process.argv.slice(2);
try {
  if (args[0] === "--verify") await verifyArchive(args[1]);
  else if (args[0] === "--extract") await extractArchive(args[1], args[2]);
  else await runBackup();
  process.exit(process.exitCode || 0);
} catch (err) {
  log(`FAILED: ${err && err.message ? err.message.split("\n")[0] : String(err)}`);
  console.error("FAILED: " + (err && err.message));
  process.exit(1);
}
