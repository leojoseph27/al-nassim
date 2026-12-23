import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import {
  getMfaPending,
  setMfaPendingCookie,
  clearMfaPendingCookie,
} from "@/lib/auth";
import { rateLimit, maskPhone } from "@/lib/security";
import { issueChallenge, resendCooldownRemaining, PURPOSE_LOGIN, isMfaRole } from "@/lib/mfa";
import { sendMfaOtp, normalizeCustomerPhone } from "@/lib/whatsapp-automation";

/**
 * Resend the login OTP. Enforces the 60-second cooldown against the most
 * recent send for this user, invalidates the previous OTP, and re-binds the
 * MFA-pending cookie to the fresh challenge.
 */
export async function POST(req: Request) {
  const pending = await getMfaPending();
  if (!pending || pending.purpose !== "LOGIN") {
    return NextResponse.json(
      { success: false, data: null, error: "Verification session expired. Please sign in again." },
      { status: 401 }
    );
  }

  const rl = rateLimit(`mfa-resend:${pending.uid}`, { max: 5, windowMs: 5 * 60_000 });
  if (!rl.allowed) {
    return NextResponse.json(
      { success: false, data: null, error: "Too many resend requests. Please try again later." },
      { status: 429 }
    );
  }

  const user = await prisma.user.findUnique({ where: { id: pending.uid } });
  if (!user || !user.isActive || !isMfaRole(user.role)) {
    await clearMfaPendingCookie();
    return NextResponse.json({ success: false, data: null, error: "Account unavailable." }, { status: 403 });
  }
  const phone = normalizeCustomerPhone(user.phone);
  if (!phone) {
    return NextResponse.json(
      {
        success: false,
        data: null,
        error: "A registered WhatsApp number is required to access your account. Please contact an administrator.",
      },
      { status: 403 }
    );
  }

  // Cooldown is per USER (latest send of any challenge), so rapid
  // verify-fail → resend cycling cannot spam WhatsApp sends.
  const latest = await prisma.mfaChallenge.findFirst({
    where: { userId: user.id, purpose: PURPOSE_LOGIN },
    orderBy: { lastSentAt: "desc" },
  });
  const wait = latest ? resendCooldownRemaining(latest) : 0;
  if (wait > 0) {
    return NextResponse.json(
      { success: false, data: null, error: `Please wait ${wait}s before requesting a new code.` },
      { status: 429, headers: { "Retry-After": String(wait) } }
    );
  }

  const challenge = await issueChallenge(user.id, PURPOSE_LOGIN, phone);
  const sent = await sendMfaOtp(challenge.id, challenge.code, phone, PURPOSE_LOGIN);
  await setMfaPendingCookie(user.id, challenge.id);
  if (!sent.ok) {
    return NextResponse.json({ success: false, data: null, error: sent.error }, { status: 503 });
  }
  return NextResponse.json({
    success: true,
    data: { phoneMasked: maskPhone("+" + phone) },
    error: null,
  });
}
