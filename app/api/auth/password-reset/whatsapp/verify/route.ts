import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db";
import { getMfaPending, clearMfaPendingCookie } from "@/lib/auth";
import { rateLimit } from "@/lib/security";
import { verifyChallenge, PURPOSE_PASSWORD_RESET } from "@/lib/mfa";

export const dynamic = "force-dynamic";

const schema = z.object({ code: z.string().regex(/^\d{6}$/) });
const TOKEN_TTL_MS = 10 * 60 * 1000; // password-set window after OTP verification

/**
 * POST /api/auth/password-reset/whatsapp/verify
 *
 * WhatsApp OTP password recovery, step 2. Verifies the OTP (single-use,
 * atomic consume, 5-attempt cap, expiry — all in verifyChallenge) and, on
 * success, issues a single-use PasswordResetToken (hashed, 10-min expiry)
 * that the existing POST /api/auth/password-reset/reset endpoint accepts.
 * NO session is created and NO password is changed here. The pending cookie
 * is cleared immediately; the reset token is returned once.
 */
export async function POST(req: NextRequest) {
  let body: unknown;
  try { body = await req.json(); } catch {
    return NextResponse.json({ success: false, data: null, error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ success: false, data: null, error: "Enter the 6-digit code." }, { status: 400 });
  }

  const pending = await getMfaPending();
  if (!pending || pending.purpose !== PURPOSE_PASSWORD_RESET) {
    return NextResponse.json(
      { success: false, data: null, error: "Recovery session expired. Start again." },
      { status: 401 }
    );
  }

  const rl = rateLimit(`pwreset-wa-verify:${pending.uid}`, { max: 10, windowMs: 5 * 60_000 });
  if (!rl.allowed) {
    return NextResponse.json({ success: false, data: null, error: "Too many attempts. Please try again later." }, { status: 429 });
  }

  const outcome = await verifyChallenge(pending.cid, parsed.data.code);
  if (outcome.result === "expired") {
    return NextResponse.json({ success: false, data: null, error: "Code expired. Request a new one." }, { status: 400 });
  }
  if (outcome.result === "locked") {
    await clearMfaPendingCookie();
    return NextResponse.json({ success: false, data: null, error: "Too many incorrect attempts. Start again." }, { status: 429 });
  }
  if (outcome.result === "wrong") {
    return NextResponse.json(
      { success: false, data: null, error: `Incorrect code. ${outcome.remainingAttempts} attempt${outcome.remainingAttempts === 1 ? "" : "s"} remaining.` },
      { status: 400 }
    );
  }

  const challenge = outcome.challenge;
  if (challenge.purpose !== PURPOSE_PASSWORD_RESET || challenge.userId !== pending.uid) {
    await clearMfaPendingCookie();
    return NextResponse.json({ success: false, data: null, error: "Recovery session mismatch. Start again." }, { status: 400 });
  }

  const user = await prisma.user.findUnique({ where: { id: challenge.userId }, select: { isActive: true, role: true } });
  if (!user || !user.isActive || (user.role !== "ADMIN" && user.role !== "STAFF")) {
    await clearMfaPendingCookie();
    return NextResponse.json({ success: false, data: null, error: "Account unavailable." }, { status: 403 });
  }

  // Invalidate any previous unused reset tokens for this user, then issue a
  // fresh single-use token (hashed, 10-min expiry). Returned ONCE.
  await prisma.passwordResetToken.updateMany({
    where: { userId: challenge.userId, usedAt: null },
    data: { usedAt: new Date() },
  });
  const token = randomBytes(32).toString("hex");
  await prisma.passwordResetToken.create({
    data: {
      userId: challenge.userId,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      expiresAt: new Date(Date.now() + TOKEN_TTL_MS),
    },
  });

  await prisma.auditLog.create({
    data: {
      actorId: null,
      action: "PASSWORD_RESET_WA_OTP_VERIFIED",
      entity: "User",
      entityId: String(challenge.userId),
      detail: "WhatsApp OTP verified for password recovery — single-use reset token issued (10 min)",
    },
  }).catch(() => {});

  await clearMfaPendingCookie();
  return NextResponse.json({
    success: true,
    data: { resetToken: token, expiresInSeconds: TOKEN_TTL_MS / 1000 },
    error: null,
  });
}
