"use client";

import {
  CAPTION_PRESET_IDS,
  CAPTION_PRESET_LABELS,
  EXPORT_ASPECTS,
  EXPORT_FRAMINGS,
  EXPORT_JOB_RESOLUTIONS,
  EXPORT_RESOLUTION_LABELS,
  type ExportSettings,
} from "@clipping/shared";
import { Loader2, Upload } from "lucide-react";
import { useState, useTransition } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { formatTimecode } from "@/lib/format";
import { setExportResolutionAction } from "@/server/projects/actions";
import { useExports } from "./exports-context";

export interface ExportAvailability {
  transcript: boolean;
  retentionDays: number;
  resolutions: Record<
    (typeof EXPORT_JOB_RESOLUTIONS)[number],
    { available: boolean; reason: string | null }
  >;
}

const aspectLabels = {
  "9:16": "9:16 vertical (TikTok, Reels, Shorts)",
  "16:9": "16:9 landscape (YouTube)",
  "1:1": "1:1 square",
  "4:5": "4:5 (Instagram feed)",
} as const;
const framingLabels = {
  clip: "Each clip's own framing",
  smart: "Follow the main person",
  center: "Centre",
  blur: "Whole picture on a blurred background",
} as const;

export function ExportSettingsForm({
  projectId,
  clipCount,
  totalMs,
  availability,
}: {
  projectId: string;
  clipCount: number;
  totalMs: number;
  availability: ExportAvailability;
}) {
  const { settings, setSettings, busy, error, notice, request } = useExports();
  const [, remember] = useTransition();
  const [rememberError, setRememberError] = useState<string>();
  const change = (patch: Partial<ExportSettings>) => setSettings({ ...settings, ...patch });
  const fourK = availability.resolutions["2160p"];
  const separate = settings.mode === "separate";
  const files = separate ? clipCount : 1;

  return (
    <form
      className="space-y-4 p-4"
      onSubmit={(event) => {
        event.preventDefault();
        void request();
      }}
    >
      <fieldset className="space-y-1.5">
        <legend className="mb-1.5 text-sm font-medium">What to make</legend>
        {(
          [
            ["combined", "One combined video", "The clips joined in order."],
            ["separate", "A separate file for each clip", "One video per clip."],
          ] as const
        ).map(([value, label, hint]) => (
          <label key={value} className="flex cursor-pointer items-start gap-2 text-sm">
            <input
              type="radio"
              name="export-mode"
              className="mt-1 accent-primary"
              checked={settings.mode === value}
              onChange={() => change({ mode: value })}
            />
            <span>
              {label}
              <span className="block text-xs text-muted-foreground">{hint}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <div className="space-y-1.5">
        <Label htmlFor="export-aspect">Shape</Label>
        <Select
          id="export-aspect"
          value={settings.aspect}
          onChange={(e) => change({ aspect: e.target.value as ExportSettings["aspect"] })}
        >
          {EXPORT_ASPECTS.map((a) => (
            <option key={a} value={a}>
              {aspectLabels[a]}
            </option>
          ))}
        </Select>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="export-framing">When the picture has to be cropped</Label>
        <Select
          id="export-framing"
          value={settings.framing}
          onChange={(e) => change({ framing: e.target.value as ExportSettings["framing"] })}
        >
          {EXPORT_FRAMINGS.map((f) => (
            <option key={f} value={f}>
              {framingLabels[f]}
            </option>
          ))}
        </Select>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="export-captions">Captions</Label>
        <Select
          id="export-captions"
          value={settings.captions}
          onChange={(e) => change({ captions: e.target.value as ExportSettings["captions"] })}
        >
          <option value="clip">Each clip&apos;s own captions</option>
          <option value="none">No captions</option>
          {CAPTION_PRESET_IDS.map((id) => (
            <option key={id} value={id} disabled={!availability.transcript}>
              {CAPTION_PRESET_LABELS[id]}
            </option>
          ))}
        </Select>
        {!availability.transcript && (
          <p className="text-xs text-muted-foreground">
            Captions need a transcript. This video has none yet, so only &quot;No captions&quot;
            will work.
          </p>
        )}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="export-resolution">Quality</Label>
        <Select
          id="export-resolution"
          value={settings.resolution}
          onChange={(e) => {
            const resolution = e.target.value as ExportSettings["resolution"];
            change({ resolution });
            // The choice is also kept as this project's default quality.
            remember(async () => {
              const result = await setExportResolutionAction(projectId, resolution);
              setRememberError(result.ok ? undefined : result.error);
            });
          }}
        >
          {EXPORT_JOB_RESOLUTIONS.map((r) => (
            <option key={r} value={r} disabled={!availability.resolutions[r].available}>
              {EXPORT_RESOLUTION_LABELS[r]}
              {availability.resolutions[r].available ? "" : " (not available)"}
            </option>
          ))}
        </Select>
        <p className="text-xs text-muted-foreground">
          A ceiling on the short side. A smaller video is never enlarged.
          {!fourK.available && fourK.reason ? ` ${fourK.reason}` : ""}
        </p>
        {rememberError && <p className="text-xs text-destructive">{rememberError}</p>}
      </div>

      <div className="flex items-center justify-between gap-3">
        <Label htmlFor="export-normalize">Even out the volume</Label>
        <Switch
          id="export-normalize"
          checked={settings.normalizeAudio}
          onCheckedChange={(normalizeAudio) => change({ normalizeAudio })}
        />
      </div>

      <p className="flex justify-between text-sm">
        <span className="text-muted-foreground">Format</span>
        <span>MP4 (H.264, AAC)</span>
      </p>

      {error && <Alert variant="destructive">{error}</Alert>}
      {notice && <Alert aria-live="polite">{notice}</Alert>}

      <Button type="submit" className="w-full" disabled={busy || clipCount === 0}>
        {busy ? <Loader2 aria-hidden className="animate-spin" /> : <Upload aria-hidden />}
        {busy
          ? "Starting…"
          : clipCount === 0
            ? "No clips to export"
            : files === 1
              ? `Export ${clipCount === 1 ? "this clip" : `${clipCount} clips`} (${formatTimecode(totalMs)})`
              : `Export ${files} files`}
      </Button>
      <p className="text-xs text-muted-foreground">
        Files are kept for {availability.retentionDays} days. The download link is made fresh each
        time you press Download.
      </p>
    </form>
  );
}
