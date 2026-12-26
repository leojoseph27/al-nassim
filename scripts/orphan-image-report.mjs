#!/usr/bin/env node
/**
 * orphan-image-report.mjs — READ-ONLY orphaned product-image report (RB-2).
 *
 * Identifies, but NEVER deletes:
 *   1. image files under public/uploads that no product references.
 *      References live on Product.image (primary) and Product.images (gallery);
 *      the ProductImage table exists but is unused by the current application
 *      (legacy), so it is also scanned defensively but its emptiness is
 *      reported rather than relied upon.
 *   2. ProductImage rows whose referenced file does not exist on disk
 *      ("missing image files").
 *
 * Shared/multiple references are naturally handled: a file referenced by ANY
 * ProductImage row is considered referenced.
 * Static storefront imagery that is not under public/uploads is out of scope.
 *
 * Safety: no write operations against the database; no file deletion; no
 * arguments cause destructive behaviour. Output is a console report plus an
 * optional JSON report file: node orphan-image-report.mjs [--json <file>].
 *
 * Exit codes: 0 = report produced; 1 = failure.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import "dotenv/config";

const UPLOADS_DIR = path.resolve("public/uploads");
const IMAGE_EXT = /\.(webp|png|jpe?g|gif|avif)$/i;

async function main() {
  const args = process.argv.slice(2);
  const jsonIdx = args.indexOf("--json");
  const jsonOut = jsonIdx > -1 ? args[jsonIdx + 1] : null;

  const envFile = fs.existsSync(".env.local") ? ".env.local" : ".env";
  const envContent = await fsp.readFile(envFile, "utf8");
  const url = envContent.match(/^DATABASE_URL="?(.*?)"?$/m)?.[1];
  if (!url) throw new Error("DATABASE_URL not found in " + envFile);
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });

  // ALL products (active + soft-deleted) — a file referenced by a soft-deleted
  // product must NOT be reported as orphaned (it would be needed on restore).
  const products = await prisma.product.findMany({
    select: { id: true, slug: true, image: true, images: true },
  });
  const legacyRows = await prisma.productImage.findMany({ select: { url: true, productId: true } });
  await prisma.$disconnect();

  const referenced = new Set();
  const missingFiles = [];
  const sources = [];
  for (const p of products) {
    for (const [field, raw] of [["image", p.image], ...p.images.map((u) => ["images", u])]) {
      const name = (raw || "").trim().split("/").pop();
      if (!name) continue;
      sources.push({ product: p.slug || String(p.id), field });
      referenced.add(name);
      if (!fs.existsSync(path.join(UPLOADS_DIR, name)))
        missingFiles.push({ url: raw, product: p.slug || String(p.id), field });
    }
  }
  for (const img of legacyRows) {
    const name = (img.url || "").trim().split("/").pop();
    if (name) referenced.add(name);
  }

  const onDisk = new Set();
  async function walk(dir) {
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile() && IMAGE_EXT.test(e.name)) onDisk.add(path.relative(UPLOADS_DIR, full).split(path.sep).join("/"));
    }
  }
  await walk(UPLOADS_DIR);

  const orphans = [...onDisk].filter((f) => !referenced.has(f)).sort();

  console.log(`Products scanned: ${products.length} (image references: ${sources.length})`);
  console.log(`Legacy ProductImage rows (informational): ${legacyRows.length}`);
  console.log(`Distinct referenced files: ${referenced.size}`);
  console.log(`Image files on disk: ${onDisk.size}`);
  console.log(`\nORPHANED FILES (on disk, not referenced by any product, incl. soft-deleted): ${orphans.length}`);
  for (const f of orphans) console.log(`  ${f}`);
  console.log(`\nMISSING FILES (referenced in DB, absent on disk): ${missingFiles.length}`);
  for (const m of missingFiles) console.log(`  ${JSON.stringify(m)}`);

  if (jsonOut) {
    const report = {
      generatedAt: new Date().toISOString(),
      counts: { products: products.length, references: sources.length, legacyProductImageRows: legacyRows.length, referenced: referenced.size, onDisk: onDisk.size, orphaned: orphans.length, missing: missingFiles.length },
      orphanedFiles: orphans,
      missingFiles,
      note: "READ-ONLY report — no files or records were changed. Deletion requires separate owner approval.",
    };
    await fsp.writeFile(jsonOut, JSON.stringify(report, null, 2));
    console.log(`\nJSON report written: ${jsonOut}`);
  }
}

main().catch((e) => { console.error("FAILED:", e.message || e); process.exit(1); });
