import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { getMfaPending, setMfaPendingCookie, clearMfaPendingCookie } from "@/lib/auth";
import { rateLimit } from "@/lib/security";
import { issueChallenge, resendCooldownRemaining, PURPOSE_PASSWORD_RESET } from "@/lib/mfa";
import { sendMfaOtp } from "@/lib/whatsapp-automation";

export const dynamic = "force-dynamic";

/**
 * POST /api/auth/password-reset/whatsapp/resend
 *
 * Resends the password-recovery OTP. Cooldown (60 s) is checked BEFORE any
 * challenge is invalidated — a rejected resend leaves the current valid code
 * untouched. On resend, prior challenges are invalidated and a new OTP is
 * sent to the SAME registered number. Generic anti-enumeration failure
 * handling mirrors the request endpoint.
 */
export async function POST(req: NextRequest) {
  const pending = await getMfaPending();
  if (!pending || pending.purpose !== PURPOSE_PASSWORD_RESET) {
    return NextResponse.json(
      { success: false, data: null, error: "Recovery session expired. Start again." },
      { status: 401 }
    );
  }

  const rl = rateLimit(`pwreset-wa-resend:${pending.uid}`, { max: 5, windowMs: 5 * 60_000 });
  if (!rl.allowed) {
    return NextResponse.json({ success: false, data: null, error: "Too many resend requests. Please try again later." }, { status: 429 });
  }

  const user = await prisma.user.findUnique({ where: { id: pending.uid } });
  if (!user || !user.isActive || (user.role !== "ADMIN" && user.role !== "STAFF")) {
    await clearMfaPendingCookie();
    return NextResponse.json({ success: false, data: null, error: "Account unavailable." }, { status: 403 });
  }

  // Cooldown FIRST (before invalidating anything): per user + purpose.
  const latest = await prisma.mfaChallenge.findFirst({
    where: { userId: user.id, purpose: PURPOSE_PASSWORD_RESET },
    orderBy: { lastSentAt: "desc" },
  });
  const wait = latest ? resendCooldownRemaining(latest) : 0;
  if (wait > 0) {
    return NextResponse.json(
      { success: false, data: null, error: `Please wait ${wait}s before requesting a new code.` },
      { status: 429, headers: { "Retry-After": String(wait) } }
    );
  }

  // Destination is always the user's CURRENT registered number — never caller
  // supplied. The old phone-registered challenge dies here; a fresh OTP goes
  // to the same number.
  const { normalizeCustomerPhone } = await import("@/lib/whatsapp-automation");
  const phone = normalizeCustomerPhone(user.phone);
  if (!phone) {
    await clearMfaPendingCookie();
    return NextResponse.json({ success: false, data: null, error: "Account unavailable." }, { status: 403 });
  }

  const challenge = await issueChallenge(user.id, PURPOSE_PASSWORD_RESET, phone);
  const sent = await sendMfaOtp(challenge.id, challenge.code, phone, PURPOSE_PASSWORD_RESET);
  await setMfaPendingCookie(user.id, challenge.id, PURPOSE_PASSWORD_RESET);
  if (!sent.ok) {
    return NextResponse.json(
      { success: false, data: null, error: "Unable to send the verification code right now. Please try again later." },
      { status: 503 }
    );
  }
  return NextResponse.json({ success: true, data: { sent: true }, error: null });
}
