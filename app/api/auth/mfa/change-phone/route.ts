import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { maskPhone, rateLimit } from "@/lib/security";
import { issueChallenge, PURPOSE_PHONE_CHANGE } from "@/lib/mfa";
import { sendMfaOtp, normalizeCustomerPhone } from "@/lib/whatsapp-automation";

const schema = z.object({ phone: z.string().trim().min(6).max(40) });

/**
 * POST /api/auth/mfa/change-phone — an ADMIN changes their OWN registered
 * WhatsApp number. Requires a fully authenticated ADMIN session (which only
 * exists after the second factor); an OTP to the NEW number must then be
 * verified via POST .../change-phone/confirm before the change is applied.
 */
export async function POST(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ success: false, data: null, error: "Unauthorized" }, { status: 401 });
  }
  const rl = rateLimit(`admin-phone:${admin.id}`, { max: 5, windowMs: 10 * 60_000 });
  if (!rl.allowed) {
    return NextResponse.json({ success: false, data: null, error: "Too many requests. Try again later." }, { status: 429 });
  }

  const body = await req.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ success: false, data: null, error: "Invalid phone number" }, { status: 400 });
  }
  const phone = normalizeCustomerPhone(parsed.data.phone);
  if (!phone) {
    return NextResponse.json(
      { success: false, data: null, error: "Enter a valid international WhatsApp number" },
      { status: 400 }
    );
  }

  const challenge = await issueChallenge(admin.id, PURPOSE_PHONE_CHANGE, phone);
  const sent = await sendMfaOtp(challenge.id, challenge.code, phone, PURPOSE_PHONE_CHANGE);
  if (!sent.ok) {
    return NextResponse.json({ success: false, data: null, error: sent.error }, { status: 503 });
  }
  await prisma.auditLog.create({
    data: {
      actorId: admin.id,
      action: "ADMIN_PHONE_CHANGE_STARTED",
      entity: "User",
      entityId: String(admin.id),
      detail: `own number change to ${maskPhone("+" + phone)} — awaiting OTP verification`,
    },
  }).catch(() => {});

  return NextResponse.json({
    success: true,
    data: { challengeId: challenge.id, phoneMasked: maskPhone("+" + phone) },
    error: null,
  });
}
