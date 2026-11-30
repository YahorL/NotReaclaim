-- CreateTable
CREATE TABLE "NotHereSlot" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "taskId" TEXT,
    "habitId" TEXT,
    "engineKey" TEXT,
    "startsAt" TIMESTAMPTZ NOT NULL,
    "endsAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NotHereSlot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "NotHereSlot_userId_endsAt_idx" ON "NotHereSlot"("userId", "endsAt");

-- AddForeignKey
ALTER TABLE "NotHereSlot" ADD CONSTRAINT "NotHereSlot_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NotHereSlot" ADD CONSTRAINT "NotHereSlot_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NotHereSlot" ADD CONSTRAINT "NotHereSlot_habitId_fkey" FOREIGN KEY ("habitId") REFERENCES "Habit"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Exactly one of taskId / habitId must be set on a marker (raw SQL: Prisma has no CHECK; same
-- convention as "scheduled_block_one_source").
ALTER TABLE "NotHereSlot"
  ADD CONSTRAINT "not_here_slot_one_source"
  CHECK ((("taskId" IS NOT NULL)::int + ("habitId" IS NOT NULL)::int) = 1);
