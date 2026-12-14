-- CreateEnum
CREATE TYPE "source_origin" AS ENUM ('UPLOAD', 'URL');

-- CreateEnum
CREATE TYPE "task_status" AS ENUM ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "job_type" AS ENUM ('PROBE', 'THUMBNAIL', 'TRANSCRIBE', 'ANALYZE', 'RENDER');

-- CreateEnum
CREATE TYPE "plan_tier" AS ENUM ('FREE', 'CREATOR', 'STUDIO');

-- CreateEnum
CREATE TYPE "subscription_status" AS ENUM ('ACTIVE', 'PAST_DUE', 'CANCELED');

-- CreateEnum
CREATE TYPE "usage_kind" AS ENUM ('UPLOAD_BYTES', 'VIDEO_MS', 'TRANSCRIPTION_MS', 'ANALYSIS', 'RENDER_MS');

-- CreateTable
CREATE TABLE "profiles" (
    "user_id" UUID NOT NULL,
    "display_name" TEXT,
    "default_aspect_ratio" TEXT NOT NULL DEFAULT '9:16',
    "default_captions" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "profiles_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "source_videos" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "origin" "source_origin" NOT NULL DEFAULT 'UPLOAD',
    "file_name" TEXT NOT NULL,
    "size_bytes" BIGINT NOT NULL,
    "storage_key" TEXT,
    "thumbnail_key" TEXT,
    "source_url" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "source_videos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "video_metadata" (
    "source_video_id" UUID NOT NULL,
    "duration_ms" INTEGER NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "frame_rate" DOUBLE PRECISION,
    "video_codec" TEXT NOT NULL,
    "audio_codec" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "video_metadata_pkey" PRIMARY KEY ("source_video_id")
);

-- CreateTable
CREATE TABLE "transcriptions" (
    "id" UUID NOT NULL,
    "source_video_id" UUID NOT NULL,
    "status" "task_status" NOT NULL DEFAULT 'PENDING',
    "language" TEXT,
    "provider" TEXT,
    "model" TEXT,
    "error_message" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "transcriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "transcript_segments" (
    "id" UUID NOT NULL,
    "transcription_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "start_ms" INTEGER NOT NULL,
    "end_ms" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "speaker" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "transcript_segments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "video_analyses" (
    "id" UUID NOT NULL,
    "source_video_id" UUID NOT NULL,
    "transcription_id" UUID,
    "status" "task_status" NOT NULL DEFAULT 'PENDING',
    "provider" TEXT,
    "model" TEXT,
    "error_message" TEXT,
    "completed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "video_analyses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "suggested_clips" (
    "id" UUID NOT NULL,
    "analysis_id" UUID NOT NULL,
    "rank" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "start_ms" INTEGER NOT NULL,
    "end_ms" INTEGER NOT NULL,
    "score" DOUBLE PRECISION,
    "hook" TEXT,
    "reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "suggested_clips_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "clip_compositions" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "export_resolution" TEXT NOT NULL DEFAULT '1080p',
    "deleted_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "clip_compositions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "clip_selections" (
    "id" UUID NOT NULL,
    "composition_id" UUID NOT NULL,
    "suggested_clip_id" UUID,
    "title" TEXT NOT NULL,
    "start_ms" INTEGER NOT NULL,
    "end_ms" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,
    "aspect_ratio" TEXT NOT NULL,
    "captions_enabled" BOOLEAN NOT NULL,
    "caption_style" TEXT NOT NULL,
    "caption_position" TEXT NOT NULL,
    "selected" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "clip_selections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exports" (
    "id" UUID NOT NULL,
    "composition_id" UUID NOT NULL,
    "status" "task_status" NOT NULL DEFAULT 'PENDING',
    "resolution" TEXT NOT NULL,
    "composition_version" INTEGER NOT NULL,
    "storage_key" TEXT,
    "size_bytes" BIGINT,
    "duration_ms" INTEGER,
    "error_message" TEXT,
    "completed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "exports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processing_jobs" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "type" "job_type" NOT NULL,
    "status" "task_status" NOT NULL DEFAULT 'PENDING',
    "queue_job_id" TEXT NOT NULL,
    "error_message" TEXT,
    "finished_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processing_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscriptions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "plan" "plan_tier" NOT NULL DEFAULT 'FREE',
    "status" "subscription_status" NOT NULL DEFAULT 'ACTIVE',
    "provider" TEXT,
    "provider_customer_id" TEXT,
    "provider_subscription_id" TEXT,
    "current_period_end" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_records" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "project_id" UUID,
    "kind" "usage_kind" NOT NULL,
    "quantity" BIGINT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_records_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "deleted_at" TIMESTAMPTZ(3),
ALTER COLUMN "updated_at" SET DEFAULT CURRENT_TIMESTAMP;

-- Move existing data into the new tables before the old columns and table are dropped.
INSERT INTO "profiles" ("user_id", "display_name", "default_aspect_ratio", "default_captions", "created_at", "updated_at")
SELECT "id", "display_name", "default_aspect_ratio", "default_captions", "created_at", "updated_at" FROM "users";

INSERT INTO "subscriptions" ("id", "user_id")
SELECT gen_random_uuid(), "id" FROM "users";

INSERT INTO "source_videos" ("id", "project_id", "file_name", "size_bytes", "storage_key", "thumbnail_key", "created_at", "updated_at")
SELECT gen_random_uuid(), "id", "file_name", "size_bytes", "source_path", "thumbnail_path", "created_at", "updated_at" FROM "projects";

INSERT INTO "video_metadata" ("source_video_id", "duration_ms", "width", "height", "frame_rate", "video_codec", "audio_codec", "created_at", "updated_at")
SELECT s."id", p."duration_ms", p."width", p."height", p."frame_rate", p."video_codec", p."audio_codec", p."updated_at", p."updated_at"
FROM "projects" p JOIN "source_videos" s ON s."project_id" = p."id"
WHERE p."duration_ms" IS NOT NULL;

INSERT INTO "clip_compositions" ("id", "project_id", "title", "version", "export_resolution", "created_at", "updated_at")
SELECT gen_random_uuid(), "id", 'Main', "clips_version", "export_resolution", "created_at", "updated_at" FROM "projects";

INSERT INTO "clip_selections" ("id", "composition_id", "title", "start_ms", "end_ms", "position", "aspect_ratio", "captions_enabled", "caption_style", "caption_position", "selected", "created_at", "updated_at")
SELECT c."id", cc."id", c."title", c."start_ms", c."end_ms", c."position", c."aspect_ratio", c."captions_enabled", c."caption_style", c."caption_position", c."selected", c."created_at", c."updated_at"
FROM "clips" c JOIN "clip_compositions" cc ON cc."project_id" = c."project_id";

INSERT INTO "usage_records" ("id", "user_id", "project_id", "kind", "quantity", "idempotency_key", "created_at", "updated_at")
SELECT gen_random_uuid(), "user_id", "id", 'UPLOAD_BYTES', "size_bytes", 'upload:' || "id", "created_at", "created_at"
FROM "projects" WHERE "source_path" IS NOT NULL;

INSERT INTO "usage_records" ("id", "user_id", "project_id", "kind", "quantity", "idempotency_key", "created_at", "updated_at")
SELECT gen_random_uuid(), "user_id", "id", 'VIDEO_MS', "duration_ms", 'video:' || "id", "created_at", "created_at"
FROM "projects" WHERE "duration_ms" IS NOT NULL;

-- DropForeignKey
ALTER TABLE "clips" DROP CONSTRAINT "clips_project_id_fkey";

-- DropIndex
DROP INDEX "projects_user_id_created_at_idx";

-- DropTable
DROP TABLE "clips";

-- AlterTable
ALTER TABLE "projects" DROP COLUMN "audio_codec",
DROP COLUMN "clips_version",
DROP COLUMN "duration_ms",
DROP COLUMN "export_resolution",
DROP COLUMN "file_name",
DROP COLUMN "frame_rate",
DROP COLUMN "height",
DROP COLUMN "size_bytes",
DROP COLUMN "source_path",
DROP COLUMN "thumbnail_path",
DROP COLUMN "video_codec",
DROP COLUMN "width";

-- AlterTable
ALTER TABLE "users" DROP COLUMN "default_aspect_ratio",
DROP COLUMN "default_captions",
DROP COLUMN "display_name",
ALTER COLUMN "updated_at" SET DEFAULT CURRENT_TIMESTAMP;

-- CreateIndex
CREATE UNIQUE INDEX "source_videos_project_id_key" ON "source_videos"("project_id");

-- CreateIndex
CREATE INDEX "transcriptions_source_video_id_created_at_idx" ON "transcriptions"("source_video_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "transcript_segments_transcription_id_position_key" ON "transcript_segments"("transcription_id", "position");

-- CreateIndex
CREATE INDEX "video_analyses_source_video_id_created_at_idx" ON "video_analyses"("source_video_id", "created_at");

-- CreateIndex
CREATE INDEX "video_analyses_transcription_id_idx" ON "video_analyses"("transcription_id");

-- CreateIndex
CREATE UNIQUE INDEX "suggested_clips_analysis_id_rank_key" ON "suggested_clips"("analysis_id", "rank");

-- CreateIndex
CREATE INDEX "clip_compositions_project_id_deleted_at_created_at_idx" ON "clip_compositions"("project_id", "deleted_at", "created_at");

-- CreateIndex
CREATE INDEX "clip_selections_composition_id_position_idx" ON "clip_selections"("composition_id", "position");

-- CreateIndex
CREATE INDEX "clip_selections_suggested_clip_id_idx" ON "clip_selections"("suggested_clip_id");

-- CreateIndex
CREATE INDEX "exports_composition_id_created_at_idx" ON "exports"("composition_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "processing_jobs_queue_job_id_key" ON "processing_jobs"("queue_job_id");

-- CreateIndex
CREATE INDEX "processing_jobs_project_id_created_at_idx" ON "processing_jobs"("project_id", "created_at");

-- CreateIndex
CREATE INDEX "processing_jobs_status_idx" ON "processing_jobs"("status");

-- CreateIndex
CREATE UNIQUE INDEX "subscriptions_user_id_key" ON "subscriptions"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "subscriptions_provider_subscription_id_key" ON "subscriptions"("provider_subscription_id");

-- CreateIndex
CREATE UNIQUE INDEX "usage_records_idempotency_key_key" ON "usage_records"("idempotency_key");

-- CreateIndex
CREATE INDEX "usage_records_user_id_kind_created_at_idx" ON "usage_records"("user_id", "kind", "created_at");

-- CreateIndex
CREATE INDEX "usage_records_project_id_idx" ON "usage_records"("project_id");

-- CreateIndex
CREATE INDEX "projects_user_id_deleted_at_created_at_id_idx" ON "projects"("user_id", "deleted_at", "created_at", "id");

-- CreateIndex
CREATE INDEX "users_email_idx" ON "users"("email");

-- AddForeignKey
ALTER TABLE "profiles" ADD CONSTRAINT "profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "source_videos" ADD CONSTRAINT "source_videos_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "video_metadata" ADD CONSTRAINT "video_metadata_source_video_id_fkey" FOREIGN KEY ("source_video_id") REFERENCES "source_videos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transcriptions" ADD CONSTRAINT "transcriptions_source_video_id_fkey" FOREIGN KEY ("source_video_id") REFERENCES "source_videos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transcript_segments" ADD CONSTRAINT "transcript_segments_transcription_id_fkey" FOREIGN KEY ("transcription_id") REFERENCES "transcriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "video_analyses" ADD CONSTRAINT "video_analyses_source_video_id_fkey" FOREIGN KEY ("source_video_id") REFERENCES "source_videos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "video_analyses" ADD CONSTRAINT "video_analyses_transcription_id_fkey" FOREIGN KEY ("transcription_id") REFERENCES "transcriptions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "suggested_clips" ADD CONSTRAINT "suggested_clips_analysis_id_fkey" FOREIGN KEY ("analysis_id") REFERENCES "video_analyses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clip_compositions" ADD CONSTRAINT "clip_compositions_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clip_selections" ADD CONSTRAINT "clip_selections_composition_id_fkey" FOREIGN KEY ("composition_id") REFERENCES "clip_compositions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clip_selections" ADD CONSTRAINT "clip_selections_suggested_clip_id_fkey" FOREIGN KEY ("suggested_clip_id") REFERENCES "suggested_clips"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exports" ADD CONSTRAINT "exports_composition_id_fkey" FOREIGN KEY ("composition_id") REFERENCES "clip_compositions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "processing_jobs" ADD CONSTRAINT "processing_jobs_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Constraints Prisma cannot express.
ALTER TABLE "transcript_segments" ADD CONSTRAINT "transcript_segments_range_check" CHECK ("start_ms" >= 0 AND "end_ms" > "start_ms");
ALTER TABLE "suggested_clips" ADD CONSTRAINT "suggested_clips_range_check" CHECK ("start_ms" >= 0 AND "end_ms" > "start_ms");
ALTER TABLE "clip_selections" ADD CONSTRAINT "clip_selections_range_check" CHECK ("start_ms" >= 0 AND "end_ms" > "start_ms");
ALTER TABLE "source_videos" ADD CONSTRAINT "source_videos_size_check" CHECK ("size_bytes" >= 0);
ALTER TABLE "video_metadata" ADD CONSTRAINT "video_metadata_check" CHECK ("duration_ms" >= 0 AND "width" > 0 AND "height" > 0);
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_quantity_check" CHECK ("quantity" >= 0);

-- Row level security with no policies: if this database is also exposed through an
-- HTTP data API (as Supabase's is), that API can read nothing. The application
-- connects as the table owner, which these rules do not restrict.
ALTER TABLE "users" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "profiles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "projects" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "source_videos" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "video_metadata" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "transcriptions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "transcript_segments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "video_analyses" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "suggested_clips" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "clip_compositions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "clip_selections" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "exports" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "processing_jobs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "subscriptions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "usage_records" ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS "_prisma_migrations" ENABLE ROW LEVEL SECURITY;
