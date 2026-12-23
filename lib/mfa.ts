/**
 * WhatsApp OTP multi-factor authentication for staff/admin accounts.
 *
 * Security model:
 *   - The OTP is 6 digits from crypto.randomInt and is NEVER stored in
 *     plaintext — only an HMAC-SHA256 hash keyed with JWT_SECRET (with the
 *     challenge id mixed in) is persisted.
 *   - Challenges expire after 5 minutes, allow max 5 wrong attempts, are
 *     single-use (atomic consume) and are invalidated when a new challenge
 *     is issued for the same user + purpose.
 *   - Resend cooldown: 60 seconds between OTP sends per challenge.
 *   - The OTP never appears in API responses, logs or audit entries — only
 *     the MASKED destination phone is returned to the client.
 */
import { createHmac, randomInt, randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/db";
import { maskPhone } from "@/lib/security";

const JWT_SECRET_RAW = process.env.JWT_SECRET;
if (!JWT_SECRET_RAW) throw new Error("JWT_SECRET missing in environment");
const JWT_SECRET: string = JWT_SECRET_RAW;

export const OTP_TTL_MS = 5 * 60 * 1000; // five-minute expiry
export const OTP_MAX_ATTEMPTS = 5; // max wrong entries per challenge
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // resend cooldown

export const PURPOSE_LOGIN = "LOGIN";
export const PURPOSE_PASSWORD_RESET = "PASSWORD_RESET";

// Emergency/temporary kill switch: Setting "mfa_enforced" (default ON). When OFF,
// staff/admin sign in with password only — used e.g. while the WhatsApp session
// is unlinked. Re-enable by setting the value to "true".
export const MFA_ENFORCED_KEY = "mfa_enforced";
export async function isMfaEnforced(): Promise<boolean> {
  const row = await prisma.setting.findUnique({ where: { key: MFA_ENFORCED_KEY } });
  return row?.value !== "false"; // default: enforced
}
export const PURPOSE_PHONE_CHANGE = "PHONE_CHANGE";

/** Roles that must pass WhatsApp OTP before any session is created. */
export function isMfaRole(role: string): boolean {
  return role === "ADMIN" || role === "STAFF" || role === "SUPERADMIN";
}

/* ------------------------------------------------------------------ */
/* OTP + code hashing primitives                                       */
/* ------------------------------------------------------------------ */

/** Cryptographically random 6-digit OTP, zero-padded. */
export function generateOtp(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/** HMAC-SHA256 of the OTP keyed with the server secret and challenge id. */
export function hashOtp(code: string, challengeId: string): string {
  return createHmac("sha256", JWT_SECRET).update(`${challengeId}:${code}`).digest("hex");
}

function verifyOtpHash(code: string, challengeId: string, hash: string): boolean {
  const expected = Buffer.from(hashOtp(code, challengeId), "hex");
  const presented = Buffer.from(hash, "hex");
  return expected.length === presented.length && timingSafeEqual(expected, presented);
}

/** SHA-256 for backup codes / reset tokens (high-entropy secrets — a fast
 *  hash is appropriate and keeps lookups by hash possible). */
export function hashSecret(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Cryptographically random backup code, 16 chars grouped 4-4-4-4. */
export function generateBackupCode(): string {
  return randomBytes(10).toString("hex").toUpperCase().replace(/(.{4})(?=.)/g, "$1-");
}

/** Cryptographically random URL-safe reset token. */
export function generateResetToken(): string {
  return randomBytes(32).toString("base64url");
}

/* ------------------------------------------------------------------ */
/* Challenge lifecycle                                                 */
/* ------------------------------------------------------------------ */

/**
 * Issue an OTP challenge for a user, invalidating any previous unconsumed
 * challenge of the same user + purpose (only the newest code is valid).
 * Returns the challenge row. The caller is responsible for delivering the
 * returned OTP through the WhatsApp service (sendMfaOtp in
 * lib/whatsapp-automation.ts) and for never exposing it.
 */
export async function issueChallenge(
  userId: number,
  purpose: string,
  destinationPhone: string
): Promise<{ id: string; code: string; lastSentAt: Date }> {
  const now = new Date();
  // Invalidate ALL prior live challenges for this user+purpose: a fresh
  // login or resend makes every earlier code unusable immediately.
  await prisma.mfaChallenge.updateMany({
    where: { userId, purpose, consumedAt: null },
    data: { consumedAt: now },
  });
  const challenge = await prisma.mfaChallenge.create({
    data: {
      userId,
      purpose,
      targetPhone: destinationPhone,
      otpHash: "", // set below — the hash needs the generated challenge id
      expiresAt: new Date(now.getTime() + OTP_TTL_MS),
      lastSentAt: now,
    },
  });
  const code = generateOtp();
  await prisma.mfaChallenge.update({
    where: { id: challenge.id },
    data: { otpHash: hashOtp(code, challenge.id) },
  });
  return { id: challenge.id, code, lastSentAt: now };
}

export type ChallengeView = {
  id: string;
  phoneMasked: string;
  expiresAt: Date;
  resendInSeconds: number;
};

/** Client-safe view of a challenge — never includes the OTP itself. */
export function challengeView(challenge: {
  id: string;
  targetPhone: string;
  expiresAt: Date;
  lastSentAt: Date;
}): ChallengeView {
  const elapsed = Date.now() - challenge.lastSentAt.getTime();
  return {
    id: challenge.id,
    phoneMasked: maskPhone(challenge.targetPhone ? "+" + challenge.targetPhone : ""),
    expiresAt: challenge.expiresAt,
    resendInSeconds: Math.max(
      0,
      Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsed) / 1000)
    ),
  };
}

export type VerifyOutcome =
  | { result: "ok"; challenge: { id: string; userId: number; purpose: string; targetPhone: string } }
  | { result: "expired" }
  | { result: "locked" }
  | { result: "wrong"; remainingAttempts: number };

/**
 * Verify an OTP against a live challenge. The consume is a single atomic
 * conditional updateMany so concurrent/replayed submissions cannot double-
 * spend one challenge: exactly one caller wins the consume.
 */
export async function verifyChallenge(
  challengeId: string,
  code: string
): Promise<VerifyOutcome> {
  const challenge = await prisma.mfaChallenge.findUnique({ where: { id: challengeId } });
  if (!challenge || challenge.consumedAt) return { result: "expired" };
  if (challenge.expiresAt <= new Date()) return { result: "expired" };
  if (challenge.attempts >= OTP_MAX_ATTEMPTS) return { result: "locked" };

  if (!verifyOtpHash(code, challenge.id, challenge.otpHash)) {
    const updated = await prisma.mfaChallenge.updateMany({
      where: { id: challenge.id, consumedAt: null },
      data: { attempts: { increment: 1 } },
    });
    if (updated.count === 0) return { result: "expired" };
    const attempts = challenge.attempts + 1;
    if (attempts >= OTP_MAX_ATTEMPTS) {
      // Lock the challenge: consume it so no further tries are possible.
      await prisma.mfaChallenge.updateMany({
        where: { id: challenge.id, consumedAt: null },
        data: { consumedAt: new Date() },
      }).catch(() => {});
      return { result: "locked" };
    }
    return { result: "wrong", remainingAttempts: OTP_MAX_ATTEMPTS - attempts };
  }

  // Correct code — atomically consume (single-use). A concurrent duplicate
  // verify of the same challenge finds consumedAt set and fails.
  const consumed = await prisma.mfaChallenge.updateMany({
    where: { id: challenge.id, consumedAt: null, attempts: { lt: OTP_MAX_ATTEMPTS } },
    data: { consumedAt: new Date() },
  });
  if (consumed.count !== 1) return { result: "expired" };
  return {
    result: "ok",
    challenge: {
      id: challenge.id,
      userId: challenge.userId,
      purpose: challenge.purpose,
      targetPhone: challenge.targetPhone,
    },
  };
}

/** Fetch a live (unconsumed, unexpired, under attempt cap) challenge. */
export async function getLiveChallenge(challengeId: string) {
  const challenge = await prisma.mfaChallenge.findUnique({ where: { id: challengeId } });
  if (!challenge || challenge.consumedAt) return null;
  if (challenge.expiresAt <= new Date()) return null;
  if (challenge.attempts >= OTP_MAX_ATTEMPTS) return null;
  return challenge;
}

/** Seconds remaining in the resend cooldown for a challenge (0 = may send). */
export function resendCooldownRemaining(challenge: { lastSentAt: Date }): number {
  const elapsed = Date.now() - challenge.lastSentAt.getTime();
  return Math.max(0, Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsed) / 1000));
}

/* ------------------------------------------------------------------ */
/* ADMIN backup codes                                                  */
/* ------------------------------------------------------------------ */

const BACKUP_CODE_COUNT = 10;

/**
 * Generate a fresh set of one-time backup codes for an ADMIN. All previous
 * unused codes are deleted (regeneration invalidates old ones). Returns the
 * PLAINTEXT codes — shown to the admin exactly once, never stored.
 */
export async function issueBackupCodes(userId: number): Promise<string[]> {
  await prisma.mfaBackupCode.deleteMany({ where: { userId, usedAt: null } });
  const codes: string[] = [];
  const rows = [] as { userId: number; codeHash: string }[];
  for (let i = 0; i < BACKUP_CODE_COUNT; i++) {
    const code = generateBackupCode();
    codes.push(code);
    rows.push({ userId, codeHash: hashSecret(code) });
  }
  await prisma.mfaBackupCode.createMany({ data: rows });
  return codes;
}

/**
 * Try to consume one backup code for a user. Single-use: the conditional
 * updateMany makes a concurrent replay impossible.
 */
export async function consumeBackupCode(userId: number, code: string): Promise<boolean> {
  const codeHash = hashSecret(code.trim().toUpperCase());
  const consumed = await prisma.mfaBackupCode.updateMany({
    where: { userId, codeHash, usedAt: null },
    data: { usedAt: new Date() },
  });
  return consumed.count === 1;
}

export async function hasUnusedBackupCodes(userId: number): Promise<boolean> {
  const count = await prisma.mfaBackupCode.count({ where: { userId, usedAt: null } });
  return count > 0;
}

/**
 * Newest LIVE (unconsumed, unexpired, under attempt cap) LOGIN challenge for
 * a user — used by the login route to REUSE an already-delivered code instead
 * of sending a fresh WhatsApp message on rapid re-login attempts.
 */
export async function getLiveLoginChallenge(userId: number) {
  return prisma.mfaChallenge.findFirst({
    where: { userId, purpose: PURPOSE_LOGIN, consumedAt: null, expiresAt: { gt: new Date() }, attempts: { lt: OTP_MAX_ATTEMPTS } },
    orderBy: { createdAt: "desc" },
  });
}
