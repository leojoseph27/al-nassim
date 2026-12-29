-- Backup job queue (platform-independent scheduler migration).
-- Hand-written + applied non-destructively (prisma migrate dev wanted a full
-- schema RESET of the active "nassim" database because two legacy migrations
-- were modified after being applied — that reset is forbidden. This migration
-- only ADDS three tables; applied via prisma db execute + migrate resolve.)

-- One row per (operation, period); reused across retries of the same period.
CREATE TABLE "BackupJob" (
    "id" SERIAL NOT NULL,
    "op" TEXT NOT NULL,
    "periodKey" TEXT NOT NULL,
    "tier" TEXT NOT NULL DEFAULT 'daily',
    "status" TEXT NOT NULL DEFAULT 'pending',
    "scheduledFor" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "claimedBy" TEXT,
    "claimedAt" TIMESTAMP(3),
    "leaseUntil" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "durationMs" INTEGER,
    "exitCode" INTEGER,
    "error" TEXT,
    "outputTail" TEXT,
    "archiveFile" TEXT,
    "archiveBytes" BIGINT,
    "verified" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BackupJob_pkey" PRIMARY KEY ("id")
);

-- Append-only lifecycle events.
CREATE TABLE "BackupJobEvent" (
    "id" SERIAL NOT NULL,
    "jobId" INTEGER NOT NULL,
    "phase" TEXT NOT NULL,
    "detail" TEXT NOT NULL DEFAULT '',
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BackupJobEvent_pkey" PRIMARY KEY ("id")
);

-- Heartbeat/state of the scheduler and worker processes.
CREATE TABLE "BackupRuntime" (
    "id" SERIAL NOT NULL,
    "kind" TEXT NOT NULL,
    "instance" TEXT NOT NULL,
    "pid" INTEGER NOT NULL,
    "host" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'all',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastBeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastTickAt" TIMESTAMP(3),
    "lastConfigAt" TIMESTAMP(3),
    "configSavedAt" TEXT,
    "version" TEXT NOT NULL DEFAULT '',
    "exitedAt" TIMESTAMP(3),
    "exitReason" TEXT,

    CONSTRAINT "BackupRuntime_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BackupJob_op_periodKey_key" ON "BackupJob"("op", "periodKey");
CREATE INDEX "BackupJob_status_scheduledFor_idx" ON "BackupJob"("status", "scheduledFor");
CREATE INDEX "BackupJob_op_createdAt_idx" ON "BackupJob"("op", "createdAt");

CREATE INDEX "BackupJobEvent_jobId_idx" ON "BackupJobEvent"("jobId");
CREATE INDEX "BackupJobEvent_at_idx" ON "BackupJobEvent"("at");

CREATE UNIQUE INDEX "BackupRuntime_kind_instance_key" ON "BackupRuntime"("kind", "instance");
CREATE INDEX "BackupRuntime_kind_lastBeatAt_idx" ON "BackupRuntime"("kind", "lastBeatAt");

ALTER TABLE "BackupJobEvent" ADD CONSTRAINT "BackupJobEvent_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "BackupJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;
