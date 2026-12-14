-- CreateTable
CREATE TABLE "clip_renders" (
    "id" UUID NOT NULL,
    "source_video_id" UUID NOT NULL,
    "suggested_clip_id" UUID,
    "clip_selection_id" UUID,
    "title" TEXT NOT NULL,
    "start_ms" INTEGER NOT NULL,
    "end_ms" INTEGER NOT NULL,
    "resolution" TEXT NOT NULL,
    "normalize_audio" BOOLEAN NOT NULL,
    "preset" INTEGER,
    "fit_note" TEXT,
    "status" "task_status" NOT NULL DEFAULT 'PENDING',
    "stage" TEXT,
    "progress" INTEGER NOT NULL DEFAULT 0,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "storage_key" TEXT,
    "thumbnail_key" TEXT,
    "size_bytes" BIGINT,
    "duration_ms" INTEGER,
    "width" INTEGER,
    "height" INTEGER,
    "video_codec" TEXT,
    "audio_codec" TEXT,
    "audio_normalized" BOOLEAN,
    "error_code" TEXT,
    "error_message" TEXT,
    "log" JSONB,
    "completed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "clip_renders_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "clip_renders_source_video_id_created_at_idx" ON "clip_renders"("source_video_id", "created_at");

-- CreateIndex
CREATE INDEX "clip_renders_status_idx" ON "clip_renders"("status");

-- AddForeignKey
ALTER TABLE "clip_renders" ADD CONSTRAINT "clip_renders_source_video_id_fkey" FOREIGN KEY ("source_video_id") REFERENCES "source_videos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clip_renders" ADD CONSTRAINT "clip_renders_suggested_clip_id_fkey" FOREIGN KEY ("suggested_clip_id") REFERENCES "suggested_clips"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clip_renders" ADD CONSTRAINT "clip_renders_clip_selection_id_fkey" FOREIGN KEY ("clip_selection_id") REFERENCES "clip_selections"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The same clip with the same settings is never rendered twice at once, even if two
-- requests arrive together. A finished or failed render does not block a new one.
CREATE UNIQUE INDEX "clip_renders_one_active" ON "clip_renders"
  ("source_video_id", "start_ms", "end_ms", "resolution", "normalize_audio")
  WHERE "status" IN ('PENDING', 'RUNNING');

ALTER TABLE "clip_renders" ADD CONSTRAINT "clip_renders_range" CHECK ("start_ms" >= 0 AND "end_ms" > "start_ms");
ALTER TABLE "clip_renders" ADD CONSTRAINT "clip_renders_progress_range" CHECK ("progress" BETWEEN 0 AND 100);
