/**
 * lib/monitoring.ts — O3 monitoring & alerting core.
 *
 * Design constraints (O3 task):
 *   - Uses ONLY existing infrastructure: the AuditLog table as the alert
 *     store (no migration), the existing Baileys WhatsApp service for admin
 *     notifications, and local log files. No external services.
 *   - NEVER logs or sends: passwords, OTPs, reset tokens, backup codes,
 *     JWTs, API keys, credentials, or complete phone numbers. Callers pass
 *     fixed, non-sensitive detail strings only — this module never formats
 *     request bodies.
 *   - Alerts are deduplicated per key with a cooldown so recurring failures
 *     cannot flood WhatsApp; every alert is still recorded in the AuditLog.
 *   - In-memory counters are per-instance (documented limitation) and are
 *     non-critical: monitoring failures must never affect request handling
 *     (all functions swallow their own errors).
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/lib/db";
import { serviceStatus } from "@/lib/whatsapp-automation";
import { getRecentRateLimitBlocks, getRateLimitBlockCount10min } from "@/lib/security";

// O7: wire the rate-limit block feed at module scope — this ensures the
// listener is registered in the SAME module instance that the route handlers
// use (via webpack/Next.js module graph), not a separate CJS require copy.

const ERROR_LOG_DIR = process.env.MONITORING_LOG_DIR || "logs";
const ERROR_LOG_FILE = path.join(ERROR_LOG_DIR, "app-errors.log");
const ALERT_COOLDOWN_MS = 30 * 60 * 1000; // per alert key
const MAX_ERROR_LOG_BYTES = 5 * 1024 * 1024; // local error-log rotation cap

export type Severity = "INFO" | "WARNING" | "CRITICAL";

export interface AlertInput {
  key: string; // stable dedup key, e.g. "wa-service-down"
  severity: Severity;
  service: string; // "app" | "database" | "whatsapp" | "backup" | "auth"
  event: string; // short event name
  detail: string; // non-sensitive context (fixed templates only)
  /** Bypass the WhatsApp cooldown (still recorded); default false. */
  force?: boolean;
}

// ------------------------------------------------------------------
// WhatsApp admin recipient — an existing TEST-MODE allowlist entry that is
// NOT the linked store number (a linked device cannot message itself).
// Resolved lazily per send; never logged in full.
// ------------------------------------------------------------------
async function resolveAlertRecipient(): Promise<string | null> {
  const status = await serviceStatus();
  const allowlist = (process.env.WHATSAPP_TEST_RECIPIENT || "")
    .split(",").map((s) => s.replace(/\D/g, "")).filter(Boolean);
  const linked = status.phone;
  const candidate = allowlist.find((n) => n !== linked) || null;
  return candidate;
}

async function sendWhatsAppAlert(text: string): Promise<{ sent: boolean; error?: string }> {
  const recipient = await resolveAlertRecipient();
  if (!recipient) return { sent: false, error: "no allowlisted admin recipient available" };
  try {
    const base = (process.env.WHATSAPP_SERVICE_URL || "http://127.0.0.1:4000").replace(/\/+$/, "");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    const res = await fetch(`${base}/send-message`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": process.env.WHATSAPP_API_KEY || "" },
      body: JSON.stringify({ phone: recipient, message: text, idempotencyKey: `alert-${Date.now()}-${Math.floor(Math.random() * 1e6)}` }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const body = await res.json().catch(() => ({}));
    if (res.ok && (body.delivered || body.idempotentReplay)) return { sent: true };
    return { sent: false, error: body.error || `service status ${res.status}` };
  } catch (e) {
    return { sent: false, error: (e as Error).message?.split("\n")[0] || "service unreachable" };
  }
}

// ------------------------------------------------------------------
// Alert recording: AuditLog (always) + WhatsApp (deduplicated)
// ------------------------------------------------------------------
const lastAlertAt = new Map<string, number>();

export async function raiseAlert(input: AlertInput): Promise<{ recorded: boolean; notified: boolean }> {
  let recorded = false;
  let notified = false;
  try {
    await prisma.auditLog.create({
      data: {
        actorId: null,
        action: `MONITOR_${input.severity}`,
        entity: input.service,
        entityId: input.key,
        detail: `${input.event} | ${input.detail}`,
      },
    });
    recorded = true;
  } catch { /* DB down — fall through to local log */ }

  // Local always-available copy (survives DB outages for post-mortems).
  try {
    fs.mkdirSync(ERROR_LOG_DIR, { recursive: true });
    fs.appendFileSync(
      path.join(ERROR_LOG_DIR, "alerts.log"),
      `${new Date().toISOString()}  ${input.severity}  ${input.service}  ${input.key}  ${input.event}  ${input.detail}\n`
    );
  } catch { /* ignore */ }

  // WhatsApp notification with dedup/cooldown.
  const last = lastAlertAt.get(input.key) ?? 0;
  const cooling = Date.now() - last < ALERT_COOLDOWN_MS;
  if (!cooling || input.force) {
    lastAlertAt.set(input.key, Date.now());
    const msg =
      `[${input.severity}] AL-NASSIM ${input.service}\n` +
      `${input.event}\n${input.detail}\n` +
      `${new Date().toISOString()}`;
    const r = await sendWhatsAppAlert(msg);
    notified = r.sent;
    if (!r.sent) {
      try {
        fs.appendFileSync(
          path.join(ERROR_LOG_DIR, "alerts.log"),
          `${new Date().toISOString()}  ALERT-DELIVERY-FAILED  whatsapp  ${input.key}  ${r.error}\n`
        );
      } catch { /* ignore */ }
    }
  }
  return { recorded, notified };
}

// ------------------------------------------------------------------
// Error capture
// ------------------------------------------------------------------
export async function captureError(scope: string, err: unknown, context?: string): Promise<void> {
  const message = err instanceof Error ? `${err.name}: ${err.message.split("\n")[0]}` : String(err).split("\n")[0];
  const line = `${new Date().toISOString()}  ${scope}  ${message}${context ? `  ${context}` : ""}`;
  try {
    fs.mkdirSync(ERROR_LOG_DIR, { recursive: true });
    // Cap the local error log (naive rotation: rename when oversized).
    try {
      const st = await fsp.stat(ERROR_LOG_FILE);
      if (st.size > MAX_ERROR_LOG_BYTES) await fsp.rename(ERROR_LOG_FILE, ERROR_LOG_FILE + ".1").catch(() => {});
    } catch { /* first write */ }
    fs.appendFileSync(ERROR_LOG_FILE, line + "\n");
  } catch { /* monitoring must never throw */ }
  try {
    await prisma.auditLog.create({
      data: {
        actorId: null,
        action: "MONITOR_ERROR",
        entity: scope,
        entityId: "app-error",
        detail: message.slice(0, 300),
      },
    });
  } catch { /* DB down — local file already has it */ }
  errorCounters.set(scope, (errorCounters.get(scope) ?? 0) + 1);
}

// ------------------------------------------------------------------
// In-memory counters (per instance; reset on restart)
// ------------------------------------------------------------------
const errorCounters = new Map<string, number>();
const securityCounters = new Map<string, number>();

export function countSecurityEvent(event: string): number {
  const n = (securityCounters.get(event) ?? 0) + 1;
  securityCounters.set(event, n);
  return n;
}

export function getErrorCount(scope: string): number {
  return errorCounters.get(scope) ?? 0;
}

// ------------------------------------------------------------------
// Rate-limit block feed (populated by lib/security.ts on every block)
// ------------------------------------------------------------------

// ------------------------------------------------------------------
// Snapshot for the admin monitoring page / API
// ------------------------------------------------------------------
export interface MonitoringSnapshot {
  app: { uptimeSeconds: number; errors: Record<string, number> };
  security: {
    counters: Record<string, number>;
    rateLimitBlocks10min: number;
    recentBlocks: { ts: number; key: string }[];
  };
  database: { ok: boolean; latencyMs: number | null; error?: string };
  whatsapp: { serviceUp: boolean; connected: boolean; state: string; linkedPhoneMasked: string | null };
  backups: { newestArchive: string | null; ageHours: number | null; syncLogTail: string | null; taskHint: string };
  alertsRecent: { action: string; detail: string; createdAt: Date }[];
}

export async function getMonitoringSnapshot(): Promise<MonitoringSnapshot> {
  // Database: minimal read-only probe.
  let dbOk = false;
  let dbLatency: number | null = null;
  let dbError: string | undefined;
  const t0 = Date.now();
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbOk = true;
    dbLatency = Date.now() - t0;
  } catch (e) {
    dbError = (e as Error).message?.split("\n")[0] || "database unreachable";
  }

  // WhatsApp: status only — no JID, no phone, no QR.
  let wa: MonitoringSnapshot["whatsapp"] = { serviceUp: false, connected: false, state: "unknown", linkedPhoneMasked: null };
  try {
    const s = await serviceStatus();
    wa = {
      serviceUp: s.serviceUp,
      connected: s.connected,
      state: s.state,
      linkedPhoneMasked: s.phone ? `+${s.phone.slice(0, 3)}•••••${s.phone.slice(-3)}` : null,
    };
  } catch { /* stays unknown */ }

  // Backups: newest archive age + sync log tail (same machine as the app).
  const backups: MonitoringSnapshot["backups"] = { newestArchive: null, ageHours: null, syncLogTail: null, taskHint: "check Task Scheduler: AL-NASSIM Daily DB Backup / AL-NASSIM Backup Sync Test" };
  try {
    const dir = "C:\\AL-NASSIM-Backups";
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".dump.enc"));
    let newest: { name: string; mtime: number } | null = null;
    for (const f of files) {
      const st = fs.statSync(path.join(dir, f));
      if (!newest || st.mtimeMs > newest.mtime) newest = { name: f, mtime: st.mtimeMs };
    }
    if (newest) {
      backups.newestArchive = newest.name;
      backups.ageHours = Math.round((Date.now() - newest.mtime) / 360000) / 10;
    }
    const syncLog = "C:\\AL-NASSIM-Backup-Test\\logs\\sync.log";
    if (fs.existsSync(syncLog)) {
      const lines = fs.readFileSync(syncLog, "utf8").trim().split("\n");
      backups.syncLogTail = lines[lines.length - 1]?.slice(0, 160) ?? null;
    }
  } catch { /* backup dir may not exist on this host */ }

  let alertsRecent: MonitoringSnapshot["alertsRecent"] = [];
  try {
    alertsRecent = await prisma.auditLog.findMany({
      where: { action: { startsWith: "MONITOR_" } },
      orderBy: { id: "desc" },
      take: 10,
      select: { action: true, detail: true, createdAt: true },
    });
  } catch { /* DB down */ }

  return {
    app: { uptimeSeconds: Math.round(process.uptime()), errors: Object.fromEntries(errorCounters) },
    security: {
      counters: Object.fromEntries(securityCounters),
      rateLimitBlocks10min: getRateLimitBlockCount10min(),
      recentBlocks: getRecentRateLimitBlocks(),
    },
    database: { ok: dbOk, latencyMs: dbLatency, error: dbError },
    whatsapp: wa,
    backups,
    alertsRecent,
  };
}
