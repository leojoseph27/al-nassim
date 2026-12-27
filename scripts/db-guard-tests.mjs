// db-guard-tests.mjs — automated tests for the database safety guard.
// Purely mocked: calls guardDbTargets() with controlled inputs. Never connects
// to any database. Run: node scripts/db-guard-tests.mjs
import { pathToFileURL } from "node:url";
import path from "node:path";

// Import the TS guard by transpiling on the fly is overkill; re-implement the
// exact same import the app uses via tsx-less approach: prisma-env.ts is TS,
// so compile-check it separately (tsc) and here test the logic via a thin
// mirrored copy is fragile. Instead: use node's TS support (Node 24 runs TS
// natively with --experimental-strip-types; 24.x strips types by default for
// .ts imports).
const mod = await import(pathToFileURL(path.join(process.cwd(), "prisma-env.ts")).href);
const { guardDbTargets, classifyTarget } = mod;

const NEON = "postgresql://u:pw@ep-x-pooler.neon.tech/neondb";
const LIVE = "postgresql://u:pw@localhost:5432/nassim";
const TEST = "postgresql://u:pw@localhost:5432/nassim_e2e_x1";
const ODD = "postgresql://u:pw@localhost:5432/postgres";
const results = [];
const check = (name, cond, detail = "") => { results.push({ name, pass: cond }); console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`); };

// 1. DATABASE_URL=test, DIRECT_URL=production(nassim) → BLOCK (conflict + the original incident)
let r = guardDbTargets({ databaseUrl: TEST, directUrl: LIVE, cliCommand: "migrate deploy" });
check("1. test DATABASE_URL + live DIRECT_URL blocked", !r.ok && r.reasons.some((x) => x.includes("disagree")));

// 2. DATABASE_URL=production(live), DIRECT_URL=test → BLOCK
r = guardDbTargets({ databaseUrl: LIVE, directUrl: TEST, cliCommand: "migrate deploy" });
check("2. live DATABASE_URL + test DIRECT_URL blocked", !r.ok);

// 3. both test → ALLOW (isolated test connection)
r = guardDbTargets({ databaseUrl: TEST, directUrl: TEST, cliCommand: "migrate deploy" });
check("3. both URLs to isolated test DB allowed", r.ok && r.profile === "test");

// 4. both to external production host without authorization → BLOCK
r = guardDbTargets({ databaseUrl: NEON, directUrl: NEON, cliCommand: "migrate deploy" });
check("4. production host without authorization blocked", !r.ok && r.reasons.some((x) => x.includes("PRISMA_TARGET_ENV=production")));
// 9. authorized production execution → ALLOW
r = guardDbTargets({ databaseUrl: NEON, directUrl: NEON, cliCommand: "migrate deploy", targetEnv: "production" });
check("9. authorized production allowed", r.ok && r.profile === "production");

// 5. unexpected hostname (arbitrary external) → BLOCK
r = guardDbTargets({ databaseUrl: "postgresql://u:pw@db.internal.example.com/app", directUrl: "postgresql://u:pw@db.internal.example.com/app", cliCommand: "migrate deploy" });
check("5. unexpected hostname blocked", !r.ok);

// 6. unexpected local database name ("postgres") for a destructive command → BLOCK
r = guardDbTargets({ databaseUrl: ODD, directUrl: ODD, cliCommand: "migrate deploy" });
check("6. unexpected local db name blocked for destructive command", !r.ok && r.reasons.some((x) => x.includes("unapproved local database")));
// …but non-destructive commands only warn (validate/generate must keep working)
r = guardDbTargets({ databaseUrl: ODD, directUrl: ODD, cliCommand: "" });
check("6b. non-destructive command not hard-blocked on odd db", r.ok);

// 7. missing identification → BLOCK
r = guardDbTargets({ cliCommand: "migrate deploy" });
check("7. missing URLs blocked", !r.ok && r.reasons.some((x) => x.includes("no DATABASE_URL and no DIRECT_URL")));

// 8. stale production credentials in .env.local (simulated: DIRECT_URL=neon from stale file) → BLOCK
r = guardDbTargets({ databaseUrl: TEST, directUrl: NEON, cliCommand: "migrate deploy" });
check("8. stale external DIRECT_URL from .env.local blocked", !r.ok);

// 10. legitimate local development execution (nassim) → ALLOW for dev commands
r = guardDbTargets({ databaseUrl: LIVE, directUrl: LIVE, cliCommand: "migrate dev" });
check("10. legitimate local dev (nassim) allowed", r.ok && r.profile === "local-dev");
r = guardDbTargets({ databaseUrl: LIVE, directUrl: LIVE, cliCommand: "migrate deploy" });
check("10b. local dev migrate deploy allowed (dev DB is authorized)", r.ok);

// bypass must be explicit and auditable
r = guardDbTargets({ databaseUrl: TEST, directUrl: LIVE, cliCommand: "migrate deploy", bypass: "1" });
check("bypass works only when explicitly set", r.ok);
r = guardDbTargets({ databaseUrl: TEST, directUrl: LIVE, cliCommand: "migrate deploy", bypass: "0" });
check("bypass inactive unless =1", !r.ok);

// classify sanity
check("classify: neon is production profile", classifyTarget(NEON).profile === "production");
check("classify: dr_ naming recognized as test", classifyTarget("postgresql://u:pw@localhost:5432/nassim_dr_x").profile === "test");

const failed = results.filter((x) => !x.pass);
console.log(`\nGUARD TESTS: ${results.length - failed.length}/${results.length} PASS${failed.length ? " — FAILURES: " + failed.map((f) => f.name).join(", ") : ""}`);
process.exit(failed.length ? 1 : 0);
