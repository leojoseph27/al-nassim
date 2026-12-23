import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const dynamic = "force-dynamic";

const pexec = promisify(execFile);
const TASK_NAME = "AL-NASSIM Daily DB Backup";

/**
 * GET /api/admin/backup-automation — ADMIN-only status of the Windows
 * Scheduled Task that runs the daily encrypted database backup
 * (state, last run/result, next run, last backup-log line).
 *
 * POST /api/admin/backup-automation { enabled: boolean } — enable/disable the
 * EXISTING scheduled task (the Enabled flag only). The task's schedule,
 * action, script, encryption and backups are never touched. Every toggle is
 * written to the AuditLog with the acting administrator.
 */
async function taskInfo() {
  const out = await pexec("powershell", ["-NoProfile", "-Command", `
$t = Get-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction Stop
$i = $t | Get-ScheduledTaskInfo
$daily = $t.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskDailyTrigger' } | Select-Object -First 1
[pscustomobject]@{
  state = [string]$t.State
  enabled = ($t.Settings.Enabled -ne $false) -and ($t.State -ne 'Disabled')
  lastRunTime = [string]$i.LastRunTime
  lastTaskResult = [string]$i.LastTaskResult
  nextRunTime = [string]$i.NextRunTime
  triggerTime = if ($daily -and $daily.StartBoundary) { ([datetime]$daily.StartBoundary).ToString('HH:mm') } else { '' }
} | ConvertTo-Json -Compress`]);
  return JSON.parse(out.stdout);
}

/**
 * Set the daily trigger time (O: owner-requested backup-time option).
 * Modifies ONLY the daily trigger's StartBoundary of the EXISTING task —
 * all other triggers (e.g. the at-logon trigger), the action, and settings
 * are preserved. The task must be defined; validation is done by the caller.
 */
async function setTriggerTime(hhmm: string): Promise<void> {
  const script = `
$t = Get-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction Stop
$daily = $t.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskDailyTrigger' } | Select-Object -First 1
if (-not $daily) { throw 'no daily trigger on this task' }
$b = [datetime]$daily.StartBoundary
$new = Get-Date -Year $b.Year -Month $b.Month -Day $b.Day -Hour ${hhmm.slice(0, 2)} -Minute ${hhmm.slice(3)} -Second 0
$daily.StartBoundary = $new.ToString('yyyy-MM-ddTHH:mm:ss')
$t | Set-ScheduledTask | Out-Null`;
  await pexec("powershell", ["-NoProfile", "-Command", script]);
}

function fail(res: NextResponse, status: number, error: string) {
  return NextResponse.json({ success: false, data: null, error }, { status });
}
void fail;

export async function GET() {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ success: false, data: null, error: "Forbidden" }, { status: 403 });
  }
  try {
    const info = await taskInfo();
    // Last backup-log status line for a quick health glance.
    let lastBackup = "";
    try {
      const log = await (await import("node:fs/promises")).readFile("C:\\AL-NASSIM-Backup-Tools\\logs\\backup.log", "utf8");
      const lines = log.trim().split("\n");
      lastBackup = lines[lines.length - 1]?.slice(0, 160) ?? "";
    } catch { /* log missing */ }
    return NextResponse.json({ success: true, data: { task: TASK_NAME, ...info, lastBackup }, error: null });
  } catch (e) {
    return NextResponse.json(
      { success: false, data: null, error: `Cannot read the backup task: ${(e as Error).message.split("\n")[0]}` },
      { status: 502 }
    );
  }
}

export async function POST(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ success: false, data: null, error: "Forbidden" }, { status: 403 });
  }
  const body = (await req.json().catch(() => null)) as { enabled?: boolean; time?: string } | null;
  if (!body) {
    return NextResponse.json({ success: false, data: null, error: "Invalid input" }, { status: 400 });
  }

  // Backup-time change (O: owner-requested): sets the daily trigger time.
  // Strict HH:MM validation; audit-logged. Other triggers are preserved.
  if (typeof body.time === "string") {
    const m = body.time.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
    if (!m) {
      return NextResponse.json({ success: false, data: null, error: "Invalid time — use HH:MM (24-hour)." }, { status: 400 });
    }
    try {
      await setTriggerTime(body.time);
    } catch (e) {
      return NextResponse.json(
        { success: false, data: null, error: `Could not change the backup time: ${(e as Error).message.split("\n")[0]}` },
        { status: 502 }
      );
    }
    await prisma.auditLog.create({
      data: {
        actorId: admin.id,
        action: "BACKUP_TIME_CHANGED",
        entity: "ScheduledTask",
        entityId: TASK_NAME,
        detail: `Daily backup time set to ${body.time} by administrator`,
      },
    });
    const info = await taskInfo().catch(() => null);
    return NextResponse.json({ success: true, data: { time: body.time, info }, error: null });
  }

  if (typeof body.enabled !== "boolean") {
    return NextResponse.json({ success: false, data: null, error: "Invalid input" }, { status: 400 });
  }

  const verb = body.enabled ? "Enable-ScheduledTask" : "Disable-ScheduledTask";
  try {
    await pexec("powershell", ["-NoProfile", "-Command", `${verb} -TaskName '${TASK_NAME}' -ErrorAction Stop | Out-Null`]);
  } catch (e) {
    return NextResponse.json(
      { success: false, data: null, error: `Could not ${body.enabled ? "enable" : "disable"} the task (administrator rights may be required): ${(e as Error).message.split("\n")[0]}` },
      { status: 502 }
    );
  }

  await prisma.auditLog.create({
    data: {
      actorId: admin.id,
      action: "BACKUP_AUTOMATION_TOGGLE",
      entity: "ScheduledTask",
      entityId: TASK_NAME,
      detail: `Daily encrypted DB backup automation ${body.enabled ? "ENABLED" : "DISABLED"} by administrator`,
    },
  });

  const info = await taskInfo().catch(() => null);
  return NextResponse.json({
    success: true,
    data: { enabled: body.enabled, info },
    error: null,
  });
}
