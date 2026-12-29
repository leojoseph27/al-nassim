import { NextResponse } from "next/server";
import { writeFile, readFile, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { requireAdmin } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { readZip } from "@/lib/backup-zip";

export const dynamic = "force-dynamic";

/* NON-DESTRUCTIVE product restore (ADMIN only).
   Validates a previously downloaded products backup ZIP and imports the
   products that do not already exist. Since schema v2 the archive is
   SELF-CONTAINED for catalog dependencies: complete Category, Subcategory,
   Department (and Section when referenced) records ship inside products.json,
   so a fresh database can recreate them — no manual seeding.
   Existing records are NEVER modified or deleted:
     - catalog row with same id + identical data  → already restored, skipped
     - catalog row with same id + DIFFERENT data  → conflict, existing preserved
     - product whose id OR slug already exists    → skipped, reported
   Image files are written only when absent on disk. POST ?dryRun=1 returns
   the full validation report and changes nothing. Import order inside one
   transaction: departments → sections → categories → subcategories →
   custom attributes → optional reference tables → products → related links. */

const UPLOAD_DIR = path.join(process.cwd(), "public", "uploads");
const CHUNK_DIR = path.join(os.tmpdir(), "nassim-restore");
const BATCH = 500;

interface ArchiveProduct {
  id?: number;
  slug?: string;
  name?: string;
  categoryId?: number;
  image?: string;
  images?: string[];
  mediaImages?: { url?: string; isPrimary?: boolean; sortOrder?: number }[];
  colors?: { colorId?: number }[];
  sizes?: { sizeId?: number }[];
  customValues?: { attributeId?: number; value?: string }[];
  relatedFrom?: { productId?: number; relatedId?: number; displayOrder?: number }[];
  relatedTo?: { productId?: number; relatedId?: number; displayOrder?: number }[];
  stockMovements?: { delta?: number; reason?: string; note?: string; actorId?: number | null; createdAt?: string }[];
  [key: string]: unknown;
}
interface ArchiveCatalogRow {
  id?: number;
  slug?: string;
  name?: string;
  departmentId?: number;
  sectionId?: number | null;
  categoryId?: number;
  subcategoryId?: number | null;
  purchaseMode?: string;
  [key: string]: unknown;
}

function uploadedName(url: unknown): string | null {
  if (typeof url !== "string" || !url) return null;
  const match = url.match(/\/uploads\/([^/?#]+)/);
  if (!match) return null;
  try {
    return path.basename(decodeURIComponent(match[1]));
  } catch {
    return path.basename(match[1]);
  }
}

/* Canonical JSON comparison for "identical data" catalog conflict detection.
   Normalizes Prisma Decimal/Date to their JSON forms (as the archive stores them). */
function normForCanon(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return Number(v);
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object" && "s" in (v as object) && "d" in (v as object) && "e" in (v as object)) return String(v);
  if (Array.isArray(v)) return v.map(normForCanon);
  if (typeof v === "object") { const o: Record<string, unknown> = {}; for (const k of Object.keys(v as object)) o[k] = normForCanon((v as Record<string, unknown>)[k]); return o; }
  return v;
}
const canonOf = (row: Record<string, unknown>) => {
  const o: Record<string, unknown> = {};
  for (const k of Object.keys(row).sort()) o[k] = normForCanon(row[k]);
  return JSON.stringify(o);
};

type CatalogKind = "departments" | "sections" | "categories" | "subcategories" | "brands" | "materials" | "suppliers" | "units" | "countries" | "taxes" | "customAttributes";

export async function POST(req: Request) {
  const admin = await requireAdmin();
  if (!admin) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  const dryRun = url.searchParams.get("dryRun") === "1";
  /* The archive arrives CHUNKED as raw octet-stream slices (the dev server
     caps single request bodies at ~10MB and multipart breaks even earlier).
     The client sends ?uploadId + ?chunk per slice and ?last=1 on the final
     one; slices are appended into a temp file, which is parsed and deleted
     once complete. */
  let bytes: Buffer;
  const contentType = req.headers.get("content-type") ?? "";
  const uploadId = (url.searchParams.get("uploadId") ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
  const chunkIndex = Number(url.searchParams.get("chunk") ?? "0");
  const isLast = url.searchParams.get("last") === "1";

  if (uploadId && Number.isFinite(chunkIndex) && !(contentType.includes("multipart/form-data"))) {
    const slice = Buffer.from(await req.arrayBuffer());
    await mkdir(CHUNK_DIR, { recursive: true });
    const partPath = path.join(CHUNK_DIR, `products-${uploadId}.part`);
    await writeFile(partPath, slice, chunkIndex === 0 ? {} : { flag: "a" });
    if (!isLast) return NextResponse.json({ ok: true, received: slice.length });
    bytes = await readFile(partPath);
    await rm(partPath, { force: true });
  } else {
    const file = (await req.formData()).get("file");
    if (!(file instanceof File)) return NextResponse.json({ error: "Attach the backup ZIP as the file field" }, { status: 400 });
    bytes = Buffer.from(await file.arrayBuffer());
  }
  let files: Map<string, Buffer>;
  try {
    files = readZip(bytes).files;
  } catch (err) {
    return NextResponse.json({ error: `Cannot read archive (${bytes.length} bytes received): ${(err as Error).message}` }, { status: 400 });
  }

  try {
    return await runRestore(dryRun, files);
  } catch (err) {
    return NextResponse.json({ error: `Restore failed: ${(err as Error).message}` }, { status: 500 });
  }
}

async function runRestore(dryRun: boolean, files: Map<string, Buffer>) {

  const productsRaw = files.get("products.json");
  if (!productsRaw) return NextResponse.json({ error: "products.json is missing from the archive" }, { status: 400 });
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(productsRaw.toString("utf8")) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "products.json is not valid JSON" }, { status: 400 });
  }
  const schema = typeof parsed.schema === "string" ? parsed.schema : "";
  const SCHEMA_V1 = "nassim-products-backup/1";
  const SCHEMA_V2 = "nassim-products-backup/2";
  if (schema !== SCHEMA_V1 && schema !== SCHEMA_V2) {
    return NextResponse.json({ error: `Unsupported archive schema "${schema || "(missing)"}" — expected ${SCHEMA_V1} or ${SCHEMA_V2}` }, { status: 400 });
  }
  const archived = Array.isArray(parsed.products) ? (parsed.products as ArchiveProduct[]) : null;
  if (!archived) return NextResponse.json({ error: "products.json does not contain a products array" }, { status: 400 });
  const arrayOr = (key: string): ArchiveCatalogRow[] => (Array.isArray(parsed[key]) ? (parsed[key] as ArchiveCatalogRow[]) : []);
  // v2 = self-contained catalog; v1 archives carry no catalog data (legacy)
  const archiveCatalog: Partial<Record<CatalogKind, ArchiveCatalogRow[]>> = schema === SCHEMA_V2 ? {
    departments: arrayOr("departments"),
    sections: arrayOr("sections"),
    categories: arrayOr("categories"),
    subcategories: arrayOr("subcategories"),
    brands: arrayOr("brands"),
    materials: arrayOr("materials"),
    suppliers: arrayOr("suppliers"),
    units: arrayOr("units"),
    countries: arrayOr("countries"),
    taxes: arrayOr("taxes"),
    customAttributes: arrayOr("customAttributes"),
  } : {};
  const legacy = schema === SCHEMA_V1;

  // Live reference maps (batched reads — no truncation on large catalogues).
  const liveProducts = new Map<number, string>();
  let cursor: number | undefined;
  for (;;) {
    const batch = await prisma.product.findMany({
      take: BATCH,
      orderBy: { id: "asc" },
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, slug: true },
    });
    if (!batch.length) break;
    for (const p of batch) liveProducts.set(p.id, p.slug);
    cursor = batch[batch.length - 1].id;
    if (batch.length < BATCH) break;
  }
  const liveSlugs = new Set(liveProducts.values());
  const liveColors = new Set((await prisma.color.findMany({ select: { id: true } })).map((c) => c.id));
  const liveSizes = new Set((await prisma.size.findMany({ select: { id: true } })).map((c) => c.id));

  // live catalog rows (small tables — full rows for identical/conflict detection)
  const liveCatalog: Partial<Record<CatalogKind, Map<number, Record<string, unknown>>>> = {};
  const liveCatalogSlugs: Partial<Record<CatalogKind, Map<string, number>>> = {};
  const catalogModels: Record<CatalogKind, () => Promise<Record<string, unknown>[]>> = {
    departments: async () => await prisma.department.findMany(),
    sections: async () => await prisma.section.findMany(),
    categories: async () => await prisma.category.findMany(),
    subcategories: async () => await prisma.subcategory.findMany(),
    brands: async () => await prisma.brand.findMany(),
    materials: async () => await prisma.material.findMany(),
    suppliers: async () => await prisma.supplier.findMany(),
    units: async () => await prisma.unit.findMany(),
    countries: async () => await prisma.country.findMany(),
    taxes: async () => await prisma.tax.findMany(),
    customAttributes: async () => await prisma.customAttribute.findMany(),
  };
  for (const kind of Object.keys(catalogModels) as CatalogKind[]) {
    const rows = (await catalogModels[kind]()) as unknown as Record<string, unknown>[];
    const m = new Map<number, Record<string, unknown>>();
    const sl = new Map<string, number>();
    for (const r of rows) { m.set(r.id as number, r); if (typeof r.slug === "string") sl.set(r.slug, r.id as number); }
    liveCatalog[kind] = m;
    liveCatalogSlugs[kind] = sl;
  }
  const liveAttributes = new Set(liveCatalog.customAttributes!.keys());

  const report = {
    archiveSchema: schema,
    legacyArchive: legacy,
    productsInArchive: archived.length,
    categoriesInArchive: (archiveCatalog.categories ?? []).length,
    subcategoriesInArchive: (archiveCatalog.subcategories ?? []).length,
    departmentsInArchive: (archiveCatalog.departments ?? []).length,
    sectionsInArchive: (archiveCatalog.sections ?? []).length,
    imagesInArchive: [...files.keys()].filter((n) => n.startsWith("images/")).length,
    restorable: 0,
    conflicts: [] as { id?: number; slug?: string; reason: string }[],
    catalogConflicts: [] as { kind: string; id?: number; slug?: string; reason: string }[],
    catalogIdentical: {} as Record<string, number>,
    invalid: [] as { index: number; reason: string }[],
    missingCategories: [] as { id?: number; slug?: string; categoryId: number }[],
    missingDependencies: [] as { kind: string; id?: number; slug?: string; reason: string }[],
    missingImages: [] as { product: string; file: string }[],
    imagesToWrite: 0,
  };
  for (const k of Object.keys(catalogModels)) report.catalogIdentical[k] = 0;

  /* ---- archive catalog validation: shape, duplicates, internal FK closure ---- */
  const catalogIds = new Map<CatalogKind, Set<number>>();
  const catalogOk = new Map<CatalogKind, Map<number, ArchiveCatalogRow>>();
  const requiredFields: Record<CatalogKind, string[]> = {
    departments: ["id", "slug", "name"],
    sections: ["id", "slug", "name", "departmentId"],
    categories: ["id", "slug", "name", "departmentId"],
    subcategories: ["id", "slug", "name", "categoryId"],
    brands: ["id", "slug", "name"],
    materials: ["id", "slug", "name"],
    suppliers: ["id", "slug", "name"],
    units: ["id", "slug", "name"],
    countries: ["id", "slug", "name"],
    taxes: ["id", "slug", "name"],
    customAttributes: ["id", "slug", "name"],
  };
  for (const kind of Object.keys(catalogModels) as CatalogKind[]) {
    const ids = new Set<number>();
    const ok = new Map<number, ArchiveCatalogRow>();
    const slugs = new Set<string>();
    (archiveCatalog[kind] ?? []).forEach((row, index) => {
      if (!row || typeof row !== "object" || typeof row.id !== "number") {
        report.invalid.push({ index, reason: `${kind}: missing numeric id` });
        return;
      }
      for (const f of requiredFields[kind]) {
        const v = row[f === "departmentId" || f === "sectionId" || f === "categoryId" ? f : f];
        if (v === undefined || v === null && f !== "sectionId") {
          // sectionId is nullable; departmentId/categoryId required
          if (!(f === "sectionId")) {
            report.invalid.push({ index, reason: `${kind} #${row.id}: missing required field "${f}"` });
            return;
          }
        }
      }
      if (ids.has(row.id)) { report.invalid.push({ index, reason: `${kind}: duplicate id ${row.id} within the archive` }); return; }
      if (typeof row.slug === "string" && slugs.has(row.slug)) { report.invalid.push({ index, reason: `${kind}: duplicate slug "${row.slug}" within the archive` }); return; }
      if (typeof row.slug === "string") slugs.add(row.slug);
      ids.add(row.id);
      ok.set(row.id, row);
    });
    catalogIds.set(kind, ids);
    catalogOk.set(kind, ok);
  }
  // internal FK closure: subcategory→category, category→department, category→section.
  // FK-broken rows are REMOVED from the importable set — importing them would
  // throw a FK violation inside the transaction and roll back the whole import.
  const resolveId = (kind: CatalogKind, id: number | null | undefined, label: string, required: boolean): boolean => {
    if (id === null || id === undefined) return !required;
    const inArchive = catalogOk.get(kind)?.has(id);
    const inLive = liveCatalog[kind]!.has(id);
    if (!inArchive && !inLive) {
      report.missingDependencies.push({ kind, id, reason: `${label}: references ${kind} id ${id} which is neither in the archive nor in the destination database` });
      return false;
    }
    return true;
  };
  const broken: { kind: CatalogKind; id: number }[] = [];
  for (const [, row] of catalogOk.get("categories") ?? []) {
    if (!resolveId("departments", row.departmentId as number, `category "${row.slug}"`, true)) broken.push({ kind: "categories", id: row.id as number });
    else if (!resolveId("sections", row.sectionId as number | null, `category "${row.slug}"`, false)) broken.push({ kind: "categories", id: row.id as number });
  }
  for (const [, row] of catalogOk.get("subcategories") ?? []) {
    if (!resolveId("categories", row.categoryId as number, `subcategory "${row.slug}"`, true)) broken.push({ kind: "subcategories", id: row.id as number });
  }
  for (const [, row] of catalogOk.get("sections") ?? []) {
    if (!resolveId("departments", row.departmentId as number, `section "${row.slug}"`, true)) broken.push({ kind: "sections", id: row.id as number });
  }
  for (const [, row] of catalogOk.get("customAttributes") ?? []) {
    if (!resolveId("subcategories", row.subcategoryId as number | null, `custom attribute "${row.slug}"`, false)) broken.push({ kind: "customAttributes", id: row.id as number });
  }
  for (const b of broken) {
    catalogOk.get(b.kind)!.delete(b.id);
    report.invalid.push({ index: b.id, reason: `${b.kind} #${b.id}: excluded — foreign-key target missing (see missingDependencies)` });
  }

  /* ---- effective resolvable-id sets: archive ∪ destination ---- */
  const effective = (kind: CatalogKind): Set<number> => {
    const s = new Set(liveCatalog[kind]!.keys());
    for (const id of catalogOk.get(kind)?.keys() ?? []) s.add(id);
    return s;
  };
  const effectiveCategories = effective("categories");
  const effectiveSubcategories = effective("subcategories");
  const effectiveAttributes = effective("customAttributes");
  const effectiveBrands = effective("brands");
  const effectiveMaterials = effective("materials");
  const effectiveSuppliers = effective("suppliers");
  const effectiveUnits = effective("units");
  const effectiveCountries = effective("countries");
  const effectiveTaxes = effective("taxes");

  /* ---- product validation ---- */
  const seenIds = new Set<number>();
  const seenSlugs = new Set<string>();
  for (let index = 0; index < archived.length; index++) {
    const p = archived[index];
    const label = p?.slug ?? `#${p?.id ?? index}`;
    if (!p || typeof p !== "object" || typeof p.id !== "number" || typeof p.slug !== "string" || !p.slug || typeof p.name !== "string") {
      report.invalid.push({ index, reason: "missing id, slug or name" });
      continue;
    }
    if (seenIds.has(p.id) || seenSlugs.has(p.slug)) {
      report.invalid.push({ index, reason: `duplicate ${seenIds.has(p.id) ? `id ${p.id}` : `slug ${p.slug}`} within the archive — row skipped` });
      continue;
    }
    seenIds.add(p.id);
    seenSlugs.add(p.slug);
    if (liveProducts.has(p.id) || liveSlugs.has(p.slug)) {
      report.conflicts.push({ id: p.id, slug: p.slug, reason: "a product with this id or slug already exists — existing record preserved" });
      continue;
    }
    if (typeof p.categoryId !== "number" || !effectiveCategories.has(p.categoryId)) {
      report.missingCategories.push({ id: p.id, slug: p.slug, categoryId: p.categoryId ?? -1 });
      continue;
    }
    if (p.subcategoryId != null && !effectiveSubcategories.has(p.subcategoryId as number)) {
      report.missingDependencies.push({ kind: "subcategories", id: p.subcategoryId as number, slug: p.slug, reason: `product "${label}": references subcategory id ${p.subcategoryId} which is neither in the archive nor in the destination database` });
      continue;
    }
    const optRefs: [number | null | undefined, Set<number>, string][] = [
      [p.brandId as number | null, effectiveBrands, "brands"],
      [p.materialId as number | null, effectiveMaterials, "materials"],
      [p.supplierId as number | null, effectiveSuppliers, "suppliers"],
      [p.unitId as number | null, effectiveUnits, "units"],
      [p.countryId as number | null, effectiveCountries, "countries"],
      [p.taxId as number | null, effectiveTaxes, "taxes"],
    ];
    const bad = optRefs.find(([v, set]) => v != null && !set.has(v as number));
    if (bad) {
      report.missingDependencies.push({ kind: bad[2], id: bad[0] as number, slug: p.slug, reason: `product "${label}": references ${bad[2]} id ${bad[0]} which is neither in the archive nor in the destination database` });
      continue;
    }
    for (const cv of p.customValues ?? []) {
      if (typeof cv?.attributeId === "number" && !effectiveAttributes.has(cv.attributeId)) {
        report.missingDependencies.push({ kind: "customAttributes", id: cv.attributeId, slug: p.slug, reason: `product "${label}": references custom attribute id ${cv.attributeId} which is neither in the archive nor in the destination database` });
      }
    }
    for (const url of [p.image, ...(p.images ?? []), ...(p.mediaImages ?? []).map((im) => im?.url)]) {
      const name = uploadedName(url);
      if (!name) continue;
      if (!files.has(`images/${name}`)) report.missingImages.push({ product: label, file: name });
    }
    report.restorable++;
  }

  if (dryRun) return NextResponse.json({ ok: true, dryRun: true, report });

  /* ---- image writes first (not transactional — the "wx" flag keeps them
     never-overwriting); all DB creates run in ONE transaction so a failure
     rolls back every catalog and product row together. ---- */
  let imagesWritten = 0;
  let imagesKept = 0;
  for (const p of archived) {
    if (!p || typeof p.id !== "number" || typeof p.slug !== "string" || typeof p.name !== "string") continue;
    if (liveProducts.has(p.id) || liveSlugs.has(p.slug)) continue;
    if (typeof p.categoryId !== "number" || !effectiveCategories.has(p.categoryId)) continue;
    for (const url of [p.image, ...(p.images ?? []), ...(p.mediaImages ?? []).map((im) => im?.url)]) {
      const fileName = uploadedName(url);
      if (!fileName) continue;
      const entry = files.get(`images/${fileName}`);
      if (!entry) continue;
      const diskPath = path.join(UPLOAD_DIR, fileName);
      try {
        await writeFile(diskPath, entry, { flag: "wx" }); // never overwrite an existing file
        imagesWritten++;
      } catch {
        imagesKept++; // file already exists on disk — preserved as-is
      }
    }
  }

  let created = 0;
  let relatedCreated = 0;
  const createdIds: number[] = [];
  const catalogCreated: Record<string, number> = {};
  for (const k of Object.keys(catalogModels)) catalogCreated[k] = 0;

  await prisma.$transaction(async (tx) => {
    /* 1. catalog dependencies in FK order. Same id + identical data → skip
       (already restored); same id or slug + different data → conflict, keep
       existing; absent → create from the complete archive record. */
    const txCreatedIds = new Map<CatalogKind, Set<number>>(
      (Object.keys(catalogModels) as CatalogKind[]).map((k) => [k, new Set<number>()]),
    );
    const importOrder: CatalogKind[] = ["departments", "sections", "categories", "subcategories", "customAttributes", "brands", "materials", "suppliers", "units", "countries", "taxes"];
    for (const kind of importOrder) {
      const rows = [...(catalogOk.get(kind)?.entries() ?? [])];
      const live = liveCatalog[kind]!;
      const liveSl = liveCatalogSlugs[kind]!;
      const createdSet = txCreatedIds.get(kind)!;
      for (const [id, row] of rows) {
        const existing = live.get(id);
        const slugOwner = typeof row.slug === "string" ? liveSl.get(row.slug) : undefined;
        if (existing) {
          if (canonOf(existing) === canonOf(row)) { report.catalogIdentical[kind]++; continue; }
          report.catalogConflicts.push({ kind, id, slug: row.slug as string, reason: `${kind} id ${id} already exists with DIFFERENT data — existing record preserved, archive row skipped` });
          continue;
        }
        if (slugOwner !== undefined) {
          report.catalogConflicts.push({ kind, id, slug: row.slug as string, reason: `${kind} slug "${row.slug}" already exists (id ${slugOwner}) — existing record preserved, archive row skipped` });
          continue;
        }
        const { id: _id, ...fields } = row as Record<string, unknown>;
        const model = (tx as unknown as Record<string, { create: (a: { data: Record<string, unknown> }) => Promise<unknown> }>)[
          { departments: "department", sections: "section", categories: "category", subcategories: "subcategory", brands: "brand", materials: "material", suppliers: "supplier", units: "unit", countries: "country", taxes: "tax", customAttributes: "customAttribute" }[kind]!
        ];
        await model.create({ data: { ...fields, id } });
        // keep live maps in sync so later kinds and products resolve
        live.set(id, row);
        if (typeof row.slug === "string") liveSl.set(row.slug, id);
        createdSet.add(id);
        catalogCreated[kind]++;
        if (kind === "customAttributes") liveAttributes.add(id);
      }
    }

    /* 2. products — categories now resolvable from live ∪ freshly created rows */
    const importable = archived.filter((p): p is ArchiveProduct & { id: number; slug: string; name: string } =>
      !!p && typeof p.id === "number" && typeof p.slug === "string" && !!p.slug && typeof p.name === "string" &&
      !liveProducts.has(p.id) && !liveSlugs.has(p.slug) &&
      typeof p.categoryId === "number" && effectiveCategories.has(p.categoryId));

    for (const p of importable) {
      const {
        id, slug, name, categoryId, image, images, mediaImages, colors, sizes, customValues, relatedFrom, relatedTo, stockMovements,
        ...scalars
      } = p;
      createdIds.push(id);
      /* image/images re-added explicitly (would otherwise be silently dropped) */
      const createData = {
        ...(scalars as object),
          id, slug, name, categoryId,
          image: typeof image === "string" ? image : "",
          images: Array.isArray(images) ? images.filter((u): u is string => typeof u === "string") : [],
          colors: {
            create: (colors ?? [])
              .filter((c) => typeof c?.colorId === "number" && liveColors.has(c.colorId))
              .map((c) => ({ colorId: c.colorId as number })),
          },
          sizes: {
            create: (sizes ?? [])
              .filter((s) => typeof s?.sizeId === "number" && liveSizes.has(s.sizeId))
              .map((s) => ({ sizeId: s.sizeId as number })),
          },
          mediaImages: {
            create: (mediaImages ?? [])
              .filter((im) => typeof im?.url === "string")
              .map((im) => ({ url: im.url as string, isPrimary: !!im.isPrimary, sortOrder: im.sortOrder ?? 0 })),
          },
          customValues: {
            create: (customValues ?? [])
              .filter((cv) => typeof cv?.attributeId === "number" && liveAttributes.has(cv.attributeId))
              .map((cv) => ({ attributeId: cv.attributeId as number, value: cv.value ?? "" })),
          },
        } as unknown as Parameters<typeof tx.product.create>[0]["data"];
      await tx.product.create({ data: createData });
      created++;
    }

    /* 3. related-product links (order-safe; unique collisions pre-filtered) */
    const liveLinks = new Set(
      (await tx.relatedProduct.findMany({ select: { productId: true, relatedId: true } }))
        .map((l) => `${l.productId}->${l.relatedId}`),
    );
    for (const p of archived) {
      if (!p || typeof p.id !== "number" || !createdIds.includes(p.id)) continue;
      for (const rel of [...(p.relatedFrom ?? []), ...(p.relatedTo ?? [])]) {
        if (typeof rel?.productId !== "number" || typeof rel?.relatedId !== "number") continue;
        if (!liveProducts.has(rel.productId) && !createdIds.includes(rel.productId)) continue;
        if (!liveProducts.has(rel.relatedId) && !createdIds.includes(rel.relatedId)) continue;
        const key = `${rel.productId}->${rel.relatedId}`;
        if (liveLinks.has(key)) continue;
        await tx.relatedProduct.create({ data: { productId: rel.productId, relatedId: rel.relatedId, displayOrder: rel.displayOrder ?? 0 } });
        liveLinks.add(key);
        relatedCreated++;
      }
    }
  }, { maxWait: 10_000, timeout: 300_000 });

  return NextResponse.json({
    ok: true,
    result: {
      ...report,
      created,
      imagesWritten,
      imagesKept,
      relatedCreated,
      catalogCreated,
    },
  });
}
