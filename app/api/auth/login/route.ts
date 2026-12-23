import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { createSession, publicUser, setMfaPendingCookie } from "@/lib/auth";
import { verifyPassword, rateLimit, getClientIp, maskPhone, maskEmail } from "@/lib/security";
import { isMfaRole, isMfaEnforced, issueChallenge, getLiveLoginChallenge, resendCooldownRemaining, PURPOSE_LOGIN } from "@/lib/mfa";
import { sendMfaOtp, normalizeCustomerPhone } from "@/lib/whatsapp-automation";
import { countSecurityEvent, raiseAlert } from "@/lib/monitoring";
import { authFailureCount, shouldPersistFailure, persistAuthFailure, maskIp } from "@/lib/auth-audit";

const schema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1).max(200),
});

export async function POST(req: Request) {
  // Per-IP brute-force throttle (in addition to the edge middleware limit).
  const ip = getClientIp(req);
  const rl = rateLimit(`mfa-login:${ip}`, { max: 10, windowMs: 60_000 });
  if (!rl.allowed) {
    // O8/DE-1: persist the rate-limit trigger (flood-safe dedup inside the helper).
    persistAuthFailure({
      action: "AUTH_RATE_LIMITED",
      userId: null,
      detail: `login endpoint rate limit reached from ip=${maskIp(ip)}`,
    }).catch(() => {});
    return NextResponse.json(
      { success: false, data: null, error: "Too many requests. Please try again later." },
      { status: 429, headers: { "Retry-After": String(Math.ceil(rl.retryAfterMs / 1000)) } }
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
    return NextResponse.json({ success: false, data: null, error: "Invalid email or password" }, { status: 400 });
  }
  const { email, password } = parsed.data;

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || !user.isActive || !(await verifyPassword(password, user.passwordHash))) {
    // Generic message — no user-enumeration leak. O3: count + alert on
    // repeated failures against KNOWN staff/admin accounts (the interesting
    // case; unknown-email probing is counted too but not alerted).
    try {
      const n = countSecurityEvent("login-failed");
      // DE-1: persist the failure against KNOWN accounts (id + masked email,
      // never the submitted password). Unknown-email probing stays aggregate-only.
      if (user && isMfaRole(user.role)) {
        const attempt = authFailureCount(`login-fail:${user.id}`);
        if (shouldPersistFailure(attempt)) {
          await persistAuthFailure({
            action: "AUTH_LOGIN_FAILED",
            userId: user.id,
            detail: `failed password check on ${user.role} account | email=${maskEmail(user.email)} | ip=${maskIp(ip)} | attempt=${attempt}`,
          });
        }
      }
      if (user && isMfaRole(user.role) && (n === 5 || n % 25 === 0)) {
        await raiseAlert({ key: "login-failures", severity: "WARNING", service: "auth", event: "repeated failed staff/admin logins", detail: `${n} failed attempts counted this instance (latest against an existing ${user.role} account)` });
      }
    } catch { /* never break login */ }
    return NextResponse.json({ success: false, data: null, error: "Invalid email or password" }, { status: 401 });
  }

  // CUSTOMER path — unchanged: straight to a fully authenticated session.
  // MFA Enforcement kill switch (Setting "mfa_enforced"): when OFF, staff/admin
  // get the password-only path temporarily (e.g. WhatsApp session unlinked).
  if (!isMfaRole(user.role) || !(await isMfaEnforced())) {
    await createSession(user.id, user.role);
    return NextResponse.json({ success: true, data: { user: publicUser(user) }, error: null });
  }

  // STAFF/ADMIN path — WhatsApp OTP second factor. NO session exists yet.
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

  // ACCOUNT-BASED OTP-SEND CAP: repeated logins must not flood the account's
  // WhatsApp (a fresh login previously bypassed the resend cooldown). 5 sends
  // per 15 minutes per user — independent of IP address.
  const sendCap = rateLimit(`login-otp:${user.id}`, { max: 5, windowMs: 15 * 60_000 });
  if (!sendCap.allowed) {
    return NextResponse.json(
      { success: false, data: null, error: "Too many verification codes requested. Please wait before trying again." },
      { status: 429 }
    );
  }

  // REUSE a still-live LOGIN challenge instead of sending a fresh WhatsApp
  // message on rapid re-login attempts — the already-delivered code remains
  // valid until its 5-minute expiry.
  const live = await getLiveLoginChallenge(user.id);
  if (live) {
    const wait = resendCooldownRemaining(live);
    if (wait > 0) {
      await setMfaPendingCookie(user.id, live.id);
      return NextResponse.json({
        success: true,
        data: { mfaRequired: true, phoneMasked: maskPhone("+" + phone), reuseWindowSeconds: wait },
        error: null,
      });
    }
  }

  const challenge = await issueChallenge(user.id, PURPOSE_LOGIN, phone);
  const sent = await sendMfaOtp(challenge.id, challenge.code, phone, PURPOSE_LOGIN);
  if (!sent.ok) {
    await setMfaPendingCookie(user.id, challenge.id);
    return NextResponse.json(
      { success: false, data: null, error: sent.error },
      { status: 503 }
    );
  }

  await setMfaPendingCookie(user.id, challenge.id);
  // The OTP itself is never included in any response — only the masked
  // destination so the user knows where to look.
  return NextResponse.json({
    success: true,
    data: { mfaRequired: true, phoneMasked: maskPhone("+" + phone) },
    error: null,
  });
}
