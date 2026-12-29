import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { prisma } from "@/lib/db";

export const dynamic = "force-dynamic";

/**
 * POST /api/admin/backup/run-now — ADMIN-only: enqueue an on-demand database
 * backup through the durable PostgreSQL queue. The job runs the REAL backup
 * script via the worker. It is explicitly enqueued with a verification-class
 * period key (day:<date>-manual:<ts>), so — by the 2026-12-27 retention
 * safeguards — it can never trigger destructive retention against scheduled
 * recovery points. Every invocation is Audit-logged.
 * Returns 409 if one is already queued/running to prevent stampede.
 */
export async function POST() {
  const admin = await requireAdmin();
  if (!admin) return NextResponse.json({ success: false, data: null, error: "Admin authentication required." }, { status: 401 });
  const periodKey = `day:${new Date().toISOString().slice(0, 10)}-manual:${Date.now()}`;
  const already = await prisma.backupJob.findFirst({ where: { op: "dailyBackup", status: { in: ["pending", "running"] } } });
  if (already) {
    return NextResponse.json({ success: false, data: null, error: `A database backup is already ${already.status} (job ${already.id}). Wait for it to finish.` }, { status: 409 });
  }
  const job = await prisma.backupJob.create({
    data: { op: "dailyBackup", periodKey, tier: "daily", scheduledFor: new Date(), maxAttempts: 2 },
  });
  await prisma.backupJobEvent.create({ data: { jobId: job.id, phase: "enqueued", detail: `manual run by ${admin.email} — verification class, retention disabled` } });
  await prisma.auditLog.create({
    data: { actorId: admin.id, action: "BACKUP_RUN_NOW", entity: "BackupJob", entityId: String(job.id), detail: `On-demand database backup enqueued (job ${job.id}, verification class) by ${admin.email}` },
  });
  return NextResponse.json({ success: true, data: { jobId: job.id, periodKey, note: "The worker will pick it up within ~20 seconds. Retention is disabled for manual runs." }, error: null });
}
