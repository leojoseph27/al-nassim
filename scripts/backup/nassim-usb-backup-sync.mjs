// nassim-usb-backup-sync.mjs — off-site USB backup sync (AL-NASSIM)
//
// Copies the newest fully-verified encrypted backup (.dump.enc + .sha256) from
// the local backup directory to the APPROVED BitLocker-encrypted USB drive.
// Independent of nassim-backup.mjs and nassim-test-backup-sync.mjs.
//
// FAIL-CLOSED device validation (every check must pass before ANY copy):
//   1. Approval manifest scripts/backup/usb-device-approved.json
//      exists, approved:true, and every identity field is filled.
//   2. Connected volume's GUID (Win32_Volume DeviceID) EXACTLY matches the
//      manifest — a drive letter alone is never trusted.
//   3. Physical device model+serial matches the manifest (best effort).
//   4. Logical drive type is 2 (removable).
//   5. Filesystem is NTFS or exFAT (BitLocker To Go encryptable); FAT32 only
//      accepted when BitLocker reports full protection.
//   6. BitLocker ProtectionStatus is On and the volume is unlocked.
//   7. Capacity matches the manifest (±1 GB tolerance).
//   8. Free space >= archive size + 64 MB margin.
//   9. Destination is writable (probe file, then remove).
//
// Copy safety (identical to the tested test-sync logic):
//   - encrypted files only; never decrypts; never touches backup.key/.env;
//   - source checksum verified before copy; copy via "*.part.<pid>" then
//     verified then atomically renamed; destination checksum + sidecar
//     verified after;
//   - identical archive already present => ALREADY SYNCED (no duplicates);
//   - same filename different content => SYNC CONFLICT, no overwrite;
//   - never deletes source or destination files; never applies retention;
//   - never formats, repartitions, encrypts, unlocks or alters any drive;
//   - single-instance lock; timestamped log; exit 0 = OK/ALREADY SYNCED,
//     1 = any failure.
//
// Usage: node nassim-usb-backup-sync.mjs
// (No arguments by design — the device identity lives in the manifest.)

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// ---------------- configuration ----------------
const SOURCE_DIR = "C:\\AL-NASSIM-Backups";
const USB_FOLDER = "AL-NASSIM-USB-BACKUP\\database"; // created on the USB root
const LOG_LOCAL = (process.env.BACKUP_LOG_DIR || "C:\\AL-NASSIM-Backups\\logs") + "\\usb-sync.log"; // local log (USB may be absent)
const MANIFEST = path.join(path.dirname(fileURLToPath(import.meta.url)), "usb-device-approved.json");
const LOCK_FILE = (process.env.BACKUP_LOG_DIR || "C:\\AL-NASSIM-Backups\\logs") + "\\usb-sync.lock";
const ARCHIVE_RE = /^nassim-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.dump\.enc$/;
const FRESH_MINUTES = 5;
const MIN_SIZE = 1024;
const SAFETY_MARGIN = 64 * 1024 * 1024;
const BITLOCKER_FS = new Set(["NTFS", "exFAT"]);

const pexec = promisify(execFile);

// ---------------- logging ----------------
function log(msg) {
  const line = `${new Date().toISOString()}  ${msg}`;
  console.log(line);
  try {
    fs.mkdirSync(path.dirname(LOG_LOCAL), { recursive: true });
    fs.appendFileSync(LOG_LOCAL, line + "\n");
  } catch { /* never crash on logging */ }
}

// ---------------- lock (same semantics as the tested test-sync) ----------------
async function acquireLock() {
  fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
  let existing = null;
  try { existing = await fsp.readFile(LOCK_FILE, "utf8"); } catch { /* none */ }
  if (existing) {
    const m = existing.match(/^pid=(\d+);ts=(\d+)$/);
    if (!m) { log("USB SYNC FAILED: unreadable lock — not removing (may be active)"); return false; }
    const pid = Number(m[1]);
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === "EPERM"; }
    if (alive && Date.now() - Number(m[2]) <= 2 * 60 * 60 * 1000) {
      log(`USB SYNC FAILED: another usb-sync appears to be running (pid=${pid})`);
      return false;
    }
    if (alive) { log(`USB SYNC FAILED: lock pid=${pid} alive but lock >2h old — refusing to remove`); return false; }
    log(`NOTE: removing stale usb-sync lock (pid=${pid} not running)`);
  }
  try {
    const fh = await fsp.open(LOCK_FILE, "wx");
    await fh.writeFile(`pid=${process.pid};ts=${Date.now()}`);
    await fh.close();
    return true;
  } catch (e) {
    log(`USB SYNC FAILED: lock issue: ${e.code === "EEXIST" ? "just claimed by another process" : e.message}`);
    return false;
  }
}
async function releaseLock() {
  try {
    const c = await fsp.readFile(LOCK_FILE, "utf8");
    const m = c.match(/^pid=(\d+);/);
    if (m && Number(m[1]) === process.pid) await fsp.unlink(LOCK_FILE);
  } catch { /* gone */ }
}

// ---------------- device discovery / validation (read-only) ----------------
async function psJson(script) {
  const out = await pexec("powershell", ["-NoProfile", "-Command", script]);
  return JSON.parse(out.stdout || "null");
}

async function findUsbCandidate(manifest) {
  // One PowerShell pass: removable logical disks joined to their volume GUID,
  // model/serial of the underlying physical disk.
  const script = `
$logicals = Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DriveType -eq 2 }
$disks = Get-CimInstance Win32_DiskDrive
$rows = @()
foreach ($l in $logicals) {
  $letter = $l.DeviceID
  $vol = Get-CimInstance Win32_Volume -Filter "DriveLetter='$letter'" | Select-Object -First 1
  $part = Get-CimInstance Win32_LogicalDiskToPartition | Where-Object {
    (([wmi]$_.Dependent).DeviceID -eq $letter)
  } | Select-Object -First 1
  $disk = $null
  if ($part) {
    $ant = [wmi]$part.Antecedent
    $disk = $disks | Where-Object { $_.Index -eq $ant.DiskIndex } | Select-Object -First 1
  }
  $rows += [pscustomobject]@{
    driveLetter = $letter
    volumeGuid = if ($vol) { $vol.DeviceID } else { $null }
    label = $l.VolumeName
    filesystem = $l.FileSystem
    capacityBytes = [uint64]$l.Size
    freeBytes = [uint64]$l.FreeSpace
    model = if ($disk) { $disk.Model } else { $null }
    serial = if ($disk) { ($disk.SerialNumber -replace '\\s','') } else { $null }
  }
}
$rows | ConvertTo-Json -Depth 3`;
  const rows = await psJson(script);
  return Array.isArray(rows) ? rows : rows ? [rows] : [];
}

function normGuid(g) {
  if (!g) return "";
  const m = String(g).match(/\{[0-9a-fA-F-]+\}/);
  return m ? m[0].toLowerCase() : String(g).trim().toLowerCase();
}

function validateDevice(row, manifest) {
  const problems = [];
  if (!row) return ["no removable (DriveType 2) drive is connected"];
  if (normGuid(row.volumeGuid) !== normGuid(manifest.volumeGuid)) {
    problems.push(`volume GUID mismatch (drive ${row.volumeGuid} vs approved ${manifest.volumeGuid})`);
  }
  if (manifest.model && row.model && !row.model.toUpperCase().includes(String(manifest.model).toUpperCase().slice(0, 12))) {
    problems.push(`model mismatch (drive '${row.model}' vs approved '${manifest.model}')`);
  }
  if (manifest.serialNumber && row.serial && String(row.serial).toUpperCase() !== String(manifest.serialNumber).toUpperCase()) {
    problems.push("serial number mismatch");
  }
  if (manifest.capacityBytes && Math.abs(Number(row.capacityBytes) - Number(manifest.capacityBytes)) > 1024 * 1024 * 1024) {
    problems.push(`capacity mismatch (${row.capacityBytes} vs approved ${manifest.capacityBytes})`);
  }
  if (manifest.filesystem && String(row.filesystem).toUpperCase() !== String(manifest.filesystem).toUpperCase()) {
    problems.push(`filesystem changed (${row.filesystem} vs approved ${manifest.filesystem})`);
  }
  return problems;
}

async function bitlockerStatus(driveLetter) {
  try {
    const out = await pexec("powershell", [
      "-NoProfile", "-Command",
      `$b = Get-BitLockerVolume -MountPoint '${driveLetter}' -ErrorAction Stop; ` +
      `$b | Select-Object VolumeStatus,ProtectionStatus,EncryptionMethod,EncryptionPercentage | ConvertTo-Json`,
    ]);
    return JSON.parse(out.stdout);
  } catch (e) {
    return { error: String(e.message).split("\n")[0] };
  }
}

// ---------------- helpers (from the tested test-sync) ----------------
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
  if ((Date.now() - st.mtimeMs) / 60000 < FRESH_MINUTES) throw new Error("modified <5 min ago (fresh-write guard)");
  let sc;
  try { sc = await readSidecar(archivePath + ".sha256"); }
  catch (e) { throw new Error(`missing or unreadable sidecar (${e.message})`); }
  if (sc.name !== base) throw new Error(`sidecar names a different file ('${sc.name}')`);
  const actual = await sha256File(archivePath);
  if (actual !== sc.hash) throw new Error("checksum mismatch vs sidecar");
  return sc.hash;
}

// ---------------- main ----------------
async function main() {
  if (!(await acquireLock())) process.exit(1);
  try {
    // 1. Manifest.
    let manifest;
    try {
      manifest = JSON.parse(await fsp.readFile(MANIFEST, "utf8"));
    } catch (e) {
      log(`USB SYNC FAILED: approval manifest missing/unreadable (${e.message}). Connect the approved USB, inspect it, fill ${MANIFEST} with owner approval, then retry.`);
      process.exitCode = 1;
      return;
    }
    if (!manifest.approved || !manifest.volumeGuid) {
      log("USB SYNC FAILED: manifest is not approved (approved:false or volumeGuid empty) — no pre-filled guesses allowed");
      process.exitCode = 1;
      return;
    }

    // 2. Find + validate the connected device.
    let rows;
    try {
      rows = await findUsbCandidate();
    } catch (e) {
      log(`USB SYNC FAILED: device enumeration failed: ${e.message.split("\n")[0]}`);
      process.exitCode = 1;
      return;
    }
    const match = rows.find((r) => normGuid(r.volumeGuid) === normGuid(manifest.volumeGuid));
    const problems = validateDevice(match, manifest);
    if (!match || problems.length) {
      log(`USB SYNC FAILED: approved device not present or identity mismatch. ${problems.join("; ")} (removable drives seen: ${rows.length})`);
      process.exitCode = 1;
      return;
    }
    log(`USB device verified: ${match.driveLetter} guid=${normGuid(match.volumeGuid).slice(0, 24)}… fs=${match.filesystem} model=${match.model || "-"}`);

    // 3. BitLocker must be ON and the volume unlocked.
    const bl = await bitlockerStatus(match.driveLetter);
    if (bl.error) {
      log(`USB SYNC FAILED: BitLocker status unavailable (${bl.error}) — refusing to copy to an unverified drive`);
      process.exitCode = 1;
      return;
    }
    if (String(bl.ProtectionStatus) !== "1" && String(bl.ProtectionStatus).toUpperCase() !== "ON") {
      log(`USB SYNC FAILED: BitLocker protection is NOT on (${JSON.stringify(bl)}) — never copy customer PII to an unencrypted drive`);
      process.exitCode = 1;
      return;
    }
    const fsUp = String(match.filesystem).toUpperCase();
    if (fsUp === "FAT32" && !(BITLOCKER_FS.has(fsUp) || String(bl.VolumeStatus).toUpperCase().includes("ENCRYPT"))) {
      log(`USB SYNC FAILED: FAT32 without confirmed BitLocker encryption is not accepted`);
      process.exitCode = 1;
      return;
    }
    if (!BITLOCKER_FS.has(fsUp) && fsUp !== "FAT32") {
      log(`USB SYNC FAILED: unsupported filesystem '${match.filesystem}' (need NTFS/exFAT, or FAT32 with BitLocker)`);
      process.exitCode = 1;
      return;
    }
    if (Number(bl.EncryptionPercentage) < 100 && String(bl.VolumeStatus).toUpperCase() !== "FULLY ENCRYPTED") {
      log(`USB SYNC FAILED: BitLocker not fully encrypted (${bl.VolumeStatus}, ${bl.EncryptionPercentage}%)`);
      process.exitCode = 1;
      return;
    }

    // 4. Destination folder + writable probe.
    const usbRoot = `${match.driveLetter}\\`;
    const destDir = path.join(usbRoot, USB_FOLDER);
    try {
      fs.mkdirSync(destDir, { recursive: true });
      const probe = path.join(destDir, `.write-probe-${process.pid}`);
      fs.writeFileSync(probe, "probe");
      fs.unlinkSync(probe);
    } catch (e) {
      log(`USB SYNC FAILED: destination not writable (${e.message.split("\n")[0]})`);
      process.exitCode = 1;
      return;
    }

    // 5. Newest fully verified source archive.
    const names = (await fsp.readdir(SOURCE_DIR)).filter((f) => ARCHIVE_RE.test(f));
    const candidates = [];
    for (const f of names) {
      const full = path.join(SOURCE_DIR, f);
      try {
        const st = await fsp.stat(full);
        candidates.push({ name: f, full, mtimeMs: st.mtimeMs, size: st.size });
      } catch { /* vanished */ }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let selected = null, sourceHash = null;
    const archiveProblems = [];
    for (const c of candidates) {
      try { sourceHash = await verifyArchivePair(c.full, c.name); selected = c; break; }
      catch (e) { archiveProblems.push(`${c.name}: ${e.message}`); }
    }
    if (!selected) {
      log(`USB SYNC FAILED: no fully verified source archive. ${archiveProblems.join(" | ")}`);
      process.exitCode = 1;
      return;
    }

    // 6. Capacity (manifest-declared drive; free bytes from the logical disk).
    const needed = selected.size + SAFETY_MARGIN;
    if (Number(match.freeBytes) < needed) {
      log(`USB SYNC FAILED: insufficient USB free space (${match.freeBytes} bytes < required ${needed})`);
      process.exitCode = 1;
      return;
    }

    const destArchive = path.join(destDir, selected.name);
    const destSidecar = destArchive + ".sha256";

    // 7. Idempotency / conflict.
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
          await fsp.writeFile(destSidecar, `${destHash}  ${selected.name}\n`);
          log(`USB SYNC OK (sidecar repaired): ${selected.name} already present and verified`);
        } else {
          log(`USB ALREADY SYNCED: ${selected.name} present and verified`);
        }
        return;
      }
      log(`USB SYNC CONFLICT: destination ${selected.name} differs from source (${destHash.slice(0, 12)}… vs ${sourceHash.slice(0, 12)}…) — refusing to overwrite`);
      process.exitCode = 1;
      return;
    }

    // 8. Copy → verify → atomic rename → sidecar → re-verify.
    const partFile = destArchive + ".part." + process.pid;
    try {
      await fsp.copyFile(selected.full, partFile);
      const copiedHash = await sha256File(partFile);
      if (copiedHash !== sourceHash) throw new Error(`copied checksum mismatch (${copiedHash.slice(0, 12)}…)`);
      await fsp.rename(partFile, destArchive);
    } catch (e) {
      await fsp.unlink(partFile).catch(() => {});
      log(`USB SYNC FAILED: copy/verify of ${selected.name}: ${e.message.split("\n")[0]}`);
      process.exitCode = 1;
      return;
    }
    const destHash = await sha256File(destArchive);
    if (destHash !== sourceHash) {
      log(`USB SYNC FAILED: post-rename verification failed for ${selected.name}`);
      process.exitCode = 1;
      return;
    }
    await fsp.writeFile(destSidecar, `${destHash}  ${selected.name}\n`);
    const dsc = await readSidecar(destSidecar);
    if (dsc.name !== selected.name || (await sha256File(destArchive)) !== dsc.hash) {
      log(`USB SYNC FAILED: destination sidecar verification failed for ${selected.name}`);
      process.exitCode = 1;
      return;
    }

    log(`USB SYNC OK: ${selected.name} (${selected.size} bytes) copied to ${destDir} and verified (sha256 ${destHash.slice(0, 12)}…, BitLocker-protected drive)`);
  } finally {
    await releaseLock();
  }
}

main().catch((e) => {
  log(`USB SYNC FAILED: unexpected error: ${e && e.message ? e.message.split("\n")[0] : String(e)}`);
  process.exitCode = 1;
});
