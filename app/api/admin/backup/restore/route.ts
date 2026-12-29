import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export const dynamic = "force-dynamic";

const pexec = promisify(execFile);

/**
 * ADMIN-ONLY backup recovery-point browser and ACTIVE-DATABASE restoration.
 *
 * GET  → list verified recovery points (daily/weekly/monthly + images) with
 *        server-side integrity status. Never exposes paths to the client.
 * POST { action: "preflight", backupId, scope }      → impact summary +
 *        one-time execution token (10 min TTL, stored server-side).
 * POST { action: "execute", backupId, scope, token,
 *        confirm: "RESTORE NOW" }                    → runs the guarded
 *        nassim-admin-restore.mjs script. Requires ADMIN session, valid
 *        token, exact confirmation phrase, and no concurrent restoration.
 *
 * Automatic restoration is impossible: no scheduled task or the dispatcher
 * calls nassim-admin-restore.mjs, and the script itself refuses to run
 * without the single-use API-minted token.
 */

const BACKUP_DIR = "C:\\AL-NASSIM-Backups";
const TOOLS = "V:\\14 SEPT WITH ONLY ORDER\\5-8-26\\backup 4-8-26\\nassim-main\\scripts\\backup";
const TOKEN_KEY = "adminRestoreToken";
const CONFIRM_PHRASE = "RESTORE NOW";

interface RecoveryPoint {
  backupId: string;
  tier: "daily" | "weekly" | "monthly";
  type: "database" | "images";
  createdAt: string | null;
  sizeBytes: number;
  sha256Ok: boolean;
  manifestOk: boolean;
  manifest: { sourceDbHost?: string; encryption?: string; integrityCheck?: string } | null;
}

async function sha256File(file: string): Promise<string> {
  const h = crypto.createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    fs.createReadStream(file).on("data", (d) => h.update(d)).on("end", () => resolve()).on("error", reject);
  });
  return h.digest("hex");
}

async function listRecoveryPoints(): Promise<RecoveryPoint[]> {
  const out: RecoveryPoint[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) return;
    for (const f of await fsp.readdir(dir).catch(() => [])) {
      const full = path.join(dir, f);
      const st = await fsp.stat(full).catch(() => null);
      if (!st) continue;
      if (st.isDirectory()) {
        if (f === "logs") continue;
        await walk(full, depth + 1);
        continue;
      }
      const isDb = /^nassim-(?:weekly-|monthly-)?\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.dump\.enc$/.test(f);
      const isImg = /^nassim-images-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.img\.enc$/.test(f);
      if (!isDb && !isImg) continue;
      const tier: RecoveryPoint["tier"] = f.includes("weekly-") ? "weekly" : f.includes("monthly-") ? "monthly" : "daily";
      let sha256Ok = false, manifestOk = false, manifest: RecoveryPoint["manifest"] = null;
      let createdAt = st.mtime.toISOString();
      try {
        const sidecar = (await fsp.readFile(full + ".sha256", "utf8")).trim().split(/\s+/)[0].toLowerCase();
        sha256Ok = sidecar === (await sha256File(full));
      } catch { /* missing sidecar */ }
      try {
        const m = JSON.parse(await fsp.readFile(full.replace(/\.dump\.enc$/, ".manifest.json").replace(/\.img\.enc$/, ".img.manifest.json"), "utf8"));
        manifestOk = !m.sha256 || m.sha256.toLowerCase() === (await fsp.readFile(full + ".sha256", "utf8")).trim().split(/\s+/)[0].toLowerCase();
        manifest = { sourceDbHost: m.sourceDbHost, encryption: m.encryption, integrityCheck: m.integrityCheck };
        // authoritative creation time: the manifest records when the backup
        // actually ran; mtime is only a fallback for legacy manifests
        if (typeof m.completedAt === "string") createdAt = m.completedAt;
        else if (typeof m.startedAt === "string") createdAt = m.startedAt;
      } catch { /* missing manifest */ }
      out.push({
        backupId: f.replace(/\.enc$/, ""),
        tier, type: isDb ? "database" : "images",
        createdAt,
        sizeBytes: st.size,
        sha256Ok, manifestOk, manifest,
      });
    }
  };
  await walk(BACKUP_DIR, 0);
  out.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
  return out;
}

function fail(status: number, error: string) {
  return NextResponse.json({ success: false, data: null, error }, { status });
}

// AUDIT FIX (2026-12-27): archives live in database/<tier>/<date>/ and
// images/<date>/ since the tiered layout — resolve by basename via a bounded
// recursive walk instead of the flat root (which made preflight/execute 404
// for every archive created since the layout change). Matching by basename
// against the fixed BACKUP_DIR tree also removes the path-traversal risk of
// trusting the raw backupId as a path segment.
async function resolveArchive(backupId: string): Promise<string | null> {
  const target = backupId.endsWith(".enc") ? backupId : backupId + ".enc";
  if (/[\\/]/.test(target)) return null; // never allow separators
  let hit: string | null = null;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (hit || depth > 4) return;
    for (const f of await fsp.readdir(dir).catch(() => [])) {
      if (f === "logs") continue;
      const full = path.join(dir, f);
      const st = await fsp.stat(full).catch(() => null);
      if (!st) continue;
      if (st.isDirectory()) await walk(full, depth + 1);
      else if (f === target) hit = full;
    }
  };
  await walk(BACKUP_DIR, 0);
  return hit;
}

async function audit(adminId: number | null, action: string, detail: string) {
  try {
    await prisma.auditLog.create({ data: { actorId: adminId, action, entity: "backup-restore", entityId: "", detail } });
  } catch { /* audit must not mask the response */ }
}

export async function GET() {
  const admin = await requireAdmin();
  if (!admin) return fail(401, "Admin authentication required.");
  try {
    const points = await listRecoveryPoints();
    return NextResponse.json({ success: true, data: { points }, error: null });
  } catch (e) {
    return fail(500, `Could not read recovery points: ${(e as Error).message}`);
  }
}

export async function POST(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) return fail(401, "Admin authentication required.");
  let body: { action?: string; backupId?: string; scope?: string; token?: string; confirm?: string };
  try { body = await req.json(); } catch { return fail(400, "Invalid JSON body."); }

  const scope = body.scope ?? "";
  if (!["database", "images", "full"].includes(scope)) return fail(400, "scope must be database, images or full.");
  const backupId = String(body.backupId ?? "");
  if (!/^nassim[a-z-]*-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.(dump|img)\.enc$/.test(backupId + ".enc") && !backupId.endsWith(".enc")) {
    // backupId arrives without the .enc suffix (e.g. nassim-2026-…dump)
    if (!/^nassim[a-z-]*-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.(dump|img)$/.test(backupId)) {
      return fail(400, "Invalid backup identifier.");
    }
  }
  const archive = await resolveArchive(backupId);
  if (!archive) return fail(404, "Selected backup archive does not exist.");
  // scope/archive type consistency
  const isImg = backupId.includes("images-");
  if ((scope === "images") !== isImg) return fail(400, isImg ? "Image archives support the images scope only." : "Database archives support database or full scope.");

  if (body.action === "preflight") {
    // server-side integrity gate: unverified archives are refused outright
    const points = await listRecoveryPoints();
    const point = points.find((p) => p.backupId === backupId);
    if (!point) return fail(404, "Recovery point not found.");
    if (!point.sha256Ok || !point.manifestOk) {
      await audit(admin.id, "BACKUP_RESTORE_PREFLIGHT_BLOCKED", `backup=${backupId} scope=${scope} reason=integrity`);
      return fail(422, "Refusing: this archive failed SHA-256 or manifest verification and cannot be selected for restoration.");
    }
    const ageHours = point.createdAt ? Math.round((Date.now() - Date.parse(point.createdAt)) / 3600000) : null;
    const token = crypto.randomBytes(24).toString("hex");
    await prisma.setting.upsert({
      where: { key: TOKEN_KEY },
      create: { key: TOKEN_KEY, value: JSON.stringify({ token, backupId, scope, adminId: admin.id, expiresAt: Date.now() + 10 * 60_000 }) },
      update: { value: JSON.stringify({ token, backupId, scope, adminId: admin.id, expiresAt: Date.now() + 10 * 60_000 }) },
    });
    await audit(admin.id, "BACKUP_RESTORE_PREFLIGHT", `backup=${backupId} scope=${scope} ageHours=${ageHours}`);
    return NextResponse.json({ success: true, data: {
      token,
      impact: {
        activeDatabase: "localhost:5432/nassim (the live application database)",
        restoreTarget: scope === "images" ? "live uploads directory" : `active database + ${scope === "full" ? "live uploads" : "no files"}`,
        backupCreatedAt: point.createdAt,
        recoveryPointAgeHours: ageHours,
        replacedData: scope === "database" ? "ALL current database records are replaced with the backup contents" : scope === "full" ? "ALL current database records AND image files are replaced" : "image files present in the archive are overwritten",
        dataLossWindow: ageHours === null ? "unknown" : `changes made in the last ~${ageHours} h would be lost`,
        downtime: "the application should be treated as offline until the restoration finishes (typically < 1 minute for the database)",
        preRestoreSafetyBackup: "an automatic safety backup of the current state is taken before restoring",
      },
    }, error: null });
  }

  if (body.action === "execute") {
    if (body.confirm !== CONFIRM_PHRASE) return fail(400, "Confirmation phrase missing — restoration requires typing RESTORE NOW.");
    const rec = await prisma.setting.findUnique({ where: { key: TOKEN_KEY } });
    if (!rec) return fail(400, "No preflight on record — run the preflight step first.");
    let parsed: { token: string; backupId: string; scope: string; adminId: number; expiresAt: number };
    try { parsed = JSON.parse(rec.value); } catch { return fail(400, "Stored preflight is unreadable."); }
    if (parsed.token !== body.token) return fail(403, "Execution token does not match the preflight.");
    if (Date.now() > parsed.expiresAt) return fail(410, "Preflight token expired — start the workflow again.");
    if (parsed.backupId !== backupId || parsed.scope !== scope) return fail(409, "Backup/scope differ from the approved preflight.");
    if (parsed.adminId !== admin.id) return fail(403, "Only the administrator who approved the preflight may execute it.");
    await prisma.setting.delete({ where: { key: TOKEN_KEY } }); // single-use

    const opId = `restore-${Date.now()}`;
    const reportFile = path.join(BACKUP_DIR, "logs", `admin-restore-report-${opId}.json`);
    await audit(admin.id, "BACKUP_RESTORE_START", `opId=${opId} backup=${backupId} scope=${scope} admin=${admin.email}`);
    try {
      await pexec("node", [path.join(TOOLS, "nassim-admin-restore.mjs"), "--archive", archive, "--scope", scope, "--report", reportFile], {
        env: { ...process.env, ADMIN_RESTORE_APPROVED: opId },
        timeout: 30 * 60_000,
      });
    } catch (e) {
      const out = ((e as { stdout?: string }).stdout || "") + ((e as { stderr?: string }).stderr || "");
      let report: { ok?: boolean; error?: string } = {};
      try { report = JSON.parse(await fsp.readFile(reportFile, "utf8")); } catch { /* ignore */ }
      await audit(admin.id, "BACKUP_RESTORE_FAILED", `opId=${opId} error=${report.error || out.slice(-160)}`);
      return fail(500, `Restoration failed: ${report.error || "see admin-restore.log"}`);
    }
    const report = JSON.parse(await fsp.readFile(reportFile, "utf8"));
    await audit(admin.id, "BACKUP_RESTORE_DONE", `opId=${opId} scope=${scope} products=${report.steps?.find((s: { step: string }) => s.step === "database-restore")?.products ?? "-"}`);
    return NextResponse.json({ success: true, data: { opId, report }, error: null });
  }

  return fail(400, "Unknown action — use preflight or execute.");
}
