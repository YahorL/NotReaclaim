-- CreateTable
CREATE TABLE "PendingGoogleDelete" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "googleCalendarId" TEXT NOT NULL,
    "googleEventId" TEXT NOT NULL,
    "speculative" BOOLEAN NOT NULL DEFAULT false,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PendingGoogleDelete_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PendingGoogleDelete_userId_googleCalendarId_googleEventId_key" ON "PendingGoogleDelete"("userId", "googleCalendarId", "googleEventId");

-- CreateIndex
CREATE INDEX "PendingGoogleDelete_userId_createdAt_idx" ON "PendingGoogleDelete"("userId", "createdAt");

-- AddForeignKey
ALTER TABLE "PendingGoogleDelete" ADD CONSTRAINT "PendingGoogleDelete_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
