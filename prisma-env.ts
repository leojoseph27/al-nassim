// Central database-target safety guard + local-first env loading.
//
// .env.local values (local PostgreSQL dev) take precedence over .env (Neon);
// production (Vercel) supplies its own env vars — this file is never loaded
// there by Next.js. It IS loaded by prisma.config.ts for every Prisma CLI run.
//
// ── Database safety guard (fail-closed, added after the E2E-DR finding) ─────
// Finding: `prisma migrate deploy` silently resolved DIRECT_URL from
// .env.local (live dev database) even when the caller explicitly set
// DATABASE_URL to an isolated test database. This guard makes every Prisma
// CLI connection target explicit and validated:
//
//   Profiles (by target database name, NOT by NODE_ENV):
//     local-dev      "nassim" on localhost            — the authorized dev DB
//     test / DR      /^nassim_(e2e|test|dr)_/         — isolated test DBs only
//     production     any external host (Neon, …)      — requires
//                     PRISMA_TARGET_ENV=production explicitly in the env
//
//   Fail-closed rules:
//     1. DATABASE_URL and DIRECT_URL must agree (host + db) for destructive
//        CLI commands (migrate dev/deploy/reset/resolve, db push/execute/seed)
//        — a mismatch is always BLOCKED (the E2E-DR failure mode).
//     2. External hosts are BLOCKED unless PRISMA_TARGET_ENV=production.
//     3. Missing DATABASE_URL and DIRECT_URL is BLOCKED.
//     4. Destructive CLI commands against an unexpected local database name
//        (not "nassim", not the test convention) are BLOCKED.
//
// Values are never logged; only hosts and database names appear in messages.
import dotenv from "dotenv";

dotenv.config({ path: ".env.local" }); // local PG wins (already set, dotenv won't override)
dotenv.config({ path: ".env" });       // fills any gaps (Neon fallback for unset vars)

export type DbProfile = "local-dev" | "test" | "production" | "unknown";

const DESTRUCTIVE_CLI =
  /(^|\s)(migrate (dev|deploy|reset|resolve)|db (push|execute|seed))(\s|$)/;

const TEST_DB_RE = /^nassim_(e2e|test|dr)_/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const GUARD_BYPASS = "PRISMA_DB_GUARD_BYPASS"; // emergency escape hatch, must be "1"

export function classifyTarget(rawUrl: string | undefined): { profile: DbProfile; host: string; db: string } {
  if (!rawUrl) return { profile: "unknown", host: "(missing)", db: "(missing)" };
  let u: URL;
  try { u = new URL(rawUrl.replace(/^["']|["']$/g, "")); } catch { return { profile: "unknown", host: "(unparseable)", db: "(unparseable)" }; }
  const host = u.hostname;
  const db = u.pathname.replace(/^\//, "") || "(none)";
  if (!LOCAL_HOSTS.has(host)) return { profile: "production", host, db };
  if (TEST_DB_RE.test(db)) return { profile: "test", host, db };
  if (db === "nassim") return { profile: "local-dev", host, db };
  return { profile: "unknown", host, db };
}

export interface GuardInput {
  databaseUrl?: string;
  directUrl?: string;
  cliCommand?: string;       // e.g. "migrate deploy" — "" for non-CLI usage
  targetEnv?: string;        // process.env.PRISMA_TARGET_ENV
  bypass?: string;           // process.env.PRISMA_DB_GUARD_BYPASS
}

export interface GuardResult { ok: boolean; reasons: string[]; profile: DbProfile; target: string; }

export function guardDbTargets(input: GuardInput): GuardResult {
  const reasons: string[] = [];
  const runtime = classifyTarget(input.databaseUrl);
  const cli = classifyTarget(input.directUrl);
  const destructive = DESTRUCTIVE_CLI.test(input.cliCommand ?? "");
  const profile: DbProfile = cli.profile !== "unknown" ? cli.profile : runtime.profile;
  const target = `${cli.host}/${cli.db}`;

  // 3. missing identification
  if (!input.databaseUrl && !input.directUrl) {
    reasons.push("no DATABASE_URL and no DIRECT_URL found — refusing to guess a connection target");
  }

  // 2. external host requires explicit production authorization
  for (const [label, t] of [["DATABASE_URL", runtime], ["DIRECT_URL", cli]] as const) {
    if (t.profile === "production" && input.targetEnv !== "production") {
      reasons.push(`${label} points to external host "${t.host}" (db "${t.db}") — production access requires PRISMA_TARGET_ENV=production`);
    }
  }

  // 1. conflict between DATABASE_URL and DIRECT_URL
  if (input.databaseUrl && input.directUrl &&
      (runtime.host !== cli.host || runtime.db !== cli.db)) {
    reasons.push(`DATABASE_URL (${runtime.host}/${runtime.db}) and DIRECT_URL (${cli.host}/${cli.db}) disagree — refusing to guess which database is intended`);
  }

  // 4. destructive commands against an unexpected local database name
  if (destructive && cli.profile === "unknown") {
    reasons.push(`destructive Prisma command against unapproved local database "${cli.db}" (approved: "nassim" for dev, /^nassim_(e2e|test|dr)_/ for tests)`);
  }

  const bypass = input.bypass === "1";
  return { ok: reasons.length === 0 || bypass, reasons, profile, target };
}

function cliCommandFromArgv(): string {
  const argv = process.argv.slice(2);
  const joined = argv.join(" ");
  const m = /(?:^|\s)(migrate (?:dev|deploy|reset|resolve)|db (?:push|execute|seed))(\s|$)/.exec(joined);
  return m ? m[1] : "";
}

// Execute the guard for this process. In the Prisma CLI the config module is
// loaded for every command; non-destructive commands (generate, validate,
// studio) only need basic sanity, destructive ones get the full rules.
const cmd = cliCommandFromArgv();
const result = guardDbTargets({
  databaseUrl: process.env.DATABASE_URL,
  directUrl: process.env.DIRECT_URL,
  cliCommand: cmd,
  targetEnv: process.env.PRISMA_TARGET_ENV,
  bypass: process.env[GUARD_BYPASS],
});

if (!result.ok) {
  console.error(`\n🛑 DATABASE SAFETY GUARD — connection refused (fail-closed)`);
  for (const r of result.reasons) console.error(`   - ${r}`);
  console.error(`   Intended target: ${result.target} (profile: ${result.profile})`);
  console.error(`   Fix your environment files or set the target explicitly.`);
  console.error(`   Emergency escape (auditable): set ${GUARD_BYPASS}=1\n`);
  if (DESTRUCTIVE_CLI.test(cmd)) {
    process.exit(100);
  }
  console.error(`   Non-destructive command "${cmd || "(cli)"}" — continuing with the values above; verify the target before proceeding.\n`);
}

// Retained dev sanity warning.
if (process.env.NODE_ENV !== "production" && process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("localhost") && !process.env.DATABASE_URL.includes("127.0.0.1")) {
  const host = new URL(process.env.DATABASE_URL).hostname;
  console.warn(`⚠️  DATABASE_URL resolves to external host "${host}" — expected localhost for development.`);
  console.warn(`   If this is intentional, set NODE_ENV=production or override DATABASE_URL.`);
}

export const prismaEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  DIRECT_URL: process.env.DIRECT_URL,
  NODE_ENV: process.env.NODE_ENV ?? "development",
} as const;
