// AL-NASSIM recovery-secret pack builder (PB-2 — v3: clear, visible prompts).
//
// UNCHANGED SECURITY CORE: AES-256-GCM authenticated encryption, scrypt
// (N=32768, r=8, p=1, dkLen=32) key derivation, unique random salt (16 B) and
// nonce (12 B) per pack, AAD-bound header (ALPACK01 format v1).
//
// THIS VERSION FIXES PROMPT VISIBILITY:
//   - every question is printed with console.log (always visible + flushed);
//   - hidden input (passwords) never echoes — only the question shows;
//   - visible input (logins, confirmations) echoes normally;
//   - pack password is entered twice and both entries must match;
//   - the confirmation (YES) and the password prompts are strictly sequenced
//     so no input can be interpreted at the wrong stage.
//
// Usage:
//   node nassim-recovery-pack.mjs build          manual entry of all 13 items
//   node nassim-recovery-pack.mjs build-auto     auto-fill from local sources
//                                                (+ owner prompts for logins)
//   node nassim-recovery-pack.mjs verify         decrypt + list + verify
//   node nassim-recovery-pack.mjs decrypt <out.tar>
//   (pack password: hidden prompts; or PACK_PASS env var for unattended runs)

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { execFileSync } from "node:child_process";
import { discoverRecoverySecrets } from "./nassim-recovery-discovery.mjs";

const IS_TEST = Boolean(process.env.RECOVERY_PACK_OUTPUT_DIR);
const OUT_DIR = process.env.RECOVERY_PACK_OUTPUT_DIR || "C:\\AL-NASSIM-Physical-Backup-Staging\\Recovery-Pack";
const NL = String.fromCharCode(10);
const MAGIC = Buffer.from("ALPACK01", "ascii");
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const MIN_PASS = 10;

const ITEMS = [
  ["01-backup-key.txt", "Backup encryption key (backup.key) — CRITICAL: decrypts every archive"],
  ["02-database-credentials.txt", "Neon: DATABASE_URL, DIRECT_URL, DATABASE_URL_UNPOOLED, NEON_BRANCH"],
  ["03-jwt-secret.txt", "JWT_SECRET + SESSION_COOKIE_NAME"],
  ["04-app-config.txt", "APP_BASE_URL, APP_URL, TRUSTED_PUBLIC_HOSTS"],
  ["05-seed-credentials.txt", "ADMIN/SUPERADMIN/STAFF/STORE_ORDERS_STAFF email+password"],
  ["06-resend-email.txt", "RESEND_API_KEY, EMAIL_FROM, resend.com login hint"],
  ["07-whatsapp-service.txt", "WHATSAPP_API_KEY, WHATSAPP_SERVICE_URL, WHATSAPP_TEST_RECIPIENT, Meta login hint"],
  ["08-vapid-push-keys.txt", "VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT"],
  ["09-whatsapp-session-recovery.txt", "QR re-link procedure reminder (no secret value)"],
  ["10-cloudflare-dns.txt", "Cloudflare login + DNS zone export contents/attachment note"],
  ["11-registrar-porkbun.txt", "porkbun.com login + domain alnassim.com (expires 2028-05-20)"],
  ["12-bitlocker-keys.txt", "Drives A/B BitLocker recovery keys (fill when drives are deployed)"],
  ["13-tooling-location.txt", "Where the Recovery-Tools bundle copy is stored"],
];

// ---------- stdin: TTY readline (echo-controlled) or piped line queue ----------
let rlTTY = null;
let muting = false;
let pipedLines = null;
let pipedIdx = 0;
let lineHandler = null;

function initStdin() {
  if (!process.stdin.isTTY && pipedLines === null) {
    try { pipedLines = fs.readFileSync(0, "utf8").split(NL); } catch { pipedLines = []; }
  }
  if (process.stdin.isTTY && !rlTTY) {
    rlTTY = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const orig = rlTTY._writeToOutput ? rlTTY._writeToOutput.bind(rlTTY) : null;
    rlTTY._writeToOutput = (str) => {
      // while muting (password input), suppress every echoed character
      if (muting) return;
      if (orig) orig(str);
    };
    rlTTY.on("line", (line) => {
      const h = lineHandler;
      lineHandler = null;
      muting = false;
      if (h) h(line);
    });
  }
}
function readLine(mute) {
  initStdin();
  if (pipedLines !== null) {
    return Promise.resolve(pipedLines[pipedIdx++] ?? "");
  }
  muting = Boolean(mute);
  return new Promise((res) => { lineHandler = res; });
}
function show(question) { console.log(question); } // always visible + flushed
async function askVisible(question) { show(question); return readLine(false); }
async function askHidden(question) { show(question); return readLine(true); }

// ---------- crypto (unchanged format) ----------
function deriveKey(password, salt) { return crypto.scryptSync(password, salt, 32, SCRYPT); }
function encryptPack(password, tarBuffer) {
  const salt = crypto.randomBytes(16);
  const nonce = crypto.randomBytes(12);
  const key = deriveKey(password, salt);
  const header = Buffer.concat([MAGIC, Buffer.from([1, 1]), salt, nonce]);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
  cipher.setAAD(header);
  const ct = Buffer.concat([cipher.update(tarBuffer), cipher.final()]);
  return Buffer.concat([header, cipher.getAuthTag(), ct]);
}
function decryptPack(password, blob) {
  if (blob.length < 53) throw new Error("truncated archive (smaller than the mandatory header)");
  if (!blob.subarray(0, 8).equals(MAGIC)) throw new Error("not an AL-NASSIM recovery pack");
  if (blob[8] !== 1) throw new Error("unsupported pack version");
  const salt = blob.subarray(10, 26);
  const nonce = blob.subarray(26, 38);
  const tag = blob.subarray(38, 54);
  const key = deriveKey(password, salt);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
  decipher.setAAD(blob.subarray(0, 38));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(blob.subarray(54)), decipher.final()]);
}

// ---------- pack password (ask twice, hidden, validated) ----------
async function getNewPackPassword() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const p1 = process.env.PACK_PASS || (await askHidden(`Enter recovery-pack password (minimum ${MIN_PASS} characters): `));
    const p2 = process.env.PACK_PASS || (await askHidden("Re-enter recovery-pack password: "));
    if (p1.length < MIN_PASS) { show(`✗ Password too short (${p1.length} chars, minimum ${MIN_PASS}). Try again (${attempt}/3).`); continue; }
    if (p1 !== p2) { show("✗ The two password entries do not match. Try again (" + attempt + "/3)."); continue; }
    return p1;
  }
  throw new Error("password setup failed after 3 attempts — pack not created");
}
async function getExistingPackPassword() {
  return process.env.PACK_PASS || (await askHidden("Enter the recovery-pack password: "));
}

// ---------- in-memory ustar ----------
function octalField(n, len) { const b = Buffer.alloc(len); b.write(n.toString(8).padStart(len - 1, "0")); return b; }
function tarHeader(name, size) {
  const h = Buffer.alloc(512);
  Buffer.from(name, "utf8").copy(h, 0);
  h.write("0000644 ", 100, "utf8"); h.write("0000000 ", 108, "utf8"); h.write("0000000 ", 116, "utf8");
  octalField(size, 12).copy(h, 124);
  h.write("00000000000 ", 136, "utf8");
  h.write("        ", 148, "utf8"); // checksum placeholder
  h.write("0", 156, "utf8");
  h.write("ustar", 257, "utf8"); h.write("00", 263, "utf8");
  h.write("alnassim", 265, "utf8"); h.write("alnassim", 297, "utf8");
  let sum = 0;
  for (const b of h) sum += b;
  Buffer.from(sum.toString(8).padStart(6, "0") + " ", "ascii").copy(h, 148);
  return h;
}
function tarFromFiles(files) {
  const parts = [];
  for (const f of files) {
    const name = ("AL-NASSIM-RECOVERY-PACK/" + f.name).slice(-99);
    parts.push(tarHeader(name, f.content.length), f.content);
    const pad = (512 - (f.content.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}


// ---------- in-memory USTAR verification (no external tar needed) ----------
function parseUstar(buf) {
  const files = [];
  let off = 0;
  let endBlocks = 0;
  while (off + 512 <= buf.length) {
    const block = buf.subarray(off, off + 512);
    if (block.every((b) => b === 0)) { endBlocks++; off += 512; if (endBlocks >= 2) break; continue; }
    if (endBlocks > 0) throw new Error("data found after end-of-archive marker");
    // checksum verification: header with checksum field treated as spaces
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 32 : block[i];
    const recorded = parseInt(block.subarray(148, 156).toString("ascii").replace(/ .*$/, "").trim(), 8);
    if (Number.isNaN(recorded) || recorded !== sum) throw new Error(`corrupt tar: header checksum mismatch at offset ${off}`);
    const magic = block.subarray(257, 263).toString("ascii");
    if (!magic.startsWith("ustar")) throw new Error(`corrupt tar: unexpected format '${magic}' at offset ${off} (ustar expected)`);
    let name = block.subarray(0, 100).toString("utf8").replace(/ .*$/, "");
    let prefix = block.subarray(345, 500).toString("utf8").replace(/ .*$/, "");
    if (prefix) name = prefix + "/" + name;
    const size = parseInt(block.subarray(124, 136).toString("ascii").replace(/ .*$/, "").trim(), 8);
    if (Number.isNaN(size) || size < 0) throw new Error(`corrupt tar: invalid size for '${name}'`);
    const content = buf.subarray(off + 512, off + 512 + size);
    if (content.length < size) throw new Error("corrupt tar: truncated content");
    files.push({ name, size, content: Buffer.from(content) });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  if (endBlocks === 0) throw new Error("corrupt tar: no end-of-archive marker");
  return files;
}
function verifyPackContents(tarBuffer) {
  const files = parseUstar(tarBuffer);
  const names = files.map((f) => f.name.replace("AL-NASSIM-RECOVERY-PACK/", ""));
  const REQUIRED = [
    "01-backup-key.txt", "02-database-credentials.txt", "03-jwt-secret.txt",
    "04-app-config.txt", "05-seed-credentials.txt", "06-resend-email.txt",
    "07-whatsapp-service.txt", "08-vapid-push-keys.txt",
    "09-whatsapp-session-recovery.txt", "10-cloudflare-dns.txt",
    "11-registrar-porkbun.txt", "12-bitlocker-keys.txt", "13-tooling-location.txt",
    "MANIFEST.txt", "README.txt",
  ];
  const missing = [...new Set(REQUIRED)].filter((f) => !names.includes(f));
  const zeroByte = files.filter((f) => f.size === 0 && !f.name.includes("12-bitlocker"));
  for (const f of files) if (f.name === "01-backup-key.txt" && f.size < 20) throw new Error("backup-key item suspiciously small");
  if (missing.length) throw new Error("pack incomplete - missing required items: " + missing.join(", "));
  if (zeroByte.length) throw new Error("zero-byte item(s): " + zeroByte.map(f => f.name).join(", "));
  return { count: files.length, names, sizes: files.map((f) => ({ name: f.name, size: f.size })) };
}

// ---------- collection ----------
async function collectManual(itemsSpec) {
  const files = [];
  show("Enter each item below. Visible inputs are non-secret entries; password-style inputs would be hidden.");
  for (const [fname, desc] of itemsSpec) {
    const v = await askVisible(`-- ${desc} [paste value, Enter to skip]: `);
    if (!v) { show(`   skipped: ${fname}`); continue; }
    files.push({ name: fname, content: Buffer.from(v + NL, "utf8") });
  }
  return files;
}

async function buildAuto() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const disc = await discoverRecoverySecrets({});
  show(`Discovery: ${disc.summary.availableAuto} item(s) auto-collected from local sources, ${disc.summary.partial + disc.summary.manual} item(s) need owner input, ${disc.summary.notApplicable} n/a.`);
  const files = [];
  const skipped = [];
  const pendingEntries = [];
  const d = disc.values;
  const fromEnv = (obj) => Object.entries(obj).map(([k, v]) => `${k}=${v}`).join(NL);

  const keyB64 = d.R_01_key.toString("base64");
  files.push({ name: "01-backup-key.txt", content: Buffer.from(
    "BASE64:" + keyB64 + NL +
    "INSTRUCTIONS: Decode from base64 to recreate backup.key (32-byte binary file)." + NL +
    "Original key size: " + d.R_01_key.length + " bytes." + NL, "utf8") });
  files.push({ name: "02-database-credentials.txt", content: Buffer.from(fromEnv(d.R_02_db) + NL, "utf8") });
  files.push({ name: "03-jwt-secret.txt", content: Buffer.from(fromEnv(d.R_03_jwt) + NL, "utf8") });
  files.push({ name: "04-app-config.txt", content: Buffer.from(fromEnv(d.R_04_app) + NL, "utf8") });
  files.push({ name: "05-seed-credentials.txt", content: Buffer.from(fromEnv(d.R_05_seed) + NL, "utf8") });
  files.push({ name: "06-resend-email.txt", content: Buffer.from(fromEnv(d.R_06_resend) + NL, "utf8") });
  files.push({ name: "06b-resend-login.txt", content: Buffer.from("PENDING - add your resend.com dashboard login to the password manager and update this entry at recovery time." + NL, "utf8") });
  pendingEntries.push("R-06 resend.com dashboard login (optional - add via password manager)");
  files.push({ name: "07-whatsapp-service.txt", content: Buffer.from(fromEnv(d.R_07_whatsapp) + NL, "utf8") });
  files.push({ name: "07b-meta-login.txt", content: Buffer.from("PENDING - add your Meta Business login to the password manager and update this entry at recovery time." + NL, "utf8") });
  pendingEntries.push("R-07 Meta Business login (optional - add via password manager)");
  files.push({ name: "08-vapid-push-keys.txt", content: Buffer.from(fromEnv(d.R_08_vapid) + NL, "utf8") });
  files.push({ name: "09-whatsapp-session-recovery.txt", content: Buffer.from("QR re-link procedure: see Recovery-Tools docs / DR runbook." + NL, "utf8") });
  files.push({ name: "10-cloudflare-dns.txt", content: Buffer.from("PENDING - export the DNS zone from the Cloudflare dashboard (DNS -> Records -> Export) and add it to the pack. Public DNS snapshot is in Recovery-Tools/dns-snapshot." + NL, "utf8") });
  pendingEntries.push("R-10 Cloudflare DNS dashboard export (optional - provider-neutral, snapshot included)");
  files.push({ name: "11-registrar-porkbun.txt", content: Buffer.from("PENDING - registrar identified as Porkbun LLC (domain alnassim.com, expires 2028-05-20). Add your porkbun.com login to the password manager." + NL, "utf8") });
  pendingEntries.push("R-11 Porkbun registrar login (optional - add via password manager)");
  files.push({ name: "12-bitlocker-keys.txt", content: Buffer.from("PENDING — fill when physical drives A/B are deployed." + NL, "utf8") });
  files.push({ name: "13-tooling-location.txt", content: Buffer.from("Recovery-Tools bundle included in this pack (scripts/ + docs/)." + NL, "utf8") });

  show("");
  show(`Collected ${files.length} file(s). Skipped/pending: ${skipped.length}${skipped.length ? " — " + skipped.join("; ") : ""}`);

  // MANIFEST: inventory of pack contents (names + purposes, no values)
  const manifestLines = files.map((f) => {
    const item = ITEMS.find(([fn]) => fn === f.name);
    const desc = item ? item[1] : (f.name.includes("login") ? "dashboard login (not password)" : "recovery item");
    return f.name + "  |  " + desc;
  });
  files.push({ name: "MANIFEST.txt", content: Buffer.from(
    "AL-NASSIM recovery pack contents" + NL +
    "Generated: " + new Date().toISOString() + NL +
    "Format: tar (USTAR) encrypted with AES-256-GCM + scrypt KDF (ALPACK01 v1)" + NL +
    "Decrypt: node nassim-recovery-pack.mjs verify   (or decrypt <out.tar>)" + NL +
    "Password: held by the owner; location hint in the sealed envelope." + NL + NL +
    manifestLines.join(NL) + NL, "utf8") });
  // README: portable recovery instructions
  files.push({ name: "README.txt", content: Buffer.from(
    "AL-NASSIM DISASTER RECOVERY — QUICK START" + NL +
    "=========================================" + NL +
    "This pack contains the recovery secrets for the AL-NASSIM platform." + NL +
    "You need: Node.js >= 20, PostgreSQL 18 client tools, Git, this pack," + NL +
    "the backup.key (item 01) and the encrypted backup archives." + NL + NL +
    "1. Install prerequisites (Node, PostgreSQL tools, Git)" + NL +
    "2. Recreate backup.key from item 01 (32-byte file, ACL-restrict it)" + NL +
    "3. Decrypt the backup archive: node nassim-backup.mjs --decrypt <archive> <out>" + NL +
    "4. Restore: pg_restore --dbname=<scratch> --no-owner --no-privileges <out>" + NL +
    "5. Extract images: node nassim-image-backup.mjs --extract <archive> <dir>" + NL +
    "6. Clone source from GitHub, npm install, configure .env from items 02-05" + NL +
    "7. npm run build && npm start" + NL +
    "Full procedure: see the Recovery-Tools docs folder." + NL, "utf8") });
  show("");
  show("==========================================================");
  show("  CONFIRMATION REQUIRED");
  show(`  The ${files.length} listed recovery items will now be encrypted`);
  show("  (AES-256-GCM) into the recovery pack.");
  show("  Type YES below. Anything else aborts safely.");
  show("==========================================================");
  const confirm = (await askVisible("Type YES to confirm encryption: ")).trim().toUpperCase();
  if (confirm !== "YES") throw new Error(`aborted by owner (received: ${confirm || "empty line"}) — nothing was encrypted`);

  const password = await getNewPackPassword();
  const tarBuffer = tarFromFiles(files);
  const blob = encryptPack(password, tarBuffer);
  const encFile = path.join(OUT_DIR, "AL-NASSIM-RECOVERY-PACK.tar.enc");
  const part = encFile + `.part.${process.pid}`;
  fs.writeFileSync(part, blob);
  fs.renameSync(part, encFile);
  const round = decryptPack(password, blob);
  const ok = round.equals(tarBuffer);
  const sha = crypto.createHash("sha256").update(blob).digest("hex");
  fs.writeFileSync(encFile + ".sha256", sha + "  AL-NASSIM-RECOVERY-PACK.tar.enc" + NL);
  show("");
  show(`✓ PACK BUILT: ${encFile} (${blob.length} B)`);
  show(`✓ Round-trip authentication + content check: ${ok ? "OK" : "FAILED"}`);
  show(`✓ Pack SHA-256 (record on the sealed envelope): ${sha}`);
  if (!ok) process.exit(1);
  if (IS_TEST) console.log("TEST BUILD — output redirected via RECOVERY_PACK_OUTPUT_DIR. Not the real pack.");
}

async function buildManual() {
  const files = await collectManual(ITEMS);

  // MANIFEST + README (same as build-auto)
  const manifestLines2 = files.map((f) => {
    const item = ITEMS.find(([fn]) => fn === f.name);
    const desc = item ? item[1] : "recovery item";
    return f.name + "  |  " + desc;
  });
  files.push({ name: "MANIFEST.txt", content: Buffer.from(
    "AL-NASSIM recovery pack contents (generated " + new Date().toISOString() + ")" + NL +
    manifestLines2.join(NL) + NL, "utf8") });
  files.push({ name: "README.txt", content: Buffer.from(
    "AL-NASSIM DISASTER RECOVERY - see Recovery-Tools docs for the full procedure." + NL, "utf8") });
  show("");
  show(`Collected ${files.length}/${ITEMS.length} item(s).`);
  const confirm = (await askVisible("Type YES to confirm encryption of these items: ")).trim().toUpperCase();
  if (confirm !== "YES") throw new Error(`aborted by owner (received: ${confirm || "empty line"})`);
  const password = await getNewPackPassword();
  const tarBuffer = tarFromFiles(files);
  const blob = encryptPack(password, tarBuffer);
  const encFile = path.join(OUT_DIR, "AL-NASSIM-RECOVERY-PACK.tar.enc");
  fs.writeFileSync(encFile, blob);
  const round = decryptPack(password, blob);
  const sha = crypto.createHash("sha256").update(blob).digest("hex");
  fs.writeFileSync(encFile + ".sha256", sha + "  AL-NASSIM-RECOVERY-PACK.tar.enc" + NL);
  show(`✓ PACK BUILT: ${encFile} — round-trip ${round.equals(tarBuffer) ? "OK" : "FAILED"} — SHA-256: ${sha}`);
}

async function verifyPack() {
  const encFile = path.join(OUT_DIR, "AL-NASSIM-RECOVERY-PACK.tar.enc");
  if (!fs.existsSync(encFile)) throw new Error("pack not found: " + encFile);
  const pass = process.env.PACK_PASS || (await askHidden("Enter the recovery-pack password: "));
  let tar;
  try { tar = decryptPack(pass, fs.readFileSync(encFile)); }
  catch (e) { throw new Error(`DECRYPTION REJECTED (${e.message}) - wrong password or modified/corrupt pack`); }
  const contents = verifyPackContents(tar);
  // re-verify the encrypted file against its sidecar
  const expected = fs.readFileSync(encFile + ".sha256", "utf8").trim().split(/\s+/)[0].toLowerCase();
  const actual = crypto.createHash("sha256").update(fs.readFileSync(encFile)).digest("hex").toLowerCase();
  if (expected !== actual) throw new Error("encrypted-pack SHA-256 mismatch vs sidecar");
  show("DECRYPT + AUTHENTICATION OK (in memory - nothing written to disk)");
  show("Archive structure: valid USTAR, " + contents.count + " item(s), no trailing data");
  for (const f of contents.sizes) show("  " + f.name + "  (" + f.size + " B)");
  show("VERIFY OK - all required items present, 0 missing, checksums valid");
}

async function decryptPackTo(outTar) {
  const encFile = path.join(OUT_DIR, "AL-NASSIM-RECOVERY-PACK.tar.enc");
  const pass = process.env.PACK_PASS || (await askHidden("Enter the recovery-pack password: "));
  const tar = decryptPack(pass, fs.readFileSync(encFile));
  fs.writeFileSync(outTar, tar);
  show(`Decrypted to ${outTar} — DELETE it immediately after extraction.`);
}

async function main() {
  const cmd = process.argv[2];
  initStdin();
  if (cmd === "build") return buildManual();
  if (cmd === "build-auto") return buildAuto();
  if (cmd === "verify") return verifyPack();
  if (cmd === "decrypt") return decryptPackTo(process.argv[3] || path.join(OUT_DIR, "recovery-decrypt.tar"));
  show("Usage: nassim-recovery-pack.mjs build | build-auto | verify | decrypt <out.tar>");
  process.exit(1);
}

main().catch((e) => { console.error("FAILED:", e.message || e); process.exit(1); });
