// AL-NASSIM recovery-secret discovery (PB-2) — locates the 13 register items
// in their approved source locations and reports PRESENCE ONLY.
//
// Safety design:
//   - Reads ONLY explicitly approved source files (the project .env, the
//     backup.key file, the Recovery-Tools and dns-snapshot folders).
//   - Values are returned in memory to the caller (for the optional pack
//     builder integration) but are NEVER printed, logged, or written to any
//     output file — the CLI report shows names, presence, lengths and paths
//     only.
//   - No network access. No filesystem-wide scanning. No source files are
//     modified.
//
// Usage:
//   node nassim-recovery-discovery.mjs            redacted discovery report
//   node nassim-recovery-discovery.mjs --json <f> write the REDACTED report as JSON
//   (import { discoverRecoverySecrets } from this module for in-memory values)

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NL = String.fromCharCode(10);
const DEFAULT_ENV = "V:\\14 SEPT WITH ONLY ORDER\\5-8-26\\backup 4-8-26\\nassim-main\\.env";
const KEY_FILE = "V:\\AL-NASSIM-Private\\backup.key";
const UPLOADS_DIR = "V:\\14 SEPT WITH ONLY ORDER\\5-8-26\\backup 4-8-26\\nassim-main\\public\\uploads";
const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url)); // project scripts/backup on V: (runtime tooling)
const BUNDLE_DIR = "C:\\AL-NASSIM-Physical-Backup-Staging\\Recovery-Tools";
const DNS_SNAPSHOT = path.join(BUNDLE_DIR, "dns-snapshot", "alnassim.com-public-dns-snapshot-2026-12-26.txt");

export async function discoverRecoverySecrets(opts = {}) {
  const envPath = opts.envFile || DEFAULT_ENV;
  const findings = [];

  function add(id, name, purpose, status, source, retrieval, priority) {
    findings.push({ id, name, purpose, status, source, retrieval, priority });
  }

  // --- .env-backed entries (R-02…R-08): read in memory, validate presence ---
  let env = {};
  let envOk = false;
  try {
    const raw = await fsp.readFile(envPath, "utf8");
    for (const line of raw.split(NL)) {
      const m = line.match(/^([A-Z_0-9]+)=(.*)$/);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
    envOk = true;
  } catch {
    add("ENV", ".env file", "source of multiple secrets", "MISSING", envPath, "mount/restore the project volume", "BLOCKER");
  }

  function envGroup(id, name, vars, purpose, priority, manualNotes) {
    const present = vars.filter((v) => typeof env[v] === "string" && env[v].length > 0);
    const missing = vars.filter((v) => !(typeof env[v] === "string" && env[v].length > 0));
    const status = envOk && missing.length === 0 ? "AVAILABLE (auto)" : envOk && present.length ? "PARTIAL (auto + manual)" : "MISSING";
    add(id, name, purpose, status, `${envPath} → ${vars.join(", ")}` + (manualNotes ? ` + ${manualNotes}` : ""), "pack builder auto-fill" + (manualNotes ? ` + owner prompt: ${manualNotes}` : ""), priority);
    return { present, missing, values: present.reduce((acc, v) => ((acc[v] = env[v]), acc), {}) };
  }

  const g02 = envGroup("R-02", "Database credentials (primary PostgreSQL)", ["DATABASE_URL", "DIRECT_URL", "DATABASE_URL_UNPOOLED", "NEON_BRANCH"], "live DB access; backup source", "critical");
  const g03 = envGroup("R-03", "JWT signing secret + session name", ["JWT_SECRET", "SESSION_COOKIE_NAME"], "application sessions", "critical");
  const g04 = envGroup("R-04", "Application configuration", ["APP_BASE_URL", "APP_URL", "TRUSTED_PUBLIC_HOSTS"], "application recovery", "high");
  const g05 = envGroup("R-05", "Seed/admin credentials", ["ADMIN_SEED_EMAIL", "ADMIN_SEED_PASSWORD", "SUPERADMIN_SEED_EMAIL", "SUPERADMIN_SEED_PASSWORD", "STAFF_SEED_EMAIL", "STAFF_SEED_PASSWORD", "STORE_ORDERS_STAFF_EMAIL", "STORE_ORDERS_STAFF_PASSWORD"], "platform admin login after restore", "high");
  const g06 = envGroup("R-06", "Resend email credentials", ["RESEND_API_KEY", "EMAIL_FROM"], "transactional email", "medium", "resend.com dashboard login (manual)");
  const g07 = envGroup("R-07", "WhatsApp service credentials", ["WHATSAPP_API_KEY", "WHATSAPP_SERVICE_URL", "WHATSAPP_TEST_RECIPIENT"], "order notifications/OTP", "medium", "Meta Business login (manual)");
  const g08 = envGroup("R-08", "VAPID push keys", ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"], "web push (regenerable)", "low");

  // --- R-01 backup.key ---
  let keyStatus = "MISSING";
  let keyValue = null;
  try {
    const st = await fsp.stat(KEY_FILE);
    const buf = await fsp.readFile(KEY_FILE);
    keyValue = buf;
    keyStatus = st.size === 32 && buf.length === 32 ? "AVAILABLE (auto)" : `PRESENT BUT UNEXPECTED SIZE (${st.size} B) — investigate`;
  } catch { keyStatus = "MISSING"; }
  add("R-01", "Backup encryption key (backup.key)", "decrypts all DB/image archives", keyStatus, KEY_FILE, "pack builder auto-fill (in-memory read)");

  // --- R-09 WhatsApp session recovery (procedure, no secret value) ---
  const waSession = fs.existsSync(path.join("V:\\14 SEPT WITH ONLY ORDER\\5-8-26\\backup 4-8-26\\nassim-main", "whatsapp-service", "auth"));
  add("R-09", "WhatsApp session recovery", "QR re-link procedure (no archived secret by design)", waSession ? "AVAILABLE (procedure; live session present)" : "procedure only", "DR runbook §9 / QR re-link", "procedure — no value to enter");

  // --- R-10 Cloudflare + DNS ---
  const dnsSnap = fs.existsSync(DNS_SNAPSHOT);
  add("R-10", "Cloudflare account + DNS zone export", "domain/DNS recovery", dnsSnap ? "PARTIAL (public snapshot captured; authenticated dashboard export = MANUAL)" : "MISSING", `Cloudflare dashboard (owner) + ${DNS_SNAPSHOT}`, "owner prompt: Cloudflare login + paste/attach dashboard export", "critical");

  // --- R-11 registrar ---
  add("R-11", "Registrar (Porkbun LLC) account", "domain control (expires 2028-05-20)", "MANUAL (login known only to owner)", "porkbun.com", "owner prompt: Porkbun login", "critical");

  // --- R-12 BitLocker ---
  add("R-12", "BitLocker recovery keys (Drives A/B)", "offline drive decryption", "NOT APPLICABLE YET (hardware pending)", "n/a", "fill at PB-1 drive deployment", "future");

  // --- R-13 tooling ---
  const toolCount = fs.existsSync(TOOLS_DIR) ? fs.readdirSync(TOOLS_DIR).filter((f) => f.endsWith(".mjs")).length : 0;
  const bundleCount = fs.existsSync(BUNDLE_DIR) ? fs.readdirSync(path.join(BUNDLE_DIR, "scripts")).length : 0;
  add("R-13", "Recovery tooling copy", "decrypt/restore utilities + docs", bundleCount > 0 ? `AVAILABLE (auto: bundle exists, ${bundleCount} scripts; PC copy has ${toolCount} scripts)` : "MISSING", `${TOOLS_DIR} + ${BUNDLE_DIR}`, "pack builder auto-fill (bundle reference)");

  const values = {
    R_01_key: keyValue,
    R_02_db: g02.values,
    R_03_jwt: g03.values,
    R_04_app: g04.values,
    R_05_seed: g05.values,
    R_06_resend: g06.values,
    R_07_whatsapp: g07.values,
    R_08_vapid: g08.values,
  };

  const summary = {
    total: findings.length,
    availableAuto: findings.filter((f) => f.status.includes("(auto)") && !f.status.includes("PARTIAL")).length,
    partial: findings.filter((f) => f.status.startsWith("PARTIAL")).length,
    manual: findings.filter((f) => f.status === "MANUAL (login known only to owner)").length,
    missing: findings.filter((f) => f.status.startsWith("MISSING")).length,
    notApplicable: findings.filter((f) => f.status.startsWith("NOT APPLICABLE")).length,
  };
  return { findings, summary, values, envOk };
}

// ---------- CLI (redacted report only) ----------
async function main() {
  const opts = { envFile: process.env.RECOVERY_ENV_FILE || undefined };
  const { findings, summary } = await discoverRecoverySecrets(opts);
  console.log("=== AL-NASSIM recovery-secret discovery report (values REDACTED) ===");
  console.log(`Entries: ${summary.total} | auto-available: ${summary.availableAuto} | partial(auto+manual): ${summary.partial} | manual-only: ${summary.manual} | missing: ${summary.missing} | n/a: ${summary.notApplicable}`);
  for (const f of findings) {
    console.log(`${f.id}  [${f.status}]  ${f.name}`);
    console.log(`     source: ${f.source}`);
    console.log(`     retrieval: ${f.retrieval}  (priority: ${f.priority})`);
  }
  const jsonIdx = process.argv.indexOf("--json");
  if (jsonIdx > -1) {
    const redacted = findings.map((f) => ({ ...f }));
    await fsp.writeFile(process.argv[jsonIdx + 1], JSON.stringify({ generatedAt: new Date().toISOString(), summary, findings: redacted }, null, 2) + NL);
    console.log(`Redacted JSON report written: ${process.argv[jsonIdx + 1]}`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(decodeURIComponent(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1")));
if (isMain) main().catch((e) => { console.error("FAILED:", e.message || e); process.exit(1); });
