-- One-time backfill: break legacy "Task"."sortOrder" ties (20260610010000 added the column with
-- DEFAULT 0 and no backfill, so older tasks share 0). A board move into a tie computes the tie's
-- own value as its midpoint and so cannot land.
--
-- Tasks of one user that share a sortOrder are spread inside the gap up to that user's next
-- distinct value, ordered as the Priorities board shows them today: sortOrder, then due date
-- (undated last), then priority (the board's sort is stable over GET /tasks, which lists by
-- priority), then id in byte order (a tie on every key has no defined board order; id is the
-- scheduler's last tie-break, so its plan does not change either). Every column's order is kept,
-- the first task of each group and every untied task keep their value, and afterwards no two of
-- a user's tasks share a value (a priority change or reopen keeps the value, so a tie with
-- another column would resurface later).
--   - The last group steps by 1, the spacing a new task gets (max + 1).
--   - A negative group stays below 0: the scheduler orders a task against a same-priority habit
--     (order 0) by this value, so no task may cross 0.
-- A second run changes nothing (no ties are left).
WITH "values" AS (
  SELECT "userId", "sortOrder",
         LEAD("sortOrder") OVER (PARTITION BY "userId" ORDER BY "sortOrder") AS "next"
  FROM (SELECT DISTINCT "userId", "sortOrder" FROM "Task") AS d
),
"ranked" AS (
  SELECT "id", "userId", "sortOrder",
         ROW_NUMBER() OVER (
           PARTITION BY "userId", "sortOrder"
           ORDER BY "dueBy" ASC NULLS LAST, "priority" ASC, "id" COLLATE "C" ASC
         ) AS "rn",
         COUNT(*) OVER (PARTITION BY "userId", "sortOrder") AS "n"
  FROM "Task"
),
"spread" AS (
  SELECT r."id",
         r."sortOrder" + (r."rn" - 1) * CASE
           WHEN r."sortOrder" < 0 AND (v."next" IS NULL OR v."next" > 0) THEN (0 - r."sortOrder") / r."n"
           WHEN v."next" IS NULL THEN 1
           ELSE (v."next" - r."sortOrder") / r."n"
         END AS "sortOrder"
  FROM "ranked" r
  JOIN "values" v ON v."userId" = r."userId" AND v."sortOrder" = r."sortOrder"
  WHERE r."n" > 1 AND r."rn" > 1
)
UPDATE "Task" t SET "sortOrder" = s."sortOrder" FROM "spread" s WHERE t."id" = s."id";
