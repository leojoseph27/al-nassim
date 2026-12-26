// AL-NASSIM backup capacity monitor — read-only.
//
// Reports total/used/free, utilisation percent, and projected days-to-full
// based on average archive growth, for registered devices (real or simulated)
// and the local backup directory. Thresholds: 70% warning, 85% action, 95%
// critical. NEVER deletes anything; when storage is full it produces a report
// for administrator review instead.
//
// Usage:
//   node nassim-capacity-monitor.mjs                     (local dir + real devices)
//   node nassim-capacity-monitor.mjs --simulate <dir> --role PRIMARY

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { loadConfig, resolveDevice, freeBytes, listVerifiedArchives, log } from "./nassim-drive-common.mjs";

function arg(name, def = null) {
  const i = process.argv.indexOf("--" + name);
  return i > -1 ? process.argv[i + 1] : def;
}

const THRESHOLDS = { warning: 70, action: 85, critical: 95 };

function verdict(percent) {
  if (percent >= THRESHOLDS.critical) return "CRITICAL — capacity nearly exhausted; expansion required (do NOT auto-delete history)";
  if (percent >= THRESHOLDS.action) return "ACTION REQUIRED — plan retention review or larger device";
  if (percent >= THRESHOLDS.warning) return "WARNING — monitor growth";
  return "OK";
}

async function main() {
  const simulateRoot = arg("simulate");
  const role = arg("role", "PRIMARY");
  const out = [];

  // local backup directory baseline
  const local = await freeBytes({ mode: "simulate", identity: { capacityBytes: 0 }, root: "C:\\AL-NASSIM-Backups" }).catch(() => null);
  const archives = await listVerifiedArchives();
  const usedLocal = local ? local.used : 0;
  console.log(`Local backup dir (C:\\AL-NASSIM-Backups): ${(usedLocal / 1e6).toFixed(1)} MB used; DB archives: ${archives.db.length}, image archives: ${archives.images.length}`);
  const dbNewest = archives.db[archives.db.length - 1];
  const imgNewest = archives.images[archives.images.length - 1];
  console.log(`Latest DB archive: ${dbNewest ? `${dbNewest.file} (${(dbNewest.size / 1024).toFixed(0)} KB, age ${((Date.now() - dbNewest.mtime) / 3600000).toFixed(1)} h)` : "NONE — backup failure?"}`);
  console.log(`Latest image archive: ${imgNewest ? `${imgNewest.file} (${(imgNewest.size / 1e6).toFixed(1)} MB, age ${((Date.now() - imgNewest.mtime) / 3600000).toFixed(1)} h)` : "NONE"}`);

  if (simulateRoot || role) {
    try {
      const dev = await resolveDevice(role, simulateRoot);
      const free = await freeBytes(dev);
      const pct = ((free.used / free.total) * 100).toFixed(1);
      // projection: average bytes/day from the local archives over the last 30 days
      const dailyDb = archives.db.length ? archives.db.reduce((s, a) => s + a.size, 0) / Math.max(archives.db.length, 1) : 0;
      const dailyImg = archives.images.length ? archives.images.reduce((s, a) => s + a.size, 0) / Math.max(archives.images.length, 1) : 0;
      // GFS steady-state keeps 7 daily + 8 weekly + 12 monthly ≈ 27 points, but
      // daily growth during the first year is closer to one point per day:
      const perDay = dailyDb + dailyImg;
      const daysToFull = perDay > 0 ? Math.floor(free.free / perDay) : "n/a";
      const gfsSteady = perDay * 27;
      console.log(`\nDevice ${role}${simulateRoot ? " (SIMULATED)" : ""}: total ${(free.total / 1e12).toFixed(2)} TB, used ${(free.used / 1e9).toFixed(2)} GB, free ${(free.free / 1e9).toFixed(1)} GB → ${pct}% — ${verdict(Number(pct))}`);
      console.log(`Average archive size/day: DB ${(dailyDb / 1024).toFixed(0)} KB + images ${(dailyImg / 1e6).toFixed(1)} MB = ${(perDay / 1e6).toFixed(1)} MB`);
      console.log(`Projected days until full at current sizes (linear, no GFS pruning): ${daysToFull}`);
      console.log(`GFS steady-state footprint (27 recovery points): ~${(gfsSteady / 1e9).toFixed(2)} GB per drive`);
      out.push({ role, pct: Number(pct), verdict: verdict(Number(pct)), perDay, daysToFull, gfsSteady });
    } catch (e) {
      console.log(`Device ${role}: ${e.message}`);
    }
  }

  fs.mkdirSync(process.env.BACKUP_LOG_DIR || "C:\\AL-NASSIM-Backups\\logs", { recursive: true });
  log("capacity-monitor.log", `checked: ${JSON.stringify(out)}`);
}

main().catch((e) => { console.error("FAILED:", e.message || e); process.exit(1); });
