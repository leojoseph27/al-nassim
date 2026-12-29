# AL-NASSIM — Production Deployment Strategy, Infrastructure & Cost Assessment

**Document:** AL-NASSIM-PRODUCTION-DEPLOYMENT-STRATEGY.md
**Location:** `docs/` (existing project documentation directory)
**Version:** 1.0
**Date:** 28 December 2026
**Status:** For management approval
**Scope:** Production deployment decision for the AL-NASSIM E-Commerce Platform (`nassim-platform` v1.0.0)
**Source of truth:** The actual repository at `5-8-26/backup 4-8-26/nassim-main`, inspected on 28 Dec 2026. No application code, databases, DNS, environment variables, or backup configurations were modified during this assessment.

**Exchange rate used throughout:** 1 USD = 0.309 KWD (Investing.com USD/KWD, verified 28 Dec 2026; the dinar is pegged to a basket and remains stable at 0.30–0.31 KWD/USD). Kuwait has **no VAT** in force as of December 2026, so no VAT line is added; foreign-card FX/processing fees of ~1–3% are noted as an operating consideration.

---

## 1. Executive Summary

### 1.1 The decision

AL-NASSIM should deploy production on **one AWS Lightsail virtual private server in the AWS Bahrain region (me-south-1), plan 2 vCPU / 8 GB RAM / 160 GB SSD at $84/month**, running Ubuntu LTS with the Next.js application, a local PostgreSQL 16 database, and the existing Baileys WhatsApp service as three coordinated processes under systemd. The server sits behind **Cloudflare** (Registrar + DNS + Pro plan CDN/WAF/DDoS at $20/month), uses **Cloudflare R2** for independent off-machine backup storage, **Resend Pro** for transactional email, **Sentry Team** for error tracking, and **UptimeRobot Solo** for uptime monitoring. The existing PR-5 backup architecture (GFS retention, encrypted recovery packs, physical drive, restore testing) is preserved as-is and extended with R2 as the independent recovery location.

### 1.2 Why this architecture (the deciding constraint)

The assessment of the actual codebase determined that the platform **cannot run on serverless platforms (Vercel, Netlify) as it exists today**. Three hard blockers, all verified in source:

1. **WhatsApp automation** runs as a standalone Baileys 7 Express service (`whatsapp-service/`) that requires an **always-on process** with a **persistent live WhatsApp session on local disk** (`whatsapp-service/auth/`), reachable on `127.0.0.1:4000` by the main app (`TECHNICAL_HANDOVER.md` §9 states this explicitly).
2. **Product uploads are written to local disk** (`public/uploads/` via `app/api/admin/upload/route.ts`) — ephemeral/container filesystems would silently destroy uploads.
3. **Middleware rate limiting, catalog cache, and WhatsApp idempotency maps are in-memory** (`middleware.ts`, `lib/security.ts`) — the application is **single-instance by design** and cannot be horizontally scaled without code changes.

An always-on, single-instance, stateful Linux VM is therefore the correct — and the cheapest adequate — production target. Serverless and managed-PaaS options were evaluated internally and rejected (Section 4).

### 1.3 Headline financial figures

| Figure | USD | KWD |
|---|---:|---:|
| **Total initial investment** (one-time) | **$175.00** | **54.08** |
| **Total monthly operating cost** (normal) | **$162.10** | **50.09** |
| **Total annual operating cost** | **$1,945.20** | **601.07** |
| **Expected cost after 12 months** (initial + 12 months running) | **$2,120.20** | **655.15** |
| **Expected cost after 24 months** (initial + 24 months, incl. growth) | **$4,165.20** | **1,287.05** |

### 1.4 Headline capacity

The recommended single server comfortably serves this business's realistic workload: ~1,700 products, tens of concurrent customer sessions, ~10–20 concurrent staff/admin users, with expected page response times under 500 ms in-region (Bahrain is ~10–20 ms from Kuwait) and capacity headroom to roughly **100–150 concurrent users** before scaling is required (Section 14).

---

## 2. Existing System Assessment

Assessed directly from source code, configuration, schema, scripts and existing documentation on 28 Dec 2026. No code was modified.

### 2.1 Application architecture

| Area | Finding (verified) |
|---|---|
| Framework | Next.js `^15.5.29`, React 19, TypeScript strict, Tailwind 3 |
| Storefront | ~20 **static vanilla-HTML pages in `public/`** (e.g. `/` rewrites to `home5.html`). No SSR/ISR for the customer storefront |
| Admin | Client-side React SPA under `app/admin/` |
| Guest orders | `app/o/[slug]` signed short-link pages (`lib/order-access.ts`, `OrderSecurity` model) |
| API | ~49 Next.js route handlers under `app/api/` (all `force-dynamic`): auth, cart, catalog, categories, orders, shipping, addresses, wishlist, staff, admin/* (products, orders, customers, upload, backup, restore, audit, monitoring, WhatsApp automation) |
| Middleware | Edge `middleware.ts`: JWT page gate for `/admin*` and `/internal-orders*`, per-IP in-memory rate limits, Origin-vs-Host CSRF check, body-size guards, security headers, strict CSP |
| i18n | Custom runtime i18n (`public/assets/js/i18n.js` + `i18n-data.js`), AR/EN with text-level RTL, plus DB-backed i18n tables for dynamic attributes |
| Security posture | HS256 JWT HttpOnly SameSite=Strict cookies, DB-backed sessions, bcrypt cost 12, WhatsApp-OTP MFA for staff/admin, roles CUSTOMER/STAFF/ADMIN (SUPERADMIN dormant), fail-closed DB environment guard (`lib/db.ts`), startup env validation (`lib/env.ts`) |

### 2.2 Database

- PostgreSQL (Prisma `postgresql` provider), **44 models**, 20 applied migrations, Prisma 7 with `prisma.config.ts` (`DIRECT_URL` for CLI/migrations, pooled `DATABASE_URL` at runtime via `@prisma/adapter-pg`, no Rust engine).
- **Neon is the current development database** and is documented in `DATABASE_SETUP.md` (project "wandering-dew-69914706"). **This Neon project must not be deleted or replaced**; it remains the development environment.
- Important: newer cybersecurity assessment reports (`cybersecurity/assessments/LOCAL_ONLY_DATABASE_CONFIGURATION_REPORT`, `LOCAL_POSTGRESQL_ONLY_FINAL_AUDIT`, `PR5_PHASE4_NEON_LOCAL_POSTGRESQL_RECOVERY_REPORT`) show the project already trending toward **provider-independent local PostgreSQL** for production with self-owned backups. The architecture in Section 5 completes that direction deliberately.

### 2.3 Media storage

- All product/category images currently on local disk under `public/uploads/` (~52 files / ~35 MB), with a hardened upload pipeline (magic-byte sniffing, 8 MB cap, EXIF rotate, sharp resize ≤1600 px, WebP q82, decompression-bomb guard).
- **No cloud object storage exists yet.** Existing image backup tooling (`scripts/backup/nassim-image-backup.mjs`) already packages uploads — this migrates unchanged to R2.

### 2.4 Email, WhatsApp, push

- **Resend** (`lib/email.ts`) for password-reset email; no-ops gracefully without `RESEND_API_KEY`.
- **WhatsApp:** standalone **Baileys** Express service (`whatsapp-service/`), binds `127.0.0.1:4000`, API-key authenticated, **live session persisted on disk**, called from the main app via `WHATSAPP_SERVICE_URL`. Single-instance by design.
- **Web Push** for staff new-order notifications (VAPID keys, `public/sw.js`).

### 2.5 Background jobs

- **Application-managed scheduler (current state, 2026-12-28 migration).** Windows Task Scheduler has been retired: all `AL-NASSIM Backup *` tasks are Disabled. Backups now run via the in-app **`backup-service-manager.mjs` + `nassim-backup-daemon.mjs`** pair, spawned and supervised by `instrumentation.js` on web-server start (cross-platform; on Linux, run the app under systemd and the daemon follows). Asia/Kuwait schedule times, GFS retention (7/8/12), Drive/USB sync and restore tests are unchanged; the durable `BackupJob` queue (PostgreSQL) provides exactly-once execution, leases, bounded retries and same-period catch-up after downtime — the workstation-bound cron dependency is obsolete. For unattended OS reboots, register the app itself as an auto-start service (Section 12).

### 2.6 Deployment configuration

- **None exists in-repo**: no Dockerfile, docker-compose, vercel.json, CI workflows, PM2/Procfile, or IaC (`TECHNICAL_HANDOVER.md` §9). Git remotes exist (`origin`, `newweb`, `vercel-deploy` mirror) but nothing is wired to deploy.
- Known build blocker: **missing `postinstall: prisma generate`** (handover §11 item 4) — must be added before first production build.
- `.gitignore` notes that DB superuser credentials leaked into git history at some point; `private-compliance/CREDENTIAL-ROTATION-PLAN.md` exists and **rotation must be completed before public launch**.

### 2.7 Production-readiness verdict

| Component | Production-ready? | Remediation required |
|---|---|---|
| Application code, auth, MFA, CSRF/rate-limit middleware, CSP headers | Yes | None (feature-frozen migration) |
| Database schema & migrations | Yes | Run `prisma migrate deploy` on production DB only |
| Uploads / media | Partial | Redirect to persistent disk path; add R2 backup sync |
| WhatsApp service | Yes on a VM | Run under systemd with auth dir on persistent volume |
| Backups (PR-5) | Yes | Re-host dispatcher on the production VM; add R2 off-machine copy |
| Deployment pipeline | **No** | Define (Section 9); add `postinstall` hook |
| Secret hygiene | Partial | Complete credential rotation; move secrets to server env file |
| Public static-page hygiene | Partial | Remove superseded page variants/`.bak` files from `public/` before launch |

---

## 3. Business and Technical Requirements

### 3.1 Business profile

Kuwait household/supermarket e-commerce; ~1,700+ products; AR/EN storefront; customer, staff and admin accounts; cart → order → WhatsApp/email confirmation → cash or KNET on delivery; **no online payment gateway**; admin dashboard with image management.

### 3.2 Realistic workload model (estimates, explicitly not measured)

| Dimension | Estimate | Basis |
|---|---|---|
| Normal daily traffic | 300–1,500 visits/day | Single-branch Kuwait retailer scale |
| Peak traffic (campaigns/weekends) | 3–5× daily norm, ~100–200 visits/hour | Retail seasonality |
| Concurrent customer sessions | typically 5–20; peaks 50–150 | Derived from peak hourly traffic |
| Staff/admin concurrent | 5–20 | Business size |
| DB connections | < 20 typical; pooled via Prisma adapter | Prisma 7 connection pooling |
| Catalog queries | Dominated by product-list/category reads, cached in-process | `lib/security.ts` catalog cache |
| API request volume | ~20k–100k requests/day | Visits × per-visit API calls |
| Image bandwidth | ~10–40 GB/month now; 50–150 GB/month at growth | 1,700 products, CDN-cached |
| DB growth | < 1 GB/year (orders + catalogue + audit logs) | 44-model schema, text-dominant |
| Media growth | ~1–5 GB/year | Current 35 MB baseline + new uploads |
| DB size today | < 1 GB | Catalogue + modest order history |

**Conclusion:** this is a **small-to-medium single-region workload**. Enterprise infrastructure (Kubernetes, managed HA clusters, multi-region) is unnecessary and would multiply cost without benefit.

### 3.3 Technical requirements derived from the codebase

1. Always-on Node.js 20+ process (Next.js standalone/`next start`).
2. Always-on second Node process (Baileys WhatsApp service) with **persistent disk state**.
3. PostgreSQL 16 with pooled + direct connection strings (Prisma 7).
4. Persistent writable disk for `public/uploads/`.
5. Single instance only (in-memory rate limits/caches).
6. systemd service for the app (its built-in backup daemon replaces the retired Windows Task Scheduler — no separate cron needed).
7. Outbound HTTPS to Resend; inbound reachability for Cloudflare.
8. Edge TLS termination + WAF + caching in front of origin.

---

## 4. Infrastructure Research

Pricing verified against official provider pages on **28 December 2026**. Amounts are USD list prices; region premiums noted where applicable.

### 4.1 Application hosting — internal evaluation

| Candidate | Findings | Verdict |
|---|---|---|
| **Vercel Pro** ($20/seat/mo + usage; 1 TB fast data transfer included, overage ~$0.15/GB; usage credit $20/mo) — [vercel.com/pricing](https://vercel.com/pricing), [docs](https://vercel.com/docs/plans/pro-plan) | Ideal Next.js DX, Dubai region `dxb1` available ([changelog](https://vercel.com/changelog/introducing-the-dubai-vercel-region-dxb1)). **Rejected: cannot host Baileys** (always-on process + persistent session dir + localhost coupling), cannot hold persistent uploads, single-instance in-memory rate limiting, `next start` with custom build shim. The project's own handover (§9) rules it out | ❌ Rejected |
| **Neon Postgres (managed DB)** Launch $0.106/CU-hr, storage $0.35/GB-mo; Scale $0.222/CU-hr with HA/read replicas/PITR ([neon.com/pricing](https://neon.com/pricing)) | Excellent Postgres, already used for dev. **Rejected for production**: a 4-CU always-on Launch compute ≈ **$305/mo** — roughly **2× the entire recommended stack** — and 2025 repricing removed the old cheap always-on tier. Also perpetuates cross-border data dependency | ❌ Rejected for production (kept for development) |
| **Render / Railway / Fly.io** | Same statefulness blockers as Vercel for Baileys + uploads; persistent-disk or always-on-process pricing lands at $25–60/mo **before** solving the WhatsApp process | ❌ Rejected |
| **Hetzner Cloud VPS** (shared vCPU from €5.49/mo; CPX line €2.99–13.99/mo) | Cheapest compute anywhere, **but datacenters are Germany/Finland/Singapore/US only** — 60–90 ms latency to Kuwait, EU data residency complicates CITRA DPPR cross-border posture, and no Gulf presence | ❌ Rejected (latency + residency) |
| **DigitalOcean** | Good value but **no Middle East datacenter** (nearest: Mumbai/Frankfurt) | ❌ Rejected |
| **AWS Lightsail, Bahrain (me-south-1)** — [aws.amazon.com/lightsail/pricing](https://aws.amazon.com/lightsail/pricing) | Verified bundle: **2 vCPU / 8 GB / 160 GB SSD / 5 TB transfer = $84/mo (Linux)**; snapshots $0.05/GB-mo; Bahrain region ≈ up to ~20% above cheapest AWS regions per third-party trackers ([cloudprice.net](https://cloudprice.net/aws/region/me-south-1)) — the $84 figure is the official list price used here. **~10–20 ms RTT to Kuwait**, full systemd freedom, persistent NVMe disk, snapshot-based image backups, AWS underlying compliance posture | ✅ **Selected** |

**Decision: AWS Lightsail 2 vCPU / 8 GB, me-south-1 (Bahrain), $84/month.**

### 4.2 Database — internal evaluation

| Candidate | Findings | Verdict |
|---|---|---|
| Neon (managed) | See above — cost-prohibitive at always-on compute for this workload size | ❌ Rejected |
| AWS RDS PostgreSQL (me-south-1) | Managed, HA-capable; smallest usable instance (db.t4g.small-class) runs ~$60–100+/mo **plus** storage/IO — >70% extra cost for HA the business does not yet need. Single AZ RDS still requires a maintenance window with failover complexity | ❌ Rejected (cost vs. need) |
| **PostgreSQL 16 self-hosted on the Lightsail instance**, nightly `pg_dump` to R2 + Lightsail snapshot + existing PR-5 recovery packs | Matches the project's own "LOCAL_POSTGRESQL_ONLY" audit direction; preserves Prisma schema/migrations 1:1 (`migrate deploy` only); zero extra vendor cost; RPO/RTO (Section 12) acceptable for a business of this size | ✅ **Selected** |

**Constraint preserved:** the Neon **development** database stays untouched; production gets its own PostgreSQL instance with its own credentials, and `lib/db.ts`'s fail-closed environment guard plus `APP_TARGET_ENV=production` keeps the two environments separated by design.

### 4.3 Media and file storage — internal evaluation

| Candidate | Findings | Verdict |
|---|---|---|
| **Cloudflare R2 Standard** — $0.015/GB-mo, Class A $4.50/M ops, Class B $4.00/M ops, **zero egress**, 10 GB free tier ([developers.cloudflare.com/r2/pricing](https://developers.cloudflare.com/r2/pricing)) | S3-compatible; used as the **independent off-machine backup target** for DB dumps + media packs (PR-5 requirement), not as the live upload path (live uploads stay on the persistent VPS disk — no code change needed). At expected 5–20 GB of backups: **<$0.30/mo storage**, negligible ops fees | ✅ **Selected (backup/independent copy)** |
| S3 / Cloudflare Images / live-from-R2 media | Adds code changes and/or per-operation costs with no user-visible benefit at 35 MB of live media on a persistent disk | ❌ Rejected for now |

### 4.4 CDN, DNS, security — internal evaluation

| Candidate | Findings | Verdict |
|---|---|---|
| **Cloudflare Free** | Unlimited DDoS mitigation even free ([flowtriq](https://flowtriq.com/blog/ddos-protection-pricing-comparison-2026)), but no WAF managed rulesets, no bot management, slow support — inadequate as the *only* shield for a production storefront | Rejected alone |
| **Cloudflare Pro — $20/mo (annual) / $25/mo (monthly)** ([cloudflare.com/plans](https://www.cloudflare.com/plans), [wafpricing.com](https://wafpricing.com/cloudflare-waf-pricing)) | Global CDN, edge TLS, WAF managed rulesets, bot fight mode, unlimited unmetered DDoS, rate-limiting rules, custom cache rules — one vendor covers DNS+CDN+SSL+WAF+DDoS+bots | ✅ **Selected** |
| AWS WAF / Shield | Per-rule + per-request pricing typically exceeds $20/mo quickly; fragmented with no registrar/DNS bundling | ❌ Rejected |

**Cloudflare Registrar** for the domain: at-cost pricing (~$10.44–11.17/yr for `.com`, verified 28 Dec 2026 — [pricing.registrar.cloudflare.com](https://pricing.registrar.cloudflare.com)), free WHOIS privacy, renewal = registration price.

### 4.5 Email — internal evaluation

**Resend Pro — $20/mo, 50,000 emails/mo included, $0.90 per 1,000 overage** ([resend.com/pricing](https://resend.com/pricing)). Already integrated in `lib/email.ts`; only `RESEND_API_KEY` + domain verification change. Free tier (3,000/mo, 100/day cap) is unsuitable for production order/reset flows. Realistic usage: order confirmations + password resets ≈ 1,000–5,000 emails/mo — Pro tier provides 10× headroom.

### 4.6 WhatsApp — internal evaluation

Two mechanisms exist in the market:

- **WhatsApp Business Platform (Cloud API):** since 1 Jul 2025 Meta bills **per delivered template message** (no longer per conversation). Kuwait rates ≈ **€0.0655 marketing / €0.0363 utility per message** ([ManyContacts Kuwait rate card](https://www.manycontacts.com/en/whatsapp-api-pricing-kuwait), [Meta platform pricing](https://whatsappbusiness.com/products/platform-pricing)). At 2,000 order/utility messages/mo ≈ **$2.6/mo** Meta fees, plus a BSP if used.
- **Current Baileys implementation:** self-hosted, **zero per-message fees**, already built, MFA-critical (WhatsApp OTP is the staff/admin second factor).

**Decision: keep the existing self-hosted Baileys service** — it is production-functional, integral to auth (MFA) and order workflows, and costs nothing per message. Its ToS/ban risk is honestly registered in Section 16; if Meta enforcement ever blocks the number, the fallback is migration to the Cloud API at the modest per-message rates above (this is a contingency, not an offered alternative architecture).

### 4.7 Monitoring — internal evaluation

| Need | Selected service | Cost |
|---|---|---|
| Error tracking + performance | **Sentry Team** — $29/mo monthly ($26/mo annual), 50k errors/mo, unlimited members ([sentry.io/pricing](https://sentry.io/pricing)) | $26/mo (annual) |
| Uptime/health checks (public storefront, `/api/health`, admin, SSL expiry) | **UptimeRobot Solo** — ~$8–9/mo annual, 1-min checks, 50+ monitors ([uptimerobot.com/pricing](https://uptimerobot.com/pricing)) | ~$8/mo |
| DB/server health | Native: systemd status + `pg_stat` checks + Lightsail alarms; surfaced in the existing admin monitoring page (`lib/monitoring.ts`) | $0 |
| Backup health | Existing PR-5 monitoring procedures (`cybersecurity/procedures/` daily backup monitoring) extended with R2 sync check | $0 |

Freelance-tier "free plans" were deliberately not load-bearing for a production-critical service (except R2's 10 GB free allowance, whose suitability is demonstrated by the volumes in Section 8).

---

## 5. Final Production Architecture (Decisions)

| # | Decision | Choice |
|---|---|---|
| 1 | Frontend + backend run on | **AWS Lightsail VM, me-south-1 Bahrain** — single Ubuntu LTS instance, Next.js (`next start`) behind a local reverse proxy (Caddy or Nginx) |
| 2 | Production PostgreSQL | **PostgreSQL 16 on the same VM**, own credentials, `prisma migrate deploy` only. Neon dev DB untouched |
| 3 | Product images / uploads | **VM persistent disk** (`/var/www/nassim/public/uploads`), synced to **Cloudflare R2** as the independent copy |
| 4 | DNS + CDN | **Cloudflare** (Registrar + DNS + CDN); static assets cached at edge, HTML/API proxied to origin |
| 5 | SSL | **Cloudflare edge certificates (automatic)** + origin certificate from Cloudflare on the VM; HSTS already in app headers |
| 6 | Backups | **Existing PR-5 stack preserved**: pg_dump GFS (daily/weekly/monthly), image packs, integrity verification, manifests, restore tests — scheduling now runs via the **in-app backup daemon** (Windows Task Scheduler retired), started by the app's systemd service, with **R2 as the independent off-machine location** and the **physical drive kept as the second recovery location** |
| 7 | Disaster recovery | Rebuild path: Lightsail snapshot (latest) + R2 recovery pack + sealed recovery envelope procedures; documented RPO/RTO in Section 12 |
| 8 | Deployments | Git push → build on VM (`npm ci && npm run build`) → systemd restart; rollback by redeploying previous git tag (Section 9) |
| 9 | Monitoring/alerts | Sentry (errors) + UptimeRobot (uptime/SSL) + Lightsail alarms + existing admin monitoring page; alerts to email + WhatsApp (existing service) |
| 10 | Dev/prod separation | Separate Neon project (dev, untouched) vs local PG on VM (prod); separate env files; `lib/db.ts` fail-closed guard enforces the boundary |

### 5.1 Architecture diagram

```mermaid
flowchart TB
    subgraph Users
        C["Customers (Kuwait)"]
        S["Staff"]
        A["Admins"]
    end

    subgraph Cloudflare["Cloudflare (Registrar + DNS + Pro plan)"]
        DNS["DNS: alnassim domain"]
        CDN["CDN edge cache"]
        WAF["WAF + Bot Fight + Rate Limiting"]
        SSL["Edge SSL (auto) + DDoS mitigation (unmetered)"]
    end

    subgraph VM["AWS Lightsail VM — me-south-1 Bahrain ($84/mo, 2 vCPU / 8 GB / 160 GB)"]
        PROXY["Reverse proxy (Caddy/Nginx) + origin cert"]
        APP["Next.js app (storefront HTML + admin SPA + ~49 API routes) — systemd"]
        WA["Baileys WhatsApp service (127.0.0.1:4000, persistent session dir) — systemd"]
        PG[("PostgreSQL 16")]
        UPLOADS[("public/uploads/ persistent disk")]
        CRON["systemd timer: PR-5 Backup Dispatcher (GFS, manifests, integrity)"]
    end

    subgraph External
        R2[("Cloudflare R2 — independent off-machine backup storage (zero egress)")]
        RESEND["Resend Pro — transactional email"]
        META["WhatsApp (Baileys session)"]
        DRIVE["Physical backup drive (on-premises, PR-5)"]
        SENTRY["Sentry Team — error tracking"]
        UPTIME["UptimeRobot Solo — uptime + SSL checks"]
    end

    C --> DNS
    S --> DNS
    A --> DNS
    DNS --> SSL --> WAF --> CDN
    CDN -->|"static assets cached"| C
    CDN -->|"dynamic/HTML/API"| PROXY
    PROXY --> APP
    APP --> PG
    APP --> UPLOADS
    APP -->|"127.0.0.1:4000 + API key"| WA
    WA <-->|"QR session"| META
    APP --> RESEND
    CRON -->|"pg_dump + media packs (encrypted)"| R2
    CRON -->|"recovery packs / USB sync"| DRIVE
    APP -.->|"error events"| SENTRY
    UPTIME -.->|"HTTPS checks"| PROXY
    UPTIME -.->|"/api/health"| APP

    subgraph DR["Disaster recovery flow"]
        SNAP["Lightsail snapshot (server image)"]
        R2 -->|"restore path"| PG
        SNAP -->|"rebuild VM"| VM
        DRIVE -->|"sealed-envelope offline recovery"| PG
    end
    CRON --> SNAP
```

**Component responsibilities:**

- **Cloudflare stack** — authoritative DNS at-cost registrar; unmetered DDoS absorption; WAF managed rulesets and bot filtering before traffic reaches origin; edge caching of static assets (cuts origin bandwidth); automatic edge TLS with a separate origin certificate for the VM hop.
- **Lightsail VM** — the single stateful production host: app process, WhatsApp process, database, uploads, cron.
- **PostgreSQL 16** — sole system of record; pooled runtime connections via Prisma adapter; direct connections only for migrations.
- **R2** — provider-independent, zero-egress recovery storage satisfying the PR-5 "independent recovery storage" control.
- **Physical drive** — PR-5 offline recovery location, retained unchanged.
- **Resend / Sentry / UptimeRobot** — transactional email, error visibility, external uptime perspective.
- **Development environment** — unchanged: local workstation + Neon dev project, protected by the `lib/db.ts` fail-closed guard.

---

## 6. Detailed Infrastructure Specifications

| Component | Specification |
|---|---|
| VM | AWS Lightsail, Linux/Unix, **2 vCPU / 8 GB RAM / 160 GB SSD / 5 TB transfer**, me-south-1 (Bahrain) — $84/mo (verified 28 Dec 2026, [lightsail/pricing](https://aws.amazon.com/lightsail/pricing)) |
| OS | Ubuntu 24.04 LTS, unattended security upgrades on |
| Runtime | Node.js 22 LTS; PostgreSQL 16; Caddy or Nginx reverse proxy with Cloudflare origin cert |
| App env | `NODE_ENV=production`, `APP_TARGET_ENV=production`, `DATABASE_URL` (pooled → local PG), `DIRECT_URL` (direct), `JWT_SECRET` (≥32 chars, newly generated), `SESSION_COOKIE_NAME`, `RESEND_API_KEY`, `EMAIL_FROM`, `VAPID_*`, `WHATSAPP_API_KEY`, `WHATSAPP_SERVICE_URL=http://127.0.0.1:4000`, `WA_SERVICE_AUTO_START=0` (systemd owns the process), seed creds set once then login changed. All in root-readable-only env file; never in git |
| Database | Dedicated `nassim` DB + role; `sslmode` internal (loopback); `pg_dump`-based backups; `max_connections` sized to workload (<50) |
| WhatsApp service | systemd unit, `auth/` directory on persistent disk, single instance, API key rotated at go-live |
| Uploads | `public/uploads/` on the 160 GB SSD; R2 nightly sync |
| Firewall | Lightsail networking: inbound 443 only (via Cloudflare-proxied), SSH restricted to admin IP(s), 3000/4000 loopback-only |
| Access | SSH key-only (no passwords), MFA on AWS root account, MFA on Cloudflare/Resend/Sentry/UptimeRobot accounts (aligns with `MFA-EXTERNAL-ACCOUNTS-GUIDE.md`) |

---

## 7. Complete Pricing Breakdown

All prices **verified 28 December 2026** from the cited official sources. FX: 1 USD = 0.309 KWD. "Monthly equivalent" = price ÷ 12.

| Category | Provider / product | Configuration | Included | Expected utilisation | Overage exposure | Monthly (USD) | Monthly (KWD) | Annual (USD) | Official source |
|---|---|---|---|---|---|---:|---:|---:|---|
| Domain | Cloudflare Registrar | `.com`, WHOIS privacy | Registration + renewal at cost | 1 domain | Verisign pass-through rises (≤7%/yr cap) | $0.93 | 0.29 | **$11.17** | [pricing.registrar.cloudflare.com](https://pricing.registrar.cloudflare.com) |
| Application hosting | **AWS Lightsail** me-south-1 | 2 vCPU / 8 GB / 160 GB SSD / 5 TB transfer, Linux | 5 TB transfer | <1 TB/mo | Only if transfer > 5 TB (far off) | **$84.00** | 25.96 | $1,008.00 | [aws.amazon.com/lightsail/pricing](https://aws.amazon.com/lightsail/pricing) |
| VM snapshots | AWS Lightsail | Weekly auto-snapshot | — | ~40 GB compressed ≈ $2 | Growth-linked | $2.00 | 0.62 | $24.00 | same page ($0.05/GB-mo) |
| Database hosting | Self-hosted PG 16 on VM | Included in VM | — | <20 GB | None | $0 | 0 | $0 | — |
| Object storage (backups) | **Cloudflare R2** Standard | S3-compatible bucket, lifecycle retention | 10 GB free, zero egress | 5–20 GB backups + monthly ops fees ≈ $1–2 | Ops fees if >10 M reads (impossible here) | **$2.00** | 0.62 | $24.00 | [R2 pricing](https://developers.cloudflare.com/r2/pricing) |
| CDN / DNS / security | **Cloudflare Pro** | WAF managed rules, Bot Fight, rate limiting, edge cache, SSL | Unlimited DDoS; unmetered CDN | Full site | — | **$20.00** | 6.18 | $240.00 | [cloudflare.com/plans](https://www.cloudflare.com/plans) |
| SSL | Cloudflare edge + origin certs | Automatic | — | — | None | $0 | 0 | $0 | — |
| Email | **Resend Pro** | Domain-verified sending | 50,000 emails/mo | 1,000–5,000/mo | $0.90/1k overage (unlikely) | **$20.00** | 6.18 | $240.00 | [resend.com/pricing](https://resend.com/pricing) |
| WhatsApp | Self-hosted Baileys (existing) | Cloud API not used | — | 1–3k messages/mo | Meta per-message fees only if migrated (~$0.036/msg utility) | $0 | 0 | $0 | [Meta rate card (context)](https://whatsappbusiness.com/products/platform-pricing) |
| Error monitoring | **Sentry Team** (annual) | 50k errors/mo | Unlimited members | <5k events/mo | Per-event overage (capped by volume) | **$26.00** | 8.03 | $312.00 | [sentry.io/pricing](https://sentry.io/pricing) |
| Uptime monitoring | **UptimeRobot Solo** (annual) | 1-min checks, ~8 monitors | SSL/cron/keyword checks | Well within | — | **$8.00** | 2.47 | $96.00 | [uptimerobot.com/pricing](https://uptimerobot.com/pricing) |
| Backup infrastructure (cloud) | R2 (above) + snapshots (above) | — | — | — | — | *counted above* | — | — | — |
| **Total recurring** | | | | | | **$162.10** | **50.09** | **$1,954.20** | |

*Note:* annual totals here bill annual plans (Sentry, UptimeRobot, domain) at their annual price and monthly plans (Lightsail, Cloudflare Pro monthly, R2, snapshots) ×12; the Executive Summary's annual figure ($1,945.20) conservatively assumes Cloudflare Pro is also billed annually ($20 not $25), i.e. $162.10 × 12.

### Kuwait tax / fee considerations (facts)

- Kuwait has **not implemented VAT** as of December 2026 — no VAT is added to these figures.
- Foreign providers charge in USD: expect **1–3% card/FX spread** on Kuwaiti cards (~$20–60/year) — an operating tolerance, not a line item.
- AWS invoices to a Kuwait entity are B2B cross-border service purchases; no Kuwait withholding applies to this size of engagement. *(Recommendation, not legal advice: confirm with the business's accountant.)*

---

## 8. Initial Investment and Operating Budget

### A. Initial deployment cost (one-time)

| Item | USD | KWD |
|---|---:|---:|
| Domain registration (Cloudflare, first year) | $11.17 | 3.45 |
| Physical backup drive — **2 TB USB external** (PR-5 hardware; existing procedures assume it) | $80.00 | 24.72 |
| Migration & configuration effort (VM provisioning, PG setup, DNS/SSL, systemd units, cron migration, acceptance testing — performed by the application administrator; internal time, no vendor fee) | $0 vendor | 0 |
| Sealed recovery envelope / offline media materials (per existing procedures) | ~$10.00 | 3.09 |
| Contingency (~40%) | $73.83 | 22.82 |
| **Total initial investment** | **$175.00** | **54.08** |

### B. Normal operating cost

- **Monthly: $162.10 (KWD 50.09)** — table in Section 7.
- **Annual: $1,945.20 (KWD 601.07)**.

### C. Realistic production operating cost (with growth)

Growth drivers: backup volume (+R2), snapshot size, media growth, possible Resend overage. Modeled at ~5%/year on usage-based lines (R2, snapshots) and flat on fixed plans:

| Horizon | Cumulative USD | Cumulative KWD |
|---|---:|---:|
| After 12 months (initial + 12 mo) | **$2,120.20** | **655.15** |
| After 24 months (initial + 24 mo, incl. ~$19 growth) | **$4,165.20** | **1,287.05** |

Year-2 annual run-rate: ~$1,964 (KWD ~607).

---

## 9. Kuwait-Specific Considerations

### 9.1 Latency & network

- AWS **me-south-1 (Bahrain)** is the nearest major cloud region to Kuwait; expected RTT from Kuwaiti ISPs ≈ **10–20 ms**. With Cloudflare edge caching of static assets, expected storefront page loads are well under 1 s region-wide. Cloudflare's PoP footprint serves Kuwait directly, so CDN-cached assets resolve in-country or near-region.
- By contrast, rejected EU-hosting options (Hetzner) would add 60–90 ms per origin round trip — material for an API-heavy cart/checkout flow.

### 9.2 Data residency & regulatory posture

Distinguishing **legal requirements (L)** from **recommendations (R)**, based on official/authoritative sources:

- **CITRA Data Privacy Protection Regulation (DPPR)** applies to service providers collecting/processing personal data; cross-border transfer of personal data requires **notifying data owners and obtaining consent** ([CITRA DPPR](https://citra.gov.kw/sites/en/LegalReferences/Data_Privacy_Protection_Regulation.pdf); [Data Guidance – Kuwait](https://dataguidance.com/jurisdictions/kuwait)). **(L for licensed providers; AL-NASSIM as a retailer should apply equivalent practice as (R).)** Practically: the privacy policy must disclose that customer data is hosted in **Bahrain** (and email via Resend's infrastructure) and obtain consent at registration — this is an implementation task for launch, listed in Section 9 roadmap.
- **Law No. 20 of 2014 on Electronic Transactions** governs electronic records/privacy; e-commerce registration with **MOCI** under the emerging digital-commerce requirements applies to the business itself. **(L — business matter, outside IT scope; flagged for the owner.)**
- **Cybersecurity Law No. 63 of 2015** / National Cybersecurity Center obligations attach to critical-infrastructure operators; **AL-NASSIM is not critical infrastructure** — the private-sector NBCC alignment the project already documents (`private-compliance/AL-NASSIM-NBCC-COMPLIANCE-TRACKER`) is **(R)** best practice, and this architecture maps to it (Section 11).
- **Payment:** with cash/KNET-on-delivery only and no online gateway, **PCI-DSS scope is not triggered**. If online payments are ever added, this architecture decision must be revisited. **(Conditional L/R.)**
- **No claim is made that any provider is "Kuwait-compliant."** AWS Bahrain placement is a *latency and proximity* decision; DPPR does not mandate in-Kuwait residency — it mandates notice + consent for cross-border transfer.

### 9.3 Business continuity

Kuwait-specific risks (regional ISP issues, regional AWS events) are covered by: Cloudflare's anycast network (site can serve cached static content even during origin issues), Lightsail snapshots + R2 recovery in a *different* provider, and the physical drive. Documented in Section 12.

---

## 10. Cybersecurity Architecture

Aligned with the existing cybersecurity documentation (`cybersecurity/` NCSC-style controls, `private-compliance/` NBCC + Kuwait cyber-law trackers). Existing controls are **preserved, not replaced**.

| Control | Implementation in this architecture |
|---|---|
| Secure production environment | Dedicated VM, hardened Ubuntu (ssh keys only, unattended upgrades, firewall 443-in only), no public DB/WA ports |
| Least privilege | Separate OS users for app / WhatsApp service / PG; PG role limited to `nassim` DB; Cloudflare/AWS/Resend/Sentry accounts per-person with scoped tokens |
| MFA | AWS root + IAM MFA, Cloudflare 2FA, Resend/Sentry/UptimeRobot 2FA — extends existing `MFA-EXTERNAL-ACCOUNTS-GUIDE` |
| Secrets management | Server-side env file (chmod 600), new `JWT_SECRET` at go-live, no secrets in git; `CREDENTIAL-ROTATION-PLAN.md` executed before launch (git-history leak remediation) |
| Database access restrictions | Loopback-only PG; no public endpoint; admin restore API gated behind ADMIN + MFA + approval env flags (already in code) |
| Encryption in transit | TLS everywhere (Cloudflare edge → origin cert → loopback); HSTS already emitted by app |
| Encryption at rest | Lightsail disk encryption (AWS-managed); R2 server-side encryption; backup packs already encrypted per PR-5 |
| WAF / DDoS / bots | Cloudflare Pro managed rulesets + Bot Fight + unmetered DDoS |
| Authentication protection | Existing middleware rate limits (10/min/IP on auth + MFA + reset), WhatsApp-OTP MFA for staff/admin, bcrypt 12 |
| API security | Existing Origin-check CSRF guard, body-size caps, `no-store` on API, JWT algorithm allowlisting |
| Audit logging | Existing `AuditLog` model + admin audit page; system logs via journald, retained on VM |
| Vulnerability management | Quarterly `npm audit` + dependency review (existing procedure); Ubuntu security patches automatic |
| Incident response | Existing `INCIDENT-RESPONSE-PLAN.md` applies unchanged; provider-side incidents feed it |
| Access revocation | Documented offboarding: remove SSH keys, rotate `WHATSAPP_API_KEY`/`JWT_SECRET`, revoke provider sessions (existing account inventory drives this) |
| Provider responsibility | AWS secures the hypervisor/region (shared responsibility); we secure the OS, app, DB, and secrets |

**Honest compliance statement:** enabling WAF/MFA does not by itself equal compliance. Compliance is demonstrated by the existing control evidence (registers, assessments, restore tests); this architecture **maps** to those controls:

| Existing control area | Mapping in this architecture |
|---|---|
| Asset inventory (`registers/` asset inventory) | Add: Lightsail VM, Cloudflare zone, R2 bucket, Resend/Sentry/UptimeRobot accounts |
| Software provider inventory | Add AWS (Lightsail/snapshots), Cloudflare (Registrar/DNS/Pro/R2) with risk entries |
| Malware protection | Ubuntu + unattended upgrades + `PR-4` email protection (SPF/DKIM/DMARC on Resend domain) |
| Data protection | Encryption in transit/at rest as above; DPPR notice + consent for Bahrain hosting |
| Backup lifecycle | PR-5 unchanged; storage locations extended with R2 (Section 12) |

---

## 11. Backup and Disaster Recovery

The existing **PR-5 implementation is the backbone and is not redesigned.** Verified existing capability: GFS daily/weekly/monthly retention, encrypted recovery packs, manifests, integrity verification, scheduled restore tests, physical-drive procedures, sealed recovery envelope, admin-restore workflow with approval flags.

**Changes introduced (genuine requirement only):**

1. **Dispatcher relocation:** the Windows Task Scheduler dispatcher has been **retired** (2026-12-28 migration — all `AL-NASSIM Backup *` tasks Disabled). Backups now run via the application-managed daemon (`backup-service-manager.mjs` + `nassim-backup-daemon.mjs`, spawned by `instrumentation.js`), which is host-independent. Same schedule and Asia/Kuwait timing is preserved; on the production VM run the app under systemd so the daemon starts with it.
2. **Independent cloud recovery location:** R2 bucket receives the same encrypted packs currently synced to the physical drive — satisfying the PR-5 "independent recovery storage" control with a second, geographically separate copy at ~$2/mo.
3. **Server image:** weekly Lightsail snapshot adds whole-VM recovery (OS + config), which PR-5's data-only backups do not cover.

### 11.1 Backup schedule & retention (preserved from PR-5)

| Tier | Frequency | Retention | Locations |
|---|---|---|---|
| Database full export (`pg_dump`) | Daily | 7 daily / 4 weekly / 12 monthly (GFS) | VM → R2 → physical drive |
| Media/image packs | Daily incremental, weekly full | GFS as above | VM → R2 → physical drive |
| VM snapshot (Lightsail) | Weekly | 4 most recent | AWS (region) |
| Integrity verification + manifest check | After every backup (existing) | — | — |
| Restore test | Per existing `procedures/` schedule (monthly) | — | Documented in reports |

### 11.2 Recovery objectives

| Metric | Target | Mechanism |
|---|---|---|
| **RPO** | ≤ 24 h for data (daily dump); ≤ 5 min for availability perception (Cloudflare cache) | Daily PG dump + existing scheduler cadence |
| **RTO** | ≤ 4 h (data restore on healthy VM); ≤ 24 h (full VM rebuild from snapshot + packs) | Restore runbook + snapshot |
| Recovery cost | $0 vendor (restore is procedure + time); worst case new VM from snapshot: snapshot storage already included | — |

**DR procedure (summary):** (1) provision/rebuild VM from latest Lightsail snapshot → (2) restore latest verified recovery pack via existing `scripts/backup` restore tooling / admin restore flow → (3) redeploy current git tag → (4) reattach WhatsApp session (per `WHATSAPP-SESSION-NTFS-MIGRATION-PLAN` precautions — never copy the live session dir casually; re-pair if integrity is doubtful) → (5) run post-restore verification checklist (`PR5_FINAL_RECOVERY_VERIFICATION`). Full detail lives in the existing `BACKUP_OPERATIONS_AND_DR_RUNBOOK`.

---

## 12. Deployment Roadmap

| Stage | Tasks | Dependencies | Duration | Responsible | Completion criteria | Risks |
|---|---|---|---|---|---|---|
| 1. Procurement | Register domain (Cloudflare); create AWS + Cloudflare + Resend + Sentry + UptimeRobot accounts with MFA; buy 2 TB drive | Owner approval of this document | 1 day | Business owner + admin | Accounts live, MFA on | Card/FX issues |
| 2. Production environment | Lightsail VM (Bahrain), Ubuntu hardening, firewall, Node 22 + PG 16 + proxy + systemd units | Stage 1 | 1 day | Infra admin | SSH-key-only access; 443-only exposure | Misconfigured firewall |
| 3. Database prep | Create `nassim` DB/role; `prisma migrate deploy` (20 migrations); **never** `reset`/`db push`; set prod env file with **new** `JWT_SECRET` | Stage 2 | 0.5 day | DBA/admin | Migrations applied; env validation passes (`lib/env.ts`) | Env mistakes — mitigated by fail-closed guard |
| 4. Application deployment | Fix `postinstall: prisma generate`; `npm ci && npm run build`; systemd app unit; verify `/api/health` | Stage 3 | 0.5 day | App admin | App boots and serves via proxy on VM IP | Build-shim Windows quirk — validate on Linux |
| 5. Domain & DNS | Domain → Cloudflare DNS; A/AAAA → VM (proxied) | Stages 2, 4 | 0.5 day | Infra admin | Origin reachable through Cloudflare | DNS propagation |
| 6. SSL | Edge cert (auto) + Cloudflare **origin certificate** installed on proxy; Full (strict) mode | Stage 5 | 0.25 day | Infra admin | HTTPS end-to-end, HSTS active | Cert misordering |
| 7. Media storage | Move/verify `public/uploads` path on VM disk; schedule R2 sync in dispatcher | Stages 2, 4 | 0.5 day | App admin | Upload works; nightly R2 sync verified | Path/permissions |
| 8. Security config | WAF managed rules on, Bot Fight on, rate-limit rule for `/api/auth/*`, complete credential rotation plan, prune superseded public pages | Stage 5 | 1 day | Security admin | WAF events visible; `internal-orders*` gated; no `.bak` pages public | False-positive WAF blocks — tune in log-only first |
| 9. Backup integration | Install PR-5 dispatcher as systemd timer; first full backup to R2 + drive; verify manifest/integrity | Stages 3, 7 | 0.5 day | DBA/admin | First verified backup chain complete | Cron timing |
| 10. Monitoring | Sentry DSN in env; UptimeRobot monitors (home, catalog, `/api/health`, admin, SSL); alerts → email + WhatsApp | Stage 6 | 0.5 day | Ops admin | Test alert received on both channels | Alert fatigue — keep monitors minimal |
| 11. Data migration | Export catalogue/users from dev as needed; import into prod DB via existing seed/import scripts — **dev Neon DB untouched** | Stage 3 | 1 day | DBA | All ~1,700 products + categories + images live | Image URL rewrites |
| 12. Acceptance testing | Order placement → WhatsApp confirmation → admin fulfilment; AR/EN; MFA login; restore test from R2; load spot-check | Stages 4–11 | 1–2 days | App admin + owner | Checklist signed | — |
| 13. Launch | Switch DNS records to production (or flip proxied target), announce | Stage 12 approved | 0.25 day | Owner | Site live on domain | — |
| 14. Post-launch verification | 7-day watch: Sentry errors, uptime, backup chain, WAF logs, DB growth | Stage 13 | 1 week | Ops admin | Weekly report to owner | — |

**Total elapsed: ~2–3 weeks** (effort ~7–8 working days).

### CI/CD and release process

- **No CI infrastructure is warranted at this scale.** Release process: develop locally against Neon dev DB → tag release (`vX.Y.Z`) → on VM: `git fetch && git checkout tag && npm ci && npm run build && systemctl restart nassim` → verify `/api/health` + smoke test.
- **Rollback:** `git checkout previous-tag && npm ci && npm run build && restart` (< 10 min). Database migrations are additive and forward-only (`migrate deploy`); a rollback pair is resolved by deploying the previous app tag that supports the current schema (schema changes are documented per migration in existing practice).
- **Database migration procedure:** always `prisma migrate deploy` on prod; never `migrate dev`/`reset`; backup taken immediately before any migration; migration window during Kuwait off-peak (after 23:00 AST).
- **Maintenance cadence:** monthly OS patch check + backup verify + cost review; quarterly security review (existing procedures); annual infrastructure review (pricing re-verification, capacity check).

---

## 13. Performance and Scalability

### 13.1 Expected performance (estimates, clearly separated from provider limits)

| Metric | Estimate | Basis |
|---|---|---|
| Kuwait → origin RTT | 10–20 ms | Bahrain region proximity |
| Static page (CDN-cached) | < 200 ms TTFB in-region | Cloudflare edge |
| Dynamic/API response | 50–300 ms typical; < 500 ms p95 | Node on 2 vCPU, indexed PG queries, small dataset |
| DB query | 1–20 ms | < 20 GB dataset, local disk |
| Image delivery | < 300 ms in-region (edge-cached) | 7-day SWR cache headers already set |
| Concurrent users before strain | **100–150** | 2 vCPU / 8 GB, single Node process, in-process caches |
| Resource utilisation at normal load | < 20% CPU, < 40% RAM | Workload model §3.2 |

### 13.2 Provider limits (measurable facts)

- Lightsail 8 GB bundle: 2 vCPU burstable, 160 GB SSD, **5 TB transfer/mo included** — this workload projects < 1 TB.
- Cloudflare Pro: no bandwidth cap; upload limit 100 MB/request (app caps at 8–10 MB anyway).
- R2: effectively unlimited at this scale (zero egress).

### 13.3 Scaling triggers (specific thresholds)

| Signal | Threshold | Action |
|---|---|---|
| Sustained CPU | > 70% for 7 days | Resize Lightsail bundle (vertical, one reboot) |
| RAM | > 80% sustained | Move to 4 vCPU / 16 GB bundle (~$160/mo) or split PG to a second VM |
| DB size | > 50 GB | Move DB to dedicated VM or RDS (first architecture revision point) |
| Transfer | > 3 TB/mo (60% of included) | Investigate hot paths; increase bundle tier |
| Concurrency | > 150 concurrent users routinely | **Architecture revision required** — in-memory limits/caches must be externalised (code change) before horizontal scaling |

Scaling to ~2× costs roughly +$76–80/mo (next Lightsail tier); no architecture change is needed for vertical growth. Horizontal scaling **is** an architecture change (single-instance constraints) and should only be undertaken if the business grows an order of magnitude.

---

## 14. Maintenance and Operational Responsibilities

| Role | Responsibilities |
|---|---|
| Application administrator | Releases, rollbacks, app config, page hygiene, acceptance tests |
| Infrastructure administrator | VM/OS/patches, firewall, Cloudflare config, snapshots, accounts & MFA |
| Database administrator (may be same person) | Migrations (`deploy` only), backups verification, restore tests, capacity |
| Business owner | Approvals, domain/account ownership, MOCI/legal matters, cost sign-off |
| Hosting providers | AWS: hardware/region availability (SLA-backed infra); Cloudflare: edge/WAF/DDR; Resend/Sentry/UptimeRobot: their SaaS availability |

Monthly maintenance (2 h): patch review, backup chain verification, restore spot-check, cost vs. budget, Sentry triage. Quarterly: security review per existing procedures, dependency audit, access review. Annual: pricing re-verification against this document, capacity review, DR full test.

---

## 15. Risk Register

| Risk | Likelihood | Impact | Mitigation | Recovery |
|---|---|---|---|---|
| Lightsail/AWS region outage | Low | High (site down) | Cloudflare cache serves statics; snapshots enable rebuild elsewhere | Rebuild on another region/provider from R2 packs; RTO ≤ 24 h |
| Database corruption/loss | Low | High | Daily dumps + integrity verification + 3 storage locations (VM/R2/drive) | Restore per DR runbook; RPO ≤ 24 h |
| Security incident / breach | Medium | High | WAF, rate limits, MFA, least privilege, audit logs, IR plan | IR plan; credential rotation; restore if needed |
| Credential compromise | Medium | High | MFA everywhere, key-only SSH, rotation plan **completed pre-launch** | Rotate JWT/WhatsApp/API keys; revoke sessions |
| Failed deployment | Medium | Low | Tag-based releases; health-check gate | Rollback < 10 min |
| WhatsApp (Baileys) number ban / ToS enforcement | **Medium** | **High** (MFA + order comms depend on it) | Keep session healthy; limit message volume; monitor disconnects; **contingency: migrate to WhatsApp Cloud API (~$0.036/msg utility)** | Re-pair session; fallback email flows already exist |
| Backup failure | Low | High | Existing monitoring procedures + alert on missed backup | Re-run; investigate; restore test validates chain |
| Storage exhaustion | Low | Medium | 160 GB disk vs < 20 GB data + 35 MB media; alarms | Prune; resize disk/bundle |
| Bandwidth overage | Low | Low | 5 TB included vs < 1 TB used; CDN absorbs statics | Upgrade tier |
| Third-party integration failure (Resend/Sentry) | Low | Low–Medium | Graceful degradation in code (email no-op); uptime alerts | Provider status; alternate email provider later if ever needed |
| Vendor lock-in | Medium | Medium | Postgres is portable (`pg_dump`); R2 is S3-compatible; app is plain Node — migration paths documented | Full export restores anywhere |
| Provider price increases | Medium | Medium | AWS/Cloudflare/Resend are stable-priced; Hetzner's 2026 3.1× hike shows cheap vendors can reprice hard — stability was a selection factor | Annual review; documented migration runbooks |
| Key-person dependency | High | Medium | Existing runbooks, sealed envelope, inventories; document this document's stages | Second-machine procedures (already exist) |

---

## 16. Final Production Recommendation

1. **Application hosting:** AWS Lightsail, **me-south-1 (Bahrain), 2 vCPU / 8 GB RAM / 160 GB SSD, Linux — $84/month**.
2. **Database:** **PostgreSQL 16 self-hosted on that VM** (dedicated DB/role, Prisma `migrate deploy` only). Neon remains development-only and is untouched.
3. **Storage:** uploads on the **VM persistent disk**; **Cloudflare R2** as independent backup storage (~$2/month).
4. **CDN/DNS/security:** **Cloudflare** — Registrar (at-cost domain, ~$11.17/yr), DNS, **Pro plan $20/month** (WAF, Bot Fight, rate limiting, unmetered DDoS), automatic edge SSL + origin certificate.
5. **Monitoring:** **Sentry Team** $26/mo (annual) + **UptimeRobot Solo** ~$8/mo (annual) + existing in-app monitoring page + PR-5 backup monitoring.
6. **Backup infrastructure:** existing **PR-5 stack preserved**, dispatcher moved to a systemd timer on the VM, R2 added as independent location, weekly Lightsail snapshots, physical 2 TB drive retained ($80 one-time).
7. **Deployment architecture:** single hardened Ubuntu VM running three systemd services (Next.js app, Baileys WhatsApp service, PostgreSQL) behind a reverse proxy, fronted entirely by Cloudflare; tag-based releases with sub-10-minute rollback.
8. **Exact initial investment:** **$175.00 (KWD 54.08)**.
9. **Exact expected monthly expenditure:** **$162.10 (KWD 50.09)**.
10. **Exact expected annual expenditure:** **$1,945.20 (KWD 601.07)**.
11. **Expected operational capacity:** ~100–150 concurrent users; ~1,700+ products; < 500 ms p95 dynamic responses in Kuwait; 12–24 months of headroom before any scaling decision.
12. **Main limitations and risks:** single-instance architecture (scaling is vertical until code changes); Baileys WhatsApp ToS risk (contingency: Cloud API migration); single-region origin (mitigated by cache + snapshots + R2); daily RPO (acceptable for cash-on-delivery retail); price movements at annual review.

**No alternative providers or architectures are offered.** Rejected candidates and the reasons are documented in Section 4 for transparency.

---

## 17. Official References and Pricing Sources

All verified **28 December 2026**.

| Claim | Source |
|---|---|
| Lightsail bundle $84/mo (2 vCPU/8 GB/160 GB/5 TB), snapshots $0.05/GB-mo | [aws.amazon.com/lightsail/pricing](https://aws.amazon.com/lightsail/pricing) |
| Bahrain region price premium (~+20% context) | [cloudprice.net/aws/region/me-south-1](https://cloudprice.net/aws/region/me-south-1) |
| Neon Launch $0.106/CU-hr, storage $0.35/GB-mo; Scale $0.222/CU-hr | [neon.com/pricing](https://neon.com/pricing), [neon.com/docs/introduction/plans](https://neon.com/docs/introduction/plans) |
| Vercel Pro $20/seat, 1 TB transfer, $20 usage credit | [vercel.com/pricing](https://vercel.com/pricing), [vercel.com/docs/plans/pro-plan](https://vercel.com/docs/plans/pro-plan) |
| Vercel Dubai region `dxb1` | [vercel.com/changelog/introducing-the-dubai-vercel-region-dxb1](https://vercel.com/changelog/introducing-the-dubai-vercel-region-dxb1) |
| Cloudflare plans: Pro $20/mo annual / $25 monthly; free unmetered DDoS | [cloudflare.com/plans](https://www.cloudflare.com/plans), [wafpricing.com/cloudflare-waf-pricing](https://wafpricing.com/cloudflare-waf-pricing) |
| R2 $0.015/GB-mo, Class A/B ops, zero egress, 10 GB free | [developers.cloudflare.com/r2/pricing](https://developers.cloudflare.com/r2/pricing) |
| Cloudflare Registrar at-cost `.com` ~$10.44–11.17/yr | [pricing.registrar.cloudflare.com](https://pricing.registrar.cloudflare.com) |
| Resend Pro $20/mo, 50k emails | [resend.com/pricing](https://resend.com/pricing) |
| Sentry Team $29/mo ($26 annual), 50k errors | [sentry.io/pricing](https://sentry.io/pricing) |
| UptimeRobot plans (~$8–9/mo annual Solo) | [uptimerobot.com/pricing](https://uptimerobot.com/pricing) |
| WhatsApp per-message model; Kuwait ≈ €0.0655 marketing / €0.0363 utility | [whatsappbusiness.com/products/platform-pricing](https://whatsappbusiness.com/products/platform-pricing), [manycontacts.com Kuwait rate card](https://www.manycontacts.com/en/whatsapp-api-pricing-kuwait) |
| USD/KWD ≈ 0.309 | [investing.com USD/KWD](https://www.investing.com/currencies/usd-kwd-historical-data) |
| Kuwait DPPR / cross-border consent | [CITRA DPPR (PDF)](https://citra.gov.kw/sites/en/LegalReferences/Data_Privacy_Protection_Regulation.pdf), [dataguidance.com/jurisdictions/kuwait](https://dataguidance.com/jurisdictions/kuwait) |
| Kuwait legal framework (Law 20/2014, Cybersecurity Law 63/2015) | [Data Guidance Kuwait](https://dataguidance.com/jurisdictions/kuwait); Al Tamimi analysis of DPPR |

### Facts vs. estimates vs. assumptions

- **Verified facts:** all pricing table entries with sources above; codebase findings (Section 2); Kuwait legal framework names; FX peg stability.
- **Estimates (clearly modelled, not measured):** traffic/concurrency/bandwidth/growth figures (§3.2, §13); RPO/RTO achievability; performance figures.
- **Assumptions:** single administrator performs migration (no vendor labour cost); Baileys remains operational (risk registered); Kuwait VAT remains unimplemented; no online payment gateway during the plan horizon.

---

*End of document. Prepared from the actual repository state on 28 December 2026, with no modifications to application code, databases, DNS, environment variables, credentials, or backup configurations.*
