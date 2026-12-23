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
import {
  verifyChallenge,
  issueBackupCodes,
  hasUnusedBackupCodes,
  PURPOSE_LOGIN,
  isMfaRole,
} from "@/lib/mfa";
import { countSecurityEvent, raiseAlert, captureError } from "@/lib/monitoring";
import { authFailureCount, shouldPersistFailure, persistAuthFailure } from "@/lib/auth-audit";

const schema = z.object({ code: z.string().regex(/^\d{6}$/) });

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
      { success: false, data: null, error: "Enter the 6-digit verification code." },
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

  // Per-user throttle on top of the per-IP middleware limit.
  const rl = rateLimit(`mfa-verify:${pending.uid}`, { max: 10, windowMs: 5 * 60_000 });
  if (!rl.allowed) {
    return NextResponse.json(
      { success: false, data: null, error: "Too many attempts. Please try again later." },
      { status: 429 }
    );
  }

  const outcome = await verifyChallenge(pending.cid, parsed.data.code);
  if (outcome.result === "expired") {
    return NextResponse.json(
      { success: false, data: null, error: "Code expired. Request a new one." },
      { status: 400 }
    );
  }
  if (outcome.result === "locked") {
    await clearMfaPendingCookie();
    return NextResponse.json(
      { success: false, data: null, error: "Too many incorrect attempts. Please sign in again." },
      { status: 429 }
    );
  }
  if (outcome.result === "wrong") {
    try {
      const n = countSecurityEvent("otp-verify-failed");
      const attempt = authFailureCount(`otp:${pending.uid}`);
      if (shouldPersistFailure(attempt)) {
        await persistAuthFailure({ action: "AUTH_OTP_FAILED", userId: pending.uid, detail: `failed WhatsApp OTP verification | attempt=${attempt}` });
      }
      if (n === 5 || n % 25 === 0) {
        await raiseAlert({ key: "otp-failures", severity: "WARNING", service: "auth", event: "repeated OTP verification failures", detail: `${n} failed OTP verifications counted this instance` });
      }
    } catch (auditErr) {
      // O-safety: monitoring/audit failures must never alter the verification
      // response. Capture server-side for diagnosis, still return the 400.
      await captureError("mfa-verify.wrong-code", auditErr, `uid=${pending.uid}`);
    }
    return NextResponse.json(
      {
        success: false,
        data: null,
        error: `Incorrect code. ${outcome.remainingAttempts} attempt${outcome.remainingAttempts === 1 ? "" : "s"} remaining.`,
      },
      { status: 400 }
    );
  }

  // Verified. Only LOGIN challenges complete a sign-in here.
  if (outcome.challenge.purpose !== PURPOSE_LOGIN) {
    return NextResponse.json({ success: false, data: null, error: "Invalid verification session." }, { status: 400 });
  }

  const user = await prisma.user.findUnique({ where: { id: outcome.challenge.userId } });
  if (!user || !user.isActive || !isMfaRole(user.role)) {
    await clearMfaPendingCookie();
    return NextResponse.json({ success: false, data: null, error: "Account unavailable." }, { status: 403 });
  }

  await clearMfaPendingCookie();
  await createSession(user.id, user.role);

  // Backup-code enrolment: an ADMIN with no unused codes gets a fresh set,
  // returned ONCE in this response. Codes are stored hashed only.
  let backupCodes: string[] | undefined;
  if (user.role === "ADMIN" && !(await hasUnusedBackupCodes(user.id))) {
    backupCodes = await issueBackupCodes(user.id);
    await prisma.auditLog.create({
      data: {
        actorId: user.id,
        action: "MFA_BACKUP_CODES_GENERATED",
        entity: "User",
        entityId: String(user.id),
        detail: "Backup codes generated at MFA enrolment (shown once)",
      },
    }).catch(() => {});
  }

  return NextResponse.json({
    success: true,
    data: { user: publicUser(user), backupCodes: backupCodes ?? null },
    error: null,
  });
}
