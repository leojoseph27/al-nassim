"use client";

import { useEffect, useState } from "react";

/**
 * ADMIN-only monitoring page (server gate: middleware admin allowlist;
 * data gate: /api/admin/monitoring requireAdmin). Shows app/database/
 * WhatsApp/backup status, recent monitoring alerts and rate-limit blocks.
 * No secrets, no customer data.
 */
export default function MonitoringPage() {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);

  function load() {
    fetch("/api/admin/monitoring", { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status === 403 ? "Forbidden" : "Unavailable"))))
      .then((d) => { setData(d.data); setLoaded(true); })
      .catch((e) => { setError(e.message); setLoaded(true); });
  }
  useEffect(load, []);
  useEffect(() => { const t = setInterval(load, 30000); return () => clearInterval(t); }, []);

  const card = "bg-white rounded-xl shadow-sm border border-gray-100 p-4";
  const dot = (ok: boolean) => `inline-block h-2.5 w-2.5 rounded-full ${ok ? "bg-green-500" : "bg-red-500"} mr-2`;

  return (
    <div className="min-h-screen bg-gray-50">
    <section className="space-y-4">
      <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-5">
        <h2 className="text-sm font-bold uppercase tracking-widest text-gray-700">Monitoring</h2>
        <p className="text-xs text-gray-400 mt-0.5">Administrator-only status · refreshes every 30 s</p>
        {error && <p className="text-red-600 text-sm mt-3">{error}</p>}
        {!loaded && <p className="text-gray-400 text-sm py-4">Loading…</p>}
      </div>

      {data && (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className={card}>
              <h3 className="font-semibold text-gray-900 mb-2">Database</h3>
              <p className="text-sm"><span className={dot(data.database.ok)} />{data.database.ok ? "Reachable" : "UNREACHABLE"} {data.database.latencyMs != null && <span className="text-gray-400">({data.database.latencyMs} ms)</span>}</p>
              {data.database.error && <p className="text-xs text-red-600 mt-1">{data.database.error}</p>}
            </div>
            <div className={card}>
              <h3 className="font-semibold text-gray-900 mb-2">WhatsApp service</h3>
              <p className="text-sm"><span className={dot(data.whatsapp.connected)} />{data.whatsapp.connected ? "Connected" : `Not connected (${data.whatsapp.state})`}</p>
              <p className="text-xs text-gray-400 mt-1">Service reachable: {String(data.whatsapp.serviceUp)}</p>
            </div>
            <div className={card}>
              <h3 className="font-semibold text-gray-900 mb-2">Database backup</h3>
              {data.backups.newestArchive ? (
                <p className="text-sm">
                  Newest: <span className="font-mono text-xs">{data.backups.newestArchive}</span>
                  <span className="text-gray-400"> · {data.backups.ageHours} h old</span>
                  {data.backups.ageHours > 26 && <span className="text-red-600 font-semibold"> · OVERDUE</span>}
                </p>
              ) : (
                <p className="text-sm text-gray-500">No archive found on this host.</p>
              )}
              {data.backups.syncLogTail && <p className="text-xs text-gray-400 mt-1 break-all">sync: {data.backups.syncLogTail}</p>}
              <p className="text-xs text-gray-400 mt-1">{data.backups.taskHint}</p>
            </div>
            <div className={card}>
              <h3 className="font-semibold text-gray-900 mb-2">Application</h3>
              <p className="text-sm text-gray-600">Uptime: {Math.floor(data.app.uptimeSeconds / 60)} min</p>
              <p className="text-sm text-gray-600">Captured errors: {Object.keys(data.app.errors).length === 0 ? "none" : JSON.stringify(data.app.errors)}</p>
              <p className="text-sm text-gray-600">Rate-limit blocks (10 min): {data.security.rateLimitBlocks10min}</p>
            </div>
          </div>

          <div className={card}>
            <h3 className="font-semibold text-gray-900 mb-2">Security counters (this instance)</h3>
            {Object.keys(data.security.counters).length === 0 ? (
              <p className="text-sm text-gray-500">No security events counted since last restart.</p>
            ) : (
              <ul className="text-sm text-gray-700 space-y-0.5">
                {Object.entries(data.security.counters).map(([k, v]) => <li key={k}>{k}: <b>{v as number}</b></li>)}
              </ul>
            )}
          </div>

          <div className={card}>
            <h3 className="font-semibold text-gray-900 mb-2">Recent monitoring alerts</h3>
            {data.alertsRecent.length === 0 ? (
              <p className="text-sm text-gray-500">No monitoring alerts recorded.</p>
            ) : (
              <ul className="text-sm text-gray-700 space-y-1">
                {data.alertsRecent.map((a: any, i: number) => (
                  <li key={i}>
                    <span className="font-mono text-xs text-gray-500">{new Date(a.createdAt).toLocaleString()}</span>{" "}
                    <span className="font-semibold">{a.action}</span> — <span className="text-gray-600">{a.detail}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
    </div>
  );
}
