import "dotenv/config";
import { defineConfig, env } from "prisma/config";

// Prisma 7 configuration (O4 Group 3). Replaces the datasource url/directUrl
// that used to live in prisma/schema.prisma.
//   - CLI (validate / generate / migrate deploy) connects through
//     DIRECT_URL — the unpooled Neon connection, same role as the v6
//     `directUrl` field.
//   - The runtime client (lib/db.ts) still uses DATABASE_URL (pooled) via
//     its driver adapter.
export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: env("DIRECT_URL"),
  },
});
