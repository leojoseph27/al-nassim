import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/security";
import { generateResetToken, hashSecret } from "@/lib/mfa";

export const dynamic = "force-dynamic";

const RESET_TTL_MS = 15 * 60 * 1000; // 15-minute expiry

/**
 * POST /api/admin/staff/[id]/mfa-reset — issue a single-use reset link for
 * a STAFF member who lost access to their registered WhatsApp number.
 * ADMIN only; ADMIN/SUPERADMIN targets are refused (administrator recovery
 * uses one-time backup codes instead). The link is returned ONCE in this
 * response; only its hash is stored; it is never sent to the old number and
 * never logged.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ success: false, data: null, error: "Forbidden" }, { status: 403 });
  }
  const { id: idParam } = await params;
  const id = parseInt(idParam, 10);
  if (!Number.isInteger(id)) {
    return NextResponse.json({ success: false, data: null, error: "Invalid staff id" }, { status: 400 });
  }

  const rl = rateLimit(`mfa-reset:${admin.id}`, { max: 5, windowMs: 10 * 60_000 });
  if (!rl.allowed) {
    return NextResponse.json(
      { success: false, data: null, error: "Too many reset requests. Try again later." },
      { status: 429 }
    );
  }

  const target = await prisma.user.findUnique({ where: { id }, select: { id: true, role: true, isActive: true } });
  if (!target || !target.isActive) {
    return NextResponse.json({ success: false, data: null, error: "Account not found" }, { status: 404 });
  }
  if (target.role !== "STAFF") {
    return NextResponse.json(
      { success: false, data: null, error: "This reset mechanism is for staff accounts only. Administrators recover with their one-time backup codes." },
      { status: 403 }
    );
  }

  // Invalidate any previous live reset tokens for this staff member.
  await prisma.mfaResetToken.updateMany({
    where: { userId: id, usedAt: null },
    data: { usedAt: new Date() },
  });

  const token = generateResetToken();
  await prisma.mfaResetToken.create({
    data: {
      userId: id,
      tokenHash: hashSecret(token),
      expiresAt: new Date(Date.now() + RESET_TTL_MS),
      createdByAdminId: admin.id,
    },
  });
  await prisma.auditLog.create({
    data: {
      actorId: admin.id,
      action: "STAFF_MFA_RESET_LINK_ISSUED",
      entity: "User",
      entityId: String(id),
      detail: "Single-use WhatsApp MFA reset link issued (15 min expiry); outcome pending",
    },
  }).catch(() => {});

  return NextResponse.json({
    success: true,
    data: {
      // Single-use link, valid 15 minutes. Share through the approved
      // recovery channel — never through the old WhatsApp number.
      resetPath: `/mfa-reset?token=${token}`,
      expiresInSeconds: RESET_TTL_MS / 1000,
    },
    error: null,
  });
}
