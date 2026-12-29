// nassim-backup-daemon.mjs — application-level backup scheduler + worker.
//
// Replaces the "run node every 5 minutes from Windows Task Scheduler"
// dispatcher (nassim-scheduler.mjs) with a long-running, platform-independent
// process whose durable state lives in PostgreSQL (BackupJob / BackupJobEvent
// / BackupRuntime), so schedules and jobs survive restarts and crashes and
// the same code runs unchanged on Windows, Linux, Docker or cloud.
//
// The AUTHORITATIVE schedule remains backup-schedule.json (Admin UI writes
// it); this process re-reads it on every scheduler tick, so UI changes apply
// without a restart. There is deliberately NO code path to
// nassim-admin-restore.mjs — the active-database restore stays an explicit,
// token-gated Admin API action.
//
// Guarantees (mirroring and extending the old dispatcher):
//   - Exactly-once per (operation, period): the (op, periodKey) unique row is
//     the dedupe unit; enqueue is idempotent (upsert, no reset of terminal
//     rows), claiming uses SELECT ... FOR UPDATE SKIP LOCKED + a lease.
//   - Missed-run policy: same-period catch-up — an operation whose configured
//     time passed while the machine was off is enqueued on the first tick
//     afterwards and runs once (+ bounded retries). Nothing runs outside its
//     period. (Documented in the final migration report.)
//   - Worker crash recovery: every running job holds a lease (default 30 min,
//     renewed every 60 s while the script runs). If the lease lapses, the job
//     is requeued (bounded by maxAttempts) or marked failed('worker lost lease').
//   - Concurrency 1: backup-family operations never overlap (the weekly
//     backup and the isolated restore test serialize in enqueue order).
//   - Safe retries: attempts<=maxAttempts with 5 min / 15 min backoff; a
//     failed attempt never marks the period as done.
//   - History: BackupJobEvent rows record enqueued/claimed/started/succeeded/
//     failed/retry/lease_lost with timestamps and real failure reasons.
//   - Heartbeats: BackupRuntime rows (kind scheduler|worker) — UI health is
//     derived from lastBeatAt, never from flags.
//
// Usage:
//   node nassim-backup-daemon.mjs --mode all|scheduler|worker   (run)
//   node nassim-backup-daemon.mjs --next                        (JSON next-runs)
//   node nassim-backup-daemon.mjs --status                      (JSON runtime state)
//   node nassim-backup-daemon.mjs --seed-state <scheduler-state.json>
//        (one-time migration: carry over "already ran this period" markers so
//         the cutover does not re-run operations that already ran today)

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { loadAppEnv, resolvePaths, dbUrl, localPartsInTz, utcFromLocalInTz } from "./platform/env.mjs";
import { runClassFor } from "./retention-eligibility.mjs";

const pexec = promisify(execFile);
const VERSION = "pg-queue-1.0.0";
const PROJECT_ROOT = loadAppEnv(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."));
const P = resolvePaths();
const TIMEZONE = "Asia/Kuwait";

const SCHEDULER_TICK_MS = 60_000;   // enqueue pass every minute
const WORKER_POLL_MS = 20_000;      // claim pass every 20 s
const LEASE_MINUTES = 30;           // must exceed the longest backup script timeout
const LEASE_RENEW_MS = 60_000;
const BEAT_MS = 15_000;
const SCRIPT_TIMEOUT_MS = 30 * 60_000;
const MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [5 * 60_000, 15 * 60_000];

const OPS = ["imageBackup", "sync", "dailyBackup", "alert", "weeklyBackup", "restoreTest", "monthlyBackup"];
const DAY_NAMES = { Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6 };

const OP_SCRIPT = {
  imageBackup: "nassim-image-backup.mjs",
  sync: "nassim-test-backup-sync.mjs",
  dailyBackup: "nassim-backup.mjs",
  alert: "nassim-backup-alert.mjs",
  weeklyBackup: "nassim-backup.mjs",
  restoreTest: "nassim-restore-test.mjs",
  monthlyBackup: "nassim-backup.mjs",
};
function opArgs(op) {
  return op === "weeklyBackup" ? ["--tier", "weekly"] : op === "monthlyBackup" ? ["--tier", "monthly"] : [];
}

// statement_timeout bounds every query: if a pooled connection goes
// half-open (e.g. after a network drop or forced process kill), the pending
// query errors out instead of hanging the daemon's event loop forever, and
// node-postgres retires the broken connection automatically.
//
// Session timezone pinned to UTC (2026-12-28 fix): Prisma 7 + driver adapter
// serializes DateTime params as naive UTC strings, and the `${iso}::timestamp`
// casts in claimNextJob rely on the session TZ for the naive→timestamptz
// promotion. Under the Neon pooler's default session TZ (Asia/Riyadh, +3 h)
// every scheduler timestamp was written 3 h early, which stalled the due
// check and broke heartbeat freshness. A UTC session makes both write paths
// exact; naive `timestamp` comparisons are session-TZ-independent anyway.
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl(), statement_timeout: 15_000, options: "-c timezone=UTC" }) });

const DEFAULT_SCHEDULE = {
  imageBackup: { enabled: true, kind: "daily", at: "06:30" },
  sync: { enabled: true, kind: "daily", at: "08:15" },
  dailyBackup: { enabled: true, kind: "daily", at: "08:30" },
  alert: { enabled: true, kind: "daily", at: "08:30" },
  weeklyBackup: { enabled: true, kind: "weekly", day: "Sunday", at: "09:30" },
  restoreTest: { enabled: true, kind: "weekly", day: "Sunday", at: "09:30" },
  monthlyBackup: { enabled: true, kind: "monthly", dayOfMonth: 1, at: "09:45" },
};

async function loadConfig() {
  let cfg;
  try {
    cfg = JSON.parse(await fsp.readFile(P.scheduleFile, "utf8"));
  } catch {
    return { config: structuredClone(DEFAULT_SCHEDULE), savedAt: null, mtime: null };
  }
  const merged = structuredClone(DEFAULT_SCHEDULE);
  for (const op of OPS) if (cfg[op]) Object.assign(merged[op], cfg[op]);
  return { config: merged, savedAt: typeof cfg.savedAt === "string" ? cfg.savedAt : null, mtime: (await fsp.stat(P.scheduleFile).catch(() => null))?.mtime.toISOString() ?? null };
}

/* ---------- period + due computation (same semantics as the old dispatcher) ---------- */

function periodKeyFor(op, cfg, now) {
  // Keys are LOCAL (Asia/Kuwait) calendar dates — never UTC dates of local
  // instants (an earlier draft sliced the UTC instant and got an off-by-one).
  const p = localPartsInTz(now, TIMEZONE);
  const ymd = (y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  if (cfg.kind === "weekly") {
    // Monday-anchored local week (matches the seeded legacy markers, e.g.
    // Sunday 2026-12-27 belongs to week:2026-12-21).
    const dayIdx = DAY_NAMES[weekdayFullName(p.weekday)];
    const mondayOffset = (dayIdx + 6) % 7;
    // Day arithmetic via UTC on the local Y/M/D triplet (each part ≤ 31, safe).
    const monday = new Date(Date.UTC(p.year, p.month - 1, p.day - mondayOffset));
    return `week:${ymd(monday.getUTCFullYear(), monday.getUTCMonth() + 1, monday.getUTCDate())}`;
  }
  if (cfg.kind === "monthly") return `month:${p.year}-${String(p.month).padStart(2, "0")}`;
  return `day:${ymd(p.year, p.month, p.day)}`;
}

function weekdayFullName(abbr) {
  const map = { Sun: "Sunday", Mon: "Monday", Tue: "Tuesday", Wed: "Wednesday", Thu: "Thursday", Fri: "Friday", Sat: "Saturday" };
  return map[abbr] ?? "Sunday";
}

/** UTC instant of this period's scheduled moment (may be in the past → catch-up). */
function scheduledInstant(cfg, now) {
  const [hh, mm] = (cfg.at || "00:00").split(":").map(Number);
  const p = localPartsInTz(now, TIMEZONE);
  if (cfg.kind === "weekly") {
    const dayIdx = DAY_NAMES[weekdayFullName(p.weekday)];
    const target = DAY_NAMES[cfg.day] ?? 0;
    const delta = (target - dayIdx + 7) % 7; // 0..6 days back within this local week
    return utcFromLocalInTz(p.year, p.month, p.day - delta, hh, mm, TIMEZONE);
  }
  if (cfg.kind === "monthly") {
    // anchor on the configured day if it already passed this month, else "now"
    // (only reached when isDueNow already matched, so it is the past slot)
    return utcFromLocalInTz(p.year, p.month, p.day >= (cfg.dayOfMonth ?? 1) ? (cfg.dayOfMonth ?? 1) : p.day, hh, mm, TIMEZONE);
  }
  return utcFromLocalInTz(p.year, p.month, p.day, hh, mm, TIMEZONE);
}

function isDueNow(cfg, now) {
  const p = localPartsInTz(now, TIMEZONE);
  const [hh, mm] = (cfg.at || "00:00").split(":").map(Number);
  const minutesNow = p.hour * 60 + p.minute;
  if (cfg.kind === "weekly" && (DAY_NAMES[weekdayFullName(p.weekday)] ?? 0) !== (DAY_NAMES[cfg.day] ?? 0)) return false;
  if (cfg.kind === "monthly" && p.day !== (cfg.dayOfMonth ?? 1)) return false;
  return minutesNow >= hh * 60 + mm;
}

/** Next future run (for --next / API): the exact next slot >= now. */
function nextRun(cfg, now) {
  if (cfg.enabled === false) return null;
  const [hh, mm] = (cfg.at || "00:00").split(":").map(Number);
  // DEFECT FIX (2026-12-28 audit): the previous implementation walked forward
  // in 30-minute steps and snapped when a sample landed on/after the target —
  // any schedule time in 23:31–23:59 was never sampled and returned null
  // (silently never scheduled), and non-matching cases burned a 400-day walk
  // of Intl conversions (multi-second/minute latency in --next). Direct
  // calendar computation is exact for every hh:mm and O(1).
  const p = localPartsInTz(now, TIMEZONE);
  const candidates = [];
  if (cfg.kind === "weekly") {
    const dayIdx = DAY_NAMES[weekdayFullName(p.weekday)];
    const target = DAY_NAMES[cfg.day] ?? 0;
    const delta = (target - dayIdx + 7) % 7; // 0..6 days ahead
    for (const add of [delta, delta + 7]) candidates.push([p.year, p.month, p.day + add]);
  } else if (cfg.kind === "monthly") {
    const d = cfg.dayOfMonth ?? 1;
    for (const [y, m] of [[p.year, p.month], [p.month === 12 ? p.year + 1 : p.year, p.month === 12 ? 1 : p.month + 1]]) candidates.push([y, m, d]);
  } else {
    candidates.push([p.year, p.month, p.day], [p.year, p.month, p.day + 1]);
  }
  for (const [y, m, d] of candidates) {
    const s = utcFromLocalInTz(y, m, d, hh, mm, TIMEZONE);
    if (s.getTime() >= now.getTime()) return s;
  }
  return null;
}

/* ---------- scheduler pass: enqueue due operations ---------- */

async function schedulerTick(runtimeId) {
  const { config, savedAt, mtime } = await loadConfig();
  const now = new Date();
  await prisma.backupRuntime.update({
    where: { id: runtimeId },
    data: { lastTickAt: now, lastConfigAt: mtime ? new Date(mtime) : null, configSavedAt: savedAt },
  });
  let enqueued = 0;
  for (const op of OPS) {
    const cfg = config[op];
    if (!cfg || cfg.enabled === false) continue;
    const pk = periodKeyFor(op, cfg, now);
    if (!isDueNow(cfg, now)) continue;
    const scheduledFor = scheduledInstant(cfg, now);
    // Idempotent enqueue: create only if this period has no row at all.
    const existing = await prisma.backupJob.findUnique({ where: { op_periodKey: { op, periodKey: pk } } });
    if (existing) continue; // terminal or in-flight — dedupe holds
    const job = await prisma.backupJob.create({
      data: { op, periodKey: pk, tier: cfg.kind === "weekly" ? "weekly" : cfg.kind === "monthly" ? "monthly" : "daily", scheduledFor, maxAttempts: MAX_ATTEMPTS },
    });
    await prisma.backupJobEvent.create({ data: { jobId: job.id, phase: "enqueued", detail: `scheduled ${cfg.kind} at ${cfg.at} ${TIMEZONE}` } });
    enqueued++;
  }
  return enqueued;
}

/* ---------- worker pass: claim one job and run it ---------- */

let runningJob = null; // in-process guard; the DB lease is the durable guard

async function renewLease(jobId) {
  await prisma.backupJob.update({ where: { id: jobId }, data: { leaseUntil: new Date(Date.now() + LEASE_MINUTES * 60_000) } }).catch(() => {});
}

async function recoverStaleLeases() {
  // Jobs whose worker died: lease lapsed while status=running.
  const stale = await prisma.backupJob.findMany({ where: { status: "running", leaseUntil: { lt: new Date() } } });
  for (const job of stale) {
    if (job.attempts < job.maxAttempts) {
      const backoff = RETRY_BACKOFF_MS[Math.min(job.attempts - 1, RETRY_BACKOFF_MS.length - 1)] ?? 5 * 60_000;
      await prisma.backupJob.update({ where: { id: job.id }, data: { status: "pending", claimedBy: null, claimedAt: null, leaseUntil: null, scheduledFor: new Date(Date.now() + backoff) } });
      await prisma.backupJobEvent.create({ data: { jobId: job.id, phase: "lease_lost", detail: `worker lost lease after ${job.attempts} attempt(s) — requeued` } });
    } else {
      await prisma.backupJob.update({ where: { id: job.id }, data: { status: "failed", finishedAt: new Date(), error: "worker lost lease — retry limit reached" } });
      await prisma.backupJobEvent.create({ data: { jobId: job.id, phase: "failed", detail: "worker lost lease — retry limit reached" } });
    }
  }
  return stale.length;
}

async function claimNextJob(workerId) {
  // Atomically claim the oldest due pending job (FIFO by scheduledFor).
  // AUDIT FIX (2026-12-27): the timestamp-without-time-zone columns hold UTC
  // wall-clock values written by Prisma, but PostgreSQL's NOW() follows the
  // session timezone (Asia/Riyadh on this host) and node-postgres serializes
  // Date parameters in local wall-clock — both wrote/compared claim and lease
  // timestamps 3 h off. All claim timestamps are now supplied as explicit UTC
  // ISO strings (PostgreSQL ignores the trailing Z when casting to a naive
  // timestamp, keeping the written UTC wall clock), and the due comparison
  // uses the same convention instead of NOW().
  const nowUtc = new Date().toISOString();
  const leaseUntil = new Date(Date.now() + LEASE_MINUTES * 60_000).toISOString();
  const rows = await prisma.$queryRaw`
    UPDATE "BackupJob" SET
      "status" = 'running',
      "claimedBy" = ${workerId},
      "claimedAt" = ${nowUtc}::timestamp,
      "leaseUntil" = ${leaseUntil}::timestamp,
      "attempts" = "attempts" + 1,
      "startedAt" = COALESCE("startedAt", ${nowUtc}::timestamp),
      "updatedAt" = ${nowUtc}::timestamp
    WHERE "id" = (
      SELECT "id" FROM "BackupJob"
      WHERE "status" = 'pending' AND "scheduledFor" <= ${nowUtc}::timestamp
      ORDER BY "scheduledFor" ASC, "id" ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING "id", "op", "tier", "attempts", "maxAttempts"`;
  return rows[0] ?? null;
}

/** Pull real result facts out of the script output — never invented. */
function parseResult(op, stdout, stderr) {
  const text = `${stdout}\n${stderr}`;
  const tail = text.split("\n").filter(Boolean).slice(-50).join("\n");
  const enc = text.match(/encrypted OK \((\d+) bytes/);
  const dec = /decrypt verification OK|authenticated, length match/.test(text);
  const integrity = /integrity check OK/.test(text);
  const sha = /sha256/i.test(text) ? (/sha256 (OK|match)/i.test(text) ? "sha256 OK" : null) : null;
  const manifestLine = text.match(/manifest written: (\S+)/);
  // DB scripts print "backup start -> <file>.dump.enc"; the image script
  // prints "image backup start (gated on <db archive>) -> <file>.img.enc".
  const startLine = text.match(/backup start -> (\S+\.(?:dump|img)\.enc)/);
  const imgVerified = text.match(/decrypt \+ per-file verification OK \((\d+)\/(\d+) files\)/);
  const imgComplete = text.match(/IMAGE BACKUP COMPLETE \((\d+) files, db-gate (\S+)\)/);
  const imgContainer = text.match(/container (\d+) bytes/);
  let archiveFile = startLine?.[1] ?? null;
  let archiveBytes = enc ? Number(enc[1]) : imgContainer ? Number(imgContainer[1]) : null;
  if (archiveFile) {
    if (op === "imageBackup") {
      // image archives live under images/<UTC-date>/<file>
      const dateDir = archiveFile.match(/^nassim-images-(\d{4}-\d{2}-\d{2})-/)?.[1];
      const candidates = [
        ...(dateDir ? [path.join(P.backupDir, "images", dateDir, archiveFile)] : []),
        path.join(P.backupDir, "images", archiveFile),
      ];
      for (const c of candidates) {
        try { archiveBytes = fs.statSync(c).size; archiveFile = path.relative(P.backupDir, c); break; } catch { /* try next */ }
      }
    } else {
    const tierDir = op === "weeklyBackup" ? "weekly" : op === "monthlyBackup" ? "monthly" : "daily";
    const candidates = [
      path.join(P.backupDir, "database", tierDir, archiveFile),
      path.join(P.backupDir, "database", archiveFile),
      path.join(P.backupDir, archiveFile),
    ];
    // tiered layout stores under database/<tier>/<date>/ — search shallowly
    const deep = [];
    const tierRoot = path.join(P.backupDir, "database", tierDir);
    try {
      for (const dateDir of fs.readdirSync(tierRoot, { withFileTypes: true })) {
        if (dateDir.isDirectory()) deep.push(path.join(tierRoot, dateDir.name, archiveFile));
      }
    } catch { /* tier root missing */ }
    for (const c of [...candidates, ...deep]) {
      try { archiveBytes = fs.statSync(c).size; archiveFile = path.relative(P.backupDir, c); break; } catch { /* not there */ }
    }
    }
  }
  const verifiedParts = [];
  if (integrity) verifiedParts.push("integrity OK");
  if (enc) verifiedParts.push("aes-256-gcm OK");
  if (dec) verifiedParts.push("decrypt-verify OK");
  if (imgVerified) verifiedParts.push(`per-file verify OK (${imgVerified[1]}/${imgVerified[2]})`);
  if (imgComplete) verifiedParts.push(`db-gate ${imgComplete[2]}`);
  if (sha) verifiedParts.push(sha);
  if (manifestLine) verifiedParts.push("manifest OK");
  return { tail, archiveFile, archiveBytes, verified: verifiedParts.length ? verifiedParts.join(", ") : null };
}

async function runJob(job, workerId) {
  // Defensive: never allow an undefined maxAttempts to break retry logic.
  if (!Number.isFinite(job.maxAttempts)) job.maxAttempts = MAX_ATTEMPTS;
  if (!Number.isFinite(job.attempts)) job.attempts = 1;
  // RUN-CLASS ISOLATION (premature-retention finding, 2026-12-27): jobs whose
  // periodKey is not a strict scheduled key are verification/manual runs —
  // they execute the real script but MUST NOT trigger destructive retention
  // against legitimate recovery points.
  const runClass = runClassFor(job.periodKey);
  const runEnv = { ...process.env, BACKUP_RUN_CLASS: runClass };
  if (runClass !== "scheduled") runEnv.RETENTION_ENABLED = "false";
  const script = path.join(P.toolsDir, OP_SCRIPT[job.op]);
  const started = Date.now();
  const renewTimer = setInterval(() => renewLease(job.id), LEASE_RENEW_MS);
  try {
    const r = await pexec("node", [script, ...opArgs(job.op)], { timeout: SCRIPT_TIMEOUT_MS, env: runEnv, maxBuffer: 16 * 1024 * 1024 });
    clearInterval(renewTimer);
    const res = parseResult(job.op, r.stdout, r.stderr);
    await prisma.backupJob.update({
      where: { id: job.id },
      data: {
        status: "succeeded", finishedAt: new Date(), durationMs: Date.now() - started,
        exitCode: 0, error: null, outputTail: res.tail.slice(0, 8000),
        archiveFile: res.archiveFile, archiveBytes: BigInt(Math.max(0, res.archiveBytes ?? 0)), verified: res.verified,
      },
    });
    await prisma.backupJobEvent.create({ data: { jobId: job.id, phase: "succeeded", detail: `exit 0 in ${Math.round((Date.now() - started) / 1000)}s${res.verified ? " — " + res.verified : ""}` } });
    return true;
  } catch (e) {
    clearInterval(renewTimer);
    const res = parseResult(job.op, e.stdout || "", e.stderr || "");
    const exitCode = typeof e.code === "number" ? e.code : -1;
    const reason = (e.killed ? "timeout after 30 min" : ((e.stderr || e.stdout || "").split("\n").filter(Boolean).slice(-1)[0] || e.message)).slice(0, 500);
    if (job.attempts < job.maxAttempts) {
      const backoff = RETRY_BACKOFF_MS[Math.min(job.attempts - 1, RETRY_BACKOFF_MS.length - 1)] ?? 5 * 60_000;
      await prisma.backupJob.update({
        where: { id: job.id },
        data: {
          status: "pending", finishedAt: new Date(), durationMs: Date.now() - started, exitCode,
          error: reason, outputTail: res.tail.slice(0, 8000), leaseUntil: null,
          scheduledFor: new Date(Date.now() + backoff),
        },
      });
      await prisma.backupJobEvent.create({ data: { jobId: job.id, phase: "retry", detail: `exit ${exitCode} — ${reason}; attempt ${job.attempts}/${job.maxAttempts}, retry in ${Math.round(backoff / 60000)} min` } });
    } else {
      await prisma.backupJob.update({
        where: { id: job.id },
        data: {
          status: "failed", finishedAt: new Date(), durationMs: Date.now() - started, exitCode,
          error: reason, outputTail: res.tail.slice(0, 8000), leaseUntil: null,
        },
      });
      await prisma.backupJobEvent.create({ data: { jobId: job.id, phase: "failed", detail: `exit ${exitCode} — ${reason} (attempts ${job.attempts}/${job.maxAttempts})` } });
    }
    return false;
  }
}

async function workerTick(workerId) {
  await recoverStaleLeases();
  if (runningJob) return; // concurrency 1 — never overlap backups
  const job = await claimNextJob(workerId);
  if (!job) return;
  await prisma.backupJobEvent.create({ data: { jobId: job.id, phase: "claimed", detail: `by ${workerId}` } });
  runningJob = job;
  try {
    await runJob(job, workerId);
  } finally {
    runningJob = null;
  }
}

/* ---------- heartbeat / lifecycle ---------- */

const INSTANCE = `${os.hostname()}:${process.pid}:${Date.now()}`;
let runtimeId = null;

let lastGoodBeat = Date.now();
let dbFailureStreak = 0;

async function heartbeat(mode) {
  if (runtimeId === null) {
    const row = await prisma.backupRuntime.upsert({
      where: { kind_instance: { kind: mode, instance: INSTANCE } },
      create: { kind: mode, instance: INSTANCE, pid: process.pid, host: os.hostname(), mode: modeArg, version: VERSION },
      update: { pid: process.pid, host: os.hostname(), mode: modeArg, version: VERSION, lastBeatAt: new Date(), exitedAt: null, exitReason: null },
    });
    runtimeId = row.id;
  } else {
    await prisma.backupRuntime.update({ where: { id: runtimeId }, data: { lastBeatAt: new Date() } });
  }
  lastGoodBeat = Date.now();
  dbFailureStreak = 0;
}

let stopping = false;
async function shutdown(reason) {
  if (stopping) return;
  stopping = true;
  try {
    if (runtimeId !== null) {
      await prisma.backupRuntime.update({ where: { id: runtimeId }, data: { exitedAt: new Date(), exitReason: reason } });
    }
    // Release a claimed-but-not-started job so another worker can take it.
    if (runningJob) {
      await prisma.backupJob.updateMany({ where: { id: runningJob.id, status: "running", attempts: 1 }, data: { status: "pending", claimedBy: null, leaseUntil: null } }).catch(() => {});
    }
    await prisma.$disconnect();
  } catch { /* best effort */ }
  process.exit(0);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("uncaughtException", (e) => { console.error("daemon: uncaught", e); shutdown("uncaughtException"); });
process.on("unhandledRejection", (e) => { console.error("daemon: unhandled rejection", e); });

/* ---------- one-off CLI modes (used by the admin API) ---------- */

function printNextRuns() {
  return loadConfig().then(({ config }) => {
    const now = new Date();
    const out = {};
    for (const op of OPS) {
      const cfg = config[op];
      out[op] = { enabled: cfg?.enabled !== false, at: cfg?.at ?? null, next: cfg?.enabled === false ? null : nextRun(cfg, now)?.toISOString() ?? null };
    }
    console.log(JSON.stringify({ timezone: TIMEZONE, generatedAt: now.toISOString(), ops: out }, null, 2));
  });
}

async function seedState(stateFile) {
  // One-time migration aid: mark periods that already ran under the old
  // dispatcher as succeeded (without inventing archive data we do not have).
  const state = JSON.parse(await fsp.readFile(stateFile, "utf8"));
  const { config } = await loadConfig();
  let n = 0;
  for (const [op, pk] of Object.entries(state.lastRun ?? {})) {
    if (!OPS.includes(op)) continue;
    const cfg = config[op];
    const created = await prisma.backupJob.upsert({
      where: { op_periodKey: { op, periodKey: pk } },
      create: { op, periodKey: pk, tier: cfg?.kind === "weekly" ? "weekly" : cfg?.kind === "monthly" ? "monthly" : "daily", status: "succeeded", scheduledFor: new Date(), finishedAt: new Date(), verified: "carried over from previous dispatcher state (pre-migration run)" },
      update: {},
    }).catch(() => null);
    if (created) n++;
  }
  console.log(`seeded ${n} period marker(s) from ${stateFile}`);
}

/* ---------- main ---------- */

const args = process.argv.slice(2);
const modeArg = (() => { const i = args.indexOf("--mode"); return i !== -1 ? (args[i + 1] || "all") : "all"; })();
if (modeArg !== "all" && modeArg !== "scheduler" && modeArg !== "worker") {
  console.error("invalid --mode; use all | scheduler | worker");
  process.exit(2);
}

if (args.includes("--next")) { await printNextRuns(); process.exit(0); }

if (args.includes("--status")) {
  const jobs = await prisma.backupJob.groupBy({ by: ["status"], _count: true });
  const running = await prisma.backupJob.findFirst({ where: { status: "running" }, orderBy: { startedAt: "desc" } });
  const beats = await prisma.backupRuntime.findMany({ orderBy: { lastBeatAt: "desc" }, take: 4 });
  console.log(JSON.stringify({ jobs: Object.fromEntries(jobs.map((j) => [j.status, j._count])), running: running && { id: running.id, op: running.op, claimedBy: running.claimedBy, startedAt: running.startedAt, leaseUntil: running.leaseUntil }, runtimes: beats }, null, 2));
  process.exit(0);
}

const seedIdx = args.indexOf("--seed-state");
if (seedIdx !== -1) { await seedState(args[seedIdx + 1]); process.exit(0); }

/* daemon mode */
console.log(`nassim-backup-daemon ${VERSION} mode=${modeArg} host=${os.hostname()} pid=${process.pid}`);
console.log(`  schedule file : ${P.scheduleFile}`);
console.log(`  backup dir    : ${P.backupDir}`);
await heartbeat(modeArg);

const timers = [];
if (modeArg === "all" || modeArg === "scheduler") {
  timers.push(setInterval(async () => {
    try { const n = await schedulerTick(runtimeId); if (n) console.log(`scheduler: enqueued ${n} job(s)`); }
    catch (e) { console.error(`scheduler tick failed: ${e.message}`); }
  }, SCHEDULER_TICK_MS));
  // run one tick immediately on start (catch-up)
  schedulerTick(runtimeId).then((n) => { if (n) console.log(`scheduler: enqueued ${n} job(s) on start`); }).catch((e) => console.error(`scheduler tick failed: ${e.message}`));
}
if (modeArg === "all" || modeArg === "worker") {
  timers.push(setInterval(async () => {
    try { await workerTick(`${os.hostname()}:${process.pid}`); }
    catch (e) { console.error(`worker tick failed: ${e.message}`); }
  }, WORKER_POLL_MS));
}
timers.push(setInterval(() => {
  heartbeat(modeArg).catch((e) => {
    dbFailureStreak++;
    console.error(`heartbeat failed (${dbFailureStreak} consecutive): ${e.message}`);
  });
}, BEAT_MS));

// Watchdog: if DB writes have been failing (or hanging) long enough that no
// successful heartbeat landed within 3 minutes, this process is doing more
// harm than good — exit(1) so the supervisor respawns it with fresh
// connections. Covers half-open connections after network drops and
// force-kills of the process tree.
timers.push(setInterval(() => {
  const staleFor = Date.now() - lastGoodBeat;
  if (staleFor > 180_000) {
    console.error(`watchdog: no successful DB write for ${Math.round(staleFor / 1000)} s (${dbFailureStreak} consecutive failures) — exiting for supervisor restart`);
    process.exit(1);
  }
}, 30_000));
console.log("daemon running — Ctrl+C to stop");
