import { NextRequest, NextResponse } from "next/server";
// (jsonwebtoken is no longer imported here: the edge runtime cannot execute
// it, and the unsigned-decode fallback it served was removed — the gate now
// verifies HS256 signatures with Web Crypto only, and fails closed.)

/**
 * Edge middleware — runs before every matched request.
 *
 * Responsibilities:
 *   1. Server-side gate for /admin pages (the client-side gate in AdminApp
 *      is cosmetic; this is the authoritative check).
 *   2. Rate limiting on /api/auth/login and /api/auth/register to mitigate
 *      brute-force and account-spam attacks.
 *   3. Defence-in-depth security headers on every response.
 *
 * The middleware uses only edge-safe APIs (jsonwebtoken is pure JS, no
 * Prisma). The JWT carries a `role` claim so admin authorisation does not
 * require a database lookup here; the DB Session row remains the source of
 * truth for session validity and is re-checked by every route handler.
 */

const JWT_SECRET = process.env.JWT_SECRET;
const COOKIE_NAME = process.env.SESSION_COOKIE_NAME || "nassim_sid";

/* ------------------------------------------------------------------ */
/* In-memory rate limiting (per-edge-instance sliding window)          */
/* ------------------------------------------------------------------ */

interface Bucket {
  hits: number[];
}
const rateBuckets = new Map<string, Bucket>();

function rateLimit(key: string, max: number, windowMs: number): { allowed: boolean; retryAfterMs: number } {
  const now = Date.now();
  const cutoff = now - windowMs;
  const bucket = rateBuckets.get(key);
  const hits = bucket ? bucket.hits.filter((t) => t > cutoff) : [];
  if (hits.length >= max) {
    return { allowed: false, retryAfterMs: Math.max(0, hits[0] + windowMs - now) };
  }
  hits.push(now);
  rateBuckets.set(key, { hits });
  return { allowed: true, retryAfterMs: 0 };
}

/** Plausible IPv4/IPv6 check so forged/garbage XFF values cannot be used as
 *  a rate-limit identity. Mirrors lib/security.ts isPlausibleIp. */
function plausibleIp(value: string): boolean {
  if (!value) return false;
  if (value === "::1" || value === "unknown") return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) {
    return value.split(".").every((o) => Number(o) <= 255);
  }
  return /^[0-9a-f:]+$/i.test(value) && value.includes(":") && value.length <= 45;
}

function clientIp(req: NextRequest): string {
  // Prefer the platform-set x-real-ip (trusted proxy contract on Vercel);
  // fall back to a validated left-most x-forwarded-for entry (local dev).
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp && plausibleIp(realIp)) return realIp;
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first && plausibleIp(first)) return first;
  }
  return "unknown";
}

/* ------------------------------------------------------------------ */
/* Security headers                                                    */
/* ------------------------------------------------------------------ */

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-DNS-Prefetch-Control": "on",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "X-XSS-Protection": "1; mode=block",
};

/* ------------------------------------------------------------------ */
/* Edge-safe JWT verification (Web Crypto)                             */
/* ------------------------------------------------------------------ */

/**
 * The middleware runs on the EDGE runtime, where the `jsonwebtoken` package
 * cannot execute (it needs node:crypto's createHmac; jwt.verify always throws
 * there). Verification is therefore done with Web Crypto (crypto.subtle),
 * which IS available on the edge and verifies the same HS256 signature that
 * lib/auth.ts produces with jsonwebtoken on the Node side.
 */
const enc = new TextEncoder();

function base64UrlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const bin = atob(b64);
  const buf = new ArrayBuffer(bin.length);
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

let hmacKey: Promise<CryptoKey> | null = null;
function getHmacKey(): Promise<CryptoKey> {
  if (!hmacKey) {
    hmacKey = crypto.subtle.importKey(
      "raw",
      enc.encode(JWT_SECRET as string),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
  }
  return hmacKey;
}

/** Verify an HS256 session JWT with Web Crypto. Returns the payload only if
 *  the signature is valid, the algorithm is HS256, and exp has not passed. */
async function verifyJwtEdge(token: string): Promise<{ role?: string } | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[0])));
    // Algorithm allowlist — never accept "none"/other algs.
    if (header?.alg !== "HS256") return null;
    const key = await getHmacKey();
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      base64UrlToBytes(parts[2]),
      enc.encode(`${parts[0]}.${parts[1]}`)
    );
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[1])));
    if (typeof payload?.exp === "number" && payload.exp * 1000 < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/**
 * Page-gate role check. SECURITY: the signed token is VERIFIED whenever
 * JWT_SECRET is available — a forged unsigned JWT with an admin role
 * claim must never pass the gate. If JWT_SECRET is NOT available in this
 * runtime the gate FAILS CLOSED (redirect to login): every API route also
 * requires the secret, so a secret-less runtime cannot serve any
 * authenticated functionality anyway — there is nothing to fall back to.
 */
async function hasRoleToken(token: string | undefined, allowed: (string | undefined)[]): Promise<boolean> {
  if (!token) return false;
  if (!JWT_SECRET) return false;
  const payload = await verifyJwtEdge(token);
  // Invalid signature/expired/malformed — reject outright. Never fall back
  // to an unsigned decode: that would let a forged token through.
  if (!payload) return false;
  return allowed.includes(payload.role);
}

async function isAdminToken(token: string | undefined): Promise<boolean> {
  return hasRoleToken(token, ["ADMIN", "STAFF"]);
}

function jsonError(status: number, error: string, retryAfterSec?: number): NextResponse {
  return NextResponse.json(
    { success: false, data: null, error },
    {
      status,
      headers: retryAfterSec ? { "Retry-After": String(Math.ceil(retryAfterSec)) } : undefined,
    }
  );
}

/* ------------------------------------------------------------------ */
/* Middleware                                                          */
/* ------------------------------------------------------------------ */

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // 1. Admin page gate — block the React admin shell at the edge.
  //    API routes under /api/admin/* enforce their own requireStaff()/
  //    requireAdmin() gates; this protects the page chrome from rendering
  //    for unauthenticated users. Allow the login page itself to pass through.
  if (pathname.startsWith("/admin") && pathname !== "/admin/login" && pathname !== "/admin/forgot-password") {
    const token = req.cookies.get(COOKIE_NAME)?.value;
    if (!(await isAdminToken(token))) {
      const loginUrl = req.nextUrl.clone();
      loginUrl.pathname = "/admin/login";
      loginUrl.searchParams.set("redirect", pathname);
      return NextResponse.redirect(loginUrl);
    }
  }

  // 1b. Internal Order Page gate — the staff-only operational page for
  //     viewing/printing customer orders. Same edge pattern as the /admin
  //     gate (defence-in-depth; the data itself is protected server-side by
  //     requireStaff() inside /api/admin/orders). Matches both with and
  //     without the .html suffix. internal-orders2 (the printed document
  //     view of the same orders) is gated identically.
  if (
    pathname === "/internal-orders" || pathname === "/internal-orders.html" ||
    pathname === "/internal-orders2" || pathname === "/internal-orders2.html"
  ) {
    const token = req.cookies.get(COOKIE_NAME)?.value;
    if (!(await isAdminToken(token))) {
      const loginUrl = req.nextUrl.clone();
      loginUrl.pathname = "/admin/login";
      loginUrl.searchParams.set(
        "redirect",
        pathname.startsWith("/internal-orders2") ? "/internal-orders2.html" : "/internal-orders.html"
      );
      return NextResponse.redirect(loginUrl);
    }
  }

  // 2. Rate limit auth endpoints.
  if (pathname === "/api/auth/login" || pathname === "/api/auth/register") {
    const ip = clientIp(req);
    const result = rateLimit(`${ip}:${pathname}`, 10, 60_000); // 10 req / minute / IP / endpoint
    if (!result.allowed) {
      return jsonError(429, "Too many requests. Please try again later.", result.retryAfterMs / 1000);
    }
  }

  // 2a. Rate limit the WhatsApp OTP MFA endpoints (verify / resend / backup
  //     code) and the WhatsApp password-recovery endpoints (request / verify /
  //     resend). Tighter per-IP limit: these guard the second factor and the
  //     recovery flow itself.
  if (
    pathname === "/api/auth/mfa/verify" ||
    pathname === "/api/auth/mfa/resend" ||
    pathname === "/api/auth/mfa/backup" ||
    pathname === "/api/auth/password-reset/whatsapp/request" ||
    pathname === "/api/auth/password-reset/whatsapp/verify" ||
    pathname === "/api/auth/password-reset/whatsapp/resend"
  ) {
    const ip = clientIp(req);
    const result = rateLimit(`${ip}:${pathname}`, 10, 60_000); // 10 req / minute / IP / endpoint
    if (!result.allowed) {
      return jsonError(429, "Too many requests. Please try again later.", result.retryAfterMs / 1000);
    }
  }

  // 2b. CSRF defence-in-depth: state-changing API calls must originate from
  //     this site. The session cookie is SameSite=Strict (the primary CSRF
  //     mitigation — see docs/SECURITY-NOTES.md); this Origin check adds a
  //     second, independent layer for browsers that send Origin (all modern
  //     ones do on cross-site POSTs). Requests WITHOUT an Origin header (curl,
  //     server-to-server) are allowed through — they cannot carry the
  //     HttpOnly session cookie cross-site in a CSRF attack scenario that
  //     SameSite doesn't already cover.
  if (
    pathname.startsWith("/api/") &&
    ["POST", "PATCH", "PUT", "DELETE"].includes(req.method)
  ) {
    const origin = req.headers.get("origin");
    if (origin) {
      const host = req.headers.get("host");
      let originHost: string | null = null;
      try {
        originHost = new URL(origin).host;
      } catch {
        originHost = null;
      }
      if (!originHost || !host || originHost !== host) {
        return jsonError(403, "Cross-origin request rejected.");
      }
    }
  }

  // 2c. Request-body size guard (host-independent: works on Vercel AND a
  //     self-hosted server where no platform limit exists). Content-Length is
  //     checked at the edge before any body is processed. Chunked/absent
  //     Content-Length cannot be verified here — the route handlers keep
  //     their own server-side size checks (upload 8 MB, restore 4 MB/chunk).
  if (pathname.startsWith("/api/")) {
    const declared = Number(req.headers.get("content-length") || 0);
    const limits: [RegExp, number][] = [
      [/^\/api\/admin\/upload/, 10 * 1024 * 1024], // images (route enforces 8 MB)
      [/^\/api\/admin\/restore\//, 6 * 1024 * 1024], // 4 MB chunks + overhead
    ];
    const max = limits.find(([re]) => re.test(pathname))?.[1] ?? 256 * 1024;
    if (declared > max) {
      return jsonError(413, "Request body too large.");
    }
  }

  // 2d. Public read API flood guard (catalog/products power the storefront —
  //     generous cap stops scraping/enumeration floods without affecting
  //     normal shoppers: a real visitor generates a handful of requests).
  if (
    pathname === "/api/catalog" ||
    pathname === "/api/products" ||
    pathname.startsWith("/api/products/") ||
    pathname === "/api/categories"
  ) {
    const ip = clientIp(req);
    const result = rateLimit(`public-read:${ip}`, 120, 60_000); // 120 req / min / IP across read APIs
    if (!result.allowed) {
      return jsonError(429, "Too many requests. Please try again later.", result.retryAfterMs / 1000);
    }
  }

  // 3. Apply security headers to every response. Middleware response headers
  //     take precedence over next.config.mjs headers, so the Referrer-Policy is
  //     decided HERE per path: guest-token pages (order-detail.html and the /o/
  //     signed short links) must never emit a Referer, other paths keep the
  //     site-wide default. Cache-Control: every API response is marked
  //     no-store (O-request-filtering: private API responses must never be
  //     cached and served to another visitor; static HTML cache rules are
  //     unchanged and remain in next.config.mjs).
  const res = NextResponse.next();
  const p = req.nextUrl.pathname;
  if (p.startsWith("/api/")) {
    res.headers.set("Cache-Control", "no-store");
  }
  const isTokenPage = p === "/order-detail.html" || p === "/o" || p.startsWith("/o/");
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    res.headers.set(key, key === "Referrer-Policy" ? (isTokenPage ? "no-referrer" : value) : value);
  }
  return res;
}

export const config = {
  /**
   * Run on all paths except static assets and the public API reads that
   * don't need protection. Keeping the matcher broad ensures the admin gate
   * and security headers apply everywhere.
   */
  matcher: [
    /*
     * Match all paths except:
     *   - _next/static, _next/image, favicon
     *   - public assets (uploads, topcar, advertisment, LOGO)
     */
    "/((?!_next/static|_next/image|favicon\\.svg|LOGO\\.png|uploads|topcar|advertisment|categories|assets).*)",
  ],
};
