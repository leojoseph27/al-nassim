// AL-NASSIM backup status report (read-only) — one-page health view.
//
// Shows: last successful DB/image backup (from the logs), archive ages,
// newest archive sizes, retained archive counts, manifest count, device
// registry status, local storage consumption. Exit 0 = healthy, 1 = problems.
//
// Usage: node nassim-backup-status.mjs [--max-age-hours 26]

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { listVerifiedArchives, loadConfig, freeBytes } from "./nassim-drive-common.mjs";

const LOGS = process.env.BACKUP_LOG_DIR || "C:\\AL-NASSIM-Backups\\logs";
const BACKUP_DIR = "C:\\AL-NASSIM-Backups";
const args = process.argv.slice(2);
const ageIdx = args.indexOf("--max-age-hours");
const MAX_AGE = ageIdx > -1 ? Number(args[ageIdx + 1]) : 26;
const NL = String.fromCharCode(10);
let problems = 0;

function readLines(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, "utf8").split(NL).filter(Boolean)
    .filter((l) => !l.includes("in progress (lock held)")); // lock refusals are not backup failures
}
function lastMarker(logFile, marker) {
  // Scan for the most recent successful run. Failures are reported separately;
  // freshness of actual recovery points is judged by archive age (below), so
  // unrelated FAILED lines (e.g. --decrypt attempts) do not hide a success.
  const lines = readLines(logFile);
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].includes(marker)) return lines[i];
  return null;
}
function lastFailed(logFile) {
  const lines = readLines(logFile);
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].includes("FAILED:")) return lines[i];
  return null;
}
function ageOf(line) {
  const m = line && line.match(/^(\d{4}-\d{2}-\d{2}T[^ ]+)/);
  return m ? (Date.now() - Date.parse(m[1])) / 3600000 : NaN;
}
function ageText(line) {
  return line ? (ageOf(line).toFixed(1) + " h ago") : "NONE";
}

console.log("=== AL-NASSIM BACKUP STATUS ===");
const dbLine = lastMarker(path.join(LOGS, "backup.log"), "backup COMPLETE");
const imgLine = lastMarker(path.join(LOGS, "images-backup.log"), "IMAGE BACKUP COMPLETE");
console.log(`Last successful DB backup:    ${ageText(dbLine)}  ${dbLine || ""}`);
console.log(`Last successful image backup: ${ageText(imgLine)}  ${imgLine || ""}`);
const dbFail = lastFailed(path.join(LOGS, "backup.log"));
const imgFail = lastFailed(path.join(LOGS, "images-backup.log"));
if (dbFail) console.log(`Last DB failure:              ${dbFail}`);
if (imgFail) console.log(`Last image failure:           ${imgFail}`);

if (!dbLine) problems++;
else if (ageOf(dbLine) > MAX_AGE) { console.log(`!! DB backup older than ${MAX_AGE} h`); problems++; }
if (!imgLine) problems++;
else if (ageOf(imgLine) > MAX_AGE) { console.log(`!! image backup older than ${MAX_AGE} h`); problems++; }

const archives = await listVerifiedArchives();
const db = archives.db[archives.db.length - 1];
const img = archives.images[archives.images.length - 1];
console.log(`Newest DB archive:    ${db ? `${db.file} (${(db.size / 1024).toFixed(0)} KB, sidecar ${db.hasSidecar ? "OK" : "MISSING"})` : "NONE"}`);
console.log(`Newest image archive: ${img ? `${img.file} (${(img.size / 1e6).toFixed(1)} MB, sidecar ${img.hasSidecar ? "OK" : "MISSING"})` : "NONE"}`);
if (db && !db.hasSidecar) problems++;
if (img && !img.hasSidecar) problems++;
// archive-age freshness is the authoritative recovery-point check
if (db && (Date.now() - db.mtime) / 3600000 > MAX_AGE) { console.log(`!! newest DB archive older than ${MAX_AGE} h`); problems++; }
if (img && (Date.now() - img.mtime) / 3600000 > MAX_AGE) { console.log(`!! newest image archive older than ${MAX_AGE} h`); problems++; }
console.log(`Retained archives: db=${archives.db.length} images=${archives.images.length}`);
const manifests = (await fsp.readdir(BACKUP_DIR)).filter((f) => f.endsWith(".manifest.json")).length;
console.log(`Backup manifests on file: ${manifests}`);

try {
  const devices = (await loadConfig()).devices;
  for (const [role, e] of Object.entries(devices)) {
    console.log(`Device ${role}: status=${e.status} approved=${e.approvedForBackup} lastSync=${e.lastSuccessfulSync || "never"}${e.status === "unregistered" ? " — PENDING HARDWARE" : ""}`);
  }
} catch { console.log("Device registry: not readable"); }

let free = { used: 0 };
try { free = await freeBytes({ mode: "simulate", identity: { capacityBytes: 0 }, root: BACKUP_DIR }); } catch { /* ignore */ }
console.log(`Local backup storage used: ${(free.used / 1e6).toFixed(1)} MB`);

// generation association: newest image manifest dbGate vs newest DB archive
// (timing skew between snapshots is expected - informational, not a failure)
let association = "unknown";
try {
  const imgManifests = (await fsp.readdir(BACKUP_DIR)).filter((f) => /^nassim-images-.*[.]manifest[.]json$/.test(f)).sort();
  if (imgManifests.length && db) {
    const m = JSON.parse(await fsp.readFile(path.join(BACKUP_DIR, imgManifests[imgManifests.length - 1]), "utf8"));
    const gate = m.dbGate || null;
    association = gate === path.basename(db.file) ? "same-generation"
      : (gate ? "timing-skew (image dbGate=" + gate + ", newest DB=" + path.basename(db.file) + ")" : "no dbGate recorded");
  }
} catch { association = "unreadable"; }
console.log("Generation association: " + association);

let deviceSummary = {};
try {
  const devices = (await loadConfig()).devices;
  deviceSummary = Object.fromEntries(Object.entries(devices).map(([k, v]) => [k, { status: v.status, approved: v.approvedForBackup }]));
} catch { }
const report = {
  generatedAt: new Date().toISOString(),
  databaseBackup: { lastSuccess: dbLine || null, newestArchive: db ? db.file : null, ageHours: db ? Number(((Date.now() - db.mtime) / 3600000).toFixed(1)) : null, sidecar: db ? db.hasSidecar : null },
  imageBackup: { lastSuccess: imgLine || null, newestArchive: img ? img.file : null, ageHours: img ? Number(((Date.now() - img.mtime) / 3600000).toFixed(1)) : null, sidecar: img ? img.hasSidecar : null },
  generationAssociation: association,
  retainedArchives: { db: archives.db.length, images: archives.images.length },
  manifests, devices: deviceSummary,
  storageUsedMb: Number((free.used / 1e6).toFixed(1)),
  lastFailures: { db: dbFail, image: imgFail },
  problems, healthy: problems === 0,
};
fs.writeFileSync(path.join(LOGS, "backup-health-report.json"), JSON.stringify(report, null, 2) + NL);
const jsonIdx = args.indexOf("--json");
if (jsonIdx > -1) fs.writeFileSync(args[jsonIdx + 1], JSON.stringify(report, null, 2) + NL);

console.log(`\n=== ${problems === 0 ? "HEALTHY" : problems + " PROBLEM(S) DETECTED"} ===`);
process.exit(problems === 0 ? 0 : 1);
