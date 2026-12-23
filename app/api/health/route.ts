import { NextResponse } from "next/server";

/**
 * GET /api/health — minimal public liveness probe.
 *
 * Deliberately returns ONLY { ok: true }: no database probe, no service
 * status, no version info — a public endpoint must expose nothing. Dependency
 * health (database, WhatsApp, backups) is available to administrators via
 * /api/admin/monitoring. Designed as the target for an external uptime
 * checker when the site is deployed.
 */
export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({ ok: true });
}
