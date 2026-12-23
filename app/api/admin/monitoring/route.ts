import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { getMonitoringSnapshot } from "@/lib/monitoring";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/monitoring — ADMIN-only monitoring snapshot.
 *
 * Returns application/database/WhatsApp/backup/security status with NO
 * secrets: no JIDs (masked), no credentials, no OTPs, no customer data.
 * The database probe is a read-only SELECT 1. Staff are denied
 * (requireAdmin) — monitoring data is administrator-only.
 */
export async function GET() {
  const admin = await requireAdmin();
  if (!admin) {
    return NextResponse.json({ success: false, data: null, error: "Forbidden" }, { status: 403 });
  }
  const snapshot = await getMonitoringSnapshot();
  return NextResponse.json({ success: true, data: snapshot, error: null });
}
