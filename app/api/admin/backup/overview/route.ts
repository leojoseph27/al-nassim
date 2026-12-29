import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { prisma } from "@/lib/db";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

export const dynamic = "force-dynamic";

const pexec = promisify(execFile);

/**
 * ADMIN-ONLY backup dashboard data — everything is read from real sources:
 *  - health report JSON (written by nassim-backup-status.mjs, a real executed run)
 *  - sync log (last verified sync line)
 *  - scheduler config (the authoritative schedule the application scheduler uses)
 *  - application scheduler/worker health (PostgreSQL BackupRuntime heartbeats)
 * All timestamps are returned as UTC ISO strings; the UI renders them in
 * Asia/Kuwait and labels the timezone.
 */
export async function GET() {
  const admin = await requireAdmin();
  if (!admin) return NextResponse.json({ success: false, data: null, error: "Admin authentication required." }, { status: 401 });

  let health: { generatedAt?: string; warnings?: number; critical?: number; database?: { lastFailure?: string | null }; imageBackup?: { lastFailure?: string | null } } | null = null;
  try { health = JSON.parse(await fs.readFile("C:\\AL-NASSIM-Backups\\logs\\backup-health-report.json", "utf8")); } catch { health = null; }

  let syncLast: { line: string; at: string | null } = { line: "unavailable", at: null };
  for (const p of ["C:\\AL-NASSIM-Backup-Test\\logs\\sync.log", "C:\\AL-NASSIM-Backups\\logs\\sync.log"]) {
    try {
      const log = await fs.readFile(p, "utf8");
      const lines = log.trim().split("\n").filter(Boolean);
      const last = lines[lines.length - 1] || "";
      const at = last.match(/^(\d{4}-\d{2}-\d{2}T[^ ]+)/)?.[1] ?? null;
      if (at && (!syncLast.at || at > syncLast.at)) syncLast = { line: last.slice(0, 160), at };
    } catch { /* try next path */ }
  }

  // newest archive per tier + images, derived from the actual files (the
  // health report JSON is only refreshed by scheduled status runs and can lag)
  let liveTiers: Record<string, { valid: number; newest: string | null }> = { daily: { valid: 0, newest: null }, weekly: { valid: 0, newest: null }, monthly: { valid: 0, newest: null } };
  let lastDbArchive: string | null = null, lastImgArchive: string | null = null;
  // archives live in database/<tier>/<date>/ since the tiered layout — walk
  // recursively; the flat root is legacy
  const DB_DIR = "C:\\AL-NASSIM-Backups\\database";
  const walkDumps = async (dir: string, tier: "daily" | "weekly" | "monthly"): Promise<void> => {
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walkDumps(p, tier);
      else if (e.name.endsWith(".dump.enc")) {
        const st = await fs.stat(p).catch(() => null);
        if (!st?.isFile()) continue;
        liveTiers[tier].valid++;
        const iso = st.mtime.toISOString();
        if (!liveTiers[tier].newest || iso > liveTiers[tier].newest) liveTiers[tier].newest = iso;
        if (!lastDbArchive || iso > lastDbArchive) lastDbArchive = iso;
      }
    }
  };
  try {
    for (const tier of ["daily", "weekly", "monthly"] as const) {
      await walkDumps(`${DB_DIR}\\${tier}`, tier);
    }
    try {
      for (const day of await fs.readdir("C:\\AL-NASSIM-Backups\\images")) {
        for (const f of await fs.readdir(`C:\\AL-NASSIM-Backups\\images\\${day}`).catch(() => [])) {
          if (!f.endsWith(".img.enc")) continue;
          const st = await fs.stat(`C:\\AL-NASSIM-Backups\\images\\${day}\\${f}`).catch(() => null);
          if (st?.isFile() && (!lastImgArchive || st.mtime.toISOString() > lastImgArchive)) lastImgArchive = st.mtime.toISOString();
        }
      }
    } catch { /* images dir missing */ }
  } catch { /* backups dir missing */ }

  let schedule: Record<string, unknown> | null = null;
  let schedulerState: Record<string, string> = {};
  try { schedule = JSON.parse(await fs.readFile("C:\\AL-NASSIM-Backups\\backup-schedule.json", "utf8")); } catch { schedule = null; }
  try { schedulerState = (JSON.parse(await fs.readFile("C:\\AL-NASSIM-Backups\\logs\\scheduler-state.json", "utf8"))).lastRun ?? {}; } catch { /* fresh */ }

  // AUDIT CLEANUP (2026-12-28): the Windows Task Scheduler health probe was
  // removed — scheduler/worker health is reported from the application's
  // own PostgreSQL heartbeats (BackupRuntime), which also works on Linux
  // and cloud hosts where no Windows task exists.

  // next run per op — computed by the backup daemon itself (`--next`), the
  // SINGLE implementation of schedule logic (the previous duplicated TS
  // computation here could drift from the scheduler's real behaviour).
  const nextRuns: Record<string, string | null> = {};
  try {
    const out = await pexec("node", [String(path.join(process.cwd(), "scripts", "backup", "nassim-backup-daemon.mjs")), "--next"], { timeout: 20_000, maxBuffer: 1_000_000 });
    const parsed = JSON.parse(out.stdout) as { ops?: Record<string, { next?: string | null }> };
    for (const [op, v] of Object.entries(parsed.ops ?? {})) nextRuns[op] = v.next ?? null;
  } catch {
    for (const op of ["imageBackup", "sync", "dailyBackup", "alert", "weeklyBackup", "restoreTest", "monthlyBackup"]) nextRuns[op] = null;
  }

  const soonest = Object.entries(nextRuns).filter(([, v]) => v).sort((a, b) => (a[1] as string).localeCompare(b[1] as string))[0] ?? null;

  // ---- redesigned Overview inputs (all real) ----
  // actual storage used by the backup store (archives + sidecars + manifests)
  let storageBytes = 0;
  const walkAll = async (dir: string): Promise<void> => {
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walkAll(p);
      else { const st = await fs.stat(p).catch(() => null); if (st?.isFile()) storageBytes += st.size; }
    }
  };
  try {
    await walkAll("C:\\AL-NASSIM-Backups\\database");
    await walkAll("C:\\AL-NASSIM-Backups\\images");
  } catch { /* store missing — storageBytes stays 0 and UI shows Unavailable */ }

  // newest image archive + size
  let lastImgSize: number | null = null;
  if (lastImgArchive) {
    const findImg = async (dir: string): Promise<number | null> => {
      for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { const r = await findImg(p); if (r !== null) return r; }
        else if (e.name.endsWith(".img.enc")) { const st = await fs.stat(p).catch(() => null); if (st && st.mtime.toISOString() === lastImgArchive) return st.size; }
      }
      return null;
    };
    lastImgSize = await findImg("C:\\AL-NASSIM-Backups\\images");
  }

  // 5 most recent recovery points across tiers, with REAL sha256 verification
  // (sidecar vs actual bytes) — never a badge without evidence
  type RecentPoint = { backupId: string; tier: string; kind: string; createdAt: string; sizeBytes: number; sha256Ok: boolean; manifestOk: boolean };
  const recent: RecentPoint[] = [];
  const collectTier = async (tier: string, dir: string): Promise<void> => {
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await collectTier(tier, p);
      else if (e.name.endsWith(".dump.enc")) {
        const st = await fs.stat(p).catch(() => null);
        if (!st?.isFile()) continue;
        let sha256Ok = false;
        try {
          const expected = (await fs.readFile(p + ".sha256", "utf8")).trim().split(/\s+/)[0].toLowerCase();
          const actual = crypto.createHash("sha256").update(await fs.readFile(p)).digest("hex");
          sha256Ok = expected === actual;
        } catch { sha256Ok = false; }
        let manifestOk = false;
        try {
          const m = JSON.parse(await fs.readFile(p.replace(/\.dump\.enc$/, ".manifest.json"), "utf8"));
          manifestOk = m?.backupId === e.name.replace(/\.dump\.enc$/, "") && typeof m?.sha256 === "string";
        } catch { manifestOk = false; }
        recent.push({ backupId: e.name.replace(/\.dump\.enc$/, ""), tier, kind: "database", createdAt: st.mtime.toISOString(), sizeBytes: st.size, sha256Ok, manifestOk });
      }
    }
  };
  for (const tier of ["daily", "weekly", "monthly"] as const) {
    await collectTier(tier, `C:\\AL-NASSIM-Backups\\database\\${tier}`);
  }
  recent.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  // last isolated restore-test result from the real report file
  let restoreTest: { status: string; at: string | null } = { status: "unavailable", at: null };
  try {
    const rtLog = await fs.readFile("C:\\AL-NASSIM-Backups\\logs\\restore-test.log", "utf8");
    const lines = rtLog.trim().split("\n").filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      const at = l.match(/^(\d{4}-\d{2}-\d{2}T[^ ]+)/)?.[1] ?? null;
      if (/PASS|restore test OK|completed/i.test(l)) { restoreTest = { status: "Passed", at }; break; }
      if (/FAIL|REFUSED|ERROR/i.test(l)) { restoreTest = { status: "Failed", at }; break; }
    }
  } catch { /* no log — stays unavailable */ }

  // ---- ACTIVE WARNING DERIVATION ----
  // Every warning below is computed from real evidence: the actual archive
  // inventory on disk, the sync/restore-test logs, the runtime heartbeats in
  // PostgreSQL and the health report. Only currently-detected conditions are
  // listed (a condition that no longer holds simply stops being reported —
  // resolved warnings are never shown as active). If a reason cannot be
  // established, the warning says so explicitly.
  type BkWarning = {
    title: string; severity: "warning" | "critical"; component: string;
    reason: string; detectedAt: string | null; evidence: string;
    recommendedAction: string; status: "Active";
  };
  const warnings: BkWarning[] = [];
  const nowMs = Date.now();

  // 1) scheduler / worker availability (real heartbeats)
  try {
    const beats = (await prisma.$queryRaw<{ kind: string; lastbeat: Date }[]>`
      SELECT DISTINCT ON ("kind") "kind", "lastBeatAt" AS "lastbeat"
      FROM "BackupRuntime" WHERE "exitedAt" IS NULL
      ORDER BY "kind", "lastBeatAt" DESC`);
    const beatOf = (kinds: string[]) => beats.filter((b) => kinds.includes(b.kind)).map((b) => b.lastbeat.getTime()).sort((a, b) => b - a)[0] ?? null;
    const schedBeat = beatOf(["scheduler", "all"]);
    const workerBeat = beatOf(["worker", "all"]);
    if (schedBeat === null) warnings.push({ title: "Scheduler status could not be determined", severity: "critical", component: "Backup scheduler", reason: "No scheduler heartbeat exists in the PostgreSQL runtime table.", detectedAt: null, evidence: "BackupRuntime has no live scheduler row — the daemon may never have started.", recommendedAction: "Start the 'AL-NASSIM Backup Service' scheduled task (or run nassim-backup-daemon.mjs --mode all) and verify the heartbeat appears.", status: "Active" });
    else if (nowMs - schedBeat > 3 * 60_000) warnings.push({ title: "Backup scheduler unavailable", severity: "critical", component: "Backup scheduler", reason: `Last scheduler heartbeat is ${Math.round((nowMs - schedBeat) / 60000)} minutes old (expected at most every minute).`, detectedAt: new Date(schedBeat).toISOString(), evidence: `BackupRuntime lastBeatAt=${new Date(schedBeat).toISOString()}`, recommendedAction: "Check the daemon service log (scripts/backup/daemon-service.log) and restart the 'AL-NASSIM Backup Service' task.", status: "Active" });
    if (workerBeat === null) warnings.push({ title: "Worker status could not be determined", severity: "critical", component: "Backup worker", reason: "No worker heartbeat exists in the PostgreSQL runtime table.", detectedAt: null, evidence: "BackupRuntime has no live worker row.", recommendedAction: "Start the backup daemon (mode all or worker) and verify the heartbeat appears.", status: "Active" });
    else if (nowMs - workerBeat > 3 * 60_000) warnings.push({ title: "Backup worker unavailable", severity: "critical", component: "Backup worker", reason: `Last worker heartbeat is ${Math.round((nowMs - workerBeat) / 60000)} minutes old; queued jobs will not execute.`, detectedAt: new Date(workerBeat).toISOString(), evidence: `BackupRuntime lastBeatAt=${new Date(workerBeat).toISOString()}`, recommendedAction: "Restart the 'AL-NASSIM Backup Service' task; queued jobs resume automatically.", status: "Active" });
  } catch {
    warnings.push({ title: "Scheduler/worker status could not be determined", severity: "warning", component: "Backup scheduler / worker", reason: "The runtime heartbeat table could not be read from PostgreSQL.", detectedAt: null, evidence: "BackupRuntime query failed.", recommendedAction: "Check database connectivity, then reopen this panel.", status: "Active" });
  }

  // 2) latest DB backup overdue / missing / failed (schedule: daily at 10:15 KWT, tolerance 26h)
  if (!lastDbArchive) {
    warnings.push({ title: "No database backup archive exists", severity: "critical", component: "Database backup", reason: "No verified .dump.enc archive was found in the backup store.", detectedAt: null, evidence: "database/daily|weekly|monthly contain no archives.", recommendedAction: "Run a database backup now (Run Backup Now) and check logs/backup.log for the failure reason.", status: "Active" });
  } else if (nowMs - Date.parse(lastDbArchive) > 26 * 3600_000) {
    warnings.push({ title: "Database backup is overdue", severity: "warning", component: "Database backup", reason: `The newest archive is ${((nowMs - Date.parse(lastDbArchive)) / 3600000).toFixed(1)} hours old; the daily schedule should produce one within 26 hours.`, detectedAt: lastDbArchive, evidence: `newest archive mtime ${lastDbArchive}${recent[0] ? `, file ${recent[0].backupId}.dump.enc` : ""}`, recommendedAction: "Verify the scheduler is running and check logs/backup.log and logs/scheduler.log for failed runs.", status: "Active" });
  }
  if (health?.database?.lastFailure) {
    warnings.push({ title: "Database backup previously failed", severity: "warning", component: "Database backup", reason: "The last recorded backup run ended in failure.", detectedAt: health.generatedAt ?? null, evidence: String(health.database.lastFailure).slice(0, 300), recommendedAction: "Check logs/backup.log for the failing run, fix the cause, then run a backup manually to confirm.", status: "Active" });
  }

  // 3) image backup overdue / failed
  if (!lastImgArchive) {
    warnings.push({ title: "No image backup archive exists", severity: "warning", component: "Image backup", reason: "No .img.enc image archive was found in the backup store.", detectedAt: null, evidence: "images/ contains no archives.", recommendedAction: "Confirm the uploads directory exists and enqueue an image backup; check logs/images-backup.log.", status: "Active" });
  } else if (nowMs - Date.parse(lastImgArchive) > 26 * 3600_000) {
    warnings.push({ title: "Image backup is overdue", severity: "warning", component: "Image backup", reason: `The newest image archive is ${((nowMs - Date.parse(lastImgArchive)) / 3600000).toFixed(1)} hours old.`, detectedAt: lastImgArchive, evidence: `newest image archive mtime ${lastImgArchive}`, recommendedAction: "Check logs/images-backup.log; the image backup refuses to run without a fresh database backup (by design).", status: "Active" });
  }
  if (health?.imageBackup?.lastFailure) {
    warnings.push({ title: "Image backup previously failed", severity: "warning", component: "Image backup", reason: "The last recorded image backup run ended in failure.", detectedAt: health.generatedAt ?? null, evidence: String(health.imageBackup.lastFailure).slice(0, 300), recommendedAction: "Review logs/images-backup.log for the failing run.", status: "Active" });
  }

  // 4) off-site sync failed / undetermined
  if (!syncLast.at) {
    warnings.push({ title: "Off-site synchronization has never completed", severity: "warning", component: "Off-site sync", reason: "No successful sync record was found in either sync log.", detectedAt: null, evidence: "C:\\AL-NASSIM-Backup-Test\\logs\\sync.log and logs\\sync.log have no usable lines.", recommendedAction: "Verify the sync destination is available, then run the sync operation; check logs/drive-sync.log.", status: "Active" });
  } else if (!/SYNC OK|ALREADY SYNCED/.test(syncLast.line)) {
    warnings.push({ title: "Off-site synchronization failed", severity: "warning", component: "Off-site sync", reason: "The most recent sync log line reports a failure.", detectedAt: syncLast.at, evidence: syncLast.line, recommendedAction: "Check the sync destination availability and logs/drive-sync.log, then re-run the sync.", status: "Active" });
  }

  // 5) archive integrity verification failure (actual bytes vs sidecar, computed above)
  for (const p of recent.filter((x) => !x.sha256Ok || !x.manifestOk).slice(0, 3)) {
    warnings.push({
      title: "Backup archive failed integrity verification",
      severity: "warning", component: `Recovery point ${p.backupId}`,
      reason: !p.sha256Ok ? "The archive's actual SHA-256 does not match its sidecar (or the sidecar is missing)." : "The archive's manifest is missing or inconsistent with the archive.",
      detectedAt: p.createdAt, evidence: `${p.backupId}.dump.enc — sha256Ok=${p.sha256Ok}, manifestOk=${p.manifestOk}`,
      recommendedAction: "Do not restore from this archive. Keep it for investigation and create a fresh backup; check the disk for errors.",
      status: "Active",
    });
  }

  // 6) restore test failed or overdue (weekly schedule, 8-day tolerance)
  if (restoreTest.status === "Failed") {
    warnings.push({ title: "Isolated restore test failed", severity: "warning", component: "Restore test (isolated)", reason: "The most recent isolated restore-test run reported a failure.", detectedAt: restoreTest.at, evidence: "logs/restore-test.log — latest line reports FAIL/REFUSED/ERROR.", recommendedAction: "Read logs/restore-test.log and the referenced restore-test report JSON; fix the cause and re-run the weekly test.", status: "Active" });
  } else if (restoreTest.status === "unavailable" || !restoreTest.at) {
    warnings.push({ title: "Restore test status could not be determined", severity: "warning", component: "Restore test (isolated)", reason: "No restore-test log entries were found, so recovery readiness is unproven.", detectedAt: null, evidence: "logs/restore-test.log missing or empty.", recommendedAction: "Run the isolated restore test once to establish a verified baseline.", status: "Active" });
  } else if (nowMs - Date.parse(restoreTest.at) > 8 * 24 * 3600_000) {
    warnings.push({ title: "Restore test is overdue", severity: "warning", component: "Restore test (isolated)", reason: `The last passed restore test is ${Math.round((nowMs - Date.parse(restoreTest.at)) / 86400000)} days old (weekly schedule).`, detectedAt: restoreTest.at, evidence: `last PASS at ${restoreTest.at}`, recommendedAction: "Confirm the weekly restore-test schedule is enabled and the scheduler is running.", status: "Active" });
  }

  // 7) retention policy not satisfied (a tier with zero recovery points)
  for (const tier of ["daily", "weekly", "monthly"] as const) {
    const v = liveTiers[tier]?.valid ?? 0;
    if (v === 0) {
      warnings.push({ title: `Retention policy not satisfied (${tier} tier empty)`, severity: "warning", component: `Retention — ${tier} tier`, reason: `The ${tier} tier contains no verified recovery points, so no ${tier} recovery exists.`, detectedAt: null, evidence: `database/${tier} holds 0 archives (policy target ${tier === "daily" ? 7 : tier === "weekly" ? 8 : 12}).`, recommendedAction: `Confirm the ${tier} backup schedule is enabled and let the tier accumulate; check the scheduler is running.`, status: "Active" });
    }
  }

  // 8) health report missing or stale — never claim healthy without completed checks
  const healthAge = health?.generatedAt ? nowMs - Date.parse(String(health.generatedAt)) : null;
  if (!health || healthAge === null) {
    warnings.push({ title: "System health could not be determined", severity: "warning", component: "Health checks", reason: "No health report was found, so required checks have not completed.", detectedAt: null, evidence: "logs/backup-health-report.json missing.", recommendedAction: "Run the backup status check (nassim-backup-status.mjs) to generate a fresh report.", status: "Active" });
  } else if (healthAge > 26 * 3600_000) {
    warnings.push({ title: "Health report is stale", severity: "warning", component: "Health checks", reason: `The latest health report is ${Math.round(healthAge / 3600000)} hours old; its results may not reflect the current state.`, detectedAt: String(health.generatedAt), evidence: `report generatedAt ${health.generatedAt}`, recommendedAction: "Run the backup status check to refresh the health report.", status: "Active" });
  }

  const criticalCount = warnings.filter((w) => w.severity === "critical").length;
  const warningCount = warnings.length - criticalCount;

  // application-scheduler pickup confirmation (real heartbeat data)
  let pickup: { configSavedAt?: string | null; lastTickAt?: string | null; alive?: boolean } = {};
  try {
    const rt = await prisma.backupRuntime.findFirst({ orderBy: { lastBeatAt: "desc" } });
    if (rt) pickup = { configSavedAt: rt.configSavedAt, lastTickAt: rt.lastTickAt?.toISOString() ?? null, alive: Date.now() - rt.lastBeatAt.getTime() < 3 * 60_000 };
  } catch { /* queue tables unavailable */ }

  return NextResponse.json({
    success: true,
    data: {
      health,
      healthGeneratedAt: (health as { generatedAt?: string } | null)?.generatedAt ?? null,
      liveTiers,
      lastDbArchive,
      lastImgArchive,
      syncLast,
      schedule,
      schedulerState,
      pickup,
      nextRuns,
      nextOverall: soonest ? { op: soonest[0], at: soonest[1] } : null,
      recentRecoveryPoints: recent.slice(0, 5),
      storageBytes,
      lastImgSize,
      restoreTest,
      warnings,
      warningCounts: { warning: warningCount, critical: criticalCount },
      timezone: "Asia/Kuwait",
    },
    error: null,
  });
}
