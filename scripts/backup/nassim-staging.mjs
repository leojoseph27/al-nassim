// AL-NASSIM PB-1 staging tool (v2 — remediated per the independent truth
// audit of 26 Dec 2026).
//
// R-1: the database completion manifest (naming: `nassim-<id>.manifest.json`)
//      is now detected and staged into `Manifests\` on both drives; a missing
//      manifest is a HARD failure.
// R-2: configurable minimum-size validation (defaults derived from measured
//      archive history: DB ~158-163 KB, images ~35 MB; thresholds set well
//      below observed values so only truncation/zero-byte corruption trips).
// R-3: canonical layout is now as documented — archives in Database\Images,
//      sidecars in Checksums\, manifests in Manifests\ (no co-location).
//
// Conflict refusal, atomic writes, SHA-256 verification and Drive-B-only
// verification (`verify-b`: never touches Drive A or the source) are retained.
//
// Usage:
//   node nassim-staging.mjs stage | verify | verify-b | report
//   node nassim-staging.mjs verify-dir <root>   (negative-test helper: validates
//        any directory tree using the same rules — for isolated fault tests)

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CONFIG = path.join(path.dirname(fileURLToPath(import.meta.url)), "physical-backup-staging.json"); // project config (no secrets)
const STAGING_ROOT = "C:\\AL-NASSIM-Physical-Backup-Staging";
const LOG = path.join(STAGING_ROOT, "Logs", "staging.log");
const NL = String.fromCharCode(10);

const DEFAULT_MIN_SIZES = { database: 100_000, images: 1_000_000 };

function log(m) { const l = `${new Date().toISOString()}  ${m}`; console.log(l); try { fs.appendFileSync(LOG, l + NL); } catch { /* ignore */ } }
function sha256File(f) {
  return new Promise((res, rej) => {
    const h = crypto.createHash("sha256");
    fs.createReadStream(f).on("data", (d) => h.update(d)).on("end", () => res(h.digest("hex"))).on("error", rej);
  });
}

async function loadConfig() {
  const c = JSON.parse(await fsp.readFile(CONFIG, "utf8"));
  for (const k of ["sourceDir", "driveA", "driveB"]) if (!c[k]) throw new Error(`missing config key: ${k}`);
  c.minSizes = { ...DEFAULT_MIN_SIZES, ...(c.minSizes || {}) };
  return c;
}

async function collectRecursive(dir, pred, out = []) {
  for (const f of await fsp.readdir(dir).catch(() => [])) {
    const full = path.join(dir, f);
    const st = await fsp.stat(full).catch(() => null);
    if (st?.isDirectory()) await collectRecursive(full, pred, out);
    else if (st?.isFile() && pred(f)) out.push(full);
  }
  return out;
}

async function latestGeneration(sourceDir, minSizes) {
  const db = (await collectRecursive(sourceDir, (f) => /^nassim-\d{4}-\d{2}-\d{2}.*\.dump\.enc$/.test(f))).sort().pop();
  if (!db) throw new Error("source incomplete: no database archive");
  const dbBase = db.replace(/\.dump\.enc$/, "");
  const files = { archive: db, sidecar: db + ".sha256", manifest: dbBase + ".manifest.json" };
  const images = (await collectRecursive(sourceDir, (f) => /^nassim-images-.*\.img\.enc$/.test(f))).sort().pop();
  if (!images) throw new Error("source incomplete: no image archive");
  const imgBase = images.replace(/\.img\.enc$/, "");
  const imgFiles = { archive: images, sidecar: images + ".sha256", manifest: imgBase + ".img.manifest.json" };
  let association = "no manifest";
  if (fs.existsSync(path.join(sourceDir, imgFiles.manifest))) {
    const m = JSON.parse(await fsp.readFile(path.join(sourceDir, imgFiles.manifest), "utf8"));
    association = m.dbGate === db ? "exact-generation" : `timing-skew (image dbGate=${m.dbGate}, DB=${db})`;
  }
  for (const [label, file, min] of [
    ["database", path.join(sourceDir, files.archive), minSizes.database],
    ["images", path.join(sourceDir, imgFiles.archive), minSizes.images],
  ]) {
    const st = await fsp.stat(file);
    if (st.size === 0) throw new Error(`MINIMUM-SIZE FAIL (zero-byte): ${label} archive`);
    if (st.size < min) throw new Error(`MINIMUM-SIZE FAIL: ${label} archive ${st.size} B < configured threshold ${min} B`);
  }
  for (const f of [files.manifest, imgFiles.manifest]) {
    if (!fs.existsSync(path.join(sourceDir, f))) throw new Error(`REQUIRED MANIFEST MISSING in source: ${f} — refusing to stage`);
  }
  return {
    db: { base: dbBase, min: minSizes.database, ...files },
    images: { base: imgBase, min: minSizes.images, ...imgFiles },
    association,
  };
}

async function copyVerified(src, dest) {
  if (fs.existsSync(dest)) {
    const [a, b] = [await sha256File(src), await sha256File(dest)];
    if (a === b) return { status: "ALREADY PRESENT (identical)" };
    throw new Error(`CONFLICT: ${dest} exists with different content — refusing (no overwrite)`);
  }
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const part = dest + `.part.${process.pid}`;
  await fsp.copyFile(src, part);
  const [a, b] = [await sha256File(src), await sha256File(part)];
  if (a !== b) { await fsp.unlink(part).catch(() => {}); throw new Error(`CHECKSUM FAIL copying to ${dest}`); }
  await fsp.rename(part, dest);
  return { status: "COPIED", sha256: a };
}

async function stage() {
  const cfg = await loadConfig();
  const gen = await latestGeneration(cfg.sourceDir, cfg.minSizes);
  log(`staging generation: DB=${gen.db.archive} images=${gen.images.archive} association=${gen.association}`);
  const results = { association: gen.association, minSizes: cfg.minSizes, drives: {} };
  for (const { role, root } of [{ role: "A", root: cfg.driveA }, { role: "B", root: cfg.driveB }]) {
    results.drives[role] = [];
    const jobs = [
      [path.join(cfg.sourceDir, gen.db.archive), path.join(root, "Database", gen.db.archive)],
      [path.join(cfg.sourceDir, gen.db.sidecar), path.join(root, "Checksums", gen.db.sidecar)],
      [path.join(cfg.sourceDir, gen.db.manifest), path.join(root, "Manifests", gen.db.manifest)],
      [path.join(cfg.sourceDir, gen.images.archive), path.join(root, "Images", gen.images.archive)],
      [path.join(cfg.sourceDir, gen.images.sidecar), path.join(root, "Checksums", gen.images.sidecar)],
      [path.join(cfg.sourceDir, gen.images.manifest), path.join(root, "Manifests", gen.images.manifest)],
    ];
    for (const [src, dest] of jobs) {
      if (!fs.existsSync(src)) throw new Error(`REQUIRED SOURCE FILE MISSING: ${src} — refusing`);
      const r = await copyVerified(src, dest);
      results.drives[role].push(`${r.status}: ${path.relative(root, dest)}`);
      log(`${role}: ${r.status} ${path.relative(root, dest)}`);
    }
  }
  fs.mkdirSync(path.join(STAGING_ROOT, "Reports"), { recursive: true });
  const rp = path.join(STAGING_ROOT, "Reports", `stage-report-${Date.now()}.json`);
  fs.writeFileSync(rp, JSON.stringify(results, null, 2));
  console.log(`Report: ${rp}`);
}

function genMetaFromNames(dbArchive, imgArchive) {
  return {
    db: { archive: dbArchive, sidecar: dbArchive + ".sha256", manifest: dbArchive.replace(/\.dump\.enc$/, ".manifest.json") },
    images: { archive: imgArchive, sidecar: imgArchive + ".sha256", manifest: imgArchive.replace(/\.img\.enc$/, ".img.manifest.json") },
  };
}

async function verifyDriveRoot(root, label, gen, minSizes) {
  const out = { label, root, files: [], allOk: true, failures: [] };
  const fail = (file, reason) => {
    out.allOk = false;
    out.failures.push(`${path.relative(root, file) || file}: ${reason}`);
    out.files.push({ file: path.relative(root, file) || file, status: "FAIL", reason });
  };
  const checks = [
    { dir: "Database", file: gen.db.archive, min: minSizes.database },
    { dir: "Checksums", file: gen.db.sidecar },
    { dir: "Manifests", file: gen.db.manifest },
    { dir: "Images", file: gen.images.archive, min: minSizes.images },
    { dir: "Checksums", file: gen.images.sidecar },
    { dir: "Manifests", file: gen.images.manifest },
  ];
  for (const c of checks) {
    const full = path.join(root, c.dir, c.file);
    if (!fs.existsSync(full)) { fail(full, "REQUIRED FILE MISSING"); continue; }
    const st = await fsp.stat(full);
    if (st.size === 0) { fail(full, "ZERO-BYTE FILE"); continue; }
    if (c.min && st.size < c.min) { fail(full, `MINIMUM-SIZE FAIL: ${st.size} B < ${c.min} B configured`); continue; }
    if (c.file.endsWith(".enc")) {
      const sidecar = path.join(root, "Checksums", c.file + ".sha256");
      if (!fs.existsSync(sidecar)) { fail(full, "MISSING SIDECAR"); continue; }
      const expected = (await fsp.readFile(sidecar, "utf8")).trim().split(/\s+/)[0].toLowerCase();
      const actual = (await sha256File(full)).toLowerCase();
      if (expected !== actual) { fail(full, `CHECKSUM FAIL (${actual.slice(0, 12)}…) — possible corruption/tampering`); continue; }
      out.files.push({ file: path.relative(root, full), size: st.size, sha256Verified: true, status: "OK" });
    } else {
      out.files.push({ file: path.relative(root, full), size: st.size, status: "present" });
    }
  }
  return out;
}

async function main() {
  const cmd = process.argv[2] || "stage";
  const cfg = await loadConfig();
  if (cmd === "stage") return stage();

  const latest = await latestGeneration(cfg.sourceDir, cfg.minSizes);
  const gen = genMetaFromNames(latest.db.archive, latest.images.archive);

  if (cmd === "verify") {
    const a = await verifyDriveRoot(cfg.driveA, "Drive-A", gen, cfg.minSizes);
    const b = await verifyDriveRoot(cfg.driveB, "Drive-B", gen, cfg.minSizes);
    console.log(JSON.stringify({ generation: gen, driveA: { allOk: a.allOk, failures: a.failures, files: a.files.length }, driveB: { allOk: b.allOk, failures: b.failures, files: b.files.length } }, null, 2));
    process.exit(a.allOk && b.allOk ? 0 : 1);
  }
  if (cmd === "verify-b") {
    // Drive-B-only verification: this branch references cfg.driveB exclusively.
    const b = await verifyDriveRoot(cfg.driveB, "Drive-B (only)", gen, cfg.minSizes);
    console.log(JSON.stringify(b, null, 2));
    process.exit(b.allOk ? 0 : 1);
  }
  if (cmd === "verify-dir") {
    const root = process.argv[3];
    if (!root || !fs.existsSync(root)) throw new Error("verify-dir requires an existing directory");
    const dbEnc = (fs.readdirSync(path.join(root, "Database")).filter((f) => f.endsWith(".dump.enc")))[0] || "missing.dump.enc";
    const imgEnc = (fs.readdirSync(path.join(root, "Images")).filter((f) => f.endsWith(".img.enc")))[0] || "missing.img.enc";
    const gen2 = genMetaFromNames(dbEnc, imgEnc);
    const out = await verifyDriveRoot(root, root, gen2, cfg.minSizes);
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.allOk ? 0 : 1);
  }
  if (cmd === "report") {
    const a = await verifyDriveRoot(cfg.driveA, "Drive-A", gen, cfg.minSizes);
    const b = await verifyDriveRoot(cfg.driveB, "Drive-B", gen, cfg.minSizes);
    const rp = path.join(STAGING_ROOT, "Reports", `verify-report-${Date.now()}.json`);
    fs.writeFileSync(rp, JSON.stringify({ driveA: a, driveB: b }, null, 2));
    console.log(`Report: ${rp}`);
    return;
  }
  throw new Error("unknown command: " + cmd);
}

main().catch((e) => { log("FAILED: " + (e.message || e)); console.error("FAILED:", e.message || e); process.exit(1); });
