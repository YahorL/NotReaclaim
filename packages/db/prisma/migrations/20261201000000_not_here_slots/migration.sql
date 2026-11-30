-- CreateTable
CREATE TABLE "NotHereSlot" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "taskId" TEXT,
    "habitId" TEXT,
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
