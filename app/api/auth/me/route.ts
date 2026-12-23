import { NextRequest, NextResponse } from "next/server";
import { zodMessageOr } from "@/lib/validation";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { getSessionUser, publicUser, createSession, destroySession } from "@/lib/auth";
import { hashPassword, verifyPassword } from "@/lib/security";
import { isMfaRole } from "@/lib/mfa";

const updateSchema = z.object({
  name: z.string().min(2).max(100),
  email: z.string().email().transform((v) => v.toLowerCase()),
  phone: z.string().max(30).optional().default(""),
  password: z.string().min(8).max(200).optional(),
  // Required only when the email is being changed — re-verifies the caller
  // still controls the account before a privilege-sensitive field changes.
  currentPassword: z.string().min(1).max(200).optional(),
});

export const dynamic = "force-dynamic";

export async function GET() {
  const user = await getSessionUser();
  if (!user) {
    // Return 200 with guest flag so the storefront treats this as Guest Mode
    // rather than logging a console error. The PATCH endpoint still returns
    // 401 for unauthenticated profile changes.
    return NextResponse.json({ success: true, data: { user: null, guest: true }, error: null });
  }
  return NextResponse.json({ success: true, data: { user: publicUser(user), guest: false }, error: null });
}

export async function PATCH(req: NextRequest) {
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ success: false, data: null, error: "Not authenticated" }, { status: 401 });
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, data: null, error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = updateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, data: null, error: zodMessageOr(parsed.error, "Invalid input") },
      { status: 400 }
    );
  }
  const { name, email, phone, password, currentPassword } = parsed.data;

  // SECURITY: staff/admin WhatsApp numbers are MFA factors. They can never
  // be self-edited here — changes go through the OTP-verified flows
  // (administrator-initiated for staff; POST /api/auth/mfa/change-phone for
  // admins). Ignore any supplied phone for MFA roles instead of erroring so
  // existing profile forms keep working.
  const effectivePhone = isMfaRole(user.role) ? user.phone : phone;

  // Email is a privilege-sensitive field. Require the current password to be
  // re-verified before allowing a change.
  if (email !== user.email) {
    if (!currentPassword) {
      return NextResponse.json(
        { success: false, data: null, error: "Current password is required to change your email address" },
        { status: 400 }
      );
    }
    const ok = await verifyPassword(currentPassword, user.passwordHash);
    if (!ok) {
      return NextResponse.json({ success: false, data: null, error: "Current password is incorrect" }, { status: 403 });
    }
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing && existing.id !== user.id) {
      return NextResponse.json(
        { success: false, data: null, error: "An account with this email already exists" },
        { status: 409 }
      );
    }
  }

  // Password change also requires verifying the current password first.
  if (password) {
    if (!currentPassword) {
      return NextResponse.json(
        { success: false, data: null, error: "Current password is required to change your password" },
        { status: 400 }
      );
    }
    const ok = await verifyPassword(currentPassword, user.passwordHash);
    if (!ok) {
      return NextResponse.json({ success: false, data: null, error: "Current password is incorrect" }, { status: 403 });
    }
  }

  const updated = await prisma.user.update({
    where: { id: user.id },
    data: {
      name,
      email,
      phone: effectivePhone,
      ...(password ? { passwordHash: await hashPassword(password) } : {}),
    },
  });

  // If the password changed, invalidate all other sessions by destroying the
  // current session and issuing a fresh one with the updated credentials.
  if (password) {
    await destroySession();
    await createSession(updated.id, updated.role);
  }

  return NextResponse.json({ success: true, data: { user: publicUser(updated) }, error: null });
}
