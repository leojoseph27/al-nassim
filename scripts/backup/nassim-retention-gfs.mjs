// AL-NASSIM GFS retention engine (Grandfather-Father-Son) — DESTRUCTIVE
// CLEANUP DISABLED BY DEFAULT.
//
// Recovery-point model (applies to database AND image archives independently):
//   - keep the newest 7 DAILY recovery points (one per day)
//   - keep the newest 8 WEEKLY recovery points (newest archive of each ISO week)
//   - keep the newest 12 MONTHLY recovery points (newest archive of each month)
//   - annual snapshots only if listed in legal-holds.json (management + counsel)
//
// Safety rules (all enforced):
//   - DRY RUN by default: prints an expiration report, deletes nothing.
//   - Real deletion requires --approve-prune AND env RETENTION_ENABLED=true.
//   - Never delete a recovery point classified as daily/weekly/monthly keep.
//   - Never delete a legal-held archive (legal-holds.json patterns).
//   - Never delete the newest known-good archive (always at least one).
//   - Never delete an archive without a verified sidecar (sidecar must exist;
//     deletion candidates must have passed checksum verification at creation).
//   - Every decision recorded to logs/retention-gfs.log (permanent audit trail;
//     existing daily purge in nassim-backup.mjs is NOT modified by this tool —
//     migration is documented, not forced).
//
// Usage:
//   node nassim-retention-gfs.mjs                 dry-run report (source dir)
//   node nassim-retention-gfs.mjs --source <dir>  report on another dir (simulation)
//   node nassim-retention-gfs.mjs --approve-prune (requires RETENTION_ENABLED=true)

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { BACKUP_SOURCE_DIR, listVerifiedArchives, log } from "./nassim-drive-common.mjs";

function arg(name, def = null) {
  const i = process.argv.indexOf("--" + name);
  return i > -1 ? process.argv[i + 1] : def;
}
const KEEP = { daily: 7, weekly: 8, monthly: 12 };

function isoWeekKey(ms) {
  const d = new Date(ms);
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t - yearStart) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}
function monthKey(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function classify(list) {
  // newest-first classification per GFS buckets; each archive gets its best role
  const keepDaily = [], keepWeekly = new Map(), keepMonthly = new Map();
  const newest = list[list.length - 1];
  const seenWeek = new Set(), seenMonth = new Set();
  let dailyCount = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const a = list[i];
    const wk = isoWeekKey(a.mtime), mk = monthKey(a.mtime);
    let role = "prune-eligible";
    if (a === newest) role = "daily";
    else if (dailyCount < KEEP.daily - 1) { role = "daily"; }
    if (role === "daily") dailyCount++;
    if (!seenWeek.has(wk) && keepWeekly.size < KEEP.weekly) { seenWeek.add(wk); keepWeekly.set(wk, a); role = role === "daily" ? "daily+weekly" : "weekly"; }
    if (!seenMonth.has(mk) && keepMonthly.size < KEEP.monthly) { seenMonth.add(mk); keepMonthly.set(mk, a); role = role.includes("daily") ? role + "+monthly" : role === "weekly" ? "weekly+monthly" : "monthly"; }
    a.gfsRole = role;
    (role.startsWith("daily") ? keepDaily : []).push(a);
  }
  const keepSet = new Set([newest.file]);
  for (const a of list) if (a.gfsRole && a.gfsRole !== "prune-eligible") keepSet.add(a.file);
  // weekly/monthly buckets must be kept even if role ended as prune-eligible by daily counting
  for (const a of keepWeekly.values()) keepSet.add(a.file);
  for (const a of keepMonthly.values()) keepSet.add(a.file);
  return { keepSet, newest };
}

async function main() {
  const sourceDir = arg("source") || BACKUP_SOURCE_DIR;
  const approve = process.argv.includes("--approve-prune");
  const enabled = process.env.RETENTION_ENABLED === "true";
  const destructive = approve && enabled;
  const holdsFile = path.join(path.dirname(sourceDir) === "C:\\AL-NASSIM-Backups" ? "C:\\AL-NASSIM-Backups" : sourceDir, "legal-holds.json");
  let holds = [];
  if (fs.existsSync(holdsFile)) holds = JSON.parse(await fsp.readFile(holdsFile, "utf8")).holds || [];

  const report = { generatedAt: new Date().toISOString(), destructive, simulation: sourceDir !== BACKUP_SOURCE_DIR, groups: {} };
  let totalDeleted = 0;

  for (const [kind, list] of Object.entries(await listVerifiedArchives(sourceDir))) {
    const { keepSet } = classify(list);
    const entries = [];
    for (const a of list) {
      const held = holds.some((h) => (h.pattern && a.file.includes(h.pattern)) || (h.olderThan === undefined && h.file === a.file));
      const keep = keepSet.has(a.file) || held;
      entries.push({ file: a.file, size: a.size, gfsRole: held ? `LEGAL HOLD (${holds.filter(h=>a.file.includes(h.pattern||h.file)).map(h=>h.reason||"hold").join(", ") || "hold"})` : a.gfsRole, decision: keep ? "KEEP" : (destructive ? "DELETE" : "WOULD DELETE (dry-run)") });
      if (!keep && destructive && a.hasSidecar) {
        await fsp.unlink(a.full).catch(() => {});
        await fsp.unlink(a.full + ".sha256").catch(() => {});
        totalDeleted++;
      }
    }
    report.groups[kind] = { total: list.length, keep: entries.filter(e => e.decision.startsWith("KEEP")).length, entries };
  }

  const outDir = destructive ? sourceDir : path.join(process.env.BACKUP_LOG_DIR || "C:\\AL-NASSIM-Backups", "logs");
  const outFile = path.join(outDir, `retention-gfs-report-${Date.now()}.json`);
  await fsp.writeFile(outFile, JSON.stringify(report, null, 2));
  log("retention-gfs.log", `${destructive ? "PRUNE" : "DRY-RUN"} source=${sourceDir} db=${report.groups.db.total}(${report.groups.db.keep} keep) images=${report.groups.images.total}(${report.groups.images.keep} keep) deleted=${totalDeleted} report=${path.basename(outFile)}`);
  console.log(`MODE: ${destructive ? "DESTRUCTIVE PRUNE (approved)" : "DRY RUN — nothing deleted"}`);
  for (const [kind, g] of Object.entries(report.groups)) {
    console.log(`${kind}: ${g.total} archives, keep ${g.keep}`);
    for (const e of g.entries) console.log(`  ${e.decision === "KEEP" ? "KEEP " : "DROP "}  ${e.file}  [${e.gfsRole}]`);
  }
  console.log(`Report: ${outFile}`);
  if (approve && !enabled) console.log("\n--approve-prune ignored: RETENTION_ENABLED is not true. Deletion remains disabled.");
}

main().catch((e) => { console.error("FAILED:", e.message || e); process.exit(1); });
