// AL-NASSIM backup status report (read-only) — tiered health view.
//
// Reports: active database provider/identity, latest daily/weekly/monthly
// recovery points (7/8/12 configured), archive ages + sidecars, latest
// restore-test result, storage, failures, retention results. Exit code and
// severity: 0 = HEALTHY, 1 = WARNING, 2 = CRITICAL.
//
// Usage: node nassim-backup-status.mjs [--max-age-hours 26] [--json <file>]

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
function listFilesRecursiveSync(dir, out = []) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, f.name);
    if (f.isDirectory()) listFilesRecursiveSync(full, out);
    else out.push(full);
  }
  return out;
}


// severity model
let critical = 0, warnings = 0;
const warn = (m) => { console.log(`~ ${m}`); warnings++; };
const crit = (m) => { console.log(`!! ${m}`); critical++; };

const TIER_CFG = { daily: { keep: 7, prefix: /^nassim-\d{4}/, maxAgeH: MAX_AGE },
                   weekly: { keep: 8, prefix: /^nassim-weekly-\d{4}/, maxAgeH: 9 * 24 },
                   monthly: { keep: 12, prefix: /^nassim-monthly-\d{4}/, maxAgeH: 40 * 24 } };

function readLines(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, "utf8").split(NL).filter(Boolean)
    .filter((l) => !l.includes("in progress (lock held)"));
}
function lastMarker(logFile, marker) {
  const lines = readLines(logFile);
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].includes(marker)) return lines[i];
  return null;
}
function lastFailed(logFile) {
  // Only report a failure that is NEWER than the most recent success of the
  // same operation — historical failures already followed by a good run are
  // resolved and must not look like live problems.
  const lines = readLines(logFile);
  let lastSuccessIdx = -1, lastFailIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/backup COMPLETE|IMAGE BACKUP COMPLETE/.test(lines[i])) lastSuccessIdx = i;
    if (lines[i].includes("FAILED:")) lastFailIdx = i;
  }
  if (lastFailIdx > lastSuccessIdx) return lines[lastFailIdx];
  return null;
}
function ageOf(line) {
  const m = line && line.match(/^(\d{4}-\d{2}-\d{2}T[^ ]+)/);
  return m ? (Date.now() - Date.parse(m[1])) / 3600000 : NaN;
}
function ageText(line) { return line ? (ageOf(line).toFixed(1) + " h ago") : "NONE"; }

console.log("=== AL-NASSIM BACKUP STATUS ===");

// ---- active database provider / identity (from newest manifest; no credentials) ----
let provider = "unknown", dbIdentity = "unknown";
try {
  const manifests = (await fsp.readdir(BACKUP_DIR)).filter((f) => /^nassim-.*\.manifest\.json$/.test(f) && !f.startsWith("nassim-images-")).sort();
  if (manifests.length) {
    const m = JSON.parse(await fsp.readFile(path.join(BACKUP_DIR, manifests[manifests.length - 1]), "utf8"));
    const host = m.sourceDbHost || "unknown";
    dbIdentity = host;
    provider = /^localhost|127\.0\.0\.1/.test(host) ? "local-postgresql" : host.includes(".") ? `remote (${host})` : host;
  }
} catch { /* keep unknown */ }
console.log(`Database provider:            ${provider}`);
console.log(`Database identity (endpoint): ${dbIdentity}`);

// ---- log-derived last successes / failures ----
const dbLine = lastMarker(path.join(LOGS, "backup.log"), "backup COMPLETE");
const imgLine = lastMarker(path.join(LOGS, "images-backup.log"), "IMAGE BACKUP COMPLETE");
console.log(`Last successful DB backup:    ${ageText(dbLine)}  ${dbLine || ""}`);
console.log(`Last successful image backup: ${ageText(imgLine)}  ${imgLine || ""}`);
const dbFail = lastFailed(path.join(LOGS, "backup.log"));
const imgFail = lastFailed(path.join(LOGS, "images-backup.log"));
if (dbFail) console.log(`Last DB failure:              ${dbFail}`);
if (imgFail) console.log(`Last image failure:           ${imgFail}`);

// ---- tiered recovery points ----
const all = await listVerifiedArchives();
function classify(list) {
  const out = { daily: [], weekly: [], monthly: [] };
  for (const a of list) {
    if (/^nassim-weekly-/.test(a.file)) out.weekly.push(a);
    else if (/^nassim-monthly-/.test(a.file)) out.monthly.push(a);
    else if (/^nassim-\d{4}/.test(a.file)) out.daily.push(a);
  }
  return out;
}
const tiers = classify(all.db);
const newest = (arr) => arr[arr.length - 1] || null;
for (const [name, cfg] of Object.entries(TIER_CFG)) {
  const list = tiers[name];
  const n = newest(list);
  const valid = list.filter((a) => a.hasSidecar).length;
  const ageH = n ? Number(((Date.now() - n.mtime) / 3600000).toFixed(1)) : null;
  console.log(`Tier ${name.padEnd(7)}: ${String(valid).padStart(2)} valid / ${cfg.keep} configured  newest: ${n ? `${n.file} (${ageH} h ago, sidecar ${n.hasSidecar ? "OK" : "MISSING"})` : "NONE"}`);
  if (!n) {
    if (name === "daily") crit(`no daily recovery point at all`);
    else warn(`${name} tier still accumulating (0/${cfg.keep})`);
  } else {
    if (!n.hasSidecar) crit(`newest ${name} archive missing SHA-256 sidecar: ${n.file}`);
    if (ageH > cfg.maxAgeH) {
      if (name === "daily") crit(`newest daily archive older than ${cfg.maxAgeH} h`);
      else warn(`newest ${name} archive older than ${cfg.maxAgeH} h (missed schedule?)`);
    }
    if (valid < cfg.keep) warn(`${name} tier accumulating: ${valid}/${cfg.keep}`);
  }
}

// ---- image backup ----
const img = newest(all.images);
if (img && !img.hasSidecar) crit(`newest image archive missing SHA-256 sidecar: ${img.file}`);
if (img && (Date.now() - img.mtime) / 3600000 > MAX_AGE) warn(`newest image archive older than ${MAX_AGE} h`);
if (!img) warn("no image archive");
console.log(`Newest image archive: ${img ? `${img.file} (${(img.size / 1e6).toFixed(1)} MB, sidecar ${img.hasSidecar ? "OK" : "MISSING"})` : "NONE"}`);
const manifests = listFilesRecursiveSync(BACKUP_DIR).filter((f) => f.endsWith(".manifest.json")).length;
console.log(`Backup manifests on file: ${manifests}`);

// ---- latest restore-test status ----
let restoreStatus = "NONE", restoreFile = null;
try {
  const rts = (await fsp.readdir(LOGS)).filter((f) => /^restore-test-\d+\.json$/.test(f)).sort();
  if (rts.length) {
    restoreFile = rts[rts.length - 1];
    const r = JSON.parse(await fsp.readFile(path.join(LOGS, restoreFile), "utf8"));
    restoreStatus = `${r.verdict || "unknown"} (${restoreFile}${r.scratchDatabase ? ", " + r.scratchDatabase : ""})`;
  }
} catch { restoreStatus = "unreadable"; }
console.log(`Latest restore test: ${restoreStatus}`);
if (/PASS/.test(restoreStatus) === false && restoreStatus !== "NONE") warn(`latest restore test did not PASS: ${restoreStatus}`);

// ---- devices / storage ----
try {
  const devices = (await loadConfig()).devices;
  for (const [role, e] of Object.entries(devices)) {
    console.log(`Device ${role}: status=${e.status} approved=${e.approvedForBackup} lastSync=${e.lastSuccessfulSync || "never"}${e.status === "unregistered" ? " — PENDING HARDWARE" : ""}`);
  }
} catch { console.log("Device registry: not readable"); }

let free = { used: 0 };
try { free = await freeBytes({ mode: "simulate", identity: { capacityBytes: 0 }, root: BACKUP_DIR }); } catch { /* ignore */ }
console.log(`Local backup storage used: ${(free.used / 1e6).toFixed(1)} MB`);

// generation association (informational)
let association = "unknown";
try {
  const imgManifests = (await fsp.readdir(BACKUP_DIR)).filter((f) => /^nassim-images-.*[.]manifest[.]json$/.test(f)).sort();
  const dbn = newest(tiers.daily);
  if (imgManifests.length && dbn) {
    const m = JSON.parse(await fsp.readFile(path.join(BACKUP_DIR, imgManifests[imgManifests.length - 1]), "utf8"));
    const gate = m.dbGate || null;
    association = gate === dbn.file ? "same-generation"
      : (gate ? `timing-skew (image dbGate=${gate}, newest daily=${dbn.file})` : "no dbGate recorded");
  }
} catch { association = "unreadable"; }
console.log("Generation association: " + association);

// retention last run (from log)
const retentionLine = lastMarker(path.join(LOGS, "backup.log"), "retention[");
if (retentionLine) console.log(`Last retention result: ${retentionLine}`);

const severity = critical > 0 ? "CRITICAL" : warnings > 0 ? "WARNING" : "HEALTHY";
const report = {
  generatedAt: new Date().toISOString(),
  severity,
  database: { provider, identity: dbIdentity, lastSuccess: dbLine || null, lastFailure: dbFail },
  tiers: Object.fromEntries(Object.entries(TIER_CFG).map(([name, cfg]) => {
    const list = tiers[name]; const n = newest(list);
    return [name, { configured: cfg.keep, valid: list.filter((a) => a.hasSidecar).length, newest: n ? n.file : null, newestAgeHours: n ? Number(((Date.now() - n.mtime) / 3600000).toFixed(1)) : null }];
  })),
  imageBackup: { lastSuccess: imgLine || null, lastFailure: imgFail, newest: img ? img.file : null },
  restoreTest: { status: restoreStatus, evidenceFile: restoreFile },
  generationAssociation: association,
  manifests, storageUsedMb: Number((free.used / 1e6).toFixed(1)),
  warnings, critical,
};
fs.writeFileSync(path.join(LOGS, "backup-health-report.json"), JSON.stringify(report, null, 2) + NL);
const jsonIdx = args.indexOf("--json");
if (jsonIdx > -1) fs.writeFileSync(args[jsonIdx + 1], JSON.stringify(report, null, 2) + NL);

console.log(`\n=== ${severity}${critical ? ` (${critical} critical)` : warnings ? ` (${warnings} warning(s))` : ""} ===`);
process.exit(critical > 0 ? 2 : warnings > 0 ? 1 : 0);
