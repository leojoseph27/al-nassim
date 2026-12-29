"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { BackupOverview, BackupSchedule, RecoveryPoints, RestoreWizard, BackupActivity, BackupHealthDetails, GlassPanel } from "./BackupTabSections";
import { IconGrid, IconCalendar, IconLayers, IconPulse, IconGear, IconDatabase, IconPlay, IconShieldCheck, IconRefresh } from "./bk-icons";
import "./backup-redesign.css";

/* Backup & Restore — ADMIN only section. Enterprise redesign (27 Dec 2026):
   header with Run Backup Now / Restore from Backup, icon tab bar, and five
   tabs Overview | Schedule | Recovery Points | Activity | Advanced.
   (The former duplicate "Restore" tab was consolidated into Recovery Points
   — restore actions live directly on each recovery point.)

   All styles are scoped under .bk-root (backup-redesign.css) so nothing
   leaks into other Admin pages. The legacy ZIP product/order export +
   import panels live under Advanced. Active-database restoration runs only
   through the RestoreWizard (opened from a verified recovery point).
   "Run Backup Now" enqueues a real job on the PostgreSQL backup queue
   (verification class — retention disabled for manual runs). */

type Tab = "overview" | "schedule" | "points" | "activity" | "advanced";

interface RecoveryPoint {
  backupId: string; tier: string; type: string; createdAt: string | null;
  sizeBytes: number; sha256Ok: boolean; manifestOk: boolean;
  manifest: { sourceDbHost?: string; encryption?: string; integrityCheck?: string } | null;
}

/* Keep the existing data-export (ZIP) functionality inside Advanced. */
interface RestoreReport {
  productsInArchive?: number;
  ordersInArchive?: number;
  imagesInArchive?: number;
  restorable?: number;
  conflicts: { id?: number; slug?: string; orderNumber?: string; reason: string }[];
  invalid: { index: number; reason: string }[];
  missingCategories?: { slug?: string; categoryId: number }[];
  missingImages?: { product: string; file: string }[];
  itemsWithUnknownProducts?: { orderNumber?: string; productId: number }[];
  securityRestorable?: number;
  created?: number;
  imagesWritten?: number;
  imagesKept?: number;
  itemsCreated?: number;
  historyCreated?: number;
  securityCreated?: number;
}

type Kind = "products" | "orders";

export function BackupTab() {
  const [tab, setTab] = useState<Tab>("overview");
  const [wizardPoint, setWizardPoint] = useState<RecoveryPoint | null>(null);
  const [wizardResult, setWizardResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [runBusy, setRunBusy] = useState(false);
  const [runMsg, setRunMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const tabs: [Tab, string, React.ReactNode][] = [
    ["overview", "Overview", <IconGrid key="i" />],
    ["schedule", "Schedule", <IconCalendar key="i" />],
    ["points", "Recovery Points", <IconLayers key="i" />],
    ["activity", "Activity", <IconPulse key="i" />],
    ["advanced", "Advanced", <IconGear key="i" />],
  ];

  async function runBackupNow() {
    if (runBusy) return;
    if (!confirm("Enqueue an on-demand database backup now? It runs through the real worker; retention is disabled for manual runs.")) return;
    setRunBusy(true); setRunMsg(null);
    try {
      const res = await fetch("/api/admin/backup/run-now", { method: "POST", credentials: "same-origin" });
      const j = await res.json();
      if (j.success) setRunMsg({ ok: true, text: `Backup enqueued (job ${j.data.jobId}) — execution appears in the Overview within ~20 seconds.` });
      else setRunMsg({ ok: false, text: j.error || "Could not enqueue the backup." });
    } catch { setRunMsg({ ok: false, text: "Network error while enqueuing." }); } finally { setRunBusy(false); }
  }

  return (
    <div className="bk-root">
      <div className="bk-header">
        <div>
          <h2>Backup &amp; Restore</h2>
          <p className="bk-subtitle">Manage backups, schedules, recovery points and system restoration. All times shown in Asia/Kuwait.</p>
        </div>
        <div className="bk-header-actions">
          <button className="bk-btn" onClick={runBackupNow} disabled={runBusy}>
            {runBusy ? <IconRefresh /> : <IconPlay />} {runBusy ? "Enqueuing…" : "Run Backup Now"}
          </button>
          <button className="bk-btn bk-btn-primary" onClick={() => { setWizardResult(null); setTab("points"); }}>
            <IconShieldCheck /> Restore from Backup
          </button>
        </div>
      </div>
      {runMsg && <div className={runMsg.ok ? "bk-okbox" : "bk-err"} style={{ marginBottom: 12 }}>{runMsg.text}</div>}
      {wizardResult && <div className={wizardResult.ok ? "bk-okbox" : "bk-err"} style={{ marginBottom: 12 }}>{wizardResult.text}</div>}

      <nav aria-label="Backup sections" className="bk-tabs">
        {tabs.map(([id, label, icon]) => (
          <button key={id} onClick={() => setTab(id)} aria-current={tab === id ? "page" : undefined}
            data-bk-tab={id}
            className={`bk-tab${tab === id ? " bk-active" : ""}`}>
            {icon}{label}
          </button>
        ))}
      </nav>

      {tab === "overview" && <BackupOverview />}
      {tab === "schedule" && <BackupSchedule />}
      {tab === "points" && (
        <RecoveryPoints onRestore={(p) => { setWizardPoint(p); setWizardResult(null); }} />
      )}
      {tab === "activity" && <BackupActivity />}
      {tab === "advanced" && <AdvancedPanel />}

      {wizardPoint && (
        <RestoreWizard
          point={wizardPoint}
          onClose={() => setWizardPoint(null)}
          onDone={(ok, text) => { setWizardResult({ ok, text }); setWizardPoint(null); }}
        />
      )}
    </div>
  );
}

/* ==================== Advanced: legacy ZIP export/import ==================== */

function AdvancedPanel() {
  return (
    <div className="bk-rowstack" style={{ flexDirection: "column", alignItems: "stretch" }}>
      <LegacyZipPanel kind="products" title="Product data export & import (ZIP)" />
      <LegacyZipPanel kind="orders" title="Order data export & import (ZIP)" />
    </div>
  );
}

function LegacyZipPanel({ kind, title }: { kind: Kind; title: string }) {
  const [busy, setBusy] = useState<"" | `backup-${Kind}` | `restore-${Kind}` | `validate-${Kind}`>("");
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [report, setReport] = useState<RestoreReport | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [counts, setCounts] = useState<Record<string, string>>({});
  const input = useRef<HTMLInputElement | null>(null);

  async function downloadBackup() {
    setBusy(`backup-${kind}`);
    setMessage(null);
    try {
      const res = await fetch(`/api/admin/backup/${kind}`, { cache: "no-store" });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
      const blob = await res.blob();
      const filename = (res.headers.get("Content-Disposition") || "").match(/filename="([^"]+)"/)?.[1] ?? `nassim-${kind}-backup.zip`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = filename; a.click();
      URL.revokeObjectURL(url);
      if (kind === "products") setCounts({ products: res.headers.get("X-Product-Count") ?? "?", images: res.headers.get("X-Image-Count") ?? "?", missing: res.headers.get("X-Missing-Image-Count") ?? "?" });
      else setCounts({ orders: res.headers.get("X-Order-Count") ?? "?" });
      setMessage({ kind: "ok", text: `${title} downloaded (${(blob.size / 1024).toFixed(0)} KB).` });
    } catch (err) {
      setMessage({ kind: "error", text: `Backup failed: ${(err as Error).message}` });
    } finally { setBusy(""); }
  }

  async function runRestoreStep(dryRun: boolean) {
    const CHUNK = 4 * 1024 * 1024;
    if (!file) { setMessage({ kind: "error", text: "Choose a backup ZIP file first." }); return; }
    setBusy(dryRun ? `validate-${kind}` : `restore-${kind}`);
    setMessage(null);
    try {
      const uploadId = crypto.randomUUID();
      const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK));
      let lastBody: Response | null = null;
      for (let i = 0; i < totalChunks; i++) {
        const isLast = i === totalChunks - 1;
        const qs = `?uploadId=${uploadId}&chunk=${i}${isLast ? "&last=1" : ""}${isLast && dryRun ? "&dryRun=1" : ""}`;
        const res = await fetch(`/api/admin/restore/${kind}${qs}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file.slice(i * CHUNK, Math.min(file.size, (i + 1) * CHUNK)) });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
        if (isLast) lastBody = res;
      }
      const body = await (lastBody as Response).json();
      if (body.error) throw new Error(body.error);
      const rep = (body.report ?? body.result) as RestoreReport;
      setReport(rep);
      if (!dryRun) {
        setConfirmed(false);
        if (input.current) input.current.value = "";
        setFile(null);
        setMessage({ kind: "ok", text: `Restored ${rep.created ?? 0} records. ${rep.conflicts?.length ?? 0} conflicts skipped.` });
      }
    } catch (err) {
      setMessage({ kind: "error", text: `${dryRun ? "Validation" : "Restore"} failed: ${(err as Error).message}` });
    } finally { setBusy(""); }
  }

  return (
    <section className="bk-card">
      <div className="bk-card-title">
        <h3><IconDatabase />{title}</h3>
        <span className="bk-muted" style={{ fontSize: 12 }}>Non-destructive: existing records are preserved; conflicts skipped.</span>
      </div>
      <div className="bk-rowstack">
        <button onClick={downloadBackup} disabled={busy !== ""} className="bk-btn bk-btn-sm">
          {busy === `backup-${kind}` ? "Preparing…" : `Download ${kind} ZIP`}
        </button>
        {kind === "products" && counts.products && <span className="bk-muted" style={{ fontSize: 12.5 }}>Exported {counts.products} products, {counts.images} images{counts.missing !== "0" ? `, ${counts.missing} MISSING` : ""}.</span>}
        {kind === "orders" && counts.orders && <span className="bk-muted" style={{ fontSize: 12.5 }}>Exported {counts.orders} orders.</span>}
      </div>
      <div style={{ marginTop: 12, borderTop: "1px solid #e2e8f0", paddingTop: 12 }}>
        <input ref={(el) => { input.current = el; }} type="file" accept=".zip" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setReport(null); setConfirmed(false); }} className="bk-input" style={{ padding: "6px" }} />
        <div className="bk-rowstack" style={{ marginTop: 10 }}>
          <button onClick={() => runRestoreStep(true)} disabled={busy !== "" || !file} className="bk-btn bk-btn-sm">{busy === `validate-${kind}` ? "Validating…" : "Validate archive"}</button>
          <button onClick={() => runRestoreStep(false)} disabled={busy !== "" || !file || !report || !confirmed} className="bk-btn bk-btn-sm bk-btn-primary">{busy === `restore-${kind}` ? "Restoring…" : `Import ${kind}`}</button>
        </div>
        {report && (
          <div className="bk-details">
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              <li>Records in archive: {report.productsInArchive ?? report.ordersInArchive ?? 0}</li>
              <li>New records to create: {report.restorable ?? 0}</li>
              <li>Conflicts (preserved, skipped): {report.conflicts?.length ?? 0}</li>
            </ul>
            <label className="bk-rowstack" style={{ marginTop: 8 }}>
              <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
              I confirm I want to import the new records listed above.
            </label>
          </div>
        )}
        {message && <div className={message.kind === "ok" ? "bk-okbox" : "bk-err"} style={{ marginTop: 10 }}>{message.text}</div>}
      </div>
    </section>
  );
}
