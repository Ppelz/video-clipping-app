-- AlterTable
ALTER TABLE "suggested_clips" ADD COLUMN     "category" TEXT,
ADD COLUMN     "context_note" TEXT,
ADD COLUMN     "opening_text" TEXT,
ADD COLUMN     "overlaps_rank" INTEGER,
ADD COLUMN     "scores" JSONB,
ADD COLUMN     "source_video_id" UUID NOT NULL,
ADD COLUMN     "transcript" TEXT;

-- AlterTable
ALTER TABLE "transcript_segments" ADD COLUMN     "confidence" DOUBLE PRECISION,
ADD COLUMN     "words" JSONB;

-- AlterTable
ALTER TABLE "transcriptions" ADD COLUMN     "content_hash" TEXT;

-- AlterTable
ALTER TABLE "video_analyses" ADD COLUMN     "error_code" TEXT,
ADD COLUMN     "language" TEXT,
ADD COLUMN     "notice" TEXT,
ADD COLUMN     "options" JSONB,
ADD COLUMN     "progress" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "prompt_versions" JSONB,
ADD COLUMN     "rejected" JSONB,
ADD COLUMN     "run_id" TEXT,
ADD COLUMN     "scoring_version" TEXT,
ADD COLUMN     "stage" TEXT,
ADD COLUMN     "transcription_model" TEXT,
ADD COLUMN     "vision_failed" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "vision_model" TEXT,
ADD COLUMN     "visual" JSONB;

-- CreateTable
CREATE TABLE "ai_usage" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "project_id" UUID,
    "analysis_id" UUID,
    "operation" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "audio_ms" INTEGER,
    "input_tokens" INTEGER,
    "output_tokens" INTEGER,
    "cost_usd" DECIMAL(12,6),
    "idempotency_key" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_usage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ai_usage_idempotency_key_key" ON "ai_usage"("idempotency_key");

-- CreateIndex
CREATE INDEX "ai_usage_user_id_created_at_idx" ON "ai_usage"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "ai_usage_project_id_idx" ON "ai_usage"("project_id");

-- CreateIndex
CREATE INDEX "ai_usage_analysis_id_idx" ON "ai_usage"("analysis_id");

-- CreateIndex
CREATE INDEX "suggested_clips_source_video_id_idx" ON "suggested_clips"("source_video_id");

-- AddForeignKey
ALTER TABLE "suggested_clips" ADD CONSTRAINT "suggested_clips_source_video_id_fkey" FOREIGN KEY ("source_video_id") REFERENCES "source_videos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_analysis_id_fkey" FOREIGN KEY ("analysis_id") REFERENCES "video_analyses"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Row level security on the new table, as on every other.
ALTER TABLE "ai_usage" ENABLE ROW LEVEL SECURITY;

-- At most one unfinished analysis per video, even under concurrent requests.
CREATE UNIQUE INDEX "video_analyses_one_active" ON "video_analyses" ("source_video_id")
  WHERE "status" IN ('PENDING', 'RUNNING');

ALTER TABLE "video_analyses" ADD CONSTRAINT "video_analyses_progress_range"
  CHECK ("progress" BETWEEN 0 AND 100);
