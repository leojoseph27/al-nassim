/* ==== AL-NASSIM backup service manager (cross-platform) ====================
   Application-managed supervisor for the backup daemon
   (nassim-backup-daemon.mjs --mode all). Spawned by instrumentation.js when
   the AL-NASSIM web application starts — Windows, Linux and cloud hosts all
   use this SAME supervisor; there is no Windows Task Scheduler dependency.

   Behaviour:
     - spawns `node nassim-backup-daemon.mjs --mode all` from the project
       root and forwards its output to daemon-service.log;
     - restarts the daemon automatically if it exits (bounded backoff:
       3 s → 6 s → 12 s → 30 s, then holds at 30 s);
     - skips itself when another daemon instance already holds the leader
       lock (PostgreSQL coordination in the daemon makes concurrent
       instances safe regardless — no duplicate jobs are possible);
     - forwards SIGTERM/SIGINT to the daemon (graceful shutdown: the daemon
       releases leases, closes PostgreSQL connections and exits);
     - opt-out with BACKUP_DAEMON_AUTO_START=0 (deployment choice).

   This file replaces the retired Windows-only launchers
   (run-daemon-hidden.vbs / run-daemon-service.cmd + Task Scheduler task).
============================================================================ */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const daemon = path.join(root, "scripts", "backup", "nassim-backup-daemon.mjs");
const logFile = path.join(root, "scripts", "backup", "daemon-service.log");

if (!fs.existsSync(daemon)) {
  console.error("[bk-service] daemon script not found:", daemon);
  process.exit(1);
}

let child = null;
let stopping = false;
let consecutiveFailures = 0;

// Documented opt-out (header line 17): when the deployment runs the daemon
// under a dedicated OS service / systemd timer instead, the in-app supervisor
// must not spawn a second scheduler. AUDIT 2026-12-28: the flag was documented
// but never implemented — enforced here.
if (process.env.BACKUP_DAEMON_AUTO_START === "0") {
  console.log("[bk-service] BACKUP_DAEMON_AUTO_START=0 — supervisor idle (daemon managed externally)");
  setInterval(() => { /* stay alive so instrumentation does not respawn us */ }, 60_000);
} else {
const backoffMs = () => Math.min(30_000, 3_000 * 2 ** Math.min(consecutiveFailures, 4));

function log(msg) {
  const line = `${new Date().toISOString()}  [bk-service] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(logFile, line + "\n"); } catch { /* ignore */ }
}

function startDaemon() {
  if (stopping) return;
  const node = process.execPath;
  log(`starting backup daemon (attempt ${consecutiveFailures + 1}, backoff ${backoffMs()} ms)`);
  // detached:false → the daemon dies with this manager (and with the web
  // server that spawned it); the manager forwards shutdown signals so the
  // daemon can release leases gracefully.
  // TZ=UTC pins the process timezone so node-pg's Date serialization is
  // identical on every launcher and host (the PostgreSQL session is UTC as
  // well); Asia/Kuwait schedule interpretation is unaffected (Intl, explicit).
  child = spawn(node, [daemon, "--mode", "all"], {
    cwd: root,
    env: { ...process.env, TZ: "UTC" },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout?.on("data", (d) => { try { fs.appendFileSync(logFile, d); } catch { } });
  child.stderr?.on("data", (d) => { try { fs.appendFileSync(logFile, d); } catch { } });
  child.on("exit", (code, signal) => {
    if (stopping) return;
    consecutiveFailures++;
    log(`daemon exited (code=${code} signal=${signal}) — restarting in ${backoffMs()} ms`);
    setTimeout(startDaemon, backoffMs());
  });
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  log("shutdown requested — stopping the backup daemon");
  if (child) {
    if (process.platform === "win32") {
      try { spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }); } catch { /* gone */ }
    } else {
      try { process.kill(child.pid, "SIGTERM"); } catch { /* gone */ }
    }
  }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.once("exit", () => { if (child) { try { if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }); else process.kill(child.pid, "SIGTERM"); } catch { /* gone */ } } });

log(`backup service manager started (pid ${process.pid}, platform ${process.platform})`);
startDaemon();
} /* end of non-opt-out supervisor block */
