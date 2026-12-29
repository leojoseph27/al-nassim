// nassim-test-backup-sync.mjs — independent off-site backup sync (test stage: C:)
//
// Copies the newest fully-verified encrypted backup archive (.dump.enc) plus its
// .sha256 sidecar from the local backup directory to a configurable destination
// (currently a temporary test folder on C:; later an approved BitLocker USB drive).
//
// Design guarantees:
//   - ENCRYPTED files only; never decrypts; never reads backup.key or .env.
//   - Source is READ-ONLY: nothing in the source directory is deleted or modified.
//   - Destination: never deletes existing backups. Identical archive => ALREADY
//     SYNCED (no duplicate copy). Same filename, different content => SYNC CONFLICT.
//   - Copies go through a "*.part.<pid>" temp name and are checksum-verified
//     BEFORE the atomic rename — an interrupted copy never bears the real name.
//   - Single-instance lock (atomic create-exclusive, pid+timestamp, stale rules).
//   - Fresh-write guard: archives modified in the last FRESH_MINUTES are skipped.
//   - No retention, no purge, no scheduling here. Never auto-switches destinations.
//
// Usage: node nassim-test-backup-sync.mjs [--dest <dir>] [--src <dir>]
//   --dest  alternate destination database dir (for disposable test fixtures);
//           its parent gets a logs/ dir. Omit for the standard test destination.
//   --src   alternate SOURCE dir — FOR THE TEST HARNESS ONLY (disposable
//           fixtures). The real run ALWAYS uses SOURCE_DIR below.
//
// Exit codes: 0 = SYNC OK or ALREADY SYNCED; 1 = failure/conflict.
//
// Future USB migration: change DEST_DIR below and add a device-identity check
// before copying. Nothing else changes.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// ---------------- configuration ----------------
const SOURCE_DIR = "C:\\AL-NASSIM-Backups";
const DEST_DIR = "C:\\AL-NASSIM-Backup-Test\\database";
const LOG_DIR = "C:\\AL-NASSIM-Backup-Test\\logs";
const LOCK_FILE = "C:\\AL-NASSIM-Backup-Test\\sync.lock";
const ARCHIVE_RE = /^nassim-(?:weekly-|monthly-)?\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.dump\.enc$/;
async function collectArchiveFiles(dir, out = []) {
  for (const f of await fsp.readdir(dir).catch(() => [])) {
    const full = path.join(dir, f);
    const st = await fsp.stat(full).catch(() => null);
    if (st?.isDirectory()) await collectArchiveFiles(full, out);
    else if (st?.isFile() && ARCHIVE_RE.test(f)) out.push(full);
  }
  return out;
}

const FRESH_MINUTES = 5; // fresh-write guard
const MIN_SIZE = 1024;   // real archives are ~146 KB

const pexec = promisify(execFile);

// ---------------- logging ----------------
let LOG_TARGET = LOG_DIR; // switched by --dest
function log(msg) {
  const line = `${new Date().toISOString()}  ${msg}`;
  console.log(line);
  try {
    fs.mkdirSync(LOG_TARGET, { recursive: true });
    fs.appendFileSync(path.join(LOG_TARGET, "sync.log"), line + "\n");
  } catch { /* never let logging crash the run */ }
}

// ---------------- lock ----------------
// Stale rule: a lock whose pid is not alive, or older than 2 h while its pid is
// dead, may be reclaimed (logged). A live holder => FAIL, never removed.
async function acquireLock(lockFile) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  let existing = null;
  try { existing = await fsp.readFile(lockFile, "utf8"); } catch { /* none */ }
  if (existing) {
    const m = existing.match(/^pid=(\d+);ts=(\d+)$/);
    if (!m) {
      log(`SYNC FAILED: lock at ${lockFile} is unreadable — not removing (may belong to an active process)`);
      return false;
    }
    const pid = Number(m[1]);
    const ts = Number(m[2]);
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === "EPERM"; }
    if (alive && Date.now() - ts <= 2 * 60 * 60 * 1000) {
      log(`SYNC FAILED: another sync appears to be running (pid=${pid}) — refusing to start`);
      return false;
    }
    if (alive) {
      log(`SYNC FAILED: lock pid=${pid} is alive but lock is >2h old (stuck?) — refusing to remove`);
      return false;
    }
    log(`NOTE: removing stale lock (pid=${pid} not running)`);
  }
  try {
    const fh = await fsp.open(lockFile, "wx"); // atomic create-exclusive
    await fh.writeFile(`pid=${process.pid};ts=${Date.now()}`);
    await fh.close();
    return true;
  } catch (e) {
    if (e.code === "EEXIST") log("SYNC FAILED: lock was just claimed by another process — refusing to start");
    else log(`SYNC FAILED: cannot create lock: ${e.message}`);
    return false;
  }
}

async function releaseLock(lockFile) {
  try {
    const content = await fsp.readFile(lockFile, "utf8");
    const m = content.match(/^pid=(\d+);/);
    if (m && Number(m[1]) === process.pid) await fsp.unlink(lockFile);
    // else the lock was replaced by someone else — leave it alone
  } catch { /* already gone */ }
}

// ---------------- helpers ----------------
function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    const s = fs.createReadStream(file);
    s.on("data", (d) => h.update(d));
    s.on("error", reject);
    s.on("end", () => resolve(h.digest("hex")));
  });
}

async function readSidecar(file) {
  // Standard sha256sum text format: "<64 hex>  <filename>"
  const t = await fsp.readFile(file, "utf8");
  const m = t.match(/^([0-9a-f]{64})\s{1,2}\*?(.+?)\s*$/);
  if (!m) throw new Error("sidecar format invalid");
  return { hash: m[1], name: m[2] };
}

async function verifyArchivePair(archivePath, label) {
  const base = path.basename(archivePath);
  if (!ARCHIVE_RE.test(base)) throw new Error("filename does not match expected format");
  const st = await fsp.stat(archivePath);
  if (st.size <= MIN_SIZE) throw new Error(`archive suspiciously small (${st.size} bytes)`);
  const ageMin = (Date.now() - st.mtimeMs) / 60000;
  if (ageMin < FRESH_MINUTES) throw new Error(`modified ${ageMin.toFixed(1)} min ago (fresh-write guard)`);
  let sc;
  try { sc = await readSidecar(archivePath + ".sha256"); }
  catch (e) { throw new Error(`missing or unreadable sidecar (${e.message})`); }
  if (sc.name !== base) throw new Error(`sidecar names a different file ('${sc.name}')`);
  const actual = await sha256File(archivePath);
  if (actual !== sc.hash) throw new Error(`checksum mismatch (sidecar ${sc.hash.slice(0, 12)}… vs actual ${actual.slice(0, 12)}…)`);
  return sc.hash;
}

async function freeBytes(dir) {
  // fsutil needs elevation; Get-PSDrive requires the drive NAME without the
  // colon ("C", not "C:") and exits 0 with the error on stderr — hence the
  // strict >0 validation. Any unusable result FAILS CLOSED (caller stops).
  const driveName = path.parse(dir).root.replace(/[\\:]+$/, "");
  const attempts = [
    `(Get-PSDrive -Name ${driveName}).Free`,
    `Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DeviceID -eq '${driveName}:' } | Select-Object -ExpandProperty FreeSpace`,
  ];
  let lastRaw = "";
  for (const cmd of attempts) {
    try {
      const out = await pexec("powershell", ["-NoProfile", "-Command", cmd]);
      lastRaw = String(out.stdout).trim();
      const n = Number(lastRaw);
      if (Number.isFinite(n) && n > 0) return n;
    } catch { /* try next */ }
  }
  throw new Error(`free-space query returned unusable output ('${lastRaw.slice(0, 40)}')`);
}

// ---------------- main ----------------
async function main() {
  const args = process.argv.slice(2);
  const di = args.indexOf("--dest");
  const si = args.indexOf("--src");
  const destDir = di !== -1 && args[di + 1] ? path.resolve(args[di + 1]) : DEST_DIR;
  const sourceDir = si !== -1 && args[si + 1] ? path.resolve(args[si + 1]) : SOURCE_DIR;
  if ((di !== -1 && !args[di + 1]) || (si !== -1 && !args[si + 1])) {
    log("SYNC FAILED: --dest/--src require a directory argument");
    process.exit(1);
  }
  if (di !== -1) {
    LOG_TARGET = path.join(path.dirname(destDir), "logs");
    // Test runs keep their lock beside their own destination (isolation).
    var lockFile = path.join(path.dirname(destDir), "sync.lock");
  } else {
    var lockFile = LOCK_FILE;
  }

  if (!(await acquireLock(lockFile))) process.exit(1);
  try {
    fs.mkdirSync(destDir, { recursive: true });

    // 1. Candidate archives, newest first (recursive: hierarchical layout).
    const names = (await collectArchiveFiles(sourceDir));
    if (names.length === 0) {
      log(`SYNC FAILED: no archives matching the expected format in ${sourceDir}`);
      process.exitCode = 1;
      return;
    }
    const candidates = [];
    for (const full of names) {
      try {
        const st = await fsp.stat(full);
        candidates.push({ name: path.basename(full), full, mtimeMs: st.mtimeMs, size: st.size });
      } catch { /* vanished mid-scan — ignore */ }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

    // 2. Newest archive passing ALL completeness checks wins.
    let selected = null, sourceHash = null;
    const problems = [];
    for (const c of candidates) {
      try {
        sourceHash = await verifyArchivePair(c.full, c.name);
        selected = c;
        break;
      } catch (e) { problems.push(`${c.name}: ${e.message}`); }
    }
    if (!selected) {
      log("SYNC FAILED: no fully verified archive available. " + problems.join(" | "));
      process.exitCode = 1;
      return;
    }

    const destArchive = path.join(destDir, selected.name);
    const destSidecar = destArchive + ".sha256";

    // 3. Idempotency / conflict.
    let destExists = false;
    try { await fsp.access(destArchive); destExists = true; } catch { /* absent */ }
    if (destExists) {
      const destHash = await sha256File(destArchive);
      if (destHash === sourceHash) {
        let sidecarOk = false;
        try {
          const dsc = await readSidecar(destSidecar);
          sidecarOk = dsc.name === selected.name && dsc.hash === destHash;
        } catch { sidecarOk = false; }
        if (!sidecarOk) {
          // Repair ONLY the sidecar of an already-verified identical archive.
          await fsp.writeFile(destSidecar, `${destHash}  ${selected.name}\n`);
          log(`SYNC OK (sidecar repaired): ${selected.name} already present and verified`);
        } else {
          log(`ALREADY SYNCED: ${selected.name} present and verified`);
        }
        return; // exit 0
      }
      log(`SYNC CONFLICT: destination ${selected.name} exists with DIFFERENT content (dest ${destHash.slice(0, 12)}… vs source ${sourceHash.slice(0, 12)}…) — refusing to overwrite`);
      process.exitCode = 1;
      return;
    }

    // 4. Destination space check — FAILS CLOSED: if free space cannot be
    //    determined, or is insufficient, the sync stops before creating or
    //    renaming any destination file. Requirement: archive size + 64 MB margin.
    const SAFETY_MARGIN = 64 * 1024 * 1024;
    const required = selected.size + SAFETY_MARGIN;
    let free = 0;
    try { free = await freeBytes(destDir); }
    catch (e) {
      log(`SYNC FAILED: cannot determine destination free space (${e.message}) — refusing to copy (fail closed)`);
      process.exitCode = 1;
      return;
    }
    if (free < required) {
      log(`SYNC FAILED: insufficient destination space (free ${free} bytes < required ${required} = archive ${selected.size} + ${SAFETY_MARGIN} margin)`);
      process.exitCode = 1;
      return;
    }

    // 5. Copy → *.part.<pid> → verify → atomic rename.
    const partFile = destArchive + ".part." + process.pid;
    try {
      await fsp.copyFile(selected.full, partFile);
      const copiedHash = await sha256File(partFile);
      if (copiedHash !== sourceHash) {
        throw new Error(`copied checksum mismatch (${copiedHash.slice(0, 12)}… vs source ${sourceHash.slice(0, 12)}…)`);
      }
      await fsp.rename(partFile, destArchive);
    } catch (e) {
      await fsp.unlink(partFile).catch(() => {});
      log(`SYNC FAILED: copy/verify of ${selected.name}: ${e.message}`);
      process.exitCode = 1;
      return;
    }

    // 6. Sidecar: freshly computed for the destination archive, then re-verified.
    const destHash = await sha256File(destArchive);
    if (destHash !== sourceHash) {
      log(`SYNC FAILED: post-rename verification failed for ${selected.name}`);
      process.exitCode = 1;
      return;
    }
    await fsp.writeFile(destSidecar, `${destHash}  ${selected.name}\n`);
    const dsc = await readSidecar(destSidecar);
    if (dsc.name !== selected.name || (await sha256File(destArchive)) !== dsc.hash) {
      log(`SYNC FAILED: destination sidecar verification failed for ${selected.name}`);
      process.exitCode = 1;
      return;
    }

    log(`SYNC OK: ${selected.name} (${selected.size} bytes) copied and verified (sha256 ${destHash.slice(0, 12)}… source↔destination, sidecar OK)`);
  } finally {
    await releaseLock(lockFile);
  }
}

main().catch((e) => {
  log(`SYNC FAILED: unexpected error: ${e && e.message ? e.message.split("\n")[0] : String(e)}`);
  process.exitCode = 1;
});
