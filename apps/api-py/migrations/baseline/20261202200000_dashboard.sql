-- Phase 9: the dashboard read model. (Generated search-column drops removed by hand.)

-- CreateTable
CREATE TABLE "dashboard_snapshots" (
    "owner_id" UUID NOT NULL,
    "data" JSONB NOT NULL,
    "tasks_version" VARCHAR(64) NOT NULL,
    "recommendations" JSONB,
    "recommendations_version" VARCHAR(64),
    "recommendations_generated_at" TIMESTAMPTZ(3),
    "refreshed_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "dashboard_snapshots_pkey" PRIMARY KEY ("owner_id")
);

-- AddForeignKey
ALTER TABLE "dashboard_snapshots" ADD CONSTRAINT "dashboard_snapshots_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

