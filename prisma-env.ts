// Local-first env loading for development.
// .env.local values (local PostgreSQL) take precedence over .env (Neon).
// Production (Vercel) uses its own env vars — this file is never loaded there.
import dotenv from "dotenv";

dotenv.config({ path: ".env.local" }); // local PG wins (already set, dotenv won't override)
dotenv.config({ path: ".env" });       // fills any gaps (Neon fallback for unset vars)

// Safety check: in development, verify we're not connecting to Neon
if (process.env.NODE_ENV !== "production" && process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("localhost") && !process.env.DATABASE_URL.includes("127.0.0.1")) {
  const host = new URL(process.env.DATABASE_URL).hostname;
  console.warn(`⚠️  DATABASE_URL resolves to external host "${host}" — expected localhost for development.`);
  console.warn(`   If this is intentional, set NODE_ENV=production or override DATABASE_URL.`);
}
