import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { setMfaPendingCookie, clearMfaPendingCookie } from "@/lib/auth";
import { verifyPassword, rateLimit, maskPhone } from "@/lib/security";
import { issueChallenge, PURPOSE_PHONE_CHANGE, hashSecret } from "@/lib/mfa";
import { sendMfaOtp, normalizeCustomerPhone } from "@/lib/whatsapp-automation";

const schema = z.object({
  token: z.string().trim().min(20).max(200),
  password: z.string().min(1).max(200),
  phone: z.string().trim().min(6).max(40),
});

/**
 * POST /api/auth/mfa/reset/verify — first step of the administrator-issued
 * staff MFA reset. Requires the single-use reset token AND the staff
 * member's existing password, then sends an OTP to the NEW number being
 * registered. No session is created; only the short-lived MFA-pending
 * cookie is set so the /complete step can verify the OTP.
 */
export async function POST(req: Request) {
  const rl = rateLimit("mfa-reset-verify:ip", { max: 10, windowMs: 60_000 });
  if (!rl.allowed) {
    return NextResponse.json(
      { success: false, data: null, error: "Too many requests. Try again later." },
      { status: 429 }
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, data: null, error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ success: false, data: null, error: "Invalid input" }, { status: 400 });
  }
  const { token, password, phone } = parsed.data;

  const resetRow = await prisma.mfaResetToken.findUnique({ where: { tokenHash: hashSecret(token) } });
  if (!resetRow || resetRow.usedAt || resetRow.expiresAt <= new Date()) {
    return NextResponse.json(
      { success: false, data: null, error: "This reset link is invalid, already used, or expired. Ask an administrator for a new one." },
      { status: 400 }
    );
  }
  const user = await prisma.user.findUnique({ where: { id: resetRow.userId } });
  if (!user || !user.isActive || user.role !== "STAFF") {
    return NextResponse.json({ success: false, data: null, error: "Account unavailable." }, { status: 403 });
  }
  if (!(await verifyPassword(password, user.passwordHash))) {
    return NextResponse.json({ success: false, data: null, error: "Incorrect password." }, { status: 401 });
  }

  const newPhone = normalizeCustomerPhone(phone);
  if (!newPhone) {
    return NextResponse.json(
      { success: false, data: null, error: "Enter a valid international WhatsApp number" },
      { status: 400 }
    );
  }

  await clearMfaPendingCookie();
  const challenge = await issueChallenge(user.id, PURPOSE_PHONE_CHANGE, newPhone);
  const sent = await sendMfaOtp(challenge.id, challenge.code, newPhone, PURPOSE_PHONE_CHANGE);
  await setMfaPendingCookie(user.id, challenge.id);
  if (!sent.ok) {
    return NextResponse.json({ success: false, data: null, error: sent.error }, { status: 503 });
  }
  return NextResponse.json({
    success: true,
    data: { mfaRequired: true, phoneMasked: maskPhone("+" + newPhone) },
    error: null,
  });
}
