// AL-NASSIM drive synchronization — copies verified archives from
// C:\AL-NASSIM-Backups to a registered device (Drive A working copy or
// Drive B offline recovery copy).
//
// Guarantees:
//   - device identity verified before ANY write (never trust a drive letter)
//   - refuses unregistered/unapproved devices
//   - never deletes anything from the target (Drive B never mirrors deletions)
//   - ALREADY SYNCED idempotency; SYNC CONFLICT refusal on content mismatch
//   - checksum verification before and after copy; atomic rename
//   - free-space check with safety margin; dry-run mode
//   - manifest of synced files kept on the device (reports/sync-manifest.json)
//
// Usage:
//   node nassim-drive-sync.mjs --role PRIMARY
//   node nassim-drive-sync.mjs --role OFFLINE_RECOVERY [--dry-run]
//   node nassim-drive-sync.mjs --role PRIMARY --simulate <dir> --source <dir>

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { loadConfig, resolveDevice, listVerifiedArchives, safeCopyToDrive, log, now, sha256File, BACKUP_SOURCE_DIR } from "./nassim-drive-common.mjs";

function arg(name, def = null) {
  const i = process.argv.indexOf("--" + name);
  return i > -1 ? process.argv[i + 1] : def;
}

async function main() {
  const role = arg("role");
  if (!["PRIMARY", "OFFLINE_RECOVERY", "PRIMARY_SIMULATED", "OFFLINE_RECOVERY_SIMULATED"].includes(role)) throw new Error("--role must be PRIMARY, OFFLINE_RECOVERY or a *_SIMULATED role");
  const dryRun = process.argv.includes("--dry-run");
  const simulateRoot = arg("simulate");
  const sourceDir = arg("source") || BACKUP_SOURCE_DIR;

  const dev = await resolveDevice(role, simulateRoot);
  if (dev.mode === "real" && dev.cfg.approvedForBackup !== true)
    throw new Error(`DEVICE NOT APPROVED (${role}): initialization done but approvedForBackup is false. Approve after first verification.`);
  if (dev.mode === "simulate" && dev.identity.registered !== true)
    throw new Error(`IDENTITY FAIL (${role})`);

  const manifestDir = path.join(dev.root, "reports");
  const manifestFile = path.join(manifestDir, "sync-manifest.json");
  const manifest = fs.existsSync(manifestFile)
    ? JSON.parse(await fsp.readFile(manifestFile, "utf8"))
    : { device: role, created: now(), synced: {} };

  if (!fs.existsSync(sourceDir)) throw new Error('SOURCE MISSING: ' + sourceDir + ' does not exist — refusing (a missing source must fail, not succeed with zero copies)');
  const archives = await listVerifiedArchives(sourceDir);
  if (!archives.db.length && !archives.images.length)
    throw new Error('SOURCE EMPTY: no verified archives found in ' + sourceDir + ' — refusing (device missing or backup engine failure)');
  const missingSidecars = [...archives.db, ...archives.images].filter((a) => !a.hasSidecar);
  if (missingSidecars.length)
    throw new Error(`REFUSED: ${missingSidecars.length} archive(s) lack .sha256 sidecars — source not fully verified`);
  // integrity check: each sidecar's recorded hash must match the actual file
  for (const a of [...archives.db, ...archives.images]) {
    const sidecar = await fsp.readFile(a.full + ".sha256", "utf8");
    const recorded = sidecar.trim().split(/\s+/)[0].toLowerCase();
    const actual = (await sha256File(a.full)).toLowerCase();
    if (recorded !== actual)
      throw new Error(`REFUSED: integrity check failed for ${a.file} — sidecar hash does not match the archive (possible corruption/tampering)`);
  }

  const groups = [
    ["database", archives.db],
    ["images", archives.images],
  ];
  const results = [];
  for (const [dirName, list] of groups) {
    for (const a of list) {
      const res = await safeCopyToDrive(dev, a.full, path.join(dirName, a.file), { dryRun });
      results.push({ file: a.file, group: dirName, ...res });
      if (res.status === "COPIED") {
        // re-verify the destination sidecar matches what we copied
        const destSidecar = path.join(dev.root, dirName, a.file + ".sha256");
        const srcSidecar = a.full + ".sha256";
        if (fs.existsSync(destSidecar) && fs.existsSync(srcSidecar)) {
          const s = await fsp.readFile(destSidecar, "utf8");
          const t = await fsp.readFile(srcSidecar, "utf8");
          if (s !== t) throw new Error(`SIDECAR MISMATCH for ${a.file} — refusing to record success`);
        }
        manifest.synced[a.file] = { syncedAt: now(), size: a.size, sha256: s0(await sha256File(a.full)), group: dirName };
      } else if (res.status === "ALREADY SYNCED") {
        manifest.synced[a.file] = manifest.synced[a.file] || { syncedAt: now(), size: a.size, group: dirName };
      }
    }
  }
  function s0(x) { return x; }

  const copied = results.filter((r) => r.status === "COPIED");
  const already = results.filter((r) => r.status === "ALREADY SYNCED");
  const would = results.filter((r) => r.status === "WOULD COPY");

  if (!dryRun) {
    fs.mkdirSync(manifestDir, { recursive: true });
    manifest.lastSync = now();
    manifest.lastSyncSummary = { copied: copied.length, alreadySynced: already.length };
    await fsp.writeFile(manifestFile, JSON.stringify(manifest, null, 2));
    // update device registry timestamps
    const cfg = await loadConfig();
    cfg.devices[role].lastSuccessfulSync = now();
    await fsp.writeFile(DEVICES_CONFIG, JSON.stringify(cfg, null, 2));
    const report = { role, simulation: Boolean(simulateRoot), at: now(), copied: copied.map((r) => r.file), alreadySynced: already.map((r) => r.file) };
    await fsp.writeFile(path.join(manifestDir, `sync-report-${Date.now()}.json`), JSON.stringify(report, null, 2));
  }

  log("drive-sync.log", `${role}${simulateRoot ? " SIMULATED" : ""}${dryRun ? " DRY-RUN" : ""}: copied=${copied.length} already=${already.length} wouldCopy=${would.length}`);
  console.log(`${dryRun ? "DRY RUN — " : ""}${role}${simulateRoot ? " (SIMULATED)" : ""}: COPIED ${copied.length}, ALREADY SYNCED ${already.length}${would.length ? `, WOULD COPY ${would.length}` : ""}`);
  for (const r of results) console.log(`  ${r.status}: ${r.file} (${r.size ?? "?"} B)`);
  if (simulateRoot) console.log("SIMULATION — NOT PHYSICAL BACKUP EVIDENCE");
}

main().catch((e) => { console.error("FAILED:", e.message || e); log("drive-sync.log", `FAILED: ${e.message || e}`); process.exit(1); });
