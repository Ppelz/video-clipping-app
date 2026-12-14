-- AlterEnum
ALTER TYPE "job_type" ADD VALUE 'EXPORT';

-- AlterTable
ALTER TABLE "exports" ADD COLUMN     "attempt" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "audio_codec" TEXT,
ADD COLUMN     "audio_normalized" BOOLEAN,
ADD COLUMN     "batch_id" UUID,
ADD COLUMN     "clips" JSONB,
ADD COLUMN     "download_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "error_code" TEXT,
ADD COLUMN     "expires_at" TIMESTAMPTZ(3),
ADD COLUMN     "files_removed_at" TIMESTAMPTZ(3),
ADD COLUMN     "height" INTEGER,
ADD COLUMN     "last_downloaded_at" TIMESTAMPTZ(3),
ADD COLUMN     "log" JSONB,
ADD COLUMN     "mode" TEXT NOT NULL DEFAULT 'combined',
ADD COLUMN     "progress" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "request_hash" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "result" JSONB,
ADD COLUMN     "segment" INTEGER,
ADD COLUMN     "segments" INTEGER,
ADD COLUMN     "settings" JSONB,
ADD COLUMN     "stage" TEXT,
ADD COLUMN     "started_at" TIMESTAMPTZ(3),
ADD COLUMN     "thumbnail_key" TEXT,
ADD COLUMN     "title" TEXT NOT NULL DEFAULT 'Export',
ADD COLUMN     "video_codec" TEXT,
ADD COLUMN     "width" INTEGER;

-- CreateIndex
CREATE INDEX "exports_status_updated_at_idx" ON "exports"("status", "updated_at");

-- CreateIndex
CREATE INDEX "exports_status_expires_at_idx" ON "exports"("status", "expires_at");


-- CreateIndex
CREATE INDEX "exports_batch_id_idx" ON "exports"("batch_id");

-- One unfinished export per composition and request: asking twice shares the first.
CREATE UNIQUE INDEX "exports_one_active" ON "exports"("composition_id", "request_hash")
  WHERE "status" IN ('PENDING', 'RUNNING');
