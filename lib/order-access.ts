/**
 * Guest order-tracking capability tokens.
 *
 * The raw token (32 chars, 192 bits of entropy from randomBytes(24)) is
 * returned ONCE in the checkout response so the customer can build an
 * unguessable tracking link (order-detail.html?number=…&token=…). Only the
 * SHA-256 hash is stored (OrderSecurity.tokenHash) — the raw value is never
 * persisted and never logged.
 *
 * Guests must present the raw token to view or confirm an order. The
 * sequential order id / order number alone grants nothing, so mass PII
 * enumeration of orders is impossible. Authenticated customers and staff
 * never need the token (session-based access).
 */
import { createHash, randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

export function generateOrderAccessToken(): string {
  return randomBytes(24).toString("base64url");
}

export function hashOrderAccessToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Resolve an order for a guest presenting a raw capability token.
 * Returns the order (with items and timeline) iff the token's hash matches a
 * stored OrderSecurity row. Callers that addressed a specific order id or
 * order number must additionally verify the match (the token is authoritative).
 */
export async function findOrderByAccessToken(
  rawToken: string,
  include: Prisma.OrderInclude
) {
  const sec = await prisma.orderSecurity.findUnique({
    where: { tokenHash: hashOrderAccessToken(rawToken) },
  });
  if (!sec) return null;
  return prisma.order.findUnique({
    where: { orderNumber: sec.orderNumber },
    include,
  });
}

/**
 * Guest order-detail read audit (privacy-preserving).
 *
 * Records a successful guest order-detail read via the capability-token or
 * signed-short-link mechanism. Logged fields are strictly minimal:
 * order id, order number and the access route category. NEVER logged:
 * the raw token or its hash, customer PII, request bodies, IPs, session ids.
 *
 * Policy: BEST-EFFORT. A failed audit write is swallowed so it can never
 * alter the guest response, leak DB errors, or turn an unauthorized request
 * into an authorized one. Audit completeness is therefore not guaranteed.
 */
export async function logGuestOrderRead(
  order: { id: number; orderNumber: string },
  via: "api-token" | "short-link"
): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        actorId: null,
        action: "GUEST_ORDER_DETAIL_READ",
        entity: "Order",
        entityId: String(order.id),
        detail: `number=${order.orderNumber} | via=${via}`,
      },
    });
  } catch {
    /* best-effort: never affect the guest response */
  }
}
