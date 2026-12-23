import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireAdmin } from "@/lib/auth";
import { maskPhone } from "@/lib/security";
import { verifyChallenge, PURPOSE_PHONE_CHANGE } from "@/lib/mfa";

const schema = z.object({
  challengeId: z.string().uuid(),
  code: z.string().regex(/^\d{6}$/),
});

/**
 * POST /api/auth/mfa/change-phone/confirm — verify the OTP sent to the
 * admin's OWN new WhatsApp number and apply the change (atomic single-use).
 */
export async function POST(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ success: false, data: null, error: "Unauthorized" }, { status: 401 });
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
  if (challenge.userId !== admin.id || challenge.purpose !== PURPOSE_PHONE_CHANGE) {
    return NextResponse.json({ success: false, data: null, error: "Verification mismatch." }, { status: 400 });
  }

  const updated = await prisma.user.update({
    where: { id: admin.id },
    data: { phone: challenge.targetPhone, phoneVerifiedAt: new Date() },
    select: { phone: true },
  });
  await prisma.auditLog.create({
    data: {
      actorId: admin.id,
      action: "ADMIN_PHONE_VERIFIED",
      entity: "User",
      entityId: String(admin.id),
      detail: `Own WhatsApp number changed and verified: ${maskPhone("+" + updated.phone)}`,
    },
  }).catch(() => {});

  return NextResponse.json({ success: true, data: { phoneMasked: maskPhone("+" + updated.phone) }, error: null });
}
