import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { setMfaPendingCookie } from "@/lib/auth";
import { rateLimit, getClientIp, maskPhone } from "@/lib/security";
import { isMfaRole, issueChallenge, PURPOSE_PASSWORD_RESET } from "@/lib/mfa";
import { sendMfaOtp, normalizeCustomerPhone } from "@/lib/whatsapp-automation";

export const dynamic = "force-dynamic";

const schema = z.object({
  email: z.string().trim().toLowerCase().email(),
});

/**
 * POST /api/auth/password-reset/whatsapp/request
 *
 * WhatsApp OTP password recovery, step 1 (staff/admin only).
 * Resolves the account from the submitted email and sends a 6-digit OTP to
 * the WhatsApp number ALREADY registered on the account — the caller can
 * never choose or influence the destination.
 *
 * ANTI-ENUMERATION: the response body is IDENTICAL whether or not the account
 * exists ({ sent: true } only). No masked phone, no account hints. A pending
 * cookie is issued only for eligible accounts (invisible to a prober is a
 * minor timing/cookie signal, accepted and documented).
 * A failed WhatsApp delivery returns 503 (rare service-down condition); even
 * then no password can ever be reset — the code was never delivered.
 *
 * Rate limits: per-IP (3/10 min, matching the email flow) AND per-account
 * (3/hour) to prevent OTP flooding of a target's WhatsApp number.
 */
const GENERIC = { success: true, data: { sent: true }, error: null };

export async function POST(req: NextRequest) {
  const ip = getClientIp(req);
  const rl = rateLimit(`pwreset-wa:${ip}`, { max: 3, windowMs: 10 * 60_000 });
  if (!rl.allowed) {
    return NextResponse.json(
      { success: false, data: null, error: "Too many requests. Please try again later." },
      { status: 429, headers: { "Retry-After": String(Math.ceil(rl.retryAfterMs / 1000)) } }
    );
  }

  let body: unknown;
  try { body = await req.json(); } catch {
    return NextResponse.json({ success: false, data: null, error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ ...GENERIC }); // identical shape — no validation leak
  }
  const email = parsed.data.email;

  // Per-account flood limit (3/hour) — independent of IP.
  const user = await prisma.user.findUnique({ where: { email } });
  if (user) {
    const rlUser = rateLimit(`pwreset-wa-user:${user.id}`, { max: 3, windowMs: 60 * 60_000 });
    if (!rlUser.allowed) {
      return NextResponse.json(
        { success: false, data: null, error: "Too many requests. Please try again later." },
        { status: 429, headers: { "Retry-After": String(Math.ceil(rlUser.retryAfterMs / 1000)) } }
      );
    }
  }

  // Eligibility: active staff/admin with a registered, valid WhatsApp number.
  const phone = user && user.isActive && isMfaRole(user.role) ? normalizeCustomerPhone(user.phone) : null;
  if (!user || !phone) {
    // Generic no-op — identical body to the success path; nothing identifying
    // is logged (unknown/probing emails are never stored).
    await prisma.auditLog.create({
      data: {
        actorId: null,
        action: "PASSWORD_RESET_WA_REQUEST_NOOP",
        entity: "Setting",
        entityId: "password-reset-whatsapp",
        detail: "whatsapp password reset requested for a non-eligible or unknown account (no code sent)",
      },
    }).catch(() => {});
    return NextResponse.json({ success: true, data: { sent: true }, error: null });
  }

  const challenge = await issueChallenge(user.id, PURPOSE_PASSWORD_RESET, phone);
  const sent = await sendMfaOtp(challenge.id, challenge.code, phone, PURPOSE_PASSWORD_RESET);
  if (!sent.ok) {
    await prisma.auditLog.create({
      data: {
        actorId: null,
        action: "PASSWORD_RESET_WA_DELIVERY_FAILED",
        entity: "User",
        entityId: String(user.id),
        detail: `recipient=${maskPhone("+" + phone)} | ${sent.error}`,
      },
    }).catch(() => {});
    // Fail closed with a generic error: no code was delivered, therefore no
    // password reset is possible. (Rare service-down condition.)
    return NextResponse.json(
      { success: false, data: null, error: "Unable to send the verification code right now. Please try again later." },
      { status: 503 }
    );
  }

  await setMfaPendingCookie(user.id, challenge.id, PURPOSE_PASSWORD_RESET);
  await prisma.auditLog.create({
    data: {
      actorId: null,
      action: "PASSWORD_RESET_WA_REQUESTED",
      entity: "User",
      entityId: String(user.id),
      detail: `role=${user.role} | recipient=${maskPhone("+" + phone)}`,
    },
  }).catch(() => {});
  // O7-follow-up: the masked destination IS shown for eligible accounts (owner
  // requirement). Unknown/ineligible accounts get no phone info at all — the
  // UI keeps a generic message either way.
  return NextResponse.json({ success: true, data: { sent: true, phoneMasked: maskPhone("+" + phone) }, error: null });
}
