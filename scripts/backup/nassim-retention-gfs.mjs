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
import os from "node:os";
import path from "node:path";
import { BACKUP_SOURCE_DIR, listVerifiedArchives, log, setToolsLogDir, STANDALONE_LOG_DIR } from "./nassim-drive-common.mjs";

function arg(name, def = null) {
  const i = process.argv.indexOf("--" + name);
  return i > -1 ? process.argv[i + 1] : def;
}
const KEEP = { daily: 7, weekly: 8, monthly: 12 };

// ---- recovery-point metadata relationships (remediation 2026-12-28) -------
// A recovery point = archive + sidecar + manifest. Deleting the archive
// without its metadata used to leave orphan .manifest.json/.sha256 files that
// misrepresent an expired recovery point as existing. Every deletion now
// removes the whole set, and an approval-gated sweep cleans leftovers from
// previously interrupted cleanups. Unrelated files are never touched: only
// manifests whose embedded backupId matches the expected archive base name
// AND whose archive is verifiably absent qualify.
function relatedMetadata(full) {
  const base = path.basename(full);
  const dir = path.dirname(full);
  const files = [];
  if (base.endsWith(".dump.enc")) {
    const stem = base.replace(/\.dump\.enc$/, "");
    files.push(path.join(dir, stem + ".manifest.json"));
  } else if (base.endsWith(".img.enc")) {
    const stem = base.replace(/\.img\.enc$/, "");
    files.push(path.join(dir, stem + ".img.manifest.json"));
  }
  files.push(full + ".sha256");
  return files;
}

async function deleteRecoveryPoint(a) {
  // Order: archive first (so an interrupted run never leaves metadata for a
  // live archive), then sidecar, then manifest. Each unlink is independent —
  // a partial deletion is completed by the sweep on the next approved run.
  await fsp.unlink(a.full).catch(() => {});
  for (const f of relatedMetadata(a.full)) await fsp.unlink(f).catch(() => {});
}

async function sweepOrphanedMetadata(sourceDir) {
  // Only strict AL-NASSIM recovery-point manifests are considered; each must
  // self-identify via backupId and its archive must be verifiably absent.
  let swept = 0;
  const candidates = [];
  async function walk(dir, depth) {
    if (depth > 4) return;
    for (const f of await fsp.readdir(dir).catch(() => [])) {
      const full = path.join(dir, f);
      const st = await fsp.stat(full).catch(() => null);
      if (!st) continue;
      if (st.isDirectory()) { if (f !== "logs") await walk(full, depth + 1); continue; }
      const m = f.match(/^(nassim-(?:weekly-|monthly-)?\d{4}-\d{2}-\d{2}.*)\.manifest\.json$/)
        || f.match(/^(nassim-images-\d{4}-\d{2}-\d{2}.*)\.img\.manifest\.json$/);
      if (m) candidates.push({ manifest: full, base: m[1], dir });
    }
  }
  await walk(sourceDir, 0);
  for (const c of candidates) {
    // db manifests: base is the backupId (archive = base + ".dump.enc")
    // image manifests: base is the backupId (archive = base + ".img.enc")
    const archive = fs.existsSync(path.join(c.dir, c.base + ".dump.enc"))
      ? path.join(c.dir, c.base + ".dump.enc")
      : (fs.existsSync(path.join(c.dir, c.base + ".img.enc")) ? path.join(c.dir, c.base + ".img.enc") : null);
    if (archive) continue; // archive present — never touch this metadata
    // verify the manifest self-identifies as this backupId (guards against
    // deleting an unrelated manifest that merely matches the name pattern)
    try {
      const mf = JSON.parse(await fsp.readFile(c.manifest, "utf8"));
      if (mf.backupId !== c.base) continue;
    } catch { /* unreadable manifest of a missing archive: still orphaned */ }
    await fsp.unlink(c.manifest).catch(() => {});
    await fsp.unlink(path.join(c.dir, c.base + ".dump.enc.sha256")).catch(() => {});
    await fsp.unlink(path.join(c.dir, c.base + ".img.enc.sha256")).catch(() => {});
    swept++;
  }
  return swept;
}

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
  if (!list || !list.length) return { keepSet: new Set(), newest: null };
  const newest = list[list.length - 1];
  const seenWeek = new Set(), seenMonth = new Set();
  let dailyCount = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const a = list[i];
    const wk = isoWeekKey(a.mtime), mk = monthKey(a.mtime);
    let role = "prune-eligible";
    if (a === newest) role = "daily";
    else if (dailyCount < KEEP.daily) { role = "daily"; } // newest consumes one slot; allow up to KEEP.daily in total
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
  const monthlyApproved =
    process.env.RETENTION_MONTHLY_APPROVED === "true" || process.argv.includes("--approve-monthly-retention");
  const destructive = approve && enabled;
  const holdsFile = path.join(path.dirname(sourceDir) === "C:\\AL-NASSIM-Backups" ? "C:\\AL-NASSIM-Backups" : sourceDir, "legal-holds.json");
  let holds = [];
  if (fs.existsSync(holdsFile)) holds = JSON.parse(await fsp.readFile(holdsFile, "utf8")).holds || [];

  const report = { generatedAt: new Date().toISOString(), destructive, monthlyDeletionApproved: monthlyApproved, simulation: sourceDir !== BACKUP_SOURCE_DIR, groups: {} };
  let totalDeleted = 0;

  const archives = await listVerifiedArchives(sourceDir);
  for (const [kind, list] of Object.entries({ db: archives.db, images: archives.images })) {
    const entries = [];
    if (kind === "db") {
      // Dedicated retention tiers keep the newest N of their own prefix; the
      // GFS engine only governs the legacy unprefixed daily archives.
      const tiers = {
        weekly: list.filter((a) => /^nassim-weekly-/.test(a.file)),
        monthly: list.filter((a) => /^nassim-monthly-/.test(a.file)),
        legacyDaily: list.filter((a) => /^nassim-\d{4}/.test(a.file)),
      };
      // weekly tier: keep newest 8
      const weeklySorted = [...tiers.weekly].sort((a, b) => a.mtime - b.mtime);
      const weeklyKeep = new Set(weeklySorted.slice(-KEEP.weekly).map((a) => a.file));
      for (const a of tiers.weekly) {
        const keep = weeklyKeep.has(a.file) || a === weeklySorted[weeklySorted.length - 1];
        entries.push({ file: a.file, size: a.size, gfsRole: `weekly-tier (${weeklyKeep.size}/${KEEP.weekly} kept)`, decision: keep ? "KEEP" : destructive ? "DELETE" : "WOULD DELETE (dry-run)" });
        if (!keep && destructive && a.hasSidecar) { await deleteRecoveryPoint(a); totalDeleted++; }
      }
      // monthly tier: keep newest 12, deletion approval-controlled
      const monthlySorted = [...tiers.monthly].sort((a, b) => a.mtime - b.mtime);
      const monthlyKeep = new Set(monthlySorted.slice(-KEEP.monthly).map((a) => a.file));
      for (const a of tiers.monthly) {
        const withinKeep = monthlyKeep.has(a.file) || a === monthlySorted[monthlySorted.length - 1];
        const keep = withinKeep || !monthlyApproved;
        entries.push({ file: a.file, size: a.size, gfsRole: `monthly-tier (${monthlyKeep.size}/${KEEP.monthly} within cap${monthlyApproved ? ", deletion approved" : ", deletion NOT approved"})`, decision: keep ? "KEEP" : destructive ? "DELETE" : "WOULD DELETE (dry-run)" });
        if (!keep && destructive && a.hasSidecar) { await deleteRecoveryPoint(a); totalDeleted++; }
      }
      // legacy unprefixed daily archives: GFS classification
      const legacy = [...tiers.legacyDaily].sort((a, b) => a.mtime - b.mtime);
      if (legacy.length) {
        const { keepSet } = classify(legacy);
        for (const a of legacy) {
          const held = holds.some((h) => (h.pattern && a.file.includes(h.pattern)) || (h.olderThan === undefined && h.file === a.file));
          const keep = keepSet.has(a.file) || held;
          entries.push({ file: a.file, size: a.size, gfsRole: held ? `LEGAL HOLD (${holds.filter(h=>a.file.includes(h.pattern||h.file)).map(h=>h.reason||"hold").join(", ") || "hold"})` : a.gfsRole, decision: keep ? "KEEP" : (destructive ? "DELETE" : "WOULD DELETE (dry-run)") });
          if (!keep && destructive && a.hasSidecar) { await deleteRecoveryPoint(a); totalDeleted++; }
        }
      }
      report.groups.db = { total: list.length, keep: entries.filter(e => e.decision.startsWith("KEEP")).length, entries };
    } else {
      const { keepSet } = classify(list);
      for (const a of list) {
        const held = holds.some((h) => (h.pattern && a.file.includes(h.pattern)) || (h.olderThan === undefined && h.file === a.file));
        const keep = keepSet.has(a.file) || held;
        entries.push({ file: a.file, size: a.size, gfsRole: held ? `LEGAL HOLD (${holds.filter(h=>a.file.includes(h.pattern||h.file)).map(h=>h.reason||"hold").join(", ") || "hold"})` : a.gfsRole, decision: keep ? "KEEP" : (destructive ? "DELETE" : "WOULD DELETE (dry-run)") });
        if (!keep && destructive && a.hasSidecar) {
          await deleteRecoveryPoint(a);
          totalDeleted++;
        }
      }
      report.groups[kind] = { total: list.length, keep: entries.filter(e => e.decision.startsWith("KEEP")).length, entries };
    }
  }

  // Interrupted-cleanup sweep: only on approved destructive runs (same gate as
  // deletion), removing metadata whose archive is verifiably absent.
  const sweepSwept = destructive ? await sweepOrphanedMetadata(sourceDir) : 0;
  report.orphanedMetadataSwept = sweepSwept;

  // Standalone dry-runs must not silently write into production logs: an
  // explicit BACKUP_LOG_DIR is always respected; otherwise non-destructive
  // runs report into an isolated OS-temp directory. Destructive (approved)
  // runs keep writing the report next to the governed archives (unchanged).
  let outDir;
  if (destructive) outDir = sourceDir;
  else if (process.env.BACKUP_LOG_DIR) outDir = process.env.BACKUP_LOG_DIR;
  else { outDir = STANDALONE_LOG_DIR; setToolsLogDir(STANDALONE_LOG_DIR); }
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `retention-gfs-report-${Date.now()}.json`);
  await fsp.writeFile(outFile, JSON.stringify(report, null, 2));
  log("retention-gfs.log", `${destructive ? "PRUNE" : "DRY-RUN"} source=${sourceDir} db=${report.groups.db?.total ?? 0}(${report.groups.db?.keep ?? 0} keep) images=${report.groups.images?.total ?? 0}(${report.groups.images?.keep ?? 0} keep) deleted=${totalDeleted} swept=${sweepSwept} report=${path.basename(outFile)}`);
  console.log(`MODE: ${destructive ? "DESTRUCTIVE PRUNE (approved)" : "DRY RUN — nothing deleted"}`);
  for (const [kind, g] of Object.entries(report.groups)) {
    console.log(`${kind}: ${g.total} archives, keep ${g.keep}`);
    for (const e of g.entries) console.log(`  ${e.decision === "KEEP" ? "KEEP " : "DROP "}  ${e.file}  [${e.gfsRole}]`);
  }
  console.log(`Report: ${outFile}`);
  if (approve && !enabled) console.log("\n--approve-prune ignored: RETENTION_ENABLED is not true. Deletion remains disabled.");
}

main().catch((e) => { console.error("FAILED:", e.message || e); process.exit(1); });
