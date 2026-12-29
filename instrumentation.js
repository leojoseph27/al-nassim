/* ==== WhatsApp Baileys service auto-start (development) ================
   `npx next dev` (and `npm run dev`) starts BOTH services:
     1. WhatsApp Baileys service  -> 127.0.0.1:4000  (whatsapp-service/)
     2. Next.js                   -> 0.0.0.0:3000

   Architecture: ALL Node process management lives in
   scripts/wa-service-manager.mjs — a plain Node helper spawned as a
   SEPARATE process. This file never imports Node builtins, so webpack
   never tries to bundle net/http/child_process into the Next build
   (the Next 15.5 instrumentation compile cannot resolve them).

   Behaviour (see scripts/wa-service-manager.mjs):
     - skipped when port 4000 is busy (no duplicate Baileys socket);
     - service spawned from whatsapp-service/ with its own .env
       (PORT=4000, HOST=127.0.0.1, AUTH_DIR=auth — existing session kept);
     - skipped for production start/build unless WA_SERVICE_AUTO_START=1;
     - the manager forwards service logs and waits for /health;
     - Ctrl+C (SIGINT on the console process group) stops BOTH — the
       manager also tree-kills the service as a safety net. ==== */
async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  await registerMonitoring(); // O3: process error capture (all runtimes)
  await registerWhatsApp();   // WhatsApp Baileys service (dev / opt-in prod)
  await registerBackupService(); // AL-NASSIM backup daemon (all environments)
}

async function registerWhatsApp() {
  if (process.env.NODE_ENV !== 'development' && process.env.WA_SERVICE_AUTO_START !== '1') return;
  if (process.env.NASSIM_WA_STARTED === '1') return; // hot-reload re-entry guard
  process.env.NASSIM_WA_STARTED = '1';

  // Escaped require: keeps child_process OUT of the webpack dependency
  // graph entirely; at runtime (dev server inside Node) this resolves to
  // the real require. The manager script holds all process logic.
  const req = eval('require');
  const { spawn } = req('child_process');
  const manager = spawn(process.execPath, ['scripts/wa-service-manager.mjs'], {
    stdio: 'inherit',
    windowsHide: true,
  });
  console.log('[wa-service] manager started (pid ' + manager.pid + ') — WhatsApp service on 127.0.0.1:4000, Next.js on 0.0.0.0:3000');

  // Safety net: if the Next server exits without a console signal (crash,
  // IDE stop), take the service's process tree down with it.
  const killManagerTree = () => {
    try {
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(manager.pid), '/T', '/F'], { windowsHide: true });
      else process.kill(manager.pid, 'SIGTERM');
    } catch (e) { /* already gone */ }
  };
  process.once('exit', killManagerTree);
  process.once('SIGTERM', () => { killManagerTree(); process.exit(0); });
}

/* ==== AL-NASSIM backup service auto-start (all environments) ============
   The backup daemon (PostgreSQL-backed scheduler + worker,
   scripts/backup/nassim-backup-daemon.mjs --mode all) is a required part
   of the application deployment, so it starts with the web server in
   development AND production — no Windows Task Scheduler, no browser
   session and no interactive user required.

   - process management lives in scripts/backup/backup-service-manager.mjs
     (cross-platform supervisor: restart-on-exit with bounded backoff,
     log capture, graceful SIGTERM forwarding);
   - the supervisor is a separate process so webpack never bundles
     child_process (same pattern as the WhatsApp service manager);
   - duplicate prevention does NOT depend on single-instance spawning:
     the PostgreSQL queue deduplicates schedule periods and locks job
     claiming, so multiple daemon instances are always safe;
   - opt out with BACKUP_DAEMON_AUTO_START=0 (e.g. when the daemon is
     supervised externally by systemd or a platform worker service);
   - when the web server stops, the supervisor tree-kills the daemon,
     which releases its leases gracefully (any interrupted job is
     recovered by the PostgreSQL lease mechanism on the next start). ==== */
async function registerBackupService() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.BACKUP_DAEMON_AUTO_START === '0') {
    console.log('[bk-service] auto-start disabled (BACKUP_DAEMON_AUTO_START=0)');
    return;
  }
  if (process.env.NASSIM_BK_STARTED === '1') return; // hot-reload re-entry guard
  process.env.NASSIM_BK_STARTED = '1';

  const req = eval('require');
  const { spawn } = req('child_process');
  let manager = spawn(process.execPath, ['scripts/backup/backup-service-manager.mjs'], {
    stdio: 'inherit',
    windowsHide: true,
  });
  console.log('[bk-service] manager started (pid ' + manager.pid + ') — backup daemon supervised as an application-managed service');

  // Supervision: if the manager itself dies unexpectedly (crash, force-kill
  // by an operator), respawn it after a short backoff so backup scheduling
  // never depends on a full application restart.
  let respawnTimer = null;
  const watchManager = (m) => {
    m.on('exit', (code, signal) => {
      if (respawnTimer) return;
      console.log('[bk-service] manager exited (code=' + code + ' signal=' + signal + ') — respawning in 5 s');
      respawnTimer = setTimeout(() => {
        respawnTimer = null;
        const next = spawn(process.execPath, ['scripts/backup/backup-service-manager.mjs'], {
          stdio: 'inherit',
          windowsHide: true,
        });
        console.log('[bk-service] manager respawned (pid ' + next.pid + ')');
        watchManager(next);
        manager = next;
      }, 5000);
    });
  };
  watchManager(manager);

  const killManagerTree = () => {
    if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null; }
    try {
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(manager.pid), '/T', '/F'], { windowsHide: true });
      else process.kill(manager.pid, 'SIGTERM');
    } catch (e) { /* already gone */ }
  };
  process.once('exit', killManagerTree);
  process.once('SIGTERM', () => { killManagerTree(); process.exit(0); });
  process.once('SIGINT', () => { killManagerTree(); process.exit(0); });
}

// O3: process-level error capture. Lazy require keeps the monitoring module
// out of the edge/webpack graph (same pattern as the manager require above).
// O7 addition: wire the rate-limit block feed from lib/security.ts into the
// monitoring module so blocked requests appear on the monitoring page.
async function registerMonitoring() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  try {
    const req = eval('require');
    process.on('unhandledRejection', (reason) => {
      try { req('./lib/monitoring').captureError('process.unhandledRejection', reason); } catch { /* never throw */ }
    });
    process.on('uncaughtException', (err) => {
      try { req('./lib/monitoring').captureError('process.uncaughtException', err); } catch { /* never throw */ }
    });
  } catch { /* monitoring must never break startup */ }
}

module.exports = { register, registerMonitoring };
