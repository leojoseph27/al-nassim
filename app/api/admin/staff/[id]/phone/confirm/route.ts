import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { maskPhone, safeEqual, rateLimit } from "@/lib/security";
import { verifyChallenge, PURPOSE_PHONE_CHANGE } from "@/lib/mfa";

export const dynamic = "force-dynamic";

const schema = z.object({
  challengeId: z.string().uuid(),
  code: z.string().regex(/^\d{6}$/),
});

/**
 * POST /api/admin/staff/[id]/phone/confirm — complete the OTP-verified
 * WhatsApp number change started by POST .../phone. The OTP that was sent
 * to the NEW number must verify; only then is User.phone updated and marked
 * verified. Atomic single-use consume of the challenge prevents replays.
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

  // O7: per-admin throttle on OTP submissions for this flow.
  const rlConfirm = rateLimit(`staff-phone-confirm:${admin.id}`, { max: 10, windowMs: 10 * 60_000 });
  if (!rlConfirm.allowed) {
    return NextResponse.json({ success: false, data: null, error: "Too many requests. Try again later." }, { status: 429 });
  }

  const body = await req.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ success: false, data: null, error: "Invalid input" }, { status: 400 });
  }

  const outcome = await verifyChallenge(parsed.data.challengeId, parsed.data.code);
  if (outcome.result !== "ok") {
    const messages: Record<string, string> = {
      expired: "Code expired. Start the change again.",
      locked: "Too many incorrect attempts. Start the change again.",
      wrong: "Incorrect code.",
    };
    return NextResponse.json(
      { success: false, data: null, error: messages[outcome.result] ?? "Verification failed." },
      { status: 400 }
    );
  }

  const challenge = outcome.challenge;
  // The challenge must belong to this staff account and be a phone change.
  if (challenge.userId !== id || challenge.purpose !== PURPOSE_PHONE_CHANGE) {
    return NextResponse.json({ success: false, data: null, error: "Verification mismatch." }, { status: 400 });
  }
  // Defence in depth: challenge id binding (verifyChallenge already consumed
  // the row — a constant-time id equality check keeps this handler strict).
  if (!safeEqual(challenge.id, parsed.data.challengeId)) {
    return NextResponse.json({ success: false, data: null, error: "Verification mismatch." }, { status: 400 });
  }

  const target = await prisma.user.findUnique({ where: { id }, select: { id: true, role: true } });
  if (!target || target.role !== "STAFF") {
    return NextResponse.json({ success: false, data: null, error: "Staff account not found" }, { status: 404 });
  }

  const updated = await prisma.user.update({
    where: { id },
    data: { phone: challenge.targetPhone, phoneVerifiedAt: new Date() },
    select: { phone: true },
  });
  await prisma.auditLog.create({
    data: {
      actorId: admin.id,
      action: "STAFF_PHONE_VERIFIED",
      entity: "User",
      entityId: String(id),
      detail: `WhatsApp number changed and verified: ${maskPhone("+" + updated.phone)}`,
    },
  }).catch(() => {});

  return NextResponse.json({ success: true, data: { phoneMasked: maskPhone("+" + updated.phone) }, error: null });
}
