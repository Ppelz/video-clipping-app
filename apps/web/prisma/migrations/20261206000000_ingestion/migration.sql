-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "job_type" ADD VALUE 'IMPORT';
ALTER TYPE "job_type" ADD VALUE 'PROCESS';

-- AlterEnum
ALTER TYPE "project_status" ADD VALUE 'IMPORTING';

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "error_code" TEXT;

-- AlterTable
ALTER TABLE "source_videos" ADD COLUMN     "content_type" TEXT,
ADD COLUMN     "preview_keys" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "provider" TEXT,
ADD COLUMN     "upload_id" TEXT,
ADD COLUMN     "verified_at" TIMESTAMPTZ(3),
ALTER COLUMN "size_bytes" DROP NOT NULL;

-- AlterTable
ALTER TABLE "video_metadata" ADD COLUMN     "aspect_ratio" TEXT,
ADD COLUMN     "audio_bit_rate" INTEGER,
ADD COLUMN     "audio_channels" INTEGER,
ADD COLUMN     "audio_sample_rate" INTEGER,
ADD COLUMN     "audio_stream_count" INTEGER,
ADD COLUMN     "bit_rate" INTEGER,
ADD COLUMN     "container" TEXT;


-- Videos that already have metadata, or are queued, were received in full.
UPDATE "source_videos" s SET "verified_at" = s."updated_at"
FROM "projects" p
WHERE p."id" = s."project_id" AND p."status" <> 'UPLOADING' AND s."storage_key" IS NOT NULL;
