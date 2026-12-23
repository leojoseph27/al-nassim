import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
// Importing lib/env triggers startup validation of required environment
// variables (DATABASE_URL, JWT_SECRET, etc.) before the Prisma client is
// constructed. The import has a module-level side effect.
import "@/lib/env";

// Prisma 7 (O4 Group 3): the Rust query engine is gone — connections go
// through the PostgreSQL driver adapter. The pooled Neon DATABASE_URL is
// used at runtime (same as v6); the CLI uses DIRECT_URL via prisma.config.ts.
const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma = globalForPrisma.prisma ?? new PrismaClient({ adapter });

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
