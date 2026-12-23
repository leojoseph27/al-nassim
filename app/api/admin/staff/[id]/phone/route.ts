import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { maskPhone, rateLimit } from "@/lib/security";
import { issueChallenge, PURPOSE_PHONE_CHANGE } from "@/lib/mfa";
import { sendMfaOtp, normalizeCustomerPhone } from "@/lib/whatsapp-automation";

export const dynamic = "force-dynamic";

const schema = z.object({
  phone: z.string().trim().min(6).max(40),
});

/**
 * POST /api/admin/staff/[id]/phone — start an OTP-verified WhatsApp number
 * change for a STAFF account. ADMIN only. An OTP is sent to the NEW number;
 * the change is only applied by POST .../phone/confirm after that OTP is
 * verified, so an unverified number can never become an MFA target.
 * The staff member reads the code from the new WhatsApp number and gives it
 * to the approving administrator.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ success: false, data: null, error: "Forbidden" }, { status: 403 });
  }
  const { id: idParam } = await params;
  const id = parseInt(idParam, 10);
  if (!Number.isInteger(id)) {
    return NextResponse.json({ success: false, data: null, error: "Invalid staff id" }, { status: 400 });
  }

  const rl = rateLimit(`staff-phone:${admin.id}`, { max: 5, windowMs: 10 * 60_000 });
  if (!rl.allowed) {
    return NextResponse.json(
      { success: false, data: null, error: "Too many requests. Try again later." },
      { status: 429 }
    );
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

  const target = await prisma.user.findUnique({ where: { id }, select: { id: true, role: true, isActive: true } });
  if (!target || target.role !== "STAFF" || !target.isActive) {
    return NextResponse.json({ success: false, data: null, error: "Staff account not found" }, { status: 404 });
  }

  const challenge = await issueChallenge(id, PURPOSE_PHONE_CHANGE, phone);
  const sent = await sendMfaOtp(challenge.id, challenge.code, phone, PURPOSE_PHONE_CHANGE);
  if (!sent.ok) {
    return NextResponse.json({ success: false, data: null, error: sent.error }, { status: 503 });
  }
  await prisma.auditLog.create({
    data: {
      actorId: admin.id,
      action: "STAFF_PHONE_CHANGE_STARTED",
      entity: "User",
      entityId: String(id),
      detail: `new number ${maskPhone("+" + phone)} — awaiting OTP verification`,
    },
  }).catch(() => {});

  return NextResponse.json({
    success: true,
    data: { challengeId: challenge.id, phoneMasked: maskPhone("+" + phone) },
    error: null,
  });
}
