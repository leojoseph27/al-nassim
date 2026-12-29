-- Scheduler columns → timestamptz (absolute time).
-- Fixes the timezone-convention defect: timestamp-without-TZ made every
-- writer encode differently (Prisma driver sessions vs NOW() vs raw params
-- under a Asia/Riyadh session TZ), skewing claim/lease timestamps by +3 h.
-- Normalizes existing values as UTC (the intended convention) and converts
-- to absolute timestamptz. Hand-written + applied non-destructively
-- (prisma migrate dev still demands a reset due to pre-existing legacy
-- drift; forbidden by the acceptance controls).
ALTER TABLE "BackupJob" ALTER COLUMN "scheduledFor" TYPE timestamptz USING "scheduledFor" AT TIME ZONE 'UTC';
ALTER TABLE "BackupJob" ALTER COLUMN "claimedAt" TYPE timestamptz USING "claimedAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupJob" ALTER COLUMN "leaseUntil" TYPE timestamptz USING "leaseUntil" AT TIME ZONE 'UTC';
ALTER TABLE "BackupJob" ALTER COLUMN "startedAt" TYPE timestamptz USING "startedAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupJob" ALTER COLUMN "finishedAt" TYPE timestamptz USING "finishedAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupJob" ALTER COLUMN "createdAt" TYPE timestamptz USING "createdAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupJob" ALTER COLUMN "updatedAt" TYPE timestamptz USING "updatedAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupJobEvent" ALTER COLUMN "at" TYPE timestamptz USING "at" AT TIME ZONE 'UTC';
ALTER TABLE "BackupRuntime" ALTER COLUMN "startedAt" TYPE timestamptz USING "startedAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupRuntime" ALTER COLUMN "lastBeatAt" TYPE timestamptz USING "lastBeatAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupRuntime" ALTER COLUMN "lastTickAt" TYPE timestamptz USING "lastTickAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupRuntime" ALTER COLUMN "lastConfigAt" TYPE timestamptz USING "lastConfigAt" AT TIME ZONE 'UTC';
ALTER TABLE "BackupRuntime" ALTER COLUMN "exitedAt" TYPE timestamptz USING "exitedAt" AT TIME ZONE 'UTC';
-- mark applied in the migrations table
INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "logs", "applied_steps_count")
  VALUES (gen_random_uuid()::text, 'manual', NOW(), '20261228100000_scheduler_timestamptz', 'hand-written migration applied non-destructively (see header)', 1);
