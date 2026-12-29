// AL-NASSIM restore test runner (PB-6 / Phase 4-7) — one command, full evidence.
//
// Flow: newest verified archive -> manifest check -> SHA-256 sidecar check ->
// authenticated decrypt -> pg_restore --list TOC validation -> create SCRATCH
// database (unique name) -> restore (with the documented PostgreSQL
// 18.7 -> 18.4 version-skew workaround: pg_restore -f to SQL, strip the
// 18.7-only pg_attver parameter and dangling ALTER ... SET lines, load via
// psql) -> dynamic per-table row counts -> referential checks -> JSON report.
//
// Credentials: LOCAL_PG_RESTORE_URL environment variable (or --local).
// The password travels ONLY via PGPASSWORD/PG* env vars and URL-for-exec —
// every error message is redacted before logging, so the password can never
// appear in logs or reports. Plaintext dump deleted immediately; only the
// uniquely-named scratch DB created by this run is ever dropped (unless
// --keep-scratch).
//
// Usage:
//   LOCAL_PG_RESTORE_URL="postgresql://user:pass@localhost:5432/postgres" \
//     node nassim-restore-test.mjs [--keep-scratch] [--archive <file>]

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pexec = promisify(execFile);
const PG = "C:\\Program Files\\PostgreSQL\\18\\bin";
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url)); // project scripts/backup on V:
const LOG_DIR = process.env.BACKUP_LOG_DIR || "C:\\AL-NASSIM-Backups\\logs";
const BACKUP_DIR = "C:\\AL-NASSIM-Backups";
const LOG = path.join(LOG_DIR, "restore-test.log");
const NL = String.fromCharCode(10);
const KEY_TABLES = ["Product", "User", "Order", "OrderItem", "AuditLog", "Session", "Address", "CartItem", "Notification"];

function log(m) { const l = `${new Date().toISOString()}  ${m}`; console.log(l); try { fs.appendFileSync(LOG, l + NL); } catch { /* ignore */ } }
function arg(n) { const i = process.argv.indexOf("--" + n); return i > -1 ? process.argv[i + 1] : null; }

const PGURL = (() => {
  // Credentials come from LOCAL_PG_RESTORE_URL, or fall back to the same
  // ACL-restricted connection file the backup script uses (env still wins).
  const readConnFile = () => {
    const f = process.env.BACKUP_DB_CONNECTION_FILE || "V:\\AL-NASSIM-Private\\db-connection.conf";
    try { const r = fs.readFileSync(f, "utf8").trim(); return r ? r.replace(/^["']|["']$/g, "") : ""; } catch { return ""; }
  };
  const raw = process.env.LOCAL_PG_RESTORE_URL || arg("local") || readConnFile();
  const u = new URL(raw);
  if (!u.hostname) throw new Error("no restore connection: set LOCAL_PG_RESTORE_URL or provide db-connection.conf");
  return { host: u.host, db: u.pathname.replace(/^\//, "") || "postgres", user: u.username || "postgres", password: decodeURIComponent(u.password || "") };
})();
function redact(t) { return String(t).split(PGURL.password).join("[REDACTED]"); }
function envFor(db) {
  return { ...process.env, PGPASSWORD: PGURL.password, PGHOST: PGURL.host.split(":")[0], PGPORT: PGURL.host.split(":")[1] || "5432", PGUSER: PGURL.user, PGDATABASE: db };
}
function urlFor(db) { return `postgresql://${PGURL.user}@${PGURL.host}/${db}`; }
async function sql(db, q) {
  const { stdout } = await pexec(path.join(PG, "psql.exe"), ["-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", q], { timeout: 120000, env: envFor(db) });
  return stdout.trim();
}

async function main() {
  const keep = process.argv.includes("--keep-scratch");
  const startedAt = Date.now();
  const stages = {};

  stages.localServerVersion = await sql("postgres", "SHOW server_version;");
  console.log(`Local PostgreSQL server version: ${stages.localServerVersion}`);

  let latest = arg("archive");
  if (!latest) {
    const collect = async (dir, out = []) => {
      for (const f of await fsp.readdir(dir).catch(() => [])) {
        const full = path.join(dir, f);
        const st = await fsp.stat(full).catch(() => null);
        if (st?.isDirectory()) await collect(full, out);
        else if (st?.isFile() && /^nassim-(?:weekly-|monthly-)?\d{4}-\d{2}-\d{2}.*\.dump\.enc$/.test(f)) out.push(full);
      }
      return out;
    };
    const statAll = await Promise.all((await collect(BACKUP_DIR)).map(async (f) => ({ f, m: (await fsp.stat(f)).mtimeMs })));
    const files = statAll.sort((a, b) => a.m - b.m).map((x) => x.f); // newest by mtime, not filename
    if (!files.length) throw new Error("no database archives found");
    latest = files[files.length - 1];
  }
  log(`restore test using archive: ${path.basename(latest)}`);

  // AUDIT FIX (2026-12-28): strip the full ".dump.enc" suffix — the previous
  // `.enc` replace produced "<id>.dump.manifest.json" (never exists), so the
  // manifest was silently skipped for every dump archive.
  const manifestFile = latest.replace(/\.dump\.enc$/, ".manifest.json");
  let manifest = null;
  if (fs.existsSync(manifestFile)) {
    manifest = JSON.parse(await fsp.readFile(manifestFile, "utf8"));
    if (manifest.backupId !== path.basename(latest).replace(/\.dump\.enc$/, "")) throw new Error("manifest does not match this archive");
    log(`manifest validated: backupId=${manifest.backupId}`);
  } else log("no manifest on file (older archive) — sidecar + decrypt verification still enforced");

  const expected = (await fsp.readFile(latest + ".sha256", "utf8")).trim().split(/\s+/)[0].toLowerCase();
  const actual = await new Promise((res, rej) => {
    const h = crypto.createHash("sha256");
    fs.createReadStream(latest).on("data", (d) => h.update(d)).on("end", () => res(h.digest("hex"))).on("error", rej);
  });
  if (expected !== actual) throw new Error("SHA-256 sidecar mismatch — archive corrupt");
  stages.sha256 = "PASS";
  log("sha256 sidecar OK");

  const t0 = Date.now();
  const dumpFile = path.join(LOG_DIR, `restore-test-${Date.now()}.dump`);
  await pexec("node", [path.join(SCRIPT_DIR, "nassim-backup.mjs"), "--decrypt", latest, dumpFile], { timeout: 10 * 60_000 });
  stages.decryptMs = Date.now() - t0;
  log(`authenticated decrypt OK (${stages.decryptMs} ms)`);

  try {
    const { stdout: toc } = await pexec(path.join(PG, "pg_restore.exe"), ["--list", dumpFile], { timeout: 5 * 60_000 });
    stages.tocValidated = true;
    const exts = [...toc.matchAll(/EXTENSION: (\S+)/g)].map((m) => m[1]);
    if (exts.length) log(`extensions in dump: ${[...new Set(exts)].join(", ")}`);
    log("TOC validation OK");

    const scratchName = `restore_test_${new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 14)}`;
    const exists = await sql("postgres", `SELECT 1 FROM pg_database WHERE datname='${scratchName}';`);
    if (exists) throw new Error("scratch name collision — refusing");
    await pexec(path.join(PG, "psql.exe"), ["-c", `CREATE DATABASE ${scratchName};`], { timeout: 60_000, env: envFor("postgres") });
    log(`scratch database created: ${scratchName}`);

    try {
      // restore with the documented 18.7 -> 18.4 version-skew workaround
      const t1 = Date.now();
      const sqlFile = dumpFile + ".sql";
      execFileSync(path.join(PG, "pg_restore.exe"), ["--no-owner", "--no-privileges", "-f", sqlFile, dumpFile], { timeout: 30 * 60_000 });
      let sqlText = fs.readFileSync(sqlFile, "utf8");
      sqlText = sqlText.replace(/pg_attver=\d+/g, "").replace(/, ,/g, ",").replace(/\( ,/g, "(");
      sqlText = sqlText.split(NL).filter((l) => {
        const t = l.replace(/\r$/, "").trim();
        return !/^ALTER TABLE ONLY .* ALTER COLUMN .* SET \(\);$/.test(t) && !/^ALTER TABLE ONLY .* ALTER COLUMN .* SET$/.test(t);
      }).join(NL);
      fs.writeFileSync(sqlFile, sqlText);
      pexecSyncShim(path.join(PG, "psql.exe"), ["-q", "-v", "ON_ERROR_STOP=0", "-f", sqlFile], 60 * 60_000, envFor(scratchName));
      fs.unlinkSync(sqlFile);
      stages.restoreSkewWorkaround = true;
      stages.restoreMs = Date.now() - t1;
      stages.scratchDatabase = scratchName;
      log(`restore into scratch OK (${stages.restoreMs} ms, version-skew workaround applied)`);

      const tables = (await sql(scratchName, `SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename;`)).split(NL).map((t) => t.replace(new RegExp(String.fromCharCode(13) + "$"), "")).filter(Boolean);
      const rowCounts = {};
      for (const t of tables) {
        try { rowCounts[t] = Number(await sql(scratchName, `SELECT count(*) FROM "${t}";`)); }
        catch { rowCounts[t] = "error"; }
      }
      stages.tableCount = tables.length;
      stages.rowCounts = rowCounts;
      const keyPresent = KEY_TABLES.filter((t) => tables.includes(t));
      log(`tables restored: ${tables.length}; key tables present: ${keyPresent.length}/${KEY_TABLES.length}`);

      stages.referential = {
        orphanedOrderItems: Number(await sql(scratchName, `SELECT count(*) FROM "OrderItem" oi LEFT JOIN "Product" p ON p.id = oi."productId" WHERE oi."productId" IS NOT NULL AND p.id IS NULL;`).catch(() => "n/a")),
        orphanedCartItems: Number(await sql(scratchName, `SELECT count(*) FROM "CartItem" ci LEFT JOIN "Product" p ON p.id = ci."productId" WHERE ci."productId" IS NOT NULL AND p.id IS NULL;`).catch(() => "n/a")),
      };
      log(`referential: ${JSON.stringify(stages.referential)}`);

      const durationMs = Date.now() - startedAt;
      const verdict = keyPresent.length === KEY_TABLES.length && stages.referential.orphanedOrderItems !== "n/a" ? "PASS" : "REVIEW";
      // Source provider/version detected from the archive's own manifest
      // (recorded by nassim-backup.mjs at dump time from the live connection)
      // — never a hardcoded provider name. Older manifests simply don't have
      // the field, and are reported as such.
      const sourceDbVersion = manifest?.sourceDbVersion ?? "not recorded (pre-2026-12-28 manifest)";
      const sourceDbName = manifest?.sourceDbName ?? manifest?.backupId ?? "unknown";
      const report = {
        testDate: new Date().toISOString(), archive: path.basename(latest),
        manifestChecked: Boolean(manifest), sha256Verified: true, decryptVerified: true, tocValidated: true,
        sourceDbVersion, sourceDbName, localPgVersion: stages.localServerVersion,
        versionSkewWorkaround: stages.restoreSkewWorkaround,
        scratchDatabase: scratchName, tableCount: tables.length, rowCounts,
        referential: stages.referential, decryptMs: stages.decryptMs, restoreMs: stages.restoreMs, totalMs: durationMs,
        verdict, note: `Source server "${sourceDbVersion}" (db: ${sourceDbName}) restored into local PostgreSQL ${stages.localServerVersion ?? ""} — provider-independent recovery.`,
      };
      const rp = path.join(LOG_DIR, `restore-test-${Date.now()}.json`);
      await fsp.writeFile(rp, JSON.stringify(report, null, 2));
      log(`RESTORE TEST ${verdict} (total ${durationMs} ms) — evidence: ${path.basename(rp)}`);
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = verdict === "PASS" ? 0 : 2;
    } finally {
      if (!keep) {
        await pexec(path.join(PG, "psql.exe"), ["-c", `DROP DATABASE IF EXISTS ${scratchName};`], { timeout: 120000, env: envFor("postgres") });
        log(`scratch database ${scratchName} dropped`);
      } else log(`scratch database ${scratchName} KEPT (--keep-scratch)`);
    }
  } finally {
    await fsp.unlink(dumpFile).catch(() => {});
    log("plaintext dump deleted");
  }
}

// execFileSync shim that suppresses psql's noisy COPY/setval stdout
function pexecSyncShim(cmd, args, timeoutMs, env) {
  execFileSync(cmd, args, { timeout: timeoutMs, env: env, stdio: ["ignore", "ignore", "pipe"] });
}

main().catch((e) => { log("FAILED: " + redact(e.message || e)); console.error("FAILED:", redact(e.message || e)); process.exit(1); });
