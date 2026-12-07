-- CreateEnum
CREATE TYPE "action_item_status" AS ENUM ('PROPOSED', 'ACCEPTED', 'DISCARDED');

-- AlterEnum
-- Phase 6b: meetings gain a summary stage. (As in the 6a migration, the
-- generated diff also proposed dropping the raw-SQL search columns and
-- indexes; those statements were removed by hand.)

ALTER TYPE "meeting_status" ADD VALUE 'SUMMARISING';
ALTER TYPE "meeting_status" ADD VALUE 'FAILED_SUMMARY';

-- AlterTable
ALTER TABLE "meetings" ADD COLUMN     "key_points" JSONB,
ADD COLUMN     "summarised_at" TIMESTAMPTZ(3),
ADD COLUMN     "summary" TEXT;

-- CreateTable
CREATE TABLE "action_items" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "meeting_id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "description" TEXT NOT NULL,
    "assignee_name" VARCHAR(120),
    "due_hint" VARCHAR(120),
    "source_start_ms" INTEGER,
    "status" "action_item_status" NOT NULL DEFAULT 'PROPOSED',
    "task_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(3),

    CONSTRAINT "action_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "action_items_task_id_key" ON "action_items"("task_id");

-- CreateIndex
CREATE INDEX "action_items_owner_id_meeting_id_idx" ON "action_items"("owner_id", "meeting_id");

-- CreateIndex
CREATE UNIQUE INDEX "action_items_meeting_id_position_key" ON "action_items"("meeting_id", "position");

-- CreateIndex
CREATE UNIQUE INDEX "tasks_created_from_action_item_id_key" ON "tasks"("created_from_action_item_id");

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_created_from_action_item_id_fkey" FOREIGN KEY ("created_from_action_item_id") REFERENCES "action_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "action_items" ADD CONSTRAINT "action_items_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "action_items" ADD CONSTRAINT "action_items_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "action_items" ADD CONSTRAINT "action_items_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

