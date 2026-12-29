import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

export const dynamic = "force-dynamic";

const pexec = promisify(execFile);

/**
 * GET /api/admin/backup/runtime — ADMIN-only live scheduler/worker runtime
 * state from the PostgreSQL-backed backup queue (BackupJob / BackupJobEvent /
 * BackupRuntime). Every value comes from the database or from the daemon's
 * own --next computation — nothing is derived from flags or defaults.
 *
 * Heartbeat freshness: scheduler tick = 60 s, worker poll = 20 s, beat = 15 s.
 * A runtime row is considered ALIVE if its lastBeatAt is within 3 minutes.
 * Also returns the most recent failed job with full real diagnostics
 * (execution id, timestamps, retry count, output tail) for the failure alert.
 */

const ALIVE_MS = 3 * 60_000;
const DAEMON = path.join(process.cwd(), "scripts", "backup", "nassim-backup-daemon.mjs");

function fail(status: number, error: string) {
  return NextResponse.json({ success: false, data: null, error }, { status });
}

export async function GET() {
  const admin = await requireAdmin();
  if (!admin) return fail(401, "Admin authentication required.");
  try {
    const now = Date.now();
    const runtimes = await prisma.backupRuntime.findMany({ orderBy: { lastBeatAt: "desc" }, take: 6 });
    const lastFailed = await prisma.backupJob.findFirst({
      where: { status: "failed" },
      orderBy: { updatedAt: "desc" },
    });
    const heartbeat = runtimes
      .filter((r) => !r.exitedAt)
      .map((r) => ({
        kind: r.kind, mode: r.mode, host: r.host, pid: r.pid, version: r.version,
        startedAt: r.startedAt.toISOString(),
        lastBeatAt: r.lastBeatAt.toISOString(),
        beatAgeSeconds: Math.round((now - r.lastBeatAt.getTime()) / 1000),
        alive: now - r.lastBeatAt.getTime() < ALIVE_MS,
        lastTickAt: r.lastTickAt?.toISOString() ?? null,
        lastConfigAt: r.lastConfigAt?.toISOString() ?? null,
        configSavedAt: r.configSavedAt,
      }));
    const schedulerAlive = heartbeat.some((h) => h.kind === "all" || h.kind === "scheduler");
    const workerAlive = heartbeat.some((h) => h.kind === "all" || h.kind === "worker");

    const [counts, running, pending, failed, lastSucceeded, recent] = await Promise.all([
      prisma.backupJob.groupBy({ by: ["status"], _count: true }),
      prisma.backupJob.findFirst({ where: { status: "running" }, orderBy: { startedAt: "desc" } }),
      prisma.backupJob.findMany({ where: { status: "pending" }, orderBy: { scheduledFor: "asc" }, take: 10 }),
      prisma.backupJob.findMany({ where: { status: "failed" }, orderBy: { updatedAt: "desc" }, take: 5 }),
      prisma.backupJob.findMany({ where: { status: "succeeded" }, orderBy: [{ op: "asc" }, { finishedAt: "desc" }] }),
      prisma.backupJob.findMany({ orderBy: { id: "desc" }, take: 20, include: { events: { orderBy: { id: "desc" }, take: 3 } } }),
    ]);
    const statusCounts = Object.fromEntries(counts.map((c) => [c.status, c._count]));
    const lastSuccess: Record<string, { at: string; periodKey: string; verified: string | null; durationMs: number | null }> = {};
    for (const j of lastSucceeded) {
      if (!lastSuccess[j.op]) lastSuccess[j.op] = { at: j.finishedAt?.toISOString() ?? "", periodKey: j.periodKey, verified: j.verified, durationMs: j.durationMs };
    }

    // Next scheduled runs — computed by the daemon itself (single schedule logic).
    let nextRuns: Record<string, string | null> = {};
    try {
      const out = await pexec("node", [DAEMON, "--next"], { timeout: 20_000, maxBuffer: 1_000_000 });
      const parsed = JSON.parse(out.stdout);
      nextRuns = Object.fromEntries(Object.entries(parsed.ops ?? {}).map(([op, v]) => [op, (v as { next?: string | null }).next ?? null]));
    } catch {
      nextRuns = {}; // daemon unavailable — UI must show Unavailable, not guess
    }

    return NextResponse.json({
      success: true,
      error: null,
      data: {
        scheduler: { alive: schedulerAlive },
        worker: { alive: workerAlive },
        heartbeat,
        counts: {
          pending: statusCounts.pending ?? 0,
          running: statusCounts.running ?? 0,
          succeeded: statusCounts.succeeded ?? 0,
          failed: statusCounts.failed ?? 0,
          skipped: statusCounts.skipped ?? 0,
        },
        running: running && {
          id: running.id, op: running.op, tier: running.tier, claimedBy: running.claimedBy,
          startedAt: running.startedAt?.toISOString() ?? null,
          runningSeconds: running.startedAt ? Math.round((now - running.startedAt.getTime()) / 1000) : null,
          leaseUntil: running.leaseUntil?.toISOString() ?? null,
        },
        pending: pending.map((j) => ({ id: j.id, op: j.op, periodKey: j.periodKey, tier: j.tier, scheduledFor: j.scheduledFor.toISOString(), attempts: j.attempts, maxAttempts: j.maxAttempts })),
        failed: failed.map((j) => ({ id: j.id, op: j.op, periodKey: j.periodKey, error: j.error, attempts: j.attempts, maxAttempts: j.maxAttempts, updatedAt: j.updatedAt.toISOString() })),
        lastSuccess,
        nextRuns,
        lastFailed: lastFailed && {
          id: lastFailed.id, op: lastFailed.op, tier: lastFailed.tier,
          error: lastFailed.error, attempts: lastFailed.attempts, maxAttempts: lastFailed.maxAttempts,
          startedAt: lastFailed.startedAt?.toISOString() ?? null,
          finishedAt: lastFailed.finishedAt?.toISOString() ?? null,
          updatedAt: lastFailed.updatedAt.toISOString(),
          outputTail: lastFailed.outputTail,
          exitCode: lastFailed.exitCode,
        },
        history: recent.map((j) => ({
          id: j.id, op: j.op, periodKey: j.periodKey, tier: j.tier, status: j.status,
          scheduledFor: j.scheduledFor.toISOString(),
          startedAt: j.startedAt?.toISOString() ?? null,
          finishedAt: j.finishedAt?.toISOString() ?? null,
          durationMs: j.durationMs, exitCode: j.exitCode, attempts: j.attempts, maxAttempts: j.maxAttempts,
          error: j.error, verified: j.verified,
          archiveFile: j.archiveFile, archiveBytes: j.archiveBytes === null ? null : Number(j.archiveBytes),
          outputTail: j.outputTail,
          events: j.events.map((e) => ({ phase: e.phase, detail: e.detail, at: e.at.toISOString() })),
        })),
      },
    });
  } catch (e) {
    return fail(502, `Backup queue unavailable: ${(e as Error).message.split("\n")[0]}`);
  }
}
