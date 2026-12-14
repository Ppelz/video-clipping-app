-- Captions and social formats.
--
-- A saved clip keeps its caption look and framing. `caption_style` now holds a caption preset id
-- (the old values map onto the nearest preset); `caption_settings` holds the full customised
-- settings and `framing` how the picture is fitted to the aspect ratio. Both are optional: without
-- them the preset and smart reframing apply.
ALTER TABLE "clip_selections" ADD COLUMN "caption_settings" JSONB;
ALTER TABLE "clip_selections" ADD COLUMN "framing" JSONB;

UPDATE "clip_selections" SET "caption_style" = CASE "caption_style"
  WHEN 'clean' THEN 'minimal'
  WHEN 'boxed' THEN 'podcast'
  WHEN 'bold' THEN 'bold-creator'
  ELSE "caption_style"
END;

-- A rendered clip records the format it was made with. `format_hash` is 'plain' for the original
-- shape with no captions (how every clip was rendered before), otherwise a digest of the settings.
-- `preview` marks the short samples made in the editor; they are cleaned up automatically.
ALTER TABLE "clip_renders" ADD COLUMN "format" JSONB;
ALTER TABLE "clip_renders" ADD COLUMN "format_hash" TEXT NOT NULL DEFAULT 'plain';
ALTER TABLE "clip_renders" ADD COLUMN "preview" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "clip_renders" ADD COLUMN "caption_cues" INTEGER;
ALTER TABLE "clip_renders" ADD COLUMN "framing_used" TEXT;

-- The same clip with the same settings is still never rendered twice at once; a different aspect
-- ratio or caption look is a different render.
DROP INDEX "clip_renders_one_active";
CREATE UNIQUE INDEX "clip_renders_one_active" ON "clip_renders"
  ("source_video_id", "start_ms", "end_ms", "resolution", "normalize_audio", "format_hash", "preview")
  WHERE "status" IN ('PENDING', 'RUNNING');

CREATE INDEX "clip_renders_preview_created_at_idx" ON "clip_renders"("preview", "created_at");
