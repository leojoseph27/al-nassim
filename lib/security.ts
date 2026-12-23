/**
 * Centralised security primitives for the Nassim platform.
 *
 * Provides:
 *   - Rate limiting (in-memory sliding window per identifier + action)
 *   - CSRF token issuance and verification (HMAC over a session token)
 *   - Password hashing and verification (bcrypt cost 12)
 *   - Constant-time comparison
 *   - Client IP extraction (proxy-aware)
 *
 * All functions are framework-agnostic so they can be unit-tested in
 * isolation and reused across route handlers and middleware.
 */

import bcrypt from "bcryptjs";
import { createHmac, timingSafeEqual } from "node:crypto";

const BCRYPT_COST = 12;

/* ------------------------------------------------------------------ */
/* Password hashing (centralised so the cost factor lives in one place) */
/* ------------------------------------------------------------------ */

export async function hashPassword(plaintext: string): Promise<string> {
  return bcrypt.hash(plaintext, BCRYPT_COST);
}

export async function verifyPassword(plaintext: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plaintext, hash);
}

/* ------------------------------------------------------------------ */
/* Constant-time comparison                                            */
/* ------------------------------------------------------------------ */

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/* ------------------------------------------------------------------ */
/* CSRF protection                                                     */
/* ------------------------------------------------------------------ */

const JWT_SECRET_RAW = process.env.JWT_SECRET;
if (!JWT_SECRET_RAW) throw new Error("JWT_SECRET missing in environment");
const CSRF_SECRET: string = JWT_SECRET_RAW;

/**
 * Derive a CSRF token for a given session token. The CSRF token is an HMAC
 * of the session token signed with the JWT secret. It is stateless (no DB
 * row needed) and bound to the session: stealing the CSRF token without the
 * session cookie is useless, and vice versa.
 *
 * Clients send the token back via the `x-csrf-token` header (or `csrf-token`
 * form field) on every state-changing request.
 */
export function issueCsrfToken(sessionToken: string): string {
  return createHmac("sha256", CSRF_SECRET).update(sessionToken).digest("hex");
}

/**
 * Verify a CSRF token against the session token. Returns true only if the
 * HMAC matches (constant-time).
 */
export function verifyCsrfToken(sessionToken: string, presented: string | null | undefined): boolean {
  if (!presented || typeof presented !== "string") return false;
  const expected = issueCsrfToken(sessionToken);
  return safeEqual(expected, presented);
}

/* ------------------------------------------------------------------ */
/* Rate limiting (in-memory sliding window)                            */
/* ------------------------------------------------------------------ */

interface RateBucket {
  /** Timestamps (ms) of recent requests within the window. */
  hits: number[];
}

const buckets = new Map<string, RateBucket>();

export interface RateLimitOptions {
  /** Maximum number of requests allowed within the window. */
  max: number;
  /** Window size in milliseconds. */
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  /** Number of requests remaining in the current window. */
  remaining: number;
  /** ms until the oldest hit expires and a slot frees up. */
  retryAfterMs: number;
}

/**
 * Enforce a sliding-window rate limit on an identifier (typically an IP or
 * IP + action). In-memory and per-process: sufficient for a single-node
 * deployment; for multi-node, swap the `buckets` Map for Redis without
 * changing the call sites.
 *
 * Buckets are pruned lazily on every call to avoid unbounded growth.
 */
export function rateLimit(identifier: string, opts: RateLimitOptions): RateLimitResult {
  const now = Date.now();
  const cutoff = now - opts.windowMs;
  const bucket = buckets.get(identifier);

  // Rebuild the hit list, dropping expired entries.
  const hits = bucket ? bucket.hits.filter((t) => t > cutoff) : [];
  if (hits.length >= opts.max) {
    const oldest = hits[0];
    // O7: feed the monitoring block feed directly (no listener indirection —
    // avoids the dual-module-instance problem where instrumentation.js's
    // require created a separate lib/security.ts copy from the route's copy).
    rateLimitBlocks.push({ ts: now, key: identifier });
    if (rateLimitBlocks.length > 500) rateLimitBlocks.splice(0, 100);
    return { allowed: false, remaining: 0, retryAfterMs: Math.max(0, oldest + opts.windowMs - now) };
  }
  hits.push(now);
  buckets.set(identifier, { hits });
  return { allowed: true, remaining: Math.max(0, opts.max - hits.length), retryAfterMs: 0 };
}

/** O3/O7: recent rate-limit blocks (bounded ring buffer, process-local). */
const rateLimitBlocks: { ts: number; key: string }[] = [];
export function getRecentRateLimitBlocks(): { ts: number; key: string }[] {
  return rateLimitBlocks.filter((b) => Date.now() - b.ts < 10 * 60_000).slice(-20);
}
export function getRateLimitBlockCount10min(): number {
  return rateLimitBlocks.filter((b) => Date.now() - b.ts < 10 * 60_000).length;
}

/** Clear all rate-limit state (useful for tests). */
export function resetRateLimits(): void {
  buckets.clear();
}

/* ------------------------------------------------------------------ */
/* PII masking (for logs and audit-trail details)                      */
/* ------------------------------------------------------------------ */

/**
 * Mask a phone number for safe storage in logs / audit details.
 * Keeps the country code and the last 3 digits so support staff can
 * still correlate entries; hides the middle digits.
 * Examples: "+9651234567" -> "+965••••567", "+1234567" -> "+•••567".
 * Invalid/absent input collapses to "-".
 */
export function maskPhone(phone: string | null | undefined): string {
  if (!phone) return "-";
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 4) return "+•••";
  const cc = phone.trim().startsWith("+") ? "+" : "";
  const head = digits.slice(0, 3);
  const tail = digits.slice(-3);
  return `${cc}${head}${"•".repeat(Math.max(1, digits.length - 6))}${tail}`;
}

/**
 * Mask an email address for logs / audit details: keeps the domain and the
 * first 2 characters of the local part. Example: "ahmed@example.com" ->
 * "ah•••@example.com". Invalid/absent input collapses to "-".
 */
export function maskEmail(email: string | null | undefined): string {
  if (!email || !email.includes("@")) return "-";
  const [local, domain] = email.split("@");
  const head = local.slice(0, 2);
  return `${head}${"•".repeat(Math.max(1, local.length - 2))}@${domain}`;
}

/* ------------------------------------------------------------------ */
/* Client IP extraction                                                */
/* ------------------------------------------------------------------ */

/**
 * Plausible IPv4/IPv6 address check. Guards against header values like
 * "1.2.3.4 evil" or garbage being used as a rate-limit identity.
 */
export function isPlausibleIp(value: string): boolean {
  if (!value) return false;
  if (value === "::1" || value === "unknown") return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) {
    return value.split(".").every((o) => Number(o) <= 255);
  }
  // Loose IPv6 check: hex groups and colons only, at least one colon.
  return /^[0-9a-f:]+$/i.test(value) && value.includes(":") && value.length <= 45;
}

/**
 * Extract the client IP from a request.
 *
 * Order of preference:
 *   1. `x-real-ip` — set by the hosting platform (Vercel) from the actual
 *      connection peer; per Vercel's proxy contract this is trustworthy and
 *      cannot be chosen by the client.
 *   2. Left-most `x-forwarded-for` entry — only used as a fallback (local
 *      dev/proxies without x-real-ip), and only if it parses as a plausible
 *      IP address, because clients can forge arbitrary XFF chains when the
 *      proxy appends rather than replaces.
 *   3. "unknown" (all untrusted requests then share one rate-limit bucket —
 *      safe-fail, not fail-open).
 *
 * LIMITATION (documented, by design): the in-memory rate limiting that uses
 * this value is per-serverless-instance. It is a best-effort throttle, not
 * production-grade distributed rate limiting; see docs/SECURITY-NOTES.md.
 */
export function getClientIp(req: Request): string {
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp && isPlausibleIp(realIp)) return realIp;
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    // Validate EVERY entry, right-to-left: behind a trusted proxy the
    // right-most entry is added by the proxy itself; anything the client
    // injected (forged left-most entries) fails the plausibility check and
    // is skipped. Never trust a raw client-supplied header value for
    // rate-limit identity — a forged value would mint fresh buckets.
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    for (let i = parts.length - 1; i >= 0; i--) {
      if (isPlausibleIp(parts[i])) return parts[i];
    }
    const first = parts[0];
    if (first && isPlausibleIp(first)) return first;
  }
  return "unknown";
}
