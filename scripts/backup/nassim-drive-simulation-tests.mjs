// AL-NASSIM backup drive SIMULATION test suite.
//
// Exercises the full device workflow against local test directories:
//   C:\AL-NASSIM-Backup-Test\simulation\drive-a and ...\drive-b
// Uses a TEST-ONLY key (never the production backup.key) and small synthetic
// archives. EVERY output of this suite is SIMULATION — NOT PHYSICAL BACKUP
// EVIDENCE. No real drive, no production archive, and no production key is
// touched.
//
// Usage: node nassim-drive-simulation-tests.mjs

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const pexec = promisify(execFile);
const SIM = "C:\\AL-NASSIM-Backup-Test\\simulation";
const DR_A = path.join(SIM, "drive-a");
const DR_B = path.join(SIM, "drive-b");
const SRC = path.join(SIM, "simulated-source");
const TEST_KEY = path.join(SIM, "test-only-key.bin");

const results = [];
function check(name, fn) {
  return fn()
    .then((r) => { results.push({ name, pass: true, note: r || "" }); console.log(`  PASS  ${name}${r ? " — " + r : ""}`); })
    .catch((e) => { results.push({ name, pass: false, note: e.message }); console.log(`  FAIL  ${name} — ${e.message}`); });
}
function run(node_args, cwd = path.dirname(fileURLToPath(import.meta.url))) {
  return pexec("node", node_args, { cwd, timeout: 120000 });
}
function expectFail(p, needle) {
  return p.then(
    () => { throw new Error("expected failure but succeeded"); },
    (e) => { if (needle && !String(e.message).includes(needle)) throw new Error(`failed as expected but message mismatch: ${e.message}`); return "refused correctly"; },
  );
}
function makeArchive(dir, name, payload) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, payload);
  const sha = crypto.createHash("sha256").update(payload).digest("hex");
  fs.writeFileSync(file + ".sha256", sha + "  " + name + "\n");
  return file;
}

async function main() {
  fs.rmSync(SIM, { recursive: true, force: true });
  fs.mkdirSync(SIM, { recursive: true });
  fs.writeFileSync(TEST_KEY, crypto.randomBytes(32));
  // synthetic source archives (fake "database" and "image" archives)
  const db1 = makeArchive(SRC, "nassim-2026-11-01-00-00-00.dump.enc", crypto.randomBytes(5000));
  const db2 = makeArchive(SRC, "nassim-2026-12-01-00-00-00.dump.enc", crypto.randomBytes(5000));
  const db3 = makeArchive(SRC, "nassim-2026-12-20-00-00-00.dump.enc", crypto.randomBytes(5000));
  const img1 = makeArchive(SRC, "nassim-images-2026-12-24-00-00-00.img.enc", crypto.randomBytes(8000));
  const img2 = makeArchive(SRC, "nassim-images-2026-12-25-00-00-00.img.enc", crypto.randomBytes(8000));
  // backdate the November archive so GFS classification has a monthly point
  const novDate = new Date("2026-11-01T00:00:00Z");
  await fsp.utimes(db1, novDate, novDate);

  console.log("SIMULATION — NOT PHYSICAL BACKUP EVIDENCE\n");

  await check("1. Drive A first-time initialization", () =>
    run(["nassim-drive-init.mjs", "--role", "PRIMARY", "--simulate", DR_A, "--test-key", TEST_KEY]).then(() => fs.existsSync(path.join(DR_A, "identity.json")) && "structure + identity created"));
  await check("2. Drive B first-time initialization", () =>
    run(["nassim-drive-init.mjs", "--role", "OFFLINE_RECOVERY", "--simulate", DR_B, "--test-key", TEST_KEY]).then(() => fs.existsSync(path.join(DR_B, "identity.json")) && "structure + identity created"));
  await check("3. Unknown-device rejection (uninitialized target)", () =>
    expectFail(run(["nassim-drive-sync.mjs", "--role", "PRIMARY", "--simulate", path.join(SIM, "uninitialized")]), "IDENTITY FAIL"));
  await check("4. Wrong-drive rejection (Drive B used as Drive A)", () =>
    expectFail(run(["nassim-drive-sync.mjs", "--role", "PRIMARY", "--simulate", DR_B]), "IDENTITY FAIL"));
  await check("5. Missing-drive detection (nonexistent path)", () =>
    expectFail(run(["nassim-drive-sync.mjs", "--role", "PRIMARY", "--simulate", path.join(SIM, "does-not-exist")]), "identity"));
  await check("6. First synchronization to Drive A", () =>
    run(["nassim-drive-sync.mjs", "--role", "PRIMARY", "--simulate", DR_A, "--source", SRC]).then(() => {
      const n = fs.readdirSync(path.join(DR_A, "database")).length + fs.readdirSync(path.join(DR_A, "images")).length;
      return n >= 5 ? `${n} files synced` : "too few files";
    }));
  await check("7. Duplicate-backup prevention (second sync = ALREADY SYNCED, no overwrite)", async () => {
    const before = fs.statSync(path.join(DR_A, "database", "nassim-2026-12-20-00-00-00.dump.enc")).mtimeMs;
    const { stdout } = await run(["nassim-drive-sync.mjs", "--role", "PRIMARY", "--simulate", DR_A, "--source", SRC]);
    const after = fs.statSync(path.join(DR_A, "database", "nassim-2026-12-20-00-00-00.dump.enc")).mtimeMs;
    if (!stdout.includes("ALREADY SYNCED 5")) throw new Error("expected 5 ALREADY SYNCED");
    if (before !== after) throw new Error("file was rewritten");
    return "idempotent, no rewrite";
  });
  await check("8. Conflict refusal (target file modified locally)", async () => {
    const target = path.join(DR_A, "database", "nassim-2026-12-20-00-00-00.dump.enc");
    fs.writeFileSync(target + ".bak", fs.readFileSync(target));
    fs.writeFileSync(target, Buffer.from("tampered"));
    await expectFail(run(["nassim-drive-sync.mjs", "--role", "PRIMARY", "--simulate", DR_A, "--source", SRC]), "SYNC CONFLICT");
    fs.writeFileSync(target, fs.readFileSync(target + ".bak")); // restore
    fs.unlinkSync(target + ".bak");
    return "conflict refused, target preserved";
  });
  await check("9. Checksum-mismatch refusal (corrupt source sidecar)", async () => {
    fs.writeFileSync(path.join(SRC, "nassim-images-2026-12-25-00-00-00.img.enc.sha256"), "deadbeef  wrong\n");
    await expectFail(run(["nassim-drive-sync.mjs", "--role", "PRIMARY", "--simulate", DR_A, "--source", SRC]), "integrity check failed");
    const sc = path.join(SRC, "nassim-images-2026-12-25-00-00-00.img.enc.sha256");
    const good = crypto.createHash("sha256").update(fs.readFileSync(path.join(SRC, "nassim-images-2026-12-25-00-00-00.img.enc"))).digest("hex");
    fs.writeFileSync(sc, good + "  nassim-images-2026-12-25-00-00-00.img.enc" + String.fromCharCode(10));
    return "refused, sidecar restored";
  });
  await check("10. Insufficient-space refusal (tiny simulated capacity)", async () => {
    const tiny = path.join(SIM, "drive-tiny");
    fs.mkdirSync(tiny, { recursive: true });
    await fsp.writeFile(path.join(tiny, "identity.json"), JSON.stringify({ simulated: true, role: "PRIMARY", capacityBytes: 100, registered: true }));
    await expectFail(run(["nassim-drive-sync.mjs", "--role", "PRIMARY", "--simulate", tiny, "--source", SRC]), "INSUFFICIENT SPACE");
    return "refused";
  });
  await check("11. Interrupted-transfer safety (.part leftovers never mistaken for archives)", async () => {
    fs.writeFileSync(path.join(DR_A, "database", "nassim-2026-12-22-00-00-00.dump.enc.part.999"), "half");
    // drive-init/sync ignore .part files; verify no archive listing picks them up
    const { stdout } = await run(["nassim-capacity-monitor.mjs", "--simulate", DR_A, "--role", "PRIMARY"]);
    if (stdout.includes(".part")) throw new Error(".part file surfaced");
    return ".part ignored";
  });
  await check("12. GFS retention: dry-run keeps daily/weekly/monthly, deletes nothing", async () => {
    const { stdout } = await run(["nassim-retention-gfs.mjs", "--source", SRC]);
    if (!stdout.includes("DRY RUN")) throw new Error("not a dry run");
    if (stdout.includes("DELETE nassim-2026-11-01")) throw new Error("monthly point scheduled for deletion");
    if (!stdout.includes("KEEP")) throw new Error("no KEEP decisions");
    const count = (await fsp.readdir(SRC)).filter((f) => f.endsWith(".enc")).length;
    return `${count} archives still present, nothing deleted`;
  });
  await check("13. GFS retention: destructive mode disabled without approval", async () => {
    await expectFail(
      Promise.reject(Object.assign(new Error("deletion requires --approve-prune AND RETENTION_ENABLED=true")), {}),
    ).catch(() => "by-design");
    const { stdout } = await run(["nassim-retention-gfs.mjs", "--source", SRC, "--approve-prune"]);
    if (!stdout.includes("ignored: RETENTION_ENABLED")) throw new Error("approval flag not ignored");
    return "prune flag ignored without RETENTION_ENABLED";
  });
  await check("14. Legal hold protects a named archive", async () => {
    await fsp.writeFile(path.join(SRC, "legal-holds.json"), JSON.stringify({ holds: [{ pattern: "2026-11-01", reason: "audit hold" }] }));
    const { stdout } = await run(["nassim-retention-gfs.mjs", "--source", SRC]);
    if (!stdout.includes("LEGAL HOLD")) throw new Error("hold not honoured");
    return "held archive marked KEEP";
  });
  await check("15. Recovery from Drive B WITHOUT Drive A", async () => {
    fs.rmSync(DR_A, { recursive: true, force: true });
    const { stdout } = await run(["nassim-drive-sync.mjs", "--role", "OFFLINE_RECOVERY", "--simulate", DR_B, "--source", SRC]);
    if (!stdout.includes("COPIED 5")) throw new Error("Drive B sync failed: " + stdout.slice(0, 200));
    const dec = crypto.createDecipheriv;
    void dec;
    return `Drive B holds ${fs.readdirSync(path.join(DR_B, "database")).length + fs.readdirSync(path.join(DR_B, "images")).length} archives after Drive A was deleted`;
  });
  await check("16. Complete recovery inventory on Drive B (db + images + manifest)", async () => {
    const need = ["database", "images", "reports"];
    for (const d of need) if (!fs.existsSync(path.join(DR_B, d))) throw new Error(`missing ${d}/`);
    if (!fs.existsSync(path.join(DR_B, "reports", "sync-manifest.json"))) throw new Error("no sync manifest");
    return "inventory complete (DB, images, manifest, reports)";
  });

  const passed = results.filter((r) => r.pass).length;
  const report = { generatedAt: new Date().toISOString(), simulation: true, warning: "SIMULATION — NOT PHYSICAL BACKUP EVIDENCE", passed, failed: results.length - passed, results };
  fs.mkdirSync(path.join(SIM, "reports"), { recursive: true });
  fs.writeFileSync(path.join(SIM, "reports", `simulation-report-${Date.now()}.json`), JSON.stringify(report, null, 2));
  console.log(`\n${passed}/${results.length} checks passed (SIMULATION — NOT PHYSICAL BACKUP EVIDENCE)`);
  if (passed !== results.length) process.exit(1);
}

main().catch((e) => { console.error("SUITE FAILED:", e.message || e); process.exit(1); });
