import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { getMfaPending, clearMfaPendingCookie } from "@/lib/auth";
import { rateLimit, maskPhone } from "@/lib/security";
import { verifyChallenge, PURPOSE_PHONE_CHANGE, hashSecret } from "@/lib/mfa";

const schema = z.object({ code: z.string().regex(/^\d{6}$/) });

/**
 * POST /api/auth/mfa/reset/complete — final step of the administrator-issued
 * staff MFA reset: verify the OTP sent to the NEW number, consume the reset
 * token (single-use), and save the verified number. No session is created —
 * the staff member then signs in normally with password + OTP.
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
    return NextResponse.json({ success: false, data: null, error: "Enter the 6-digit code." }, { status: 400 });
  }

  const pending = await getMfaPending();
  if (!pending) {
    return NextResponse.json(
      { success: false, data: null, error: "Reset session expired. Use the link again or ask for a new one." },
      { status: 401 }
    );
  }

  const rl = rateLimit(`mfa-reset-complete:${pending.uid}`, { max: 10, windowMs: 5 * 60_000 });
  if (!rl.allowed) {
    return NextResponse.json({ success: false, data: null, error: "Too many attempts. Try again later." }, { status: 429 });
  }

  const outcome = await verifyChallenge(pending.cid, parsed.data.code);
  if (outcome.result !== "ok") {
    const messages: Record<string, string> = {
      expired: "Code expired. Use the reset link again.",
      locked: "Too many incorrect attempts. Use the reset link again.",
      wrong: "Incorrect code.",
    };
    return NextResponse.json(
      { success: false, data: null, error: messages[outcome.result] ?? "Verification failed." },
      { status: 400 }
    );
  }
  const challenge = outcome.challenge;
  if (challenge.userId !== pending.uid || challenge.purpose !== PURPOSE_PHONE_CHANGE) {
    await clearMfaPendingCookie();
    return NextResponse.json({ success: false, data: null, error: "Verification mismatch." }, { status: 400 });
  }

  // Consume the reset token atomically (single-use, concurrent-proof).
  const consumed = await prisma.mfaResetToken.updateMany({
    where: { userId: challenge.userId, usedAt: null, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });
  if (consumed.count !== 1) {
    await clearMfaPendingCookie();
    return NextResponse.json(
      { success: false, data: null, error: "Reset link already used or expired. Ask an administrator for a new one." },
      { status: 400 }
    );
  }

  const updated = await prisma.user.update({
    where: { id: challenge.userId },
    data: { phone: challenge.targetPhone, phoneVerifiedAt: new Date() },
    select: { phone: true },
  });

  const resetRow = await prisma.mfaResetToken.findFirst({
    where: { userId: challenge.userId, usedAt: { not: null } },
    orderBy: { usedAt: "desc" },
    select: { createdByAdminId: true },
  });
  await prisma.auditLog.create({
    data: {
      actorId: resetRow?.createdByAdminId ?? null,
      action: "STAFF_MFA_RESET_COMPLETED",
      entity: "User",
      entityId: String(challenge.userId),
      detail: `WhatsApp number re-registered and OTP-verified: ${maskPhone("+" + updated.phone)}`,
    },
  }).catch(() => {});

  await clearMfaPendingCookie();
  return NextResponse.json({
    success: true,
    data: { phoneMasked: maskPhone("+" + updated.phone) },
    error: null,
  });
}
