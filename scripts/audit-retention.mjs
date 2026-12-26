#!/usr/bin/env node
/**
 * audit-retention.mjs — O8/DE-1 AuditLog retention tool (NON-DESTRUCTIVE).
 *
 * Policy basis: docs/AUDIT-LOG-RETENTION-POLICY.md (transcribed NBCC DE-1
 * baseline: ≥90 days live, ≥12 months total). NOTHING IS DELETED by this
 * tool — deletion requires the owner's written approval of the retention
 * policy AND a separately approved scheduled task.
 *
 * Modes:
 *   node audit-retention.mjs                → DRY RUN (default): reports the
 *     number and age of AuditLog rows in each retention bucket.
 *   node audit-retention.mjs --archive <file> → writes rows older than the
 *     ARCHIVE cutoff (365 days) to <file> as JSON (the archival step of the
 *     policy — still deletes nothing).
 *   AUDIT_RETENTION_ENABLED must be "true" for --archive to run; otherwise
 *     the tool refuses (disabled-by-default execution flag).
 *
 * Batching: rows are read in bounded pages of 500 (no unbounded queries).
 * Privacy: only counts/ids/timestamps are reported; archived JSON contains
 * the stored (already masked) `detail` text — never secrets (the AuditLog
 * never stores OTPs, tokens, codes or passwords by design).
 *
 * Exit codes: 0 = dry-run completed / archive written; 1 = failure or
 * policy not approved.
 */
import fs from "node:fs";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });
dotenv.config({ path: ".env" });

const LIVE_DAYS = 90;      // transcribed DE-1 baseline: ≥90 days live
const TOTAL_DAYS = 365;    // transcribed DE-1 baseline: 12 months total
const BATCH = 500;

const args = process.argv.slice(2);
const archiveIdx = args.indexOf("--archive");
const archiveFile = archiveIdx !== -1 ? args[archiveIdx + 1] : null;
const enabled = process.env.AUDIT_RETENTION_ENABLED === "true";

function cutoff(days) { return new Date(Date.now() - days * 24 * 3600 * 1000); }

function report(line) { console.log(`${new Date().toISOString()}  ${line}`); }

async function countOlderThan(date) {
  // bounded aggregate via the DB engine (single COUNT, no row streaming)
  const n = await p.auditLog.count({ where: { createdAt: { lt: date } } });
  return n;
}

/**
 * Export the ARCHIVE-ELIGIBLE bucket only: age > 90 days AND age ≤ 365 days.
 * (LIVE = age ≤ 90 d incl. exactly 90 d; PURGE-ELIGIBLE = age > 365 d —
 * never exported here, and deletion is not implemented at all.)
 */
async function exportArchiveEligible(cutoff90, cutoff365, outFile) {
  // archive export in bounded batches; nothing is deleted
  let cursor = 0, written = 0, batch = 0;
  const stream = fs.createWriteStream(outFile, { flags: "w" });
  stream.write("[\n");
  for (;;) {
    const rows = await p.auditLog.findMany({
      where: { createdAt: { gte: cutoff365, lt: cutoff90 } },
      orderBy: { id: "asc" },
      take: BATCH,
      skip: cursor,
      select: { id: true, action: true, entity: true, entityId: true, detail: true, createdAt: true },
    });
    if (rows.length === 0) break;
    for (const r of rows) {
      stream.write((written > 0 ? ",\n" : "") + JSON.stringify(r));
      written++;
    }
    cursor += rows.length;
    batch++;
    if (batch > 400) { stream.end(); throw new Error(`archive exceeded ${400 * BATCH} rows — aborting (policy cap)`); }
  }
  stream.end("]\n");
  return written;
}

const p = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

try {
  report(`mode: DRY RUN (deletion is NOT implemented in this tool)`);

  const total = await p.auditLog.count();
  const older90 = await countOlderThan(cutoff(LIVE_DAYS));
  const older365 = await countOlderThan(cutoff(TOTAL_DAYS));
  // EXACT BOUNDARY SEMANTICS (age = now − createdAt):
  //   LIVE            : age ≤ 90 days
  //   ARCHIVE-ELIGIBLE: 90 days < age ≤ 365 days
  //   PURGE-ELIGIBLE  : age > 365 days   (deletion NOT implemented)
  // A record exactly 90 days old is LIVE; exactly 365 days old is
  // ARCHIVE-ELIGIBLE (it sits in the purge bucket only after 365d+ε).
  const liveRows = total - older90;
  report(`bucket 0–${LIVE_DAYS}d   (live):                    ${liveRows} rows`);
  report(`bucket ${LIVE_DAYS}–${TOTAL_DAYS}d (archive-eligible per policy): ${older90 - older365} rows`);
  report(`bucket >${TOTAL_DAYS}d  (purge-eligible per policy):    ${older365} rows`);
  report(`retention policy status: PROPOSED — NOT approved; automatic deletion NOT enabled`);

  if (archiveFile) {
    if (!enabled) {
      report(`REFUSED: --archive requires AUDIT_RETENTION_ENABLED=true (owner-approved policy flag). Nothing written.`);
      process.exit(1);
    }
    const written = await exportArchiveEligible(cutoff(LIVE_DAYS), cutoff(TOTAL_DAYS), archiveFile);
    report(`archive export: ${written} ARCHIVE-ELIGIBLE rows (90–365 d bucket) → ${archiveFile} (nothing deleted)`);
  }

  report(`DRY RUN COMPLETE — no rows modified or deleted.`);
  process.exit(0);
} catch (e) {
  report(`RETENTION TOOL FAILED: ${String(e.message || e).split("\n")[0]}`);
  process.exit(1);
}
