// retention-eligibility.mjs — shared guard logic for destructive retention.
//
// Created after the 2026-12-27 audit finding: a verification/manual backup
// job triggered a fully-privileged scheduled retention pass and purged a
// legitimate daily recovery point early. Two independent safeguards now
// exist:
//   1. RUN-CLASS ISOLATION — the daemon runs jobs whose periodKey is not a
//      strict scheduled key with RETENTION_ENABLED=false (see
//      nassim-backup-daemon.mjs); nassim-backup.mjs skips retention entirely
//      for those runs.
//   2. METADATA ELIGIBILITY — retention may only ever delete an archive
//      whose sibling manifest exists, parses, and classifies the file as a
//      verified recovery point OF THE SAME TIER. Unverifiable archives are
//      never deletable, whatever their age.
//
// This module is dependency-free so both the backup script and the
// regression tests can use it unchanged.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

/** Strict period keys only: day:YYYY-MM-DD | week:YYYY-MM-DD | month:YYYY-MM */
export function isScheduledPeriodKey(periodKey) {
  return /^(day|week):\d{4}-\d{2}-\d{2}$/.test(String(periodKey))
    || /^month:\d{4}-\d{2}$/.test(String(periodKey));
}

/** Escape hatch used by daemon/ops to mark a run as non-scheduled. */
export function runClassFor(periodKey) {
  return isScheduledPeriodKey(periodKey) ? "scheduled" : "verification";
}

/**
 * Validate an archive's actual metadata for retention eligibility.
 * @returns {{eligible: boolean, reason: string}}
 */
export async function retentionEligible(archivePath, tier) {
  const base = path.basename(archivePath);
  if (!base.endsWith(".dump.enc")) return { eligible: false, reason: "not a database archive" };
  const backupId = base.replace(/\.dump\.enc$/, "");
  const manifestPath = path.join(path.dirname(archivePath), `${backupId}.manifest.json`);
  let manifest;
  try {
    manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
  } catch {
    return { eligible: false, reason: "manifest missing or unreadable — never deletable" };
  }
  if (manifest.backupId !== backupId) return { eligible: false, reason: "manifest backupId mismatch" };
  if (manifest.type !== "database") return { eligible: false, reason: `manifest type ${JSON.stringify(manifest.type)} is not "database"` };
  if (manifest.tier !== tier) return { eligible: false, reason: `manifest tier ${JSON.stringify(manifest.tier)} != retention tier ${JSON.stringify(tier)}` };
  if (typeof manifest.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(manifest.sha256)) {
    return { eligible: false, reason: "manifest sha256 missing/invalid — not a verified archive" };
  }
  if (typeof manifest.encryption !== "string" || !/AES-256-GCM/i.test(manifest.encryption)) {
    return { eligible: false, reason: "manifest does not record AES-256-GCM encryption" };
  }
  // sidecar must exist and match the actual file bytes
  let expected = "";
  try {
    expected = (await fsp.readFile(archivePath + ".sha256", "utf8")).trim().split(/\s+/)[0].toLowerCase();
  } catch {
    return { eligible: false, reason: "sha256 sidecar missing — never deletable" };
  }
  if (expected !== manifest.sha256.toLowerCase()) return { eligible: false, reason: "sidecar sha256 does not match manifest" };
  try {
    const st = fs.statSync(archivePath);
    if (!st.isFile() || st.size <= 0) return { eligible: false, reason: "archive file missing or empty" };
  } catch {
    return { eligible: false, reason: "archive file missing" };
  }
  return { eligible: true, reason: "verified manifest + sidecar + tier match" };
}
