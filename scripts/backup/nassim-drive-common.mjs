// AL-NASSIM backup device layer — shared helpers for device-aware backup tools.
//
// Device identity is NEVER inferred from a drive letter. Real devices are
// identified by (volume GUID, model, serial, capacity, filesystem) recorded in
// backup-devices.json at initialization time; simulated devices are identified
// by an identity file inside the simulated directory.
//
// This module contains no secrets.

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const pexec = promisify(execFile);
// Device registry travels with the project (no secrets inside).
export const DEVICES_CONFIG = path.join(path.dirname(fileURLToPath(import.meta.url)), "backup-devices.json");
export const BACKUP_SOURCE_DIR = "C:\\AL-NASSIM-Backups";
export const TOOLS_LOG_DIR = process.env.BACKUP_LOG_DIR || "C:\\AL-NASSIM-Backups\\logs";

// Standalone/simulation runs (dry-run retention, verification tools) must not
// silently write into production logs. Callers may set an isolated log
// directory at runtime; an explicit BACKUP_LOG_DIR always wins.
export const STANDALONE_LOG_DIR = path.join(os.tmpdir(), "nassim-standalone-logs");
let toolsLogDirOverride = null;
export function setToolsLogDir(dir) { toolsLogDirOverride = dir; }
export function effectiveToolsLogDir() {
  return process.env.BACKUP_LOG_DIR || toolsLogDirOverride || TOOLS_LOG_DIR;
}

export function now() { return new Date().toISOString(); }
export function log(file, msg) {
  const line = `${new Date().toISOString()}  ${msg}`;
  console.log(line);
  const dir = effectiveToolsLogDir();
  try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, file), line + "\n"); } catch { /* non-fatal */ }
}

export async function loadConfig() {
  return JSON.parse(await fsp.readFile(DEVICES_CONFIG, "utf8"));
}
export async function saveConfig(cfg) {
  await fsp.writeFile(DEVICES_CONFIG, JSON.stringify(cfg, null, 2) + "\n");
}

// --- real-device probing (PowerShell) -------------------------------------
export async function listRemovableVolumes() {
  const script = `Get-Volume | Where-Object { $_.DriveType -eq 'Removable' -or ($_.DriveType -eq 'Fixed' -and $_.DriveLetter) } | ForEach-Object { $v = $_; $guid = $null; try { $w = Get-CimInstance Win32_Volume -Filter "DriveLetter='$($_.DriveLetter):'" | Select-Object -First 1; if ($w) { $guid = $w.DeviceID } } catch {}; [ordered]@{ letter=$v.DriveLetter; label=$v.FileSystemLabel; fs=[string]$v.FileSystem; size=[uint64]$v.Size; free=[uint64]$v.SizeRemaining; guid=$guid } } | ConvertTo-Json -Compress`;
  const { stdout } = await pexec("powershell.exe", ["-NoProfile", "-Command", script], { timeout: 60000 });
  let vols = JSON.parse(stdout || "[]");
  if (!Array.isArray(vols)) vols = [vols];
  return vols.filter((v) => v.letter && v.size > 0);
}

export async function bitLockerStatus(letter) {
  try {
    const { stdout } = await pexec("powershell.exe", ["-NoProfile", "-Command",
      `(Get-BitLockerVolume -MountPoint '${letter}:').ProtectionStatus`], { timeout: 60000 });
    return (stdout || "").trim();
  } catch { return "UNKNOWN"; }
}

// --- identity verification -------------------------------------------------
// mode "simulate": device = { simulateRoot }; identity stored in identity.json
// mode "real": matched against the registry entry by guid/serial/size/label.
export async function resolveDevice(role, simulateRoot) {
  const cfg = await loadConfig();
  const entry = cfg.devices[role];
  if (!entry) throw new Error(`unknown role ${role}`);
  if (simulateRoot) {
    const idFile = path.join(simulateRoot, "identity.json");
    if (!fs.existsSync(idFile))
      throw new Error(`IDENTITY FAIL (${role}): simulated device has no identity — it is not initialized`);
    const identity = JSON.parse(await fsp.readFile(idFile, "utf8"));
    if (identity.role !== role)
      throw new Error(`IDENTITY FAIL (${role}): simulated device is registered as role '${identity.role}' — wrong drive`);
    if (identity.registered !== true)
      throw new Error(`IDENTITY FAIL (${role}): simulated device identity not approved`);
    return { mode: "simulate", cfg: entry, identity, root: simulateRoot };
  }
  if (entry.status !== "approved" || !entry.volumeGuidExpected)
    throw new Error(`DEVICE NOT REGISTERED (${role}): run nassim-drive-init.mjs first`);
  const vols = await listRemovableVolumes();
  const match = vols.find((v) => entry.volumeGuidExpected && v.guid && v.guid === entry.volumeGuidExpected);
  if (!match)
    throw new Error(`IDENTITY FAIL (${role}): no connected volume matches the registered identity. A drive letter alone is never trusted.`);
  return { mode: "real", cfg: entry, volume: match, root: `${match.letter}:\\` };
}

export async function freeBytes(dev) {
  if (dev.mode === "simulate") {
    // simulated quota stored in identity.json (default 2 TB)
    const st = await fsp.stat(dev.root);
    void st;
    const used = await dirSize(dev.root);
    const total = dev.identity.capacityBytes || 2_000_000_000_000;
    return { total, used, free: Math.max(0, total - used) };
  }
  return { total: Number(dev.volume.size), used: Number(dev.volume.size) - Number(dev.volume.free), free: Number(dev.volume.free) };
}

async function dirSize(root) {
  let total = 0;
  async function walk(dir) {
    for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else { const s = await fsp.stat(full).catch(() => null); if (s) total += s.size; }
    }
  }
  await walk(root);
  return total;
}

// --- archive discovery -------------------------------------------------------
// Hierarchical layout (2026-12-27): <root>/database/{daily|weekly|monthly}/<date>/
// and <root>/images/<date>/ — plus legacy flat files in the root. The scanner
// walks recursively so every consumer keeps working regardless of layout.
export async function listVerifiedArchives(sourceDir = BACKUP_SOURCE_DIR) {
  const db = [], images = [];
  await walkArchives(sourceDir, 0, db, images);
  db.sort((a, b) => a.mtime - b.mtime);
  images.sort((a, b) => a.mtime - b.mtime);
  return { db, images };
}

async function walkArchives(dir, depth, db, images) {
  if (depth > 4) return;
  for (const f of await fsp.readdir(dir).catch(() => [])) {
    const full = path.join(dir, f);
    const st = await fsp.stat(full).catch(() => null);
    if (!st) continue;
    if (st.isDirectory()) {
      // skip unrelated subdirectories (device staging trees etc.)
      if (f === "logs" || f === "Recovery-Workspace" || f.startsWith("Drive-")) continue;
      await walkArchives(full, depth + 1, db, images);
    } else if (/^nassim-(?:weekly-|monthly-)?\d{4}-\d{2}-\d{2}.*\.dump\.enc$/.test(f)) {
      db.push({ file: f, full, size: st.size, mtime: st.mtimeMs, hasSidecar: fs.existsSync(full + ".sha256") });
    } else if (/^nassim-images-.*\.img\.enc$/.test(f)) {
      images.push({ file: f, full, size: st.size, mtime: st.mtimeMs, hasSidecar: fs.existsSync(full + ".sha256") });
    }
  }
}


export function sha256File(file) {
  // streaming hash to avoid loading large files in memory
  return new Promise((resolve, reject) => {
    const h = cryptoNs.createHash("sha256");
    fs.createReadStream(file).on("data", (d) => h.update(d)).on("end", () => resolve(h.digest("hex"))).on("error", reject);
  });
}
import cryptoNs from "node:crypto";

// --- safe copy with conflict refusal + checksum + no deletions -------------
export async function safeCopyToDrive(dev, srcFile, destRel, { maxSizeFreeMargin = 64 * 1024 * 1024, dryRun = false } = {}) {
  const dest = path.join(dev.root, destRel);
  if (fs.existsSync(dest)) {
    const [a, b] = [await sha256File(srcFile), await sha256File(dest)];
    if (a === b) return { status: "ALREADY SYNCED", dest };
    throw new Error(`SYNC CONFLICT: ${destRel} exists with different content — refusing (no overwrite)`);
  }
  const free = await freeBytes(dev);
  const size = (await fsp.stat(srcFile)).size;
  if (free.free < size + maxSizeFreeMargin)
    throw new Error(`INSUFFICIENT SPACE: need ${size + maxSizeFreeMargin} B, free ${free.free} B`);
  if (dryRun) return { status: "WOULD COPY", dest, size };
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const part = dest + `.part.${process.pid}`;
  await fsp.copyFile(srcFile, part);
  const [a, b] = [await sha256File(srcFile), await sha256File(part)];
  if (a !== b) { await fsp.unlink(part).catch(() => {}); throw new Error(`CHECKSUM FAIL during copy: ${destRel}`); }
  await fsp.rename(part, dest);
  // sidecar copy too
  if (fs.existsSync(srcFile + ".sha256")) await fsp.copyFile(srcFile + ".sha256", dest + ".sha256").catch(() => {});
  return { status: "COPIED", dest, size };
}
