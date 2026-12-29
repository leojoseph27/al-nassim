import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { prisma } from "@/lib/db";

export const dynamic = "force-dynamic";

/** ADMIN-ONLY backup activity trail (AuditLog, backup-related actions). */
export async function GET() {
  const admin = await requireAdmin();
  if (!admin) return NextResponse.json({ success: false, data: null, error: "Admin authentication required." }, { status: 401 });
  const rows = await prisma.auditLog.findMany({
    where: { OR: [{ action: { startsWith: "BACKUP_" } }, { action: { startsWith: "ADMIN_RESTORE" } }] },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: { id: true, createdAt: true, action: true, detail: true, actorId: true },
  });
  const users = await prisma.user.findMany({ where: { id: { in: rows.map((r) => r.actorId).filter((v): v is number => v !== null) } }, select: { id: true, email: true } });
  const emailById = new Map(users.map((u) => [u.id, u.email]));
  return NextResponse.json({ success: true, data: rows.map((r) => ({ ...r, actor: r.actorId ? emailById.get(r.actorId) ?? `#${r.actorId}` : "system" })), error: null });
}
