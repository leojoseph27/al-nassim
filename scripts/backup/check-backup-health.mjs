// check-backup-health.mjs — O3 backup monitoring (read-only, no remediation).
//
// Checks (all read-only):
//   1. Newest encrypted archive in C:\AL-NASSIM-Backups and its age.
//   2. Last line of the backup log (COMPLETE / FAILED).
//   3. Last line of the WhatsApp-password-recovery-era test sync log
//      (C:\AL-NASSIM-Backup-Test\logs\sync.log) — SYNC OK / ALREADY SYNCED.
//   4. Windows Scheduled Task results (via schtasks, best effort).
//   5. Free disk space on C:.
//
// Exit code 0 = all healthy; 1 = at least one check failed.
// Findings are printed AND appended to C:\AL-NASSIM-Backups\logs\backup-health.log
// (no secrets: filenames, ages and statuses only).
//
// Proposed scheduling (NOT created — needs owner approval):
//   Task "AL-NASSIM Backup Health Check", daily ~08:30 (after backup 07:30-ish
//   completion and the 08:15 sync), running this script.
//
// Usage: node check-backup-health.mjs [--max-age-hours 26]

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const pexec = promisify(execFile);
const BACKUP_DIR = "C:\\AL-NASSIM-Backups";
const BACKUP_LOG = (process.env.BACKUP_LOG_DIR || "C:\\AL-NASSIM-Backups\\logs") + "\\backup.log";
const SYNC_LOG = "C:\\AL-NASSIM-Backup-Test\\logs\\sync.log";
const HEALTH_LOG = (process.env.BACKUP_LOG_DIR || "C:\\AL-NASSIM-Backups\\logs") + "\\backup-health.log";

const args = process.argv.slice(2);
const ageIdx = args.indexOf("--max-age-hours");
const MAX_AGE_HOURS = ageIdx !== -1 ? Number(args[ageIdx + 1]) : 26;

function log(line) {
  const out = `${new Date().toISOString()}  ${line}`;
  console.log(out);
  try { fs.appendFileSync(HEALTH_LOG, out + "\n"); } catch { /* ignore */ }
}

async function diskFreeGB(drive) {
  // Get-PSDrive needs the drive NAME without the colon and exits 0 with the
  // error on stderr — validate strictly (empty/0 = unknown, not "0 GB").
  try {
    const out = await pexec("powershell", ["-NoProfile", "-Command",
      `Get-CimInstance Win32_LogicalDisk -Filter \"DeviceID='${drive.slice(0, 2)}'\" | Select-Object -ExpandProperty FreeSpace`]);
    const n = Number(out.stdout.trim());
    if (Number.isFinite(n) && n > 0) return Math.round(n / 1073741824);
    return null;
  } catch { return null; }
}

let failures = 0;

// 1. Newest archive age.
let newest = null;
try {
  for (const f of fs.readdirSync(BACKUP_DIR)) {
    if (!f.endsWith(".dump.enc")) continue;
    const st = fs.statSync(path.join(BACKUP_DIR, f));
    if (!newest || st.mtimeMs > newest.mtime) newest = { name: f, mtime: st.mtimeMs };
  }
} catch (e) {
  log(`FAIL: backup directory unreadable: ${e.message}`);
  failures++;
}
if (newest) {
  const ageH = (Date.now() - newest.mtime) / 3600000;
  if (ageH > MAX_AGE_HOURS) {
    log(`FAIL: newest archive '${newest.name}' is ${ageH.toFixed(1)} h old (limit ${MAX_AGE_HOURS} h)`);
    failures++;
  } else {
    log(`OK: newest archive '${newest.name}' (${ageH.toFixed(1)} h old)`);
  }
} else if (!failures) {
  log("FAIL: no .dump.enc archive found");
  failures++;
}

// 2. Backup log last status.
try {
  const lines = fs.readFileSync(BACKUP_LOG, "utf8").trim().split("\n");
  const last = lines[lines.length - 1];
  if (last.includes("backup COMPLETE")) log(`OK: backup log last status COMPLETE`);
  else { log(`FAIL: backup log last line: ${last.slice(0, 160)}`); failures++; }
} catch (e) {
  log(`FAIL: backup log unreadable: ${e.message}`);
  failures++;
}

// 3. Sync log last status (temporary same-machine sync).
try {
  const lines = fs.readFileSync(SYNC_LOG, "utf8").trim().split("\n");
  const last = lines[lines.length - 1];
  if (/SYNC OK|ALREADY SYNCED/.test(last)) log(`OK: sync log last status OK`);
  else { log(`FAIL: sync log last line: ${last.slice(0, 160)}`); failures++; }
} catch (e) {
  log(`WARN: sync log unavailable (${e.message}) — temporary sync may not have run yet`);
}

// 4. Scheduled task results (best effort).
for (const task of ["AL-NASSIM Daily DB Backup", "AL-NASSIM Backup Sync Test"]) {
  try {
    const out = await pexec("powershell", ["-NoProfile", "-Command",
      `$i = Get-ScheduledTaskInfo -TaskName '${task}' -ErrorAction Stop; "$($i.LastTaskResult)"`]);
    const result = out.stdout.trim();
    if (result === "0") log(`OK: task '${task}' last result 0`);
    else { log(`FAIL: task '${task}' last result ${result || "(none)"}`); failures++; }
  } catch (e) {
    log(`WARN: cannot read task '${task}': ${String(e.message).split("\n")[0]}`);
  }
}

// 5. Disk space.
const free = await diskFreeGB("C:\\");
if (free == null) log("WARN: cannot determine C: free space");
else if (free < 5) { log(`FAIL: C: free space low (${free} GB)`); failures++; }
else log(`OK: C: free space ${free} GB`);

log(failures === 0 ? "BACKUP HEALTH: ALL CHECKS PASSED" : `BACKUP HEALTH: ${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
