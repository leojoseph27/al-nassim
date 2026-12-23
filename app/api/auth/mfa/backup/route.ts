import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import {
  createSession,
  publicUser,
  getMfaPending,
  clearMfaPendingCookie,
} from "@/lib/auth";
import { rateLimit } from "@/lib/security";
import { authFailureCount, shouldPersistFailure, persistAuthFailure } from "@/lib/auth-audit";
import { consumeBackupCode, hasUnusedBackupCodes, issueBackupCodes, isMfaRole } from "@/lib/mfa";

const schema = z.object({ code: z.string().trim().min(8).max(32) });

/**
 * Backup-code sign-in step: an ADMIN who lost access to their WhatsApp
 * number completes the second factor with a one-time backup code instead of
 * an OTP. The MFA-pending cookie (from the password step) is still
 * required — this is never an unauthenticated bypass.
 */
export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, data: null, error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, data: null, error: "Enter a backup code." },
      { status: 400 }
    );
  }

  const pending = await getMfaPending();
  if (!pending || pending.purpose !== "LOGIN") {
    return NextResponse.json(
      { success: false, data: null, error: "Verification session expired. Please sign in again." },
      { status: 401 }
    );
  }

  const rl = rateLimit(`mfa-backup:${pending.uid}`, { max: 5, windowMs: 5 * 60_000 });
  if (!rl.allowed) {
    return NextResponse.json(
      { success: false, data: null, error: "Too many attempts. Please try again later." },
      { status: 429 }
    );
  }

  const user = await prisma.user.findUnique({ where: { id: pending.uid } });
  if (!user || !user.isActive || !isMfaRole(user.role)) {
    await clearMfaPendingCookie();
    return NextResponse.json({ success: false, data: null, error: "Account unavailable." }, { status: 403 });
  }
  // Backup codes exist ONLY for administrators — staff recovery goes
  // through the administrator-initiated reset link instead.
  if (user.role !== "ADMIN") {
    return NextResponse.json(
      { success: false, data: null, error: "Backup codes are not available for this account." },
      { status: 403 }
    );
  }

  const used = await consumeBackupCode(user.id, parsed.data.code);
  if (!used) {
    try {
      const attempt = authFailureCount(`backup:${user.id}`);
      if (shouldPersistFailure(attempt)) {
        await persistAuthFailure({ action: "AUTH_BACKUP_FAILED", userId: user.id, detail: `failed backup-code verification | attempt=${attempt}` });
      }
    } catch { /* never break the flow */ }
    return NextResponse.json(
      { success: false, data: null, error: "Invalid or already-used backup code." },
      { status: 400 }
    );
  }

  await prisma.auditLog.create({
    data: {
      actorId: user.id,
      action: "MFA_BACKUP_CODE_USED",
      entity: "User",
      entityId: String(user.id),
      detail: "Administrator completed second factor with a one-time backup code",
    },
  }).catch(() => {});

  await clearMfaPendingCookie();
  await createSession(user.id, user.role);

  // Re-enrolment: if the admin just used their LAST unused code, generate a
  // fresh set immediately so they are never left without recovery options.
  let backupCodes: string[] | undefined;
  if (!(await hasUnusedBackupCodes(user.id))) {
    backupCodes = await issueBackupCodes(user.id);
    await prisma.auditLog.create({
      data: {
        actorId: user.id,
        action: "MFA_BACKUP_CODES_GENERATED",
        entity: "User",
        entityId: String(user.id),
        detail: "Backup codes regenerated after final code was used (shown once)",
      },
    }).catch(() => {});
  }

  return NextResponse.json({
    success: true,
    data: { user: publicUser(user), backupCodes: backupCodes ?? null },
    error: null,
  });
}
