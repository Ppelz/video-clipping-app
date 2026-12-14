-- CreateEnum
CREATE TYPE "project_status" AS ENUM ('UPLOADING', 'PROCESSING', 'READY', 'FAILED');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "default_aspect_ratio" TEXT NOT NULL DEFAULT '9:16',
ADD COLUMN     "default_captions" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "display_name" TEXT;

-- CreateTable
CREATE TABLE "projects" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "status" "project_status" NOT NULL DEFAULT 'UPLOADING',
    "file_name" TEXT NOT NULL,
    "size_bytes" BIGINT NOT NULL,
    "source_path" TEXT,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "duration_ms" INTEGER,
    "width" INTEGER,
    "height" INTEGER,
    "frame_rate" DOUBLE PRECISION,
    "video_codec" TEXT,
    "audio_codec" TEXT,
    "thumbnail_path" TEXT,
    "error_message" TEXT,
    "clips_version" INTEGER NOT NULL DEFAULT 0,
    "export_resolution" TEXT NOT NULL DEFAULT '1080p',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "clips" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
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
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "clips_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "projects_user_id_created_at_idx" ON "projects"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "clips_project_id_position_idx" ON "clips"("project_id", "position");

-- AddForeignKey
ALTER TABLE "projects" ADD CONSTRAINT "projects_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clips" ADD CONSTRAINT "clips_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
