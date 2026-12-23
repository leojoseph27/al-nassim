/**
 * lib/auth-audit.ts — O8/DE-1: persistent AuditLog events for authentication
 * failures, with flood-safe deduplication.
 *
 * Strategy (avoids row floods from brute-force while preserving evidence):
 *   - The FIRST failure for a given key (event + subject) in a sliding window
 *     is persisted immediately.
 *   - Subsequent failures update the in-memory counter only; every 10th
 *     failure re-persists an updated-count row.
 *   - Nothing about the request payload, passwords, OTPs, tokens or codes is
 *     ever stored — callers pass masked identifiers and counts only.
 *   - Logging failure is swallowed: an audit write error can never alter the
 *     authentication decision, bypass MFA, or leak error details.
 */
import { prisma } from "@/lib/db";

const WINDOW_MS = 10 * 60 * 1000;
const REPEAT_EVERY = 10;

const counters = new Map<string, { n: number; windowStart: number }>();

export function authFailureCount(key: string): number {
  const now = Date.now();
  const entry = counters.get(key);
  if (!entry || now - entry.windowStart > WINDOW_MS) {
    counters.set(key, { n: 1, windowStart: now });
    if (counters.size > 500) {
      // prune entries whose window has expired
      for (const [k, v] of counters) {
        if (now - v.windowStart > WINDOW_MS) counters.delete(k);
      }
    }
    return 1;
  }
  entry.n += 1;
  return entry.n;
}

/** True when this failure number should be persisted (1st, then every 10th). */
export function shouldPersistFailure(n: number): boolean {
  return n === 1 || n % REPEAT_EVERY === 0;
}

/**
 * Persist an authentication-failure AuditLog row. All inputs are
 * server-derived or pre-masked by the caller. Never throws.
 */
export async function persistAuthFailure(params: {
  action: string;
  userId?: number | null;
  detail: string;
}): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        actorId: null,
        action: params.action,
        entity: "User",
        entityId: params.userId != null ? String(params.userId) : "unknown",
        detail: params.detail.slice(0, 300),
      },
    });
  } catch { /* never alter the auth flow */ }
}

/** Mask an IP for storage: keep first two octets of IPv4, prefix of IPv6. */
export function maskIp(ip: string): string {
  if (!ip || ip === "unknown") return "unknown";
  if (ip.includes(".") && !ip.includes(":")) {
    const parts = ip.split(".");
    return `${parts[0]}.${parts[1]}.x.x`;
  }
  return ip.slice(0, 8) + "…";
}
