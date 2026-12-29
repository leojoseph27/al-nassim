import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { prisma } from "@/lib/db";
import fs from "node:fs/promises";
import path from "node:path";

export const dynamic = "force-dynamic";

/**
 * ADMIN-ONLY backup schedule configuration — the single source of truth for
 * the application scheduler (scripts/backup/nassim-backup-daemon.mjs), which
 * re-reads this file every tick and executes jobs at their Asia/Kuwait local
 * times. (The legacy per-job Windows Scheduled Tasks and the old
 * "AL-NASSIM Backup Dispatcher" probe were retired on 2026-12-27/28 — task
 * archives: scripts/backup/task-scheduler-backup-2026-12-27/.)
 *
 * GET  → the current schedule + scheduler pickup confirmation.
 * POST → validate + persist the schedule; every change is Audit-logged.
 *        Times are Asia/Kuwait local (the machine's timezone); no UTC games.
 *
 * Automatic restoration is not part of the schedule namespace — the
 * dispatcher has no code path to the active-database restore script.
 */

const SCHEDULE_FILE = "C:\\AL-NASSIM-Backups\\backup-schedule.json";

const OPS = ["imageBackup", "sync", "dailyBackup", "alert", "weeklyBackup", "restoreTest", "monthlyBackup"] as const;
type Op = (typeof OPS)[number];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function fail(status: number, error: string) {
  return NextResponse.json({ success: false, data: null, error }, { status });
}

function validateSchedule(cfg: Record<string, unknown>): string | null {
  for (const op of OPS) {
    const c = cfg[op] as Record<string, unknown> | undefined;
    if (!c) return `missing operation ${op}`;
    if (typeof c.enabled !== "boolean") return `${op}.enabled must be boolean`;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(c.at ?? ""))) return `${op}.at must be HH:MM`;
    const kind = c.kind;
    if (op === "weeklyBackup" || op === "restoreTest") {
      if (kind !== "weekly") return `${op} must be weekly`;
      if (!DAYS.includes(String(c.day))) return `${op}.day must be a weekday name`;
    } else if (op === "monthlyBackup") {
      if (kind !== "monthly") return "monthlyBackup must be monthly";
      const d = Number(c.dayOfMonth);
      if (!Number.isInteger(d) || d < 1 || d > 28) return "monthlyBackup.dayOfMonth must be 1..28 (day 29-31 would be skipped in short months)";
    } else if (kind !== "daily") {
      return `${op} must be daily`;
    }
  }
  return null;
}

export async function GET() {
  const admin = await requireAdmin();
  if (!admin) return fail(401, "Admin authentication required.");
  let schedule: Record<string, unknown> = {};
  try { schedule = JSON.parse(await fs.readFile(SCHEDULE_FILE, "utf8")); } catch { return fail(500, "Schedule configuration file not readable."); }
  // scheduler pickup confirmation: has the application scheduler actually
  // LOADED this savedAt? (read from its BackupRuntime heartbeat — real data)
  let pickup: { configSavedAt?: string | null; lastConfigAt?: string | null; lastTickAt?: string | null; alive?: boolean } = {};
  try {
    const rt = await prisma.backupRuntime.findFirst({ orderBy: { lastBeatAt: "desc" } });
    if (rt) pickup = {
      configSavedAt: rt.configSavedAt,
      lastConfigAt: rt.lastConfigAt?.toISOString() ?? null,
      lastTickAt: rt.lastTickAt?.toISOString() ?? null,
      alive: Date.now() - rt.lastBeatAt.getTime() < 3 * 60_000,
    };
  } catch { /* queue tables unavailable */ }
  return NextResponse.json({ success: true, data: { schedule, pickup, timezone: "Asia/Kuwait" }, error: null });
}

export async function POST(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) return fail(401, "Admin authentication required.");
  let body: { schedule?: Record<string, unknown> };
  try { body = await req.json(); } catch { return fail(400, "Invalid JSON body."); }
  const cfg = body.schedule;
  if (!cfg || typeof cfg !== "object") return fail(400, "schedule object required.");
  const invalid = validateSchedule(cfg);
  if (invalid) return fail(422, `Invalid schedule: ${invalid}`);
  cfg.savedAt = new Date().toISOString();
  cfg.savedBy = admin.email;
  try {
    await fs.mkdir(path.dirname(SCHEDULE_FILE), { recursive: true });
    await fs.writeFile(SCHEDULE_FILE, JSON.stringify(cfg, null, 2));
  } catch (e) {
    return fail(500, `Could not write schedule: ${(e as Error).message}`);
  }
  try {
    await prisma.auditLog.create({ data: { actorId: admin.id, action: "BACKUP_SCHEDULE_UPDATED", entity: "backup-schedule", entityId: "", detail: JSON.stringify(OPS.map((op) => `${op}=${(cfg[op] as { enabled?: boolean; at?: string })?.enabled ? (cfg[op] as { at?: string }).at : "off"}`)) } });
  } catch { /* audit must not mask */ }
  return NextResponse.json({ success: true, data: { saved: true, pickup: "The application scheduler re-reads this file every minute — the UI confirms pickup by polling for the scheduler's loaded savedAt stamp." }, error: null });
}
