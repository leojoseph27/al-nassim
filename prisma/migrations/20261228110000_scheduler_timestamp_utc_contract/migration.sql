-- Scheduler columns → naive TIMESTAMP(3) storing UTC wall-clock.
-- Supersedes 20261228100000_scheduler_timestamptz. Root cause (measured
-- empirically, 2026-12-28): Prisma 7 + the PostgreSQL driver adapter
-- serializes DateTime parameters as NAIVE UTC strings. Into a timestamptz
-- column those are interpreted in the SESSION timezone, so on any provider
-- whose sessions are not UTC (Neon pooler defaults to Asia/Riyadh, +3 h)
-- every scheduler write landed 3 h early and the raw `${iso}::timestamp`
-- casts in claimNextJob compared 3 h late. Naive timestamp columns are
-- session-TZ-INDEPENDENT for all write paths (naive-UTC strings, naive
-- comparisons), which makes the contract portable across providers:
-- Neon / self-hosted / RDS / Supabase behave identically.
-- Application-layer Asia/Kuwait conversion (platform/env.mjs) is and stays
-- the authoritative scheduling timezone; this table stores UTC instants as
-- UTC wall-clock — the same convention as every other table in the schema.
-- Values are normalized instants (claimedAt/startedAt re-anchored to
-- BackupJobEvent.at before this migration — see
-- normalize-tz-contract-20261228.mjs), so converting with AT TIME ZONE
-- 'UTC' preserves the true instants as UTC wall-clock.
ALTER TABLE "BackupJob" ALTER COLUMN "scheduledFor" TYPE TIMESTAMP(3) USING "scheduledFor" AT TIME ZONE 'UTC';
ALTER TABLE "BackupJob" ALTER COLUMN "claimedAt" TYPE TIMESTAMP(3) USING "claimedAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupJob" ALTER COLUMN "leaseUntil" TYPE TIMESTAMP(3) USING "leaseUntil" AT TIME ZONE 'UTC';
ALTER TABLE "BackupJob" ALTER COLUMN "startedAt" TYPE TIMESTAMP(3) USING "startedAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupJob" ALTER COLUMN "finishedAt" TYPE TIMESTAMP(3) USING "finishedAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupJob" ALTER COLUMN "createdAt" TYPE TIMESTAMP(3) USING "createdAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupJob" ALTER COLUMN "updatedAt" TYPE TIMESTAMP(3) USING "updatedAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupJobEvent" ALTER COLUMN "at" TYPE TIMESTAMP(3) USING "at" AT TIME ZONE 'UTC';
ALTER TABLE "BackupRuntime" ALTER COLUMN "startedAt" TYPE TIMESTAMP(3) USING "startedAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupRuntime" ALTER COLUMN "lastBeatAt" TYPE TIMESTAMP(3) USING "lastBeatAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupRuntime" ALTER COLUMN "lastTickAt" TYPE TIMESTAMP(3) USING "lastTickAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupRuntime" ALTER COLUMN "lastConfigAt" TYPE TIMESTAMP(3) USING "lastConfigAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupRuntime" ALTER COLUMN "exitedAt" TYPE TIMESTAMP(3) USING "exitedAt" AT TIME ZONE 'UTC';
-- Session-TZ hardening (defense in depth, provider-independent): the app
-- pins its sessions to UTC (lib/db.ts + nassim-backup-daemon.mjs pass
-- options '-c timezone=UTC' — a standard libpq connection parameter), so
-- DB-side CURRENT_TIMESTAMP defaults below also emit UTC wall-clock on any
-- provider. This migration must remain hand-written: legacy schema drift
-- makes `prisma migrate dev` demand a forbidden destructive reset.
INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "logs", "applied_steps_count")
  VALUES (gen_random_uuid()::text, 'manual', NOW(), '20261228110000_scheduler_timestamp_utc_contract', 'hand-written migration applied non-destructively (see header)', 1);
