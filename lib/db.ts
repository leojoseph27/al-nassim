import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
// Importing lib/env triggers startup validation of required environment
// variables (DATABASE_URL, JWT_SECRET, etc.) before the Prisma client is
// constructed. The import has a module-level side effect.
import "@/lib/env";

// Prisma 7 (O4 Group 3): the Rust query engine is gone — connections go
// through the PostgreSQL driver adapter. The pooled Neon DATABASE_URL is
// used at runtime (same as v6); the CLI uses DIRECT_URL via prisma.config.ts.
// Runtime database-target guard (fail-closed): an external database host is
// only allowed when the process is explicitly a production context
// (NODE_ENV=production, e.g. Vercel). A dev/test process can never silently
// connect outward — set APP_TARGET_ENV=production explicitly if ever needed.
(function assertRuntimeDbTarget() {
  const raw = process.env.DATABASE_URL || "";
  let host = "";
  try { host = new URL(raw).hostname; } catch { return; /* lib/env validates presence/format */ }
  const local = host === "localhost" || host === "127.0.0.1" || host === "::1";
  const authorizedProduction = process.env.NODE_ENV === "production" || process.env.APP_TARGET_ENV === "production";
  if (!local && !authorizedProduction) {
    throw new Error(
      `DATABASE SAFETY GUARD: DATABASE_URL points to external host "${host}" but this process is not a production context. ` +
      `Refusing to connect (fail-closed). Set NODE_ENV/APP_TARGET_ENV=production only through the approved production procedure.`,
    );
  }
})();

// Session timezone is pinned to UTC: Prisma 7 + driver adapters serialize
// DateTime parameters as naive UTC strings, so a non-UTC server session
// timezone (Neon pooler defaults to Asia/Riyadh) would shift every
// timestamptz write by +3 h. Naive `timestamp` columns are unaffected
// (Prisma always stores UTC wall-clock there).
const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL,
  options: "-c timezone=UTC",
});

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma = globalForPrisma.prisma ?? new PrismaClient({ adapter });

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
