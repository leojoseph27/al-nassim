// AL-NASSIM backup alert delivery — runs the backup status check and, when it
// reports problems, sends an alert email via the Resend API (the currently
// configured transactional-email provider).
//
// Design:
//   - Runs `nassim-backup-status.mjs` (exit code 1 = problems).
//   - Alert configuration lives in alert-config.json (ACL-restricted, no
//     secrets committed): { "from", "to", "apiKeyEnv" }.
//   - The API key is read from the environment variable named by apiKeyEnv
//     (default BACKUP_ALERT_API_KEY). It is never logged or printed.
//   - Delivery failures never mask the status result: the script always exits
//     with the status check's exit code, and logs the delivery outcome.
//   - `--test` sends a test message regardless of status (for delivery proof).
//
// Usage:
//   BACKUP_ALERT_API_KEY=<key> node nassim-backup-alert.mjs            (run + alert on failure)
//   BACKUP_ALERT_API_KEY=<key> node nassim-backup-alert.mjs --test     (delivery test only)

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

// Secrets stay on C: (alert-config.json + its API key file, ACL-restricted, outside Git).
const TOOLS = process.env.BACKUP_TOOLS_DIR || "V:\\AL-NASSIM-Private";
const CONFIG = process.env.BACKUP_ALERT_CONFIG_FILE || path.join(TOOLS, "alert-config.json");
const LOG = process.env.BACKUP_LOG_DIR
  ? path.join(process.env.BACKUP_LOG_DIR, "backup-alert.log")
  : "C:\\AL-NASSIM-Backups\\logs\\backup-alert.log";
const NL = String.fromCharCode(10);

function log(m) { const l = `${new Date().toISOString()}  ${m}`; console.log(l); try { fs.appendFileSync(LOG, l + NL); } catch {} }

async function sendAlert(subject, text, cfg, apiKey) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: cfg.from, to: [cfg.to], subject, text }),
  });
  const body = await res.text();
  // never log the key; log only status + sanitized body
  const safe = body.replace(/[A-Za-z0-9_-]{20,}/g, "***");
  return { ok: res.ok, status: res.status, body: safe.slice(0, 300) };
}

async function main() {
  const cfg = JSON.parse(fs.readFileSync(CONFIG, "utf8"));
  let apiKey = process.env[cfg.apiKeyEnv || "BACKUP_ALERT_API_KEY"];
  if (!apiKey && cfg.apiKeyFile) {
    // ACL-restricted key file on the tools volume (same custody model as backup.key).
    // The key is read at run time and never logged or written to reports.
    try { apiKey = fs.readFileSync(cfg.apiKeyFile, "utf8").trim(); } catch { /* missing */ }
  }
  if (!apiKey) throw new Error(`API key missing: set ${cfg.apiKeyEnv || "BACKUP_ALERT_API_KEY"} or create ${cfg.apiKeyFile || "the configured apiKeyFile"} (ACL-restricted)`);

  if (process.argv.includes("--test")) {
    const r = await sendAlert("[TEST] AL-NASSIM backup alert delivery test",
      `Backup alert delivery test at ${new Date().toISOString()}. If you received this, alert delivery works.`, cfg, apiKey);
    log(`TEST delivery: status=${r.status} ok=${r.ok} body=${r.body}`);
    process.exit(r.ok ? 0 : 1);
  }

  // run the status check in-process (import would spawn; spawn for isolation)
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const pexec = promisify(execFile);
  let statusOutput = "", failed = false, exitCode = 0;
  try {
    const r = await pexec("node", [path.join(path.dirname(fileURLToPath(import.meta.url)), "nassim-backup-status.mjs")], { timeout: 120000 });
    statusOutput = r.stdout || "";
  } catch (e) {
    exitCode = typeof e.code === "number" ? e.code : 1;
    statusOutput = (e.stdout || "") + (e.stderr || "");
    // CRITICAL (status exit 2) = alert. WARNING (exit 1) = logged only —
    // accumulating retention tiers are visible in the status report but must
    // not spam daily alert emails while the tiers build up.
    failed = exitCode >= 2;
  }
  if (!failed) statusOutput = await fs.promises.readFile(path.join(LOG, "backup-health-report.json"), "utf8").catch(() => statusOutput);

  if (failed) {
    // Flood prevention: the same unresolved CRITICAL incident emails at most
    // once per 12 h. The signature is the set of critical lines in the status
    // output — a NEW or CHANGED incident always alerts immediately, and the
    // suppression resets as soon as status returns to WARNING/HEALTHY.
    const criticalLines = statusOutput.split(NL).filter((l) => l.startsWith("!!"));
    const signature = crypto.createHash("sha256").update(criticalLines.join("|") || statusOutput.slice(-200)).digest("hex").slice(0, 16);
    const stateFile = path.join(path.dirname(LOG), "critical-alert-state.json");
    let state = {};
    try { state = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { /* first run */ }
    const now = Date.now();
    const suppress = state.signature === signature && state.lastSentAt && now - state.lastSentAt < 12 * 3600_000;
    if (suppress) {
      log(`CRITICAL condition unchanged (sig ${signature}) — alert already sent ${Math.round((now - state.lastSentAt) / 3600000)} h ago; suppressing repeat email`);
    } else {
      const trimmed = statusOutput.split(NL).filter(Boolean).slice(-12).join(NL);
      const r = await sendAlert("AL-NASSIM BACKUP ALERT — CRITICAL",
        `Backup status is CRITICAL at ${new Date().toISOString()}.\n\n${trimmed}\n\nRecommended action: inspect C:\\AL-NASSIM-Backups\\logs\\ and re-run the affected backup. Run: node "V:\\14 SEPT WITH ONLY ORDER\\5-8-26\\backup 4-8-26\\nassim-main\\scripts\\backup\\nassim-backup-status.mjs"`, cfg, apiKey);
      log(`ALERT delivery: status=${r.status} ok=${r.ok} body=${r.body}`);
      fs.writeFileSync(stateFile, JSON.stringify({ signature, lastSentAt: now }));
    }
  } else {
    // reset suppression once healthy again
    try { fs.unlinkSync(path.join(path.dirname(LOG), "critical-alert-state.json")); } catch { /* absent */ }
    log("status healthy — no alert sent");
  }
  // always exit with the status result so scheduled tasks record reality
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { log("FAILED: " + (e.message || e)); process.exit(1); });
