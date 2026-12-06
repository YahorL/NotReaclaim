-- AlterTable: per-entry back-off for pending Google deletes (additive; existing entries keep NULL
-- and are tried at the next drain, which stamps them if it fails again).
ALTER TABLE "PendingGoogleDelete" ADD COLUMN "lastAttemptAt" TIMESTAMPTZ;
