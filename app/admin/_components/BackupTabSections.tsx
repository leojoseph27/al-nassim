"use client";

/* Backup & Restore section components — enterprise redesign (27 Dec 2026).
   Design language: white/very light-blue cards, restrained blue accents,
   soft shadows, compact tables (styles in backup-redesign.css, all scoped
   under .bk-root). Every displayed value comes from real application data:
   the PostgreSQL job queue, the actual archives on disk (SHA-256 verified
   server-side), the authoritative schedule file, the scheduler heartbeat,
   and real execution reports. Unavailable data is shown as unavailable. */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  IconGrid, IconCalendar, IconLayers, IconUndo, IconPulse, IconGear,
  IconDatabase, IconImage, IconCloud, IconShieldCheck, IconCheck,
  IconPencil, IconHardDrive, IconRefresh, IconArrowRight, IconInfo, IconAlert,
} from "./bk-icons";
import { monthWeekRanges, MONTHS_LONG, weekOptionLabel } from "../../../scripts/backup/week-ranges.mjs";

const TZ = "Asia/Kuwait";

/** Format a UTC ISO string as labelled Kuwait time. */
function kwt(iso: string | null | undefined, withTime = true): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "unavailable";
  const date = d.toLocaleDateString("en-GB", { timeZone: TZ, day: "2-digit", month: "short", year: "numeric" });
  if (!withTime) return date;
  const time = d.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
  return `${date} ${time} (KWT)`;
}
/** Short human form for compact cards/rows: "27 Dec, 10:15". */
function kwtShort(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "unavailable";
  return d.toLocaleString("en-GB", { timeZone: TZ, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}
function ago(iso: string | null | undefined): string {
  if (!iso) return "—";
  const h = (Date.now() - Date.parse(iso)) / 3600000;
  if (!isFinite(h)) return "—";
  if (h < 1) return `${Math.max(0, Math.round(h * 60))} min ago`;
  if (h < 48) return `${h.toFixed(1)} h ago`;
  return `${(h / 24).toFixed(1)} days ago`;
}
function kb(bytes: number | null | undefined): string {
  if (bytes == null || !isFinite(bytes)) return "—";
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`;
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}
/** Turn audit-trail details into human-readable text (e.g. schedule dumps). */
function readableDetail(action: string, detail: string): string {
  if (action === "BACKUP_SCHEDULE_UPDATED" && detail.startsWith("[") ) {
    try {
      const arr = JSON.parse(detail) as string[];
      if (Array.isArray(arr)) return `Schedule saved — ${arr.filter((x) => !x.endsWith("=off")).join(", ")}`;
    } catch { /* fall through */ }
  }
  return detail;
}

/* ==================== data hooks ==================== */

interface TierInfo { configured: number; valid: number; newest: string | null; newestAgeHours: number | null }
interface Health {
  severity: string; generatedAt?: string;
  database: { provider: string; identity: string; lastSuccess: string | null; lastFailure: string | null };
  tiers: Record<string, TierInfo>;
  imageBackup: { lastSuccess: string | null; newest: string | null; lastFailure?: string | null };
  restoreTest: { status: string };
  storageUsedMb: number; warnings: number; critical: number;
}
interface RecentPoint { backupId: string; tier: string; kind: string; createdAt: string; sizeBytes: number; sha256Ok: boolean; manifestOk: boolean }
interface OverviewData {
  liveTiers: Record<string, { valid: number; newest: string | null }>;
  lastDbArchive: string | null;
  lastImgArchive: string | null;
  health: Health | null;
  syncLast: { line: string; at: string | null };
  schedule: Record<string, { enabled: boolean; kind: string; at: string; day?: string; dayOfMonth?: number } | undefined> | null;
  schedulerState: Record<string, string>;
  dispatcher?: never;
  pickup: { configSavedAt?: string | null; lastTickAt?: string | null; alive?: boolean };
  nextRuns: Record<string, string | null>;
  nextOverall: { op: string; at: string } | null;
  recentRecoveryPoints?: RecentPoint[];
  storageBytes?: number;
  lastImgSize?: number | null;
  restoreTest?: { status: string; at: string | null };
  warnings?: BkWarning[];
  warningCounts?: { warning: number; critical: number };
}
interface BkWarning {
  title: string; severity: "warning" | "critical"; component: string;
  reason: string; detectedAt: string | null; evidence: string;
  recommendedAction: string; status: string;
}

// Module-level caches: when the Overview tab unmounts (navigating to another
// tab) and remounts, the last successfully retrieved data is shown again
// immediately and refreshed in the background — no loading flash, no
// premature unavailable states.
let overviewCache: OverviewData | null = null;
let runtimeCache: RuntimeData | null = null;

function useOverview(pollMs?: number) {
  const [d, setD] = useState<OverviewData | null>(overviewCache);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(overviewCache === null);
  const seq = useRef(0);
  const load = useCallback(() => {
    const id = ++seq.current;
    fetch("/api/admin/backup/overview", { credentials: "same-origin", cache: "no-store" })
      .then((r) => r.json())
      .then((h) => {
        if (id !== seq.current) return; // a newer request already resolved
        if (h.success) { setD(h.data); overviewCache = h.data; setErr(""); }
        else setErr(h.error || "Failed to load backup status."); // keep last good data
      })
      .catch(() => { if (id === seq.current) setErr("Network error while loading backup status."); })
      .finally(() => { if (id === seq.current) setLoading(false); });
  }, []);
  useEffect(() => {
    load();
    if (pollMs) { const t = setInterval(load, pollMs); return () => clearInterval(t); }
  }, [load, pollMs]);
  return { d, err, loading, reload: load };
}

interface RuntimeJob {
  id: number; op: string; periodKey: string; tier: string; status: string;
  scheduledFor: string; startedAt: string | null; finishedAt: string | null;
  durationMs: number | null; exitCode: number | null; attempts: number; maxAttempts: number;
  error: string | null; verified: string | null; archiveFile: string | null; archiveBytes: number | null;
  outputTail?: string | null;
  events: { phase: string; detail: string; at: string }[];
}
interface LastFailed {
  id: number; op: string; tier: string; error: string | null;
  attempts: number; maxAttempts: number;
  startedAt: string | null; finishedAt: string | null; updatedAt: string;
  outputTail: string | null; exitCode: number | null;
}
interface RuntimeData {
  scheduler: { alive: boolean };
  worker: { alive: boolean };
  heartbeat: { kind: string; mode: string; host: string; pid: number; version: string; startedAt: string; lastBeatAt: string; beatAgeSeconds: number; alive: boolean; lastTickAt: string | null; lastConfigAt: string | null; configSavedAt: string | null }[];
  counts: { pending: number; running: number; succeeded: number; failed: number; skipped: number };
  running: { id: number; op: string; tier: string; startedAt: string | null; runningSeconds: number | null; leaseUntil: string | null } | null;
  pending: { id: number; op: string; periodKey: string; scheduledFor: string; attempts: number; maxAttempts: number }[];
  failed: { id: number; op: string; periodKey: string; error: string | null; attempts: number; maxAttempts: number; updatedAt: string }[];
  lastFailed?: LastFailed | null;
  lastSuccess: Record<string, { at: string; periodKey: string; verified: string | null; durationMs: number | null }>;
  nextRuns: Record<string, string | null>;
  history: RuntimeJob[];
}
function useRuntime(pollMs = 30_000) {
  const [d, setD] = useState<RuntimeData | null>(runtimeCache);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(runtimeCache === null);
  const seq = useRef(0);
  const load = useCallback(() => {
    const id = ++seq.current;
    fetch("/api/admin/backup/runtime", { credentials: "same-origin", cache: "no-store" })
      .then((r) => r.json())
      .then((h) => {
        if (id !== seq.current) return;
        if (h.success) { setD(h.data); runtimeCache = h.data; setErr(""); }
        else setErr(h.error || "Failed to load scheduler runtime."); // keep last good data
      })
      .catch(() => { if (id === seq.current) setErr("Network error while loading scheduler runtime."); })
      .finally(() => { if (id === seq.current) setLoading(false); });
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, pollMs);
    return () => clearInterval(t);
  }, [load, pollMs]);
  return { d, err, loading, reload: load };
}

/* ---------- small building blocks ---------- */

function StatusDot({ ok, tone }: { ok?: boolean; tone?: "red" | "blue" | "slate" }) {
  return (
    <span className={`bk-dot${tone ? ` bk-${tone}` : ""}`}>
      {tone === "slate" ? <IconInfo /> : tone === "blue" ? <IconInfo /> : <IconCheck />}
      {ok === false && null}
    </span>
  );
}

function Badge({ tone, children }: { tone: "ok" | "warn" | "crit" | "muted" | "blue"; children: React.ReactNode }) {
  return <span className={`bk-badge bk-badge-${tone}`}>{children}</span>;
}

function Card({ title, icon, action, children, className = "" }: { title: string; icon?: React.ReactNode; action?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <section className={`bk-card ${className}`}>
      <div className="bk-card-title">
        <h3>{icon}{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

/* ---------- loading / error building blocks ---------- */

/** Subtle skeleton bar (scoped pulse; no heavy animation). */
function Skel({ w = "100%", h = 14, style = {} }: { w?: number | string; h?: number; style?: React.CSSProperties }) {
  return <div className="bk-skel" style={{ width: w, height: h, ...style }} aria-hidden />;
}

/** Section skeleton matching the card layout proportions. */
function CardSkeleton({ title, icon, rows = 3 }: { title: string; icon?: React.ReactNode; rows?: number }) {
  return (
    <Card title={title} icon={icon} className="bk-loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="bk-skel-row">
          <Skel w={30} h={30} style={{ borderRadius: 8 }} />
          <div style={{ flex: 1 }}>
            <Skel w="45%" h={12} />
            <div style={{ height: 6 }} />
            <Skel w="70%" h={10} />
          </div>
        </div>
      ))}
      <span className="bk-visually-hidden">Loading…</span>
    </Card>
  );
}

/** Retry action for a section whose request genuinely failed. */
function RetryButton({ onClick }: { onClick: () => void }) {
  return <button className="bk-btn bk-btn-sm" onClick={onClick}><IconRefresh />Retry</button>;
}

/** Inline skeleton rows for use inside an existing card. */
function CardSkeletonInline({ rows = 3 }: { rows?: number }) {
  return (
    <div className="bk-loading" role="status" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="bk-skel-row">
          <Skel w={30} h={30} style={{ borderRadius: 8 }} />
          <div style={{ flex: 1 }}>
            <Skel w="45%" h={12} />
            <div style={{ height: 6 }} />
            <Skel w="70%" h={10} />
          </div>
        </div>
      ))}
      <span className="bk-visually-hidden">Loading…</span>
    </div>
  );
}

const OP_META: Record<string, { label: string; icon: React.ReactNode }> = {
  imageBackup: { label: "Image backup", icon: <IconImage /> },
  sync: { label: "Off-site sync", icon: <IconCloud /> },
  dailyBackup: { label: "Database backup", icon: <IconDatabase /> },
  alert: { label: "Health check / CRITICAL alert", icon: <IconPulse /> },
  weeklyBackup: { label: "Weekly DB backup", icon: <IconLayers /> },
  restoreTest: { label: "Restore test (isolated)", icon: <IconRefresh /> },
  monthlyBackup: { label: "Monthly DB backup", icon: <IconCalendar /> },
};

/* ==================== Overview tab ==================== */

export function BackupOverview() {
  const { d, err: ovErr, loading: ovLoading, reload: reloadOv } = useOverview(60_000);
  const { d: rt, err: rtErr, loading: rtLoading, reload: reloadRt } = useRuntime(30_000);
  const [activity, setActivity] = useState<{ id: number; createdAt: string; action: string; detail: string; actor: string }[] | null>(null);
  const [activityDetail, setActivityDetail] = useState<{ id: number; createdAt: string; action: string; detail: string; actor: string } | null>(null);
  const [actErr, setActErr] = useState("");
  const [actLoading, setActLoading] = useState(true);
  const [runBusy, setRunBusy] = useState(false);
  const [runMsg, setRunMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [histLimit, setHistLimit] = useState(8);
  const [jobDetail, setJobDetail] = useState<RuntimeJob | null>(null);
  const [failDetail, setFailDetail] = useState<LastFailed | null>(null);
  const loadActivity = useCallback(() => {
    setActErr("");
    fetch("/api/admin/backup/activity", { credentials: "same-origin", cache: "no-store" })
      .then((r) => r.json())
      .then((x) => setActivity(x.success ? x.data.slice(0, 5) : []))
      .catch(() => setActErr("Failed to load recent activity."));
  }, []);
  useEffect(loadActivity, [loadActivity]);
  // a still-loading module cache (data from a previous mount) is shown while
  // the background refresh runs — that is not a "loading" state for the user
  const ovPending = ovLoading && !d;
  const rtPending = rtLoading && !rt;
  const actPending = actLoading && !activity;

  async function runBackupNow() {
    if (runBusy) return;
    setRunBusy(true); setRunMsg(null);
    try {
      const res = await fetch("/api/admin/backup/run-now", { method: "POST", credentials: "same-origin" });
      const j = await res.json();
      if (j.success) setRunMsg({ ok: true, text: `Backup enqueued (job ${j.data.jobId}) — the worker will start it within ~20 seconds.` });
      else setRunMsg({ ok: false, text: j.error || "Could not enqueue the backup." });
    } catch { setRunMsg({ ok: false, text: "Network error." }); } finally { setRunBusy(false); }
  }

  const health = d?.health ?? null;
  const warnings = d?.warnings ?? null; // null = API unavailable; [] = genuinely none
  const criticalCount = d?.warningCounts?.critical ?? 0;
  const warningCount = d?.warningCounts?.warning ?? 0;
  const ovFailed = ovPending && !!ovErr; // request genuinely failed with no data
  // while the overview request is still in flight the health state is simply
  // "loading" — never a red/failure indicator
  const sev = ovPending ? "loading" : warnings === null ? "unavailable" : criticalCount > 0 ? "CRITICAL" : warningCount > 0 ? "WARNING" : "HEALTHY";
  const [showWarnings, setShowWarnings] = useState(false);
  const healthTone = sev === "HEALTHY" ? "" : sev === "WARNING" ? "bk-warn" : "bk-crit";
  const healthWord = sev === "HEALTHY" ? "Healthy" : sev === "WARNING" ? "Warning" : sev === "CRITICAL" ? "Critical" : "Unavailable";
  const lastDb = d?.lastDbArchive ?? null;
  const lastImg = d?.lastImgArchive ?? null;
  const syncOk = !!d?.syncLast?.line?.match(/SYNC OK|ALREADY SYNCED/);
  const rtStatus = d?.restoreTest?.status ?? health?.restoreTest?.status?.split(" ")[0] ?? null;

  const cardDb = { icon: <IconDatabase />, title: "Last DB Backup", time: lastDb ? `${kwtShort(lastDb)} (KWT)` : "unavailable", value: ago(lastDb), ok: lastDb && (Date.now() - Date.parse(lastDb)) / 3600000 < 26 };
  const cardImg = { icon: <IconImage />, title: "Last Image Backup", time: lastImg ? `${kwtShort(lastImg)} (KWT)` : "unavailable", value: d?.lastImgSize != null ? kb(d.lastImgSize) : "—", ok: lastImg && (Date.now() - Date.parse(lastImg)) / 3600000 < 26 };
  const cardSync = { icon: <IconCloud />, title: "Last Off-site Sync", time: d?.syncLast?.at ? `${kwtShort(d.syncLast.at)} (KWT)` : "unavailable", value: syncOk ? "Synced" : (d?.syncLast?.line || "unavailable").slice(0, 24), ok: syncOk };
  const cardRt = { icon: <IconShieldCheck />, title: "Last Restore Test", time: d?.restoreTest?.at ? `${kwtShort(d.restoreTest.at)} (KWT)` : "unavailable", value: rtStatus ?? "unavailable", ok: rtStatus === "Passed" };

  const nextOverall = d?.nextOverall;
  const storageBytes = d?.storageBytes;
  const allTiersStarted = (["daily", "weekly", "monthly"] as const).every((t) => (d?.liveTiers?.[t]?.valid ?? 0) > 0);
  const schedBeat = rt?.heartbeat?.find((h) => h.kind === "scheduler" || h.mode === "all");
  const workerBeat = rt?.heartbeat?.find((h) => h.kind === "worker" || h.mode === "all");

  return (
    <div className="bk-root">
      {ovErr && !ovPending && (
        <div className="bk-warnbox2" style={{ marginBottom: 12 }}>
          {ovErr} — showing {d ? "the last successfully retrieved data" : "no data yet"}. <button className="bk-link" onClick={reloadOv}>Retry</button>
        </div>
      )}
      {runMsg && <div className={runMsg.ok ? "bk-okbox" : "bk-err"} style={{ marginBottom: 12 }}>{runMsg.text}</div>}

      {/* top row: health + 4 stat cards */}
      <div className="bk-topgrid">
        {ovFailed ? (
          <div className="bk-health bk-crit">
            <span className="bk-health-ic"><IconAlert /></span>
            <div>
              <span className="bk-muted" style={{ fontWeight: 700, fontSize: 12.5 }}>System Health</span>
              <b>Unavailable</b>
              <span>Could not load the overview data. <button className="bk-link" onClick={reloadOv}>Retry</button></span>
            </div>
          </div>
        ) : ovPending ? (
          <div className="bk-health bk-loading">
            <span className="bk-health-ic bk-health-ic-pending"><Skel w={20} h={20} style={{ borderRadius: "50%" }} /></span>
            <div>
              <span className="bk-muted" style={{ fontWeight: 700, fontSize: 12.5 }}>System Health</span>
              <b>Checking…</b>
              <span>Reading the current backup state — results appear here.</span>
            </div>
          </div>
        ) : (
          <button type="button" className={`bk-health ${healthTone}`} style={{ cursor: "pointer", textAlign: "left" }}
            onClick={() => setShowWarnings(true)} aria-haspopup="dialog"
            title="Show warning details">
            <span className="bk-health-ic">{sev === "HEALTHY" ? <IconCheck /> : <IconAlert />}</span>
            <div>
              <span className="bk-muted" style={{ fontWeight: 700, fontSize: 12.5 }}>System Health</span>
              <b>{healthWord}</b>
              <span>{sev === "HEALTHY" ? "All backup operations are running normally. Click for details." : `${warningCount} warning(s) · ${criticalCount} critical — click to see details`}</span>
            </div>
          </button>
        )}
        {ovPending
          ? Array.from({ length: 4 }, (_, i) => (
              <div className="bk-stat" key={i}>
                <div className="bk-stat-head"><Skel w={17} h={17} style={{ borderRadius: 4 }} /><Skel w={90} h={12} /></div>
                <div className="bk-stat-time"><Skel w={110} h={11} /></div>
                <div className="bk-stat-foot"><Skel w={60} h={11} /><Skel w={18} h={18} style={{ borderRadius: "50%" }} /></div>
              </div>
            ))
          : [cardDb, cardImg, cardSync, cardRt].map((c) => (
              <div className="bk-stat" key={c.title}>
                <div className="bk-stat-head">{c.icon}{c.title}</div>
                <p className="bk-stat-time">{c.time}</p>
                <div className="bk-stat-foot">
                  <span className="bk-stat-value">{c.value}</span>
                  <span className={`bk-dot${c.ok === true ? "" : c.ok === false ? " bk-red" : " bk-slate"}`}>{c.ok === true ? <IconCheck /> : <IconInfo />}</span>
                </div>
              </div>
            ))}
      </div>

      <div className="bk-grid2">
        {/* Backup schedule summary */}
        <Card title="Backup Schedule" icon={<IconCalendar />} action={<button className="bk-link" onClick={() => document.querySelector<HTMLButtonElement>('[data-bk-tab="schedule"]')?.click()}>Edit Schedule →</button>}>
          {ovPending ? (
            <CardSkeletonInline rows={4} />
          ) : (
            <>
              <div className="bk-table-wrap">
                <table className="bk-table">
                  <thead><tr><th>Operation</th><th>Schedule</th><th>Next Run</th><th>Status</th></tr></thead>
                  <tbody>
                    {Object.keys(OP_META).map((op) => {
                      const cfg = d?.schedule?.[op];
                      if (!cfg) return null;
                      const when = cfg.kind === "weekly" ? cfg.day : cfg.kind === "monthly" ? "1st of month" : "Daily";
                      return (
                        <tr key={op}>
                          <td data-th="Operation"><span className="bk-op">{OP_META[op].icon}{OP_META[op].label}</span></td>
                          <td data-th="Schedule" className="bk-muted">{when}, {cfg.at}</td>
                          <td data-th="Next Run" className="bk-muted">{d?.nextRuns?.[op] ? kwtShort(d.nextRuns[op]) : "—"}</td>
                          <td data-th="Status">{cfg.enabled === false ? <Badge tone="warn">Disabled</Badge> : <Badge tone="ok">Enabled</Badge>}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className="bk-note">All times Asia/Kuwait. Next-run times are computed by the scheduler itself.</p>
            </>
          )}
        </Card>

        {/* Recent recovery points */}
        <Card title="Recent Recovery Points" icon={<IconLayers />}>
          {ovPending ? (
            <CardSkeletonInline rows={3} />
          ) : (
            <>
              {(d?.recentRecoveryPoints?.length ?? 0) === 0 && <p className="bk-muted">No recovery points recorded.</p>}
              {d?.recentRecoveryPoints?.map((p) => (
                <div className="bk-rp" key={p.backupId}>
                  <span className="bk-rp-ic"><IconDatabase /></span>
                  <div style={{ minWidth: 0 }}>
                    <div className="bk-rp-name">{OP_META[p.tier === "weekly" ? "weeklyBackup" : p.tier === "monthly" ? "monthlyBackup" : "dailyBackup"]?.label ?? p.tier}</div>
                    <div className="bk-rp-sub">{kwtShort(p.createdAt)} ({p.tier === "weekly" ? "Weekly" : p.tier === "monthly" ? "Monthly" : "Daily"})</div>
                  </div>
                  <span className="bk-rp-size">{kb(p.sizeBytes)}</span>
                  {p.sha256Ok && p.manifestOk
                    ? <Badge tone="ok">✓ Verified</Badge>
                    : <Badge tone="crit">Unverified</Badge>}
                </div>
              ))}
              <p className="bk-note">Verification is computed from each archive&apos;s actual bytes and its sidecar/manifest — a badge is shown only when the evidence exists.</p>
            </>
          )}
        </Card>
      </div>

      <div className="bk-grid2">
        {/* Storage & retention */}
        <Card title="Storage & Retention" icon={<IconHardDrive />}>
          {ovPending ? (
            <CardSkeletonInline rows={3} />
          ) : (
            <>
              <div className="bk-storage">
                <div className="bk-donut">
                  <svg width="132" height="132" viewBox="0 0 132 132">
                    <circle cx="66" cy="66" r="56" fill="none" stroke="#e2e8f0" strokeWidth="13" />
                    {storageBytes != null && storageBytes > 0 && (
                      <circle cx="66" cy="66" r="56" fill="none" stroke="#2563eb" strokeWidth="13" strokeLinecap="round"
                        strokeDasharray="88 12" pathLength={100} strokeDashoffset={0} />
                    )}
                  </svg>
                  <div className="bk-donut-center">
                    <b>{storageBytes != null && storageBytes > 0 ? kb(storageBytes) : "—"}</b>
                    <span>{storageBytes != null && storageBytes > 0 ? "Used" : "Unavailable"}</span>
                  </div>
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: "grid", gap: 8 }}>
                    {(["daily", "weekly", "monthly"] as const).map((tier) => {
                      const valid = d?.liveTiers?.[tier]?.valid ?? 0;
                      const target = { daily: 7, weekly: 8, monthly: 12 }[tier];
                      const color = tier === "daily" ? "#22c55e" : tier === "weekly" ? "#2563eb" : "#8b5cf6";
                      const label = tier === "daily" ? "Daily Backups" : tier === "weekly" ? "Weekly Backups" : "Monthly Backups";
                      return (
                        <div className="bk-tierbox" key={tier}>
                          <div className="bk-tierbox-head">
                            {tier === "daily" ? <IconCalendar /> : tier === "weekly" ? <IconLayers /> : <IconCalendar />}
                            {label}
                            <span className="bk-spacer" />
                            {valid >= target
                              ? <span className="bk-dot" title="Retention target met"><IconCheck /></span>
                              : valid > 0
                                ? <span className="bk-dot bk-slate" title={`Building towards the ${target}-archive retention target`}><IconInfo /></span>
                                : <span className="bk-dot bk-red" title="No verified recovery points in this tier yet"><IconAlert /></span>}
                          </div>
                          <div className="bk-rowstack" style={{ marginTop: 2 }}>
                            <b>{valid}</b> <span className="bk-of">/ {target}</span>
                          </div>
                          <div className="bk-meter"><i style={{ width: `${Math.min(100, (valid / target) * 100)}%`, background: color }} /></div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
              <div className="bk-totalrow">
                <IconHardDrive /> Total backup storage: <b>{storageBytes != null && storageBytes > 0 ? kb(storageBytes) : "unavailable"}</b>
                <span style={{ margin: "0 10px", color: "#cbd5e1" }}>|</span>
                <IconInfo /> Retention policy: <b>{allTiersStarted ? "Active" : "Building up"}</b>
                <span style={{ marginLeft: 4 }} title="Keep 7 daily / 8 weekly / 12 monthly. Monthly deletion requires management approval. Counts are actual verified archives on disk."><IconInfo /></span>
              </div>
            </>
          )}
        </Card>

        {/* Recent activity */}
        <Card title="Recent Activity" icon={<IconPulse />} action={
          actErr && !actPending
            ? <RetryButton onClick={loadActivity} />
            : <button className="bk-link" onClick={() => document.querySelector<HTMLButtonElement>('[data-bk-tab="activity"]')?.click()}>View All →</button>
        }>
          {actPending ? (
            <CardSkeletonInline rows={3} />
          ) : actErr && !activity ? (
            <div>
              <div className="bk-err">{actErr}</div>
              <button className="bk-btn bk-btn-sm" style={{ marginTop: 8 }} onClick={loadActivity}><IconRefresh />Retry</button>
            </div>
          ) : (
            <>
              {activity?.length === 0 && <p className="bk-muted">No recorded backup activity.</p>}
              {actErr && activity && <p className="bk-warnbox2" style={{ marginBottom: 8 }}>{actErr} — showing the last retrieved entries. <button className="bk-link" onClick={loadActivity}>Retry</button></p>}
              <div className="bk-feed bk-timeline">
                {activity?.slice(0, 5).map((a) => {
                  const failed = a.action.includes("FAIL");
                  const scheduleUpdate = a.action === "BACKUP_SCHEDULE_UPDATED";
                  const title = failed ? "Action failed" : scheduleUpdate ? "Schedule saved" : a.action === "BACKUP_RUN_NOW" ? "Backup started (manual)" : a.action.replace(/^BACKUP_/, "").replace(/_/g, " ").toLowerCase().replace(/\b\w/g, (m) => m.toUpperCase());
                  const summary = scheduleUpdate ? (readableDetail(a.action, a.detail).replace(/^Schedule saved — /, "")) : readableDetail(a.action, a.detail);
                  return (
                    <div className="bk-feed-row bk-clickable" key={a.id} onClick={() => setActivityDetail(activityDetail?.id === a.id ? null : a)} title="Click for the complete recorded change">
                      <span className="bk-timechip">{kwtShort(a.createdAt).split(", ").pop()}</span>
                      <span className={`bk-dot${failed ? " bk-red" : ""}`}>{failed ? <IconAlert /> : <IconCheck />}</span>
                      <div className="bk-feed-text">
                        <b style={{ fontSize: 13.5 }}>{title}</b>
                        {summary && <span className="bk-feed-detail"> — {summary.length > 90 ? `${summary.slice(0, 90).trimEnd()}…` : summary}</span>}
                        <div className="bk-feed-detail">by {a.actor || "system"}</div>
                        {activityDetail?.id === a.id && (
                          <div className="bk-details" style={{ marginTop: 6 }}>
                            <p><b>Recorded at:</b> {kwt(a.createdAt)}</p>
                            <p><b>Action:</b> {a.action}</p>
                            <p style={{ wordBreak: "break-word" }}><b>Complete recorded change:</b> {a.detail || "—"}</p>
                            <p><b>Administrator:</b> {a.actor || "system"}</p>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </Card>
      </div>

      {/* Scheduler & worker runtime (real queue data) */}
      <div className="bk-grid2">
        <Card title="Scheduler & Worker" icon={<IconGear />} action={<span className="bk-muted" style={{ fontSize: 12.5 }}>Auto refresh: 30s <IconRefresh /></span>}>
          {rtPending ? (
            <CardSkeletonInline rows={3} />
          ) : !rt ? (
            <div>
              <div className="bk-err">{rtErr}</div>
              <button className="bk-btn bk-btn-sm" style={{ marginTop: 8 }} onClick={reloadRt}><IconRefresh />Retry</button>
            </div>
          ) : (
            <>
              {rtErr && rt && <p className="bk-warnbox2" style={{ marginBottom: 8 }}>{rtErr} — showing the last retrieved runtime state. <button className="bk-link" onClick={reloadRt}>Retry</button></p>}
              <div className="bk-statusgrid">
                {[
                  { name: "Scheduler", alive: rt.scheduler.alive, beat: schedBeat?.lastBeatAt, icon: <IconCalendar /> },
                  { name: "Worker", alive: rt.worker.alive, beat: workerBeat?.lastBeatAt, icon: <IconLayers /> },
                ].map((s) => (
                  <div className="bk-statusbox" key={s.name}>
                    <div className="bk-statusbox-head">
                      <span className="bk-statusbox-ic">{s.icon}</span>
                      <b>{s.name}</b>
                      <span className="bk-spacer" />
                      <span className={`bk-dot${s.alive ? "" : " bk-red"}`}><IconCheck /></span>
                    </div>
                    <span className={`bk-badge ${s.alive ? "bk-badge-ok" : "bk-badge-crit"}`}>{s.alive ? "Running" : "Stopped"}</span>
                    <p className="bk-muted" style={{ fontSize: 12, margin: "6px 0 0" }}>Last check: {s.beat ? kwt(s.beat) : "no heartbeat recorded"}</p>
                  </div>
                ))}
              </div>
              <div className="bk-metricgrid">
                <div className="bk-metric"><span className="bk-metric-label bk-muted"><IconRefresh /> Pending Jobs</span><b>{rt.counts.pending}</b></div>
                <div className="bk-metric"><span className="bk-metric-label bk-muted"><IconAlert /> Failed Jobs</span><b style={{ color: rt.counts.failed ? "#dc2626" : undefined }}>{rt.counts.failed}</b></div>
                <div className="bk-metric"><span className="bk-metric-label bk-muted"><IconLayers /> Active Jobs</span><b>{rt.counts.running}</b></div>
              </div>
              {rt.lastFailed ? (
                <button type="button" className="bk-alertbar" onClick={() => setFailDetail(rt.lastFailed ?? null)} title="View failure details">
                  <span className="bk-health-ic" style={{ width: 30, height: 30 }}><IconAlert /></span>
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <b style={{ display: "block", color: "#b91c1c" }}>{OP_META[rt.lastFailed.op]?.label ?? rt.lastFailed.op}: FAILED</b>
                    <span className="bk-muted" style={{ fontSize: 12.5, display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{rt.lastFailed.error ?? "failure reason could not be determined"} {rt.lastFailed.attempts < rt.lastFailed.maxAttempts ? `(retry ${rt.lastFailed.attempts}/${rt.lastFailed.maxAttempts})` : "(retries exhausted)"}</span>
                  </span>
                  <span className="bk-btn bk-btn-sm">View Details</span>
                </button>
              ) : (
                <div className="bk-okbox" style={{ marginTop: 10 }}>No failed jobs — the most recent executions all succeeded.</div>
              )}
              <p className="bk-note" style={{ margin: "10px 0 0" }}>
                <IconCalendar /> Next scheduled run: <b>{nextOverall ? `${OP_META[nextOverall.op]?.label ?? nextOverall.op} — ${kwt(nextOverall.at)}` : "no enabled operations"}</b>
                {rt.running && <> · ▶ Executing <b>{OP_META[rt.running.op]?.label ?? rt.running.op}</b> ({rt.running.runningSeconds}s)</>}
              </p>
            </>
          )}
        </Card>

        {/* Execution history */}
        <Card title="Execution History" icon={<IconCalendar />} action={
          <select className="bk-input" value={histLimit} onChange={(e) => setHistLimit(Number(e.target.value))} aria-label="History length">
            <option value={8}>Last 8 jobs</option>
            <option value={16}>Last 16 jobs</option>
            <option value={20}>Last 20 jobs</option>
          </select>
        }>
          {rtPending ? (
            <CardSkeletonInline rows={3} />
          ) : !rt ? (
            <div>
              <div className="bk-err">{rtErr}</div>
              <button className="bk-btn bk-btn-sm" style={{ marginTop: 8 }} onClick={reloadRt}><IconRefresh />Retry</button>
            </div>
          ) : (
            <>
              <div className="bk-table-wrap">
                <table className="bk-table">
                  <thead><tr><th>Operation</th><th>Status</th><th>Duration</th><th>Finished (KWT)</th></tr></thead>
                  <tbody>
                    {rt.history.slice(0, histLimit).map((j) => (
                      <tr key={j.id} className="bk-clickable" onClick={() => setJobDetail(j)} title="Click for execution details">
                        <td data-th="Operation"><span className="bk-op">{OP_META[j.op]?.icon}{OP_META[j.op]?.label ?? j.op}</span></td>
                        <td data-th="Status">
                          <Badge tone={j.status === "succeeded" ? "ok" : j.status === "failed" ? "crit" : j.status === "running" ? "warn" : "muted"}>
                            {j.status === "succeeded" ? "✓ Succeeded" : j.status === "failed" ? `✕ Failed${j.attempts > 1 ? ` (${j.attempts}/${j.maxAttempts})` : ""}` : j.status.charAt(0).toUpperCase() + j.status.slice(1)}
                          </Badge>
                        </td>
                        <td data-th="Duration" className="bk-muted">{j.durationMs != null ? `${(j.durationMs / 1000).toFixed(1)} s` : j.status === "running" ? "running…" : "—"}</td>
                        <td data-th="Finished (KWT)" className="bk-muted">{j.status === "running" ? "—" : kwtShort(j.finishedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="bk-note">Click a job for its full execution record. Duration is computed from actual start/finish timestamps.</p>
            </>
          )}
        </Card>
      </div>

      {/* Failure details modal — real record, real diagnostics */}
      {failDetail && (
        <div className="bk-modal-overlay" role="dialog" aria-modal="true" aria-label="Failure details" onClick={(e) => { if (e.target === e.currentTarget) setFailDetail(null); }}>
          <div className="bk-modal" style={{ maxWidth: 620 }}>
            <div className="bk-rowstack">
              <h3 style={{ color: "#b91c1c" }}>{OP_META[failDetail.op]?.label ?? failDetail.op}: FAILED</h3>
              <span className="bk-spacer" />
              <button className="bk-btn bk-btn-sm" onClick={() => setFailDetail(null)} aria-label="Close">✕ Close</button>
            </div>
            <div className="bk-details">
              <p><b>Execution ID:</b> job #{failDetail.id}</p>
              <p><b>Operation:</b> {OP_META[failDetail.op]?.label ?? failDetail.op} ({failDetail.tier} tier)</p>
              <p><b>Started:</b> {failDetail.startedAt ? kwt(failDetail.startedAt) : "start time could not be determined"}</p>
              <p><b>Failed at:</b> {failDetail.finishedAt ? kwt(failDetail.finishedAt) : "—"}</p>
              <p><b>Attempts:</b> {failDetail.attempts}/{failDetail.maxAttempts} {failDetail.attempts >= failDetail.maxAttempts ? "(retries exhausted)" : "(further retry pending)"}</p>
              <p><b>Exit code:</b> {failDetail.exitCode ?? "not recorded"}</p>
              <p style={{ wordBreak: "break-word" }}><b>Failure reason:</b> {failDetail.error ?? "could not be determined"}</p>
            </div>
            <p className="bk-muted" style={{ fontSize: 12.5, margin: "10px 0 4px" }}><b>Diagnostic output (last lines recorded by the backup script):</b></p>
            <pre className="bk-details" style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>{failDetail.outputTail || "No output recorded for this run."}</pre>
            <p className="bk-note"><b>Recommended action:</b> {/gate: no database backup/i.test(failDetail.error ?? "") ? "Run a database backup first — the image backup refuses to run without a fresh verified DB backup (by design)." : "Review the diagnostic output above and the matching log file in the backup logs folder, fix the cause, then re-run the operation."}</p>
          </div>
        </div>
      )}

      {/* Execution details modal — real queue record */}
      {jobDetail && (
        <div className="bk-modal-overlay" role="dialog" aria-modal="true" aria-label="Execution details" onClick={(e) => { if (e.target === e.currentTarget) setJobDetail(null); }}>
          <div className="bk-modal" style={{ maxWidth: 620 }}>
            <div className="bk-rowstack">
              <h3>{OP_META[jobDetail.op]?.label ?? jobDetail.op} — execution details</h3>
              <span className="bk-spacer" />
              <button className="bk-btn bk-btn-sm" onClick={() => setJobDetail(null)} aria-label="Close">✕ Close</button>
            </div>
            <div className="bk-details">
              <p><b>Execution ID:</b> job #{jobDetail.id} · period {jobDetail.periodKey} · {jobDetail.tier} tier</p>
              <p><b>Status:</b> {jobDetail.status}{jobDetail.attempts > 1 ? ` (attempt ${jobDetail.attempts}/${jobDetail.maxAttempts})` : ""}</p>
              <p><b>Scheduled for:</b> {kwt(jobDetail.scheduledFor)}</p>
              <p><b>Started:</b> {jobDetail.startedAt ? kwt(jobDetail.startedAt) : "not started"}</p>
              <p><b>Finished:</b> {jobDetail.finishedAt ? kwt(jobDetail.finishedAt) : jobDetail.status === "running" ? "still running — no completion time exists" : "no completion recorded"}</p>
              <p><b>Duration:</b> {jobDetail.durationMs != null ? `${(jobDetail.durationMs / 1000).toFixed(1)} s (actual start→finish)` : "—"}</p>
              <p><b>Archive:</b> {jobDetail.archiveFile ? `${jobDetail.archiveFile} · ${kb(jobDetail.archiveBytes)}` : "no archive produced"}</p>
              <p><b>Verification:</b> {jobDetail.verified ?? (jobDetail.status === "succeeded" ? "no verification markers recorded" : "unavailable for this run")}</p>
              {jobDetail.error && <p style={{ color: "#dc2626", wordBreak: "break-word" }}><b>Failure reason:</b> {jobDetail.error}</p>}
            </div>
            {jobDetail.events?.length > 0 && (
              <>
                <p className="bk-muted" style={{ fontSize: 12.5, margin: "10px 0 4px" }}><b>Lifecycle events:</b></p>
                <div className="bk-details">
                  {jobDetail.events.map((e, i) => <p key={i}><b>{kwt(e.at)}</b> — {e.phase}: {e.detail}</p>)}
                </div>
              </>
            )}
            {jobDetail.outputTail && (
              <>
                <p className="bk-muted" style={{ fontSize: 12.5, margin: "10px 0 4px" }}><b>Script output (tail):</b></p>
                <pre className="bk-details" style={{ whiteSpace: "pre-wrap", fontSize: 12, maxHeight: 200, overflowY: "auto" }}>{jobDetail.outputTail}</pre>
              </>
            )}
          </div>
        </div>
      )}

      {/* Warning details panel — every currently active warning, from real evidence */}
      {showWarnings && (
        <div className="bk-modal-overlay" role="dialog" aria-modal="true" aria-label="Warning details" onClick={(e) => { if (e.target === e.currentTarget) setShowWarnings(false); }}>
          <div className="bk-modal" style={{ maxWidth: 640 }}>
            <div className="bk-rowstack">
              <h3>Warning details</h3>
              <span className="bk-spacer" />
              <button className="bk-btn bk-btn-sm" onClick={() => setShowWarnings(false)} aria-label="Close">✕ Close</button>
            </div>
            <p className="bk-muted" style={{ fontSize: 12.5, margin: "6px 0 12px" }}>
              Currently active warnings only — each is derived from real system evidence (archive inventory, sync and restore-test logs, scheduler heartbeats, health report). A condition that no longer holds is no longer listed.
            </p>
            {warnings === null && <div className="bk-warnbox2">Warning data is unavailable — the overview API could not be reached.</div>}
            {warnings !== null && warnings.length === 0 && (
              <div className="bk-okbox">No active warnings. All completed checks are healthy.</div>
            )}
            {warnings !== null && warnings.length > 0 && (
              <div style={{ display: "grid", gap: 10 }}>
                {warnings.map((w, i) => (
                  <div key={i} className="bk-details" style={{ borderColor: w.severity === "critical" ? "#fecaca" : "#fde68a", background: w.severity === "critical" ? "#fef2f2" : "#fffbeb" }}>
                    <div className="bk-rowstack" style={{ marginBottom: 4 }}>
                      <Badge tone={w.severity === "critical" ? "crit" : "warn"}>{w.severity === "critical" ? "Critical" : "Warning"}</Badge>
                      <Badge tone="muted">{w.status}</Badge>
                      <b style={{ fontSize: 13.5 }}>{w.title}</b>
                    </div>
                    <p><b>Affected:</b> {w.component}</p>
                    <p><b>Reason:</b> {w.reason}</p>
                    <p><b>Detected:</b> {w.detectedAt ? kwt(w.detectedAt) : "detection time could not be determined"}</p>
                    <p style={{ wordBreak: "break-word" }}><b>Evidence:</b> {w.evidence}</p>
                    <p><b>Recommended action:</b> {w.recommendedAction}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/* ==================== Schedule tab ==================== */

const OPS: [string, string][] = [
  ["imageBackup", "Image backup"],
  ["sync", "Off-site sync"],
  ["dailyBackup", "Database backup"],
  ["alert", "Health check / CRITICAL alert"],
  ["weeklyBackup", "Weekly DB backup"],
  ["restoreTest", "Restore test (isolated)"],
  ["monthlyBackup", "Monthly DB backup"],
];

export function BackupSchedule() {
  const { d, reload } = useOverview();
  const { d: rt, reload: reloadRt } = useRuntime(30_000);
  const [edit, setEdit] = useState<Record<string, { enabled: boolean; at: string; day?: string; dayOfMonth?: number }>>({});
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const cfg = d?.schedule ?? null;
  const dirty = useMemo(() => JSON.stringify(edit) !== "{}", [edit]);
  function beginEdit() {
    if (!cfg) return;
    const e: typeof edit = {};
    for (const [op] of OPS) {
      const c = (cfg as Record<string, { enabled: boolean; at: string; day?: string; dayOfMonth?: number }>)[op];
      if (c) e[op] = { enabled: c.enabled, at: c.at, day: c.day, dayOfMonth: c.dayOfMonth };
    }
    setEdit(e);
  }
  async function save() {
    if (busy) return;
    setBusy(true); setMsg(null);
    try {
      const savedAt = (cfg as Record<string, unknown> | null)?.savedAt;
      // merge per-op so edited fields don't drop kind/day/dayOfMonth from the config
      const merged = { ...cfg } as Record<string, unknown>;
      for (const [op, v] of Object.entries(edit)) merged[op] = { ...(merged[op] as object), ...v };
      const res = await fetch("/api/admin/backup/schedule", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ schedule: merged }) });
      const j = await res.json();
      if (!j.success) { setMsg({ kind: "error", text: j.error || "Save failed." }); return; }
      setMsg({ kind: "ok", text: "Saved to the authoritative configuration. Waiting for the scheduler to confirm it loaded the new schedule…" });
      setEdit({});
      // Confirm PICKUP from the scheduler's own heartbeat — not assumed.
      // The scheduler re-reads the file every 60 s, so allow up to ~96 s.
      for (let i = 0; i < 32; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        const g = await fetch("/api/admin/backup/schedule", { credentials: "same-origin", cache: "no-store" }).then((r) => r.json());
        const p = g?.data?.pickup;
        if (p?.configSavedAt && savedAt && p.configSavedAt !== savedAt && p.alive) {
          setMsg({ kind: "ok", text: "Saved AND confirmed: the scheduler has loaded the new schedule." });
          break;
        }
        if (i === 4 && p?.alive === false) { setMsg({ kind: "error", text: "Saved to disk, but the scheduler is NOT running — changes will apply when it starts." }); break; }
        if (i === 31) setMsg({ kind: "ok", text: "Saved. The scheduler has not yet reported loading the new file (check again shortly)." });
      }
      reload(); reloadRt();
    } catch { setMsg({ kind: "error", text: "Network error." }); } finally { setBusy(false); }
  }

  return (
    <div className="bk-root">
      <Card
        title="Backup Schedule"
        icon={<IconCalendar />}
        action={dirty ? (
          <div className="bk-rowstack">
            <button className="bk-btn bk-btn-primary bk-btn-sm" onClick={save} disabled={busy}>{busy ? "Saving…" : "Save changes"}</button>
            <button className="bk-btn bk-btn-sm" onClick={() => setEdit({})}>Cancel</button>
          </div>
        ) : <button className="bk-btn bk-btn-sm" onClick={beginEdit}><IconPencil />Edit schedule</button>}
      >
        {msg && <div className={msg.kind === "ok" ? "bk-okbox" : "bk-err"} style={{ marginBottom: 12 }}>{msg.text}</div>}
        <div className="bk-table-wrap">
          <table className="bk-table">
            <thead><tr><th>Operation</th><th>Enabled</th><th>Schedule</th><th>Time (KWT)</th><th>Next execution</th><th>Last execution</th><th>Last result</th></tr></thead>
            <tbody>
              {OPS.map(([op, label]) => {
                const c = (cfg as Record<string, { enabled: boolean; at: string; day?: string; dayOfMonth?: number; kind?: string }> | null)?.[op];
                const e = edit[op];
                const shown = e ?? c;
                if (!shown) return null;
                const next = d?.nextRuns?.[op];
                const last = rt?.lastSuccess?.[op];
                const isWeekly = op === "weeklyBackup" || op === "restoreTest";
                const isMonthly = op === "monthlyBackup";
                return (
                  <tr key={op}>
                    <td data-th="Operation"><span className="bk-op">{OP_META[op].icon}{label}</span></td>
                    <td data-th="Enabled">
                      {e ? (
                        <button type="button" role="switch" aria-checked={shown.enabled} className={`bk-toggle${shown.enabled ? " bk-on" : ""}`}
                          onClick={() => setEdit((x) => ({ ...x, [op]: { ...shown, enabled: !shown.enabled } }))} />
                      ) : shown.enabled === false ? <Badge tone="warn">Disabled</Badge> : <Badge tone="ok">Enabled</Badge>}
                    </td>
                    <td data-th="Schedule">
                      {e ? (
                        <span className="bk-rowstack">
                          {isWeekly && (
                            <select className="bk-input" value={shown.day ?? "Sunday"} onChange={(ev) => setEdit((x) => ({ ...x, [op]: { ...shown, day: ev.target.value } }))}>
                              {["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((dd) => <option key={dd}>{dd}</option>)}
                            </select>
                          )}
                          {isMonthly && (
                            <select className="bk-input" value={String(shown.dayOfMonth ?? 1)} onChange={(ev) => setEdit((x) => ({ ...x, [op]: { ...shown, dayOfMonth: Number(ev.target.value) } }))}>
                              {Array.from({ length: 28 }, (_, i) => i + 1).map((dd) => <option key={dd} value={dd}>day {dd}</option>)}
                            </select>
                          )}
                          <input type="time" className="bk-input" value={shown.at} onChange={(ev) => setEdit((x) => ({ ...x, [op]: { ...shown, at: ev.target.value } }))} />
                        </span>
                      ) : (
                        <span className="bk-muted">{isWeekly ? (shown.day ?? "—") : isMonthly ? `day ${shown.dayOfMonth ?? 1} of month` : "Daily"} · {shown.at}</span>
                      )}
                    </td>
                    <td data-th="Time (KWT)" className="bk-muted">{shown.at}</td>
                    <td data-th="Next execution" className="bk-muted">{next ? kwtShort(next) : "—"}</td>
                    <td data-th="Last execution" className="bk-muted">{last ? `${kwtShort(last.at)} · ${((last.durationMs ?? 0) / 1000).toFixed(1)}s` : "no run recorded"}</td>
                    <td data-th="Last result">
                      {last ? (last.verified ? <Badge tone="ok">✓ Verified</Badge> : <Badge tone="muted">Exit 0</Badge>) : <Badge tone="muted">no run</Badge>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="bk-note">
          Timezone: Asia/Kuwait. Saved changes update the authoritative configuration file; the application scheduler re-reads it every minute and its heartbeat confirms pickup (shown above after saving). Last executions come from the real PostgreSQL job history.
        </p>
      </Card>
    </div>
  );
}

/* ==================== Recovery points tab ==================== */

interface RecoveryPoint {
  backupId: string; tier: string; type: string; createdAt: string | null;
  sizeBytes: number; sha256Ok: boolean; manifestOk: boolean;
  manifest: { sourceDbHost?: string; encryption?: string; integrityCheck?: string } | null;
}

/* ---------- calendar-based date filter (Asia/Kuwait, UTC+03) ----------
   All filtering operates on each recovery point's authoritative creation
   timestamp (manifest completedAt → startedAt, mtime fallback) converted to
   the Asia/Kuwait wall clock.

   Week convention: ISO Monday–Sunday weeks that cross month and year
   boundaries. The Year/Month/Week dropdowns are dependent:
     Year → Month → Week (each ISO week intersecting the selected month).
   Selecting a month shows all ISO weeks intersecting that month.
   Selecting a week filters the entire ISO week (which may include days from
   the previous or next month). */

/** Kuwait wall-clock "YYYY-MM-DD" of an ISO instant (Asia/Kuwait = UTC+03). */
function kuwaitDay(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleString("en-CA", { timeZone: "Asia/Kuwait", year: "numeric", month: "2-digit", day: "2-digit" });
}

type DateFilterMode = "off" | "day" | "week" | "month" | "year";
interface DateFilter { mode: DateFilterMode; start: string; end: string }

const WEEKDAYS_LONG = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** ISO week number of a calendar date (at UTC noon to avoid boundary shifts). */
function isoWeekNum(d: Date): { year: number; week: number } {
  const thu = new Date(d);
  thu.setUTCDate(thu.getUTCDate() + 3 - ((d.getUTCDay() + 6) % 7)); // Thursday of this week
  const jan1 = new Date(Date.UTC(thu.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((thu.getTime() - jan1.getTime()) / 86400000 + jan1.getUTCDay() + 1) / 7);
  return { year: thu.getUTCFullYear(), week };
}

function isoWeeksForMonth(year: number, month1: number) {
  const first = new Date(Date.UTC(year, month1 - 1, 1, 12));
  const lastDay = new Date(Date.UTC(year, month1, 0)).getUTCDate();
  const last = new Date(Date.UTC(year, month1 - 1, lastDay, 12));
  // find Monday on or before the 1st
  const firstDow = (first.getUTCDay() + 6) % 7;
  const week1Mon = new Date(first);
  week1Mon.setUTCDate(first.getUTCDate() - firstDow);
  // find Sunday on or after the last day
  const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const lastDow = (last.getUTCDay() + 6) % 7;
  const lastWeekSun = new Date(last);
  lastWeekSun.setUTCDate(last.getUTCDate() + (6 - lastDow));
  const out: { label: string; n: number; startLabel: string; endLabel: string; start: string; end: string; weekNum: number }[] = [];
  let cursor = new Date(week1Mon);
  while (cursor <= lastWeekSun) {
    const ws = new Date(cursor);
    const we = new Date(cursor);
    we.setUTCDate(we.getUTCDate() + 6);
    const { year: isoYr, week } = isoWeekNum(ws);
    const fmtDay = (d: Date) => `${WEEKDAYS_LONG[(d.getUTCDay() + 6) % 7]}, ${d.getUTCDate()} ${MONTHS_SHORT[d.getUTCMonth()]}`;
    out.push({
      label: `Week ${week} — ${fmtDay(ws)} – ${fmtDay(we)}`,
      n: week,
      startLabel: fmtDay(ws),
      endLabel: fmtDay(we),
      start: `${ws.getUTCFullYear()}-${String(ws.getUTCMonth() + 1).padStart(2, "0")}-${String(ws.getUTCDate()).padStart(2, "0")}`,
      end: `${we.getUTCFullYear()}-${String(we.getUTCMonth() + 1).padStart(2, "0")}-${String(we.getUTCDate()).padStart(2, "0")}`,
      weekNum: week,
    });
    cursor = new Date(we);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

function ordinal(n: number): string {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

export function RecoveryPoints({ onRestore }: { onRestore: (p: RecoveryPoint) => void }) {
  const [points, setPoints] = useState<RecoveryPoint[] | null>(null);
  const [err, setErr] = useState("");
  const [tierFilter, setTierFilter] = useState<"all" | "daily" | "weekly" | "monthly">("all");
  const [open, setOpen] = useState<string | null>(null);
  const [filter, setFilter] = useState<DateFilter>({ mode: "off", start: "", end: "" });
  const [visible, setVisible] = useState(30);
  const load = useCallback(() => {
    fetch("/api/admin/backup/restore", { credentials: "same-origin", cache: "no-store" })
      .then((r) => r.json())
      .then((d) => { if (d.success) setPoints(d.data.points); else setErr(d.error || "Failed to load recovery points."); })
      .catch(() => setErr("Network error."));
  }, []);
  useEffect(load, [load]);

  // available years from the actual recovery-point dataset (Kuwait wall dates)
  // plus the current year so users can always filter to recent dates
  const years = useMemo(() => {
    const s = new Set<string>();
    (points ?? []).forEach((p) => { const y = kuwaitDay(p.createdAt).slice(0, 4); if (y) s.add(y); });
    const curYear = new Date().toLocaleString("en-CA", { timeZone: "Asia/Kuwait", year: "numeric" });
    s.add(curYear);
    return [...s].sort().reverse();
  }, [points]);
  const [selYear, setSelYear] = useState<string>("");
  const [selMonth, setSelMonth] = useState<string>(""); // "01".."12" or "" = whole year
  const [selWeek, setSelWeek] = useState<string>("");   // ISO week start "YYYY-MM-DD" or "" = all weeks

  // month/week dropdown options depend on the selected year
  const month1Num = selMonth ? Number(selMonth) : 0;
  const isoWeeks = useMemo(() => {
    if (!selYear || !selMonth) return [];
    return isoWeeksForMonth(Number(selYear), Number(selMonth));
  }, [selYear, selMonth]);

  function setYearFilter(v: string) {
    setSelYear(v); setSelMonth(""); setSelWeek("");
    if (!v) { setFilter({ mode: "off", start: "", end: "" }); return; }
    setFilter({ mode: "year", start: `${v}-01-01`, end: `${v}-12-31` });
  }
  function setMonthFilter(v: string) {
    setSelMonth(v); setSelWeek("");
    if (!v) { setFilter({ mode: "year", start: `${selYear}-01-01`, end: `${selYear}-12-31` }); return; }
    setFilter({ mode: "month", start: `${selYear}-${v}-01`, end: `${selYear}-${v}-31` });
  }
  function setWeekFilter(v: string) {
    setSelWeek(v);
    if (!v) { setFilter({ mode: "month", start: `${selYear}-${selMonth}-01`, end: `${selYear}-${selMonth}-31` }); return; }
    const w = isoWeeks.find((x) => x.start === v);
    if (w) setFilter({ mode: "week", start: w.start, end: w.end });
  }
  function setDayFilter(v: string) {
    if (!v) { setFilter({ mode: "off", start: "", end: "" }); return; }
    setFilter({ mode: "day", start: v, end: v });
  }
  function clearAllFilters() {
    setFilter({ mode: "off", start: "", end: "" });
    setSelYear(""); setSelMonth(""); setSelWeek("");
  }

  const inDateFilter = (p: RecoveryPoint): boolean => {
    if (filter.mode === "off") return true;
    const ymd = kuwaitDay(p.createdAt);
    if (!ymd) return false;
    return ymd >= filter.start && ymd <= filter.end;
  };
  const filtered = (points ?? []).filter((p) => (tierFilter === "all" || p.tier === tierFilter) && inDateFilter(p));
  const filterActive = filter.mode !== "off";
  const filterLabel = filterActive
    ? filter.mode === "day" ? `Day: ${filter.start}`
    : filter.mode === "week" ? `Week: ${filter.start} – ${filter.end}`
    : filter.mode === "month" ? `Month: ${filter.start.slice(0, 7)}`
    : `Year: ${filter.start.slice(0, 4)}`
    : "";

  return (
    <div className="bk-root">
      <Card
        title="Recovery Points"
        icon={<IconLayers />}
      >
        <div className="bk-chiprow">
          {(["all", "daily", "weekly", "monthly"] as const).map((f) => (
            <button key={f} onClick={() => setTierFilter(f)} className={`bk-chip${tierFilter === f ? " bk-chip-active" : ""}`}>{f === "all" ? "All" : f.charAt(0).toUpperCase() + f.slice(1)}</button>
          ))}
          <span className="bk-spacer" />
          <span className="bk-muted" style={{ fontSize: 12.5 }}>{filtered.length} of {points?.length ?? 0} recovery points · newest first</span>
        </div>

        {/* date filter row: Year / Month / Week dropdowns + Day input + Clear */}
        <div className="bk-chiprow" style={{ alignItems: "center", gap: 8 }}>
          <span className="bk-muted" style={{ fontSize: 12.5 }}>Date filter:</span>
          <select className="bk-input" value={selYear} onChange={(e) => setYearFilter(e.target.value)} aria-label="Year" style={{ width: 100 }}>
            <option value="">Year — all</option>
            {years.map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
          <select className="bk-input" value={selMonth} onChange={(e) => setMonthFilter(e.target.value)} aria-label="Month" style={{ width: 130 }} disabled={!selYear}>
            <option value="">Month — all</option>
            {MONTHS_LONG.map((m, i) => <option key={m} value={String(i + 1).padStart(2, "0")}>{m}</option>)}
          </select>
          <select className="bk-input" value={selWeek} onChange={(e) => setWeekFilter(e.target.value)} aria-label="Week" style={{ width: 300, maxWidth: "42vw" }} disabled={!selMonth}>
            <option value="">All Weeks</option>
            {isoWeeks.map((w, i) => <option key={w.start} value={w.start}>{weekOptionLabel(w)}</option>)}
          </select>
          <input type="date" className="bk-input" value={filter.mode === "day" ? filter.start : ""} onChange={(e) => setDayFilter(e.target.value)} aria-label="Specific day" style={{ width: 160 }} title="Filter by a specific day (Asia/Kuwait)" />
          {filterActive && (
            <button className="bk-chip" onClick={clearAllFilters}>✕ Clear — {filterLabel}</button>
          )}
        </div>
        {filter.mode === "week" && filter.start && filter.end && (
          <p className="bk-note" style={{ marginTop: -4 }}>Selected ISO week: {filter.start} → {filter.end} (Monday–Sunday, Asia/Kuwait calendar dates).</p>
        )}

        {err && <p className="bk-err">{err}</p>}
        {!points && !err && <p className="bk-muted">Loading…</p>}
        {points && filtered.length === 0 && (
          <p className="bk-muted">
            {filterActive
              ? `No recovery points ${filter.mode === "day" ? "on" : "in"} the selected ${filter.mode} (${filter.start}${filter.mode !== "day" && filter.mode !== "year" ? ` → ${filter.end}` : ""}).`
              : "No recovery points match the selected tier."}
          </p>
        )}
        {filtered.slice(0, visible).map((p) => {
          const verified = p.sha256Ok && p.manifestOk;
          // generic encryption status only — the algorithm/implementation is
          // deliberately not shown anywhere in this interface
          const encStatus = p.manifest?.encryption ? (verified ? "Encrypted · verified" : "Encrypted") : "Verification unavailable";
          const integrity = p.manifest?.integrityCheck ?? "unavailable";
          return (
            <div key={p.backupId}>
              <div className="bk-rp">
                <span className="bk-rp-ic"><IconDatabase /></span>
                <div style={{ minWidth: 0 }}>
                  <div className="bk-rp-name" style={{ textTransform: "capitalize" }}>{p.tier} backup</div>
                  <div className="bk-rp-sub">{kwt(p.createdAt)} · {p.type}</div>
                </div>
                <span className="bk-rp-size">{kb(p.sizeBytes)}</span>
                {verified ? <Badge tone="ok">✓ Verified</Badge> : <Badge tone="crit">Unverified</Badge>}
                <Badge tone={p.manifest?.encryption ? "blue" : "muted"}>{encStatus}</Badge>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="bk-btn bk-btn-sm" onClick={() => setOpen(open === p.backupId ? null : p.backupId)}>Details</button>
                  <button className="bk-btn bk-btn-sm" onClick={() => verified && onRestore(p)} disabled={!verified}>Restore…</button>
                </div>
              </div>
              {open === p.backupId && (
                <div className="bk-details">
                  <p><b>Archive:</b> {p.backupId}.dump.enc · {(p.sizeBytes / 1024).toFixed(0)} KB</p>
                  <p><b>Created:</b> {kwt(p.createdAt)}</p>
                  <p><b>Source database:</b> {p.manifest?.sourceDbHost ?? "unavailable"}</p>
                  <p><b>Encryption:</b> {p.manifest?.encryption ? (verified ? "Encrypted — verification passed" : "Encrypted — verification unavailable") : "Verification unavailable"}</p>
                  <p><b>Integrity check:</b> {integrity === "unavailable" ? "unavailable" : "Passed at backup time and re-verified against the actual bytes on every load"}</p>
                  <p><b>SHA-256 (server-verified now):</b> {p.sha256Ok ? "matches sidecar" : "MISMATCH or missing sidecar — do not restore from this archive"}</p>
                  <p><b>Manifest:</b> {p.manifestOk ? "present and consistent" : "missing or inconsistent"}</p>
                </div>
              )}
            </div>
          );
        })}
        {filtered.length > visible && (
          <button className="bk-btn bk-btn-sm" style={{ marginTop: 10 }} onClick={() => setVisible(visible + 30)}>Show more ({filtered.length - visible} remaining)</button>
        )}
        <p className="bk-note">Verification is recomputed server-side on every load from the actual archive bytes, its SHA-256 sidecar and its manifest. Restore is enabled only for fully verified recovery points. Dates are Asia/Kuwait (UTC+03).</p>
      </Card>
    </div>
  );
}
/* ==================== Restore wizard ==================== */

interface Impact {
  activeDatabase: string; restoreTarget: string; backupCreatedAt: string | null;
  recoveryPointAgeHours: number | null; replacedData: string; dataLossWindow: string;
  downtime: string; preRestoreSafetyBackup: string;
}

export function RestoreWizard({ point, onClose, onDone }: { point: RecoveryPoint; onClose: () => void; onDone: (ok: boolean, text: string) => void }) {
  const [step, setStep] = useState(1);
  const [scope, setScope] = useState(point.type === "images" ? "images" : "database");
  const [impact, setImpact] = useState<Impact | null>(null);
  const [token, setToken] = useState("");
  const [confirmText, setConfirmText] = useState("");
  const [busy, setBusy] = useState(false);
  const steps = ["Select", "Scope", "Impact", "Authorize", "Execute"];
  async function preflight() {
    setBusy(true);
    try {
      const res = await fetch("/api/admin/backup/restore", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ action: "preflight", backupId: point.backupId, scope }) });
      const d = await res.json();
      if (!d.success) throw new Error(d.error || `HTTP ${res.status}`);
      setImpact(d.data.impact); setToken(d.data.token); setStep(3);
    } catch (e) { onDone(false, (e as Error).message); } finally { setBusy(false); }
  }
  async function execute() {
    setBusy(true);
    try {
      const res = await fetch("/api/admin/backup/restore", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ action: "execute", backupId: point.backupId, scope, token, confirm: confirmText }) });
      const d = await res.json();
      if (!d.success) throw new Error(d.error || `HTTP ${res.status}`);
      setStep(5);
      onDone(true, `Restoration complete (operation ${d.data.opId}). Verify the website before resuming.`);
    } catch (e) { onDone(false, `Restoration failed: ${(e as Error).message}`); } finally { setBusy(false); }
  }
  return (
    <div className="bk-root">
      <div className="bk-modal-overlay" role="dialog" aria-modal="true">
        <div className="bk-modal">
          <div className="bk-rowstack">
            <h3>Restore wizard</h3>
            <span className="bk-spacer" />
            <button className="bk-btn bk-btn-sm" onClick={onClose} aria-label="Close">✕</button>
          </div>
          <div className="bk-steps">
            {steps.map((s, i) => <i key={s} className={`${i + 1 <= step ? "bk-done" : ""} ${i === 3 ? "bk-step-danger" : ""}`} title={s} />)}
          </div>
          <p className="bk-muted" style={{ margin: "2px 0 12px", fontSize: 12.5 }}>Step {step}/5 — {steps[step - 1]}</p>

          {step === 1 && (
            <div>
              <div className="bk-details">
                <p><b>Recovery point:</b> {point.backupId}</p>
                <p><b>Created:</b> {kwt(point.createdAt)} · {point.tier} · {kb(point.sizeBytes)}</p>
                <p><b>Verification:</b> {point.sha256Ok && point.manifestOk ? "SHA-256 + manifest verified" : "NOT verified"}</p>
              </div>
              <div className="bk-rowstack" style={{ marginTop: 12 }}>
                <span className="bk-spacer" />
                <button className="bk-btn bk-btn-primary" onClick={() => setStep(2)}>Continue</button>
              </div>
            </div>
          )}
          {step === 2 && (
            <div>
              {["database", "images", "full"].filter((s) => (point.type === "images") === (s === "images")).map((s) => (
                <label key={s} className="bk-rp" style={{ cursor: "pointer", border: `1px solid ${scope === s ? "#bfdbfe" : "#e2e8f0"}`, borderRadius: 10, marginBottom: 8, background: scope === s ? "#eff6ff" : "#fff" }}>
                  <input type="radio" name="bk-scope" checked={scope === s} onChange={() => setScope(s)} />
                  <div>
                    <div className="bk-rp-name">{s === "database" ? "Database only" : s === "images" ? "Product images only" : "Full recovery (database + images)"}</div>
                    <div className="bk-rp-sub">{s === "database" ? "Restores the active PostgreSQL database after a safety backup" : s === "images" ? "Overwrites image files present in the archive" : "Database and product images"}</div>
                  </div>
                </label>
              ))}
              <div className="bk-rowstack" style={{ marginTop: 12 }}>
                <button className="bk-btn bk-btn-sm" onClick={() => setStep(1)}>Back</button>
                <span className="bk-spacer" />
                <button className="bk-btn bk-btn-primary" onClick={() => setStep(3)}>Continue</button>
              </div>
            </div>
          )}
          {step === 3 && (
            <div>
              {!impact ? (
                <div className="bk-rowstack">
                  <button className="bk-btn bk-btn-primary" onClick={preflight} disabled={busy}>{busy ? "Analyzing impact…" : "Fetch impact analysis"}</button>
                  <button className="bk-btn bk-btn-sm" onClick={() => setStep(2)}>Back</button>
                </div>
              ) : (
                <>
                  <div className="bk-impact">
                    <b style={{ color: "#b45309" }}>⚠️ This overwrites the ACTIVE database.</b>
                    <ul>
                      <li>Active database: <b>{impact.activeDatabase}</b></li>
                      <li>Backup created: {kwt(impact.backupCreatedAt)} ({impact.recoveryPointAgeHours} h old)</li>
                      <li>Potential data loss: <b>{impact.dataLossWindow}</b></li>
                      <li>Downtime: {impact.downtime}</li>
                      <li>Safety: {impact.preRestoreSafetyBackup}</li>
                    </ul>
                  </div>
                  <div className="bk-rowstack" style={{ marginTop: 12 }}>
                    <button className="bk-btn bk-btn-sm" onClick={() => setStep(2)}>Back</button>
                    <span className="bk-spacer" />
                    <button className="bk-btn bk-btn-danger" onClick={() => setStep(4)}>I have read the impact — continue</button>
                  </div>
                </>
              )}
            </div>
          )}
          {step === 4 && (
            <div>
              <div className="bk-warnbox">Destructive action. This replaces active data and is recorded in the audit log under your administrator identity.</div>
              <p style={{ fontSize: 13, color: "#64748b", margin: "10px 0 4px" }}>
                Type <code style={{ background: "#f1f5f9", borderRadius: 5, padding: "1px 6px" }}>RESTORE NOW</code> to authorize. The one-time authorization token from the impact review expires in 10 minutes.
              </p>
              <input className="bk-input" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} style={{ width: 240 }} aria-label="Confirmation phrase" />
              <div className="bk-rowstack" style={{ marginTop: 14 }}>
                <button className="bk-btn bk-btn-sm" onClick={() => setStep(3)}>Back</button>
                <span className="bk-spacer" />
                <button className="bk-btn bk-btn-danger" onClick={execute} disabled={busy || confirmText !== "RESTORE NOW"}>{busy ? "Restoring…" : "Execute restoration"}</button>
              </div>
            </div>
          )}
          {step === 5 && <div className="bk-okbox">Restoration executed. Check the result message and the audit log before resuming normal operation.</div>}
        </div>
      </div>
    </div>
  );
}

/* ==================== Activity tab ==================== */

interface ActivityRow { id: number; createdAt: string; action: string; detail: string; actor: string }

export function BackupActivity() {
  const [rows, setRows] = useState<ActivityRow[] | null>(null);
  const [filter, setFilter] = useState("");
  const [q, setQ] = useState("");
  const load = useCallback(() => {
    fetch("/api/admin/backup/activity", { credentials: "same-origin", cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setRows(d.success ? d.data : []))
      .catch(() => setRows([]));
  }, []);
  useEffect(load, [load]);
  const filtered = (rows ?? []).filter((r) => (!filter || r.action.toLowerCase().includes(filter.toLowerCase())) && (!q || (r.detail + r.action + r.actor).toLowerCase().includes(q.toLowerCase())));
  const quickFilters = ["", "BACKUP_RESTORE", "BACKUP_SCHEDULE", "BACKUP_RUN_NOW", "BACKUP_ENABLED", "BACKUP_DISABLED", "BACKUP_TIME"];
  return (
    <div className="bk-root">
      <Card title="Activity & audit trail" icon={<IconPulse />}
        action={<input className="bk-input" placeholder="Search…" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 200 }} />}>
        <div className="bk-chiprow">
          {quickFilters.map((f) => (
            <button key={f || "all"} onClick={() => setFilter(f)} className={`bk-chip${filter === f ? " bk-chip-active" : ""}`}>{f || "All"}</button>
          ))}
        </div>
        <div className="bk-table-wrap">
          <table className="bk-table">
            <thead><tr><th>Timestamp (KWT)</th><th>Operation</th><th>Details</th><th>Administrator</th></tr></thead>
            <tbody>
              {rows === null && <tr><td colSpan={4} className="bk-muted">Loading…</td></tr>}
              {rows !== null && filtered.length === 0 && <tr><td colSpan={4} className="bk-muted">No matching activity recorded.</td></tr>}
              {filtered.map((r) => (
                <tr key={r.id}>
                  <td data-th="Timestamp" className="bk-muted">{kwt(r.createdAt)}</td>
                  <td data-th="Operation"><span className="bk-feed-action">{r.action}</span></td>
                  <td data-th="Details" style={{ whiteSpace: "normal", wordBreak: "break-word" }}>{r.detail}</td>
                  <td data-th="Administrator" className="bk-muted">{r.actor || "system"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="bk-note">Credentials, tokens, database URLs and encryption material are never recorded in the audit trail.</p>
      </Card>
    </div>
  );
}

/* ==================== Advanced / health details ==================== */

export function BackupHealthDetails() {
  const { d } = useOverview(60_000);
  const { d: rt } = useRuntime(30_000);
  return (
    <div className="bk-root">
      <Card title="Diagnostics" icon={<IconGear />}>
        {!d && <p className="bk-muted">Loading…</p>}
        {d && (
          <div className="bk-details">
            <p><b>Health report generated:</b> {d.health?.generatedAt ? kwt(d.health.generatedAt) : "unavailable"}</p>
            <p><b>Scheduling authority:</b> application-managed scheduler and worker (PostgreSQL queue) — no Windows Task Scheduler dependency.</p>
            <p><b>Scheduler heartbeat:</b> {rt?.heartbeat?.[0] ? `${rt.heartbeat[0].host} · pid ${rt.heartbeat[0].pid} · ${rt.heartbeat[0].version} · beat ${rt.heartbeat[0].beatAgeSeconds}s ago · config loaded ${rt.heartbeat[0].configSavedAt ? kwt(rt.heartbeat[0].configSavedAt) : "—"}` : "unavailable"}</p>
            <p><b>Last off-site sync line:</b> <span style={{ wordBreak: "break-all" }}>{d.syncLast.line}</span></p>
            {d.health?.database?.lastFailure && <p style={{ color: "#dc2626" }}><b>Last DB failure:</b> {d.health.database.lastFailure}</p>}
            {d.health?.imageBackup?.lastFailure && <p style={{ color: "#dc2626" }}><b>Last image failure:</b> {d.health.imageBackup.lastFailure}</p>}
          </div>
        )}
      </Card>
    </div>
  );
}

/* keep a GlassPanel export for any legacy importers */
export function GlassPanel({ title, right, children, className = "" }: { title?: string; right?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <div className="bk-root">
      <section className={`bk-card ${className}`}>
        {title && <div className="bk-card-title"><h3>{title}</h3>{right}</div>}
        {children}
      </section>
    </div>
  );
}
