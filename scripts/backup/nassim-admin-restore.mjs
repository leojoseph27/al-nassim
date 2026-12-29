// nassim-admin-restore.mjs — ADMIN-INITIATED ACTIVE DATABASE RESTORE.
//
// ⚠️  This script restores the ACTIVE application database (`nassim`) and/or
// the live uploads directory. It is the ONLY code path in the entire system
// that can do so, and it may ONLY be invoked by the admin restore API route
// (app/api/admin/backup/restore) after:
//   - an authenticated ADMIN session,
//   - a preflight impact review, and
//   - a one-time execution token + explicit "RESTORE NOW" confirmation.
//
// No scheduled task, the dispatcher (nassim-scheduler.mjs), or any watchdog
// may reach this script: it refuses to run unless
//   ADMIN_RESTORE_APPROVED="<operation token>" is provided,
// and that token is minted by the API route moments before execution and is
// single-use. There is deliberately no flag that lets automation call this.
//
// Scopes:
//   database : pre-restore safety backup → verify archive → decrypt →
//              pg_restore --clean into the active DB → post-verify counts
//   images   : verify image archive → extract into the live uploads dir
//              (overwrite only files present in the archive)
//   full     : database + images
//
// Usage (the API constructs this):
//   node nassim-admin-restore.mjs --archive <file> --scope full --report <out.json>
// Env: ADMIN_RESTORE_APPROVED=<token> (required; also used as the operation id)
//      ADMIN_RESTORE_TARGET_DB (TEST ONLY — overrides target DB name; the
//      API never accepts a target from the browser and only sets this in
//      isolated automated tests)

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "./redact.mjs";

const pexec = promisify(execFile);
const DIR = path.dirname(fileURLToPath(import.meta.url));
const PG = "C:\\Program Files\\PostgreSQL\\18\\bin";
const BACKUP_DIR = process.env.BACKUP_OUTPUT_DIR || "C:\\AL-NASSIM-Backups";
const LOG_DIR = process.env.BACKUP_LOG_DIR || path.join(BACKUP_DIR, "logs");
const DB_CONNECTION_FILE = process.env.BACKUP_DB_CONNECTION_FILE || "V:\\AL-NASSIM-Private\\db-connection.conf";
const ENV_FILE = process.env.BACKUP_ENV_FILE || "V:\\14 SEPT WITH ONLY ORDER\\5-8-26\\backup 4-8-26\\nassim-main\\.env";
const KEY_FILE = process.env.BACKUP_KEY_FILE || "V:\\AL-NASSIM-Private\\backup.key";
const UPLOADS_DIR = process.env.BACKUP_UPLOADS_DIR || "V:\\14 SEPT WITH ONLY ORDER\\5-8-26\\backup 4-8-26\\nassim-main\\public\\uploads";
const NL = "\n";

function arg(n) { const i = process.argv.indexOf("--" + n); return i > -1 ? process.argv[i + 1] : null; }
// P2 remediation: credential redaction applied at the log chokepoint so child
// process errors (which may embed connection strings) are masked on write.
function log(m) { const l = `${new Date().toISOString()}  ${redactSecrets(m)}`; console.log(l); try { fs.appendFileSync(path.join(LOG_DIR, "admin-restore.log"), l + NL); } catch { /* ignore */ } }

const MAGIC = Buffer.from("NASBK01\0", "utf8");
function decryptBuffer(key, blob) {
  if (!blob.subarray(0, 8).equals(MAGIC)) throw new Error("Not an AL-NASSIM backup file");
  if (blob[8] !== 1) throw new Error(`Unsupported backup format version ${blob[8]}`);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, blob.subarray(9, 21));
  decipher.setAuthTag(blob.subarray(21, 37));
  return Buffer.concat([decipher.update(blob.subarray(37)), decipher.final()]);
}

async function readConnString() {
  if (fs.existsSync(DB_CONNECTION_FILE)) {
    const raw = (await fsp.readFile(DB_CONNECTION_FILE, "utf8")).trim().replace(/^["']|["']$/g, "");
    if (raw) {
      const host = new URL(raw).hostname;
      if (host !== "localhost" && host !== "127.0.0.1") throw new Error(`database safety guard: restore target host "${host}" is not localhost`);
      return raw;
    }
  }
  const env = await fsp.readFile(ENV_FILE, "utf8");
  const m = env.match(/^DIRECT_URL=(.*)$/m);
  if (!m) throw new Error("no connection configuration found");
  return m[1].trim().replace(/^["']|["']$/g, "");
}

function envForDb(url) {
  const u = new URL(url);
  return { ...process.env, PGPASSWORD: decodeURIComponent(u.password), PGHOST: u.hostname, PGPORT: u.port || "5432", PGUSER: u.username, PGDATABASE: u.pathname.slice(1) };
}

async function main() {
  const startedAt = new Date().toISOString();
  const opId = `restore-${Date.now()}`;
  const approved = process.env.ADMIN_RESTORE_APPROVED;
  if (!approved) {
    throw new Error("SAFETY GUARD: ADMIN_RESTORE_APPROVED operation token missing — active restoration may only be launched by the Admin restore API");
  }
  const archive = arg("archive");
  const scope = arg("scope") || "full";
  const reportFile = arg("report");
  if (!archive || !fs.existsSync(archive)) throw new Error(`archive not found: ${archive}`);
  if (!["database", "images", "full"].includes(scope)) throw new Error(`invalid scope ${scope}`);
  const steps = [];

  // ---------- concurrency lock ----------
  const lockFile = path.join(LOG_DIR, "admin-restore.lock");
  if (fs.existsSync(lockFile)) throw new Error("another restoration is in progress (lock held)");
  fs.writeFileSync(lockFile, opId);
  let safetyBackup = null;

  try {
    // ---------- 0. pre-restore safety backup of the CURRENT state (database scope) ----------
    if (scope !== "images") {
      log("step 0: pre-restore safety backup of the current state");
      const r = await pexec("node", [path.join(DIR, "nassim-backup.mjs")], { env: process.env, timeout: 15 * 60_000 });
      const m = (r.stdout.match(/backup start -> (\S+\.dump\.enc)/) || [])[1];
      safetyBackup = m || null;
      steps.push({ step: "safety-backup", ok: true, archive: safetyBackup });
      log(`step 0: safety backup ${safetyBackup || "(already backed up this period)"}`);
    }

    // ---------- 1. verify archive integrity server-side ----------
    log(`step 1: verifying ${path.basename(archive)}`);
    const expected = (await fsp.readFile(archive + ".sha256", "utf8")).trim().split(/\s+/)[0].toLowerCase();
    const hash = crypto.createHash("sha256").update(await fsp.readFile(archive)).digest("hex");
    if (hash !== expected) throw new Error("SHA-256 verification FAILED — archive integrity broken; restoration aborted");
    steps.push({ step: "sha256", ok: true });

    // ---------- 2. manifest identity check ----------
    const manifestPath = archive.replace(/\.dump\.enc$/, ".manifest.json").replace(/\.img\.enc$/, ".img.manifest.json");
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
    if (manifest.sha256 && manifest.sha256 !== expected) throw new Error("manifest sha256 does not match the archive");
    steps.push({ step: "manifest", ok: true, backupId: manifest.backupId, createdAt: manifest.completedAt });

    // ---------- 3. execute per scope ----------
    if (scope === "database" || scope === "full") {
      const conn = await readConnString();
      const targetDb = process.env.ADMIN_RESTORE_TARGET_DB || new URL(conn).pathname.slice(1);
      log(`step 2: decrypt + restore into ACTIVE database "${targetDb}"`);
      const key = fs.readFileSync(KEY_FILE);
      const plain = decryptBuffer(key, await fsp.readFile(archive));
      const dumpFile = path.join(LOG_DIR, `admin-restore-${opId}.dump`);
      await fsp.writeFile(dumpFile, plain);
      await pexec(path.join(PG, "pg_restore.exe"), ["--list", dumpFile], { timeout: 5 * 60_000 });
      await pexec(path.join(PG, "pg_restore.exe"), [
        "-d", `postgresql://postgres:${decodeURIComponent(new URL(conn).password)}@localhost:5432/${targetDb}`,
        "--clean", "--if-exists", "--no-owner", "--no-privileges", dumpFile,
      ], { timeout: 15 * 60_000 });
      const prod = await pexec(path.join(PG, "psql.exe"), ["-d", `postgresql://postgres:${decodeURIComponent(new URL(conn).password)}@localhost:5432/${targetDb}`, "-tAc", 'select count(*) from "Product"; select count(*) from "Order";'], { timeout: 60_000 });
      const [products, orders] = prod.stdout.trim().split("\n").map(Number);
      await fsp.unlink(dumpFile);
      steps.push({ step: "database-restore", ok: true, targetDb, products, orders });
      log(`step 2: restored — Product=${products} Order=${orders}`);
    }
    if (scope === "images" || scope === "full") {
      if (/\.dump\.enc$/.test(archive)) throw new Error("images scope requires an image archive (.img.enc)");
      log("step 3: extracting image archive into the live uploads directory");
      const dest = path.join(LOG_DIR, `admin-restore-${opId}-uploads`);
      await pexec("node", [path.join(DIR, "nassim-image-backup.mjs"), "--extract", archive, dest], { env: process.env, timeout: 10 * 60_000 });
      fs.mkdirSync(UPLOADS_DIR, { recursive: true });
      let copied = 0;
      for (const f of fs.readdirSync(dest)) {
        fs.copyFileSync(path.join(dest, f), path.join(UPLOADS_DIR, f));
        copied++;
      }
      fs.rmSync(dest, { recursive: true, force: true });
      steps.push({ step: "images-restore", ok: true, filesRestored: copied });
      log(`step 3: ${copied} image files restored`);
    }

    const result = { opId, approvedToken: approved, archive: path.basename(archive), scope, startedAt, finishedAt: new Date().toISOString(), ok: true, steps, safetyBackup };
    if (reportFile) await fsp.writeFile(reportFile, JSON.stringify(result, null, 2));
    log(`ADMIN RESTORE COMPLETE (${scope}) — opId=${opId}`);
    return;
  } finally {
    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
  }
}

main().catch((e) => {
  const msg = e && e.message ? e.message : String(e);
  log(`ADMIN RESTORE FAILED: ${msg.split("\n")[0]}`);
  const reportFile = arg("report");
  if (reportFile) {
    try {
      fs.writeFileSync(reportFile, JSON.stringify({ ok: false, error: msg.split("\n")[0], startedAt: new Date().toISOString() }, null, 2));
    } catch { /* ignore */ }
  }
  process.exit(1);
});
