#!/usr/bin/env node
/**
 * log-prune.mjs — configurable local log pruning (RB-3). DELETION DISABLED
 * BY DEFAULT.
 *
 * Safety design:
 *   - DRY RUN by default: reports what WOULD be pruned, per file, with counts
 *     only. No file is modified without --execute.
 *   - --execute requires BOTH the flag AND the environment variable
 *     LOG_PRUNE_ENABLED=true — deletion stays impossible until the retention
 *     policy (RB-1) is approved and the owner sets the flag.
 *   - Never truncates an ACTIVE log file: pruning a rotated/oversized file is
 *     implemented as rewrite-in-place of retained content; if the file is
 *     locked (Windows sharing violation), the file is skipped and reported,
 *     never forced.
 *   - Writes counts-only records to logs/prune.log (never log contents).
 *   - Retention periods are configurable via LOG_RETENTION_<NAME> env vars.
 *
 * Files covered (relative to the project root):
 *   logs/app-errors.log  (default 90 days)
 *   logs/alerts.log      (default 180 days)
 *   logs/prune.log       (never pruned)
 *
 * Usage:
 *   node scripts/log-prune.mjs                 dry run (default)
 *   node scripts/log-prune.mjs --execute       real pruning (needs LOG_PRUNE_ENABLED=true)
 *   LOG_RETENTION_APP_ERRORS=60 node ...       override a period in days
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const FILES = [
  { key: "APP_ERRORS", file: "logs/app-errors.log", defaultDays: 90 },
  { key: "ALERTS", file: "logs/alerts.log", defaultDays: 180 },
];

const execute = process.argv.includes("--execute");
const enabled = process.env.LOG_PRUNE_ENABLED === "true";
const dryRun = !(execute && enabled);

async function pruneOne(entry, cutoff) {
  const full = path.resolve(entry.file);
  if (!fs.existsSync(full)) return { file: entry.file, action: "absent", linesRemoved: 0 };
  const text = await fsp.readFile(full, "utf8").catch((e) => {
    if (e.code === "EBUSY" || e.code === "EPERM") return null; // locked → skip
    throw e;
  });
  if (text === null) return { file: entry.file, action: "skipped-locked", linesRemoved: 0 };
  const lines = text.split("\n");
  // timestamps are ISO at line start; lines without a parseable date are kept
  const kept = [];
  let removed = 0;
  for (const line of lines) {
    const m = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)/);
    const t = m ? Date.parse(m[1]) : NaN;
    if (!Number.isNaN(t) && t < cutoff) { removed++; continue; }
    kept.push(line);
  }
  if (removed > 0 && !dryRun) {
    const tmp = full + ".prune.tmp";
    await fsp.writeFile(tmp, kept.join("\n"), { flag: "wx" }).catch(async (e) => {
      if (e.code === "EEXIST") throw new Error("stale temp file; refusing to overwrite");
      throw e;
    });
    await fsp.rename(tmp, full).catch(async (e) => {
      // rename over a locked file can fail on Windows — fall back to skip
      await fsp.unlink(tmp).catch(() => {});
      return { locked: true };
    }).then((r) => { if (r && r.locked) throw Object.assign(new Error("locked"), { code: "LOCKED" }); });
  }
  return { file: entry.file, action: dryRun ? "dry-run" : "pruned", linesRemoved: removed };
}

async function main() {
  const results = [];
  const logLines = [];
  for (const entry of FILES) {
    const days = Number(process.env[`LOG_RETENTION_${entry.key}`] || entry.defaultDays);
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    try {
      const r = await pruneOne(entry, cutoff);
      r.retentionDays = days;
      results.push(r);
      logLines.push(`${new Date().toISOString()}  ${dryRun ? "DRY-RUN" : "EXECUTE"}  ${r.file}  ${r.action}  removed=${r.linesRemoved}  retention=${days}d`);
    } catch (e) {
      const action = e.code === "LOCKED" ? "skipped-locked" : "error";
      results.push({ file: entry.file, action, linesRemoved: 0, error: e.code === "LOCKED" ? undefined : e.message });
      logLines.push(`${new Date().toISOString()}  ${dryRun ? "DRY-RUN" : "EXECUTE"}  ${entry.file}  ${action}`);
    }
  }
  fs.mkdirSync("logs", { recursive: true });
  fs.appendFileSync(path.join("logs", "prune.log"), logLines.join("\n") + "\n");
  console.log(`MODE: ${dryRun ? "DRY RUN (nothing deleted)" : "EXECUTE"}`);
  for (const r of results) console.log(`${r.file}: ${r.action}  removed=${r.linesRemoved}${r.retentionDays ? `  (retention ${r.retentionDays}d)` : ""}${r.error ? `  error=${r.error}` : ""}`);
  if (execute && !enabled) console.log("\nNOTE: --execute ignored because LOG_PRUNE_ENABLED is not true — this run was a DRY RUN.");
}

main().catch((e) => { console.error("FAILED:", e.message || e); process.exit(1); });
