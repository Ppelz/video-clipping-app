"use client";

import {
  ASPECT_VALUES,
  CAPTION_FONTS,
  CAPTION_MODES,
  CAPTION_POSITIONS,
  CAPTION_PRESET_IDS,
  CAPTION_PRESET_LABELS,
  REFRAME_MODES,
  type CaptionSettings,
  type Framing,
} from "@clipping/shared";
import { useState, type ReactNode } from "react";
import { Input, Select } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  changeCaptions,
  changeFraming,
  effectiveCaptions,
  effectiveFraming,
  parseKeywords,
  presetPatch,
} from "@/lib/clip-format";
import { cn } from "@/lib/utils";
import type { EditorClip } from "./clip-editor";

type Aspect = keyof typeof ASPECT_VALUES;
type Patch = (values: Partial<EditorClip>) => void;

const modeLabels: Record<CaptionSettings["mode"], string> = {
  words: "A few words at a time",
  sentence: "Whole sentences",
  highlight: "Sentences, spoken word coloured",
  karaoke: "Karaoke fill",
};
const reframeLabels: Record<Framing["reframe"], string> = {
  smart: "Follow the main person",
  center: "Centre",
  manual: "Choose the position",
  blur: "Whole picture on a blurred background",
};
const positionLabels = { top: "Top", middle: "Middle", bottom: "Bottom" } as const;
const singleWeight = new Set(["Anton", "Archivo Black"]);

function Range({
  id,
  label,
  value,
  min,
  max,
  step,
  unit,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  onChange: (value: number) => void;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between">
        <Label htmlFor={id}>{label}</Label>
        <span className="text-xs text-muted-foreground tabular-nums">
          {Number.isInteger(step) ? value : value.toFixed(1)}
          {unit}
        </span>
      </div>
      <input
        id={id}
        type="range"
        className="w-full accent-primary"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </div>
  );
}

function Colour({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <input
        id={id}
        type="color"
        value={value}
        onChange={(e) => onChange(e.target.value.toUpperCase())}
        className="h-9 w-full cursor-pointer rounded-md border border-input bg-background p-1"
      />
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-3 border-t pt-4">
      <h3 className="text-sm font-medium">{title}</h3>
      {children}
    </div>
  );
}

export function FormatPanel({
  clip,
  patch,
  hasSource,
}: {
  clip: EditorClip;
  patch: Patch;
  /** Whether the video's size is known, which the manual position needs. */
  hasSource: boolean;
}) {
  const framing = effectiveFraming(clip);
  const captions = effectiveCaptions(clip);
  const portraitFrame = clip.aspectRatio !== "16:9";
  const off = !clip.captionsEnabled;
  const setCaptions = (change: Partial<CaptionSettings>) => patch(changeCaptions(clip, change));
  const [keywordText, setKeywordText] = useState<{ key: string; text: string }>();
  const keywordValue =
    keywordText?.key === clip.key ? keywordText.text : captions.keywords.join(", ");
  const commitKeywords = () => {
    if (keywordText?.key === clip.key) setCaptions({ keywords: parseKeywords(keywordText.text) });
    setKeywordText(undefined);
  };

  return (
    <>
      <fieldset className="space-y-1.5">
        <legend className="mb-1.5 text-sm font-medium">Aspect ratio</legend>
        <div className="grid grid-cols-4 gap-1">
          {(Object.keys(ASPECT_VALUES) as Aspect[]).map((value) => (
            <label
              key={value}
              className={cn(
                "cursor-pointer rounded-md border py-1.5 text-center text-xs tabular-nums has-focus-visible:outline-2 has-focus-visible:outline-playhead",
                clip.aspectRatio === value && "border-primary bg-primary/10 text-primary",
              )}
            >
              <input
                type="radio"
                name="ratio"
                className="sr-only"
                checked={clip.aspectRatio === value}
                onChange={() => patch({ aspectRatio: value })}
              />
              {value}
            </label>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          9:16 for TikTok, Reels and Shorts. 16:9 for YouTube. 1:1 for square posts. 4:5 for the
          Instagram feed.
        </p>
      </fieldset>

      <Section title="Framing">
        <div className="space-y-1.5">
          <Label htmlFor="reframe">When the video has to be cropped</Label>
          <Select
            id="reframe"
            value={framing.reframe}
            onChange={(e) =>
              patch(changeFraming(clip, { reframe: e.target.value as Framing["reframe"] }))
            }
          >
            {REFRAME_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {reframeLabels[mode]}
              </option>
            ))}
          </Select>
          <p className="text-xs text-muted-foreground">
            {framing.reframe === "smart" &&
              "Follows the most prominent face when exporting. Without a face it stays centred. The preview here shows a centred crop; use Preview export to see the real result."}
            {framing.reframe === "center" && "Keeps the middle of the picture."}
            {framing.reframe === "manual" && "Drag the picture, or use the sliders."}
            {framing.reframe === "blur" &&
              "Nothing is cropped. The picture sits on a blurred copy of itself; drag it up or down."}
          </p>
        </div>
        {(framing.reframe === "manual" || framing.reframe === "blur") && (
          <div className="grid gap-3">
            {framing.reframe === "manual" && (
              <Range
                id="focus-x"
                label="Left to right"
                value={Math.round(framing.focusX * 100)}
                min={0}
                max={100}
                step={1}
                unit="%"
                disabled={!hasSource}
                onChange={(v) => patch(changeFraming(clip, { focusX: v / 100 }))}
              />
            )}
            <Range
              id="focus-y"
              label="Top to bottom"
              value={Math.round(framing.focusY * 100)}
              min={0}
              max={100}
              step={1}
              unit="%"
              disabled={!hasSource}
              onChange={(v) => patch(changeFraming(clip, { focusY: v / 100 }))}
            />
          </div>
        )}
        {!portraitFrame && framing.reframe !== "center" && (
          <p className="text-xs text-muted-foreground">
            A 16:9 video is not cropped at all. This applies to portrait sources and other shapes.
          </p>
        )}
      </Section>

      <Section title="Captions">
        <div className="flex items-center justify-between">
          <Label htmlFor="captions">Burn captions into the video</Label>
          <Switch
            id="captions"
            checked={clip.captionsEnabled}
            onCheckedChange={(captionsEnabled) => patch({ captionsEnabled })}
          />
        </div>
        <fieldset disabled={off} className="space-y-4 disabled:opacity-50">
          <legend className="sr-only">Caption style</legend>
          <div className="grid grid-cols-2 gap-1" role="radiogroup" aria-label="Caption preset">
            {CAPTION_PRESET_IDS.map((id) => (
              <label
                key={id}
                className={cn(
                  "cursor-pointer rounded-md border px-2 py-1.5 text-center text-xs has-focus-visible:outline-2 has-focus-visible:outline-playhead",
                  captions.preset === id && "border-primary bg-primary/10 text-primary",
                )}
              >
                <input
                  type="radio"
                  name="caption-preset"
                  className="sr-only"
                  checked={captions.preset === id}
                  onChange={() => patch(presetPatch(id))}
                />
                {CAPTION_PRESET_LABELS[id]}
              </label>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            A preset sets everything below. Change any of it to make the style your own.
          </p>

          <div className="space-y-1.5">
            <Label htmlFor="caption-mode">Show</Label>
            <Select
              id="caption-mode"
              value={captions.mode}
              onChange={(e) => setCaptions({ mode: e.target.value as CaptionSettings["mode"] })}
            >
              {CAPTION_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {modeLabels[mode]}
                </option>
              ))}
            </Select>
          </div>
          {captions.mode === "sentence" ? (
            <Range
              id="caption-chars"
              label="Characters per line"
              value={captions.maxCharsPerLine}
              min={10}
              max={48}
              step={1}
              unit=""
              onChange={(v) => setCaptions({ maxCharsPerLine: v })}
            />
          ) : (
            <Range
              id="caption-words"
              label="Words at a time"
              value={captions.wordsPerCaption}
              min={1}
              max={8}
              step={1}
              unit=""
              onChange={(v) => setCaptions({ wordsPerCaption: v })}
            />
          )}

          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1.5">
              <Label htmlFor="caption-font">Font</Label>
              <Select
                id="caption-font"
                value={captions.font}
                onChange={(e) => setCaptions({ font: e.target.value as CaptionSettings["font"] })}
              >
                {CAPTION_FONTS.map((font) => (
                  <option key={font}>{font}</option>
                ))}
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="caption-position">Position</Label>
              <Select
                id="caption-position"
                value={captions.position}
                onChange={(e) =>
                  setCaptions({
                    position: e.target.value as CaptionSettings["position"],
                    offsetPct: 0,
                  })
                }
              >
                {CAPTION_POSITIONS.map((p) => (
                  <option key={p} value={p}>
                    {positionLabels[p]}
                  </option>
                ))}
              </Select>
            </div>
          </div>
          <Range
            id="caption-offset"
            label="Move up or down"
            value={captions.offsetPct}
            min={-30}
            max={30}
            step={1}
            unit="%"
            onChange={(v) => setCaptions({ offsetPct: v })}
          />
          <p className="-mt-2 text-xs text-muted-foreground">
            Captions keep clear of the buttons and text the social apps draw over the bottom and top
            of tall videos.
          </p>
          <Range
            id="caption-size"
            label="Font size"
            value={captions.sizePct}
            min={2}
            max={10}
            step={0.1}
            unit="% of height"
            onChange={(v) => setCaptions({ sizePct: v })}
          />
          <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                className="size-4 accent-primary"
                checked={captions.bold && !singleWeight.has(captions.font)}
                disabled={singleWeight.has(captions.font)}
                onChange={(e) => setCaptions({ bold: e.target.checked })}
              />
              Bold
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                className="size-4 accent-primary"
                checked={captions.uppercase}
                onChange={(e) => setCaptions({ uppercase: e.target.checked })}
              />
              Capitals
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <Colour
              id="caption-color"
              label="Text colour"
              value={captions.color}
              onChange={(color) => setCaptions({ color })}
            />
            <Colour
              id="caption-highlight"
              label="Highlight colour"
              value={captions.highlightColor}
              onChange={(highlightColor) => setCaptions({ highlightColor })}
            />
          </div>

          <div className="space-y-2 rounded-md border p-3">
            <Colour
              id="caption-bg"
              label="Background"
              value={captions.backgroundColor}
              onChange={(backgroundColor) => setCaptions({ backgroundColor })}
            />
            <Range
              id="caption-bg-opacity"
              label="Background strength"
              value={Math.round(captions.backgroundOpacity * 100)}
              min={0}
              max={100}
              step={5}
              unit="%"
              onChange={(v) => setCaptions({ backgroundOpacity: v / 100 })}
            />
            {captions.backgroundOpacity > 0 && (
              <p className="text-xs text-muted-foreground">
                With a background, the outline is replaced by the box.
              </p>
            )}
          </div>
          <div className="space-y-2 rounded-md border p-3">
            <Colour
              id="caption-outline-colour"
              label="Outline colour"
              value={captions.outlineColor}
              onChange={(outlineColor) => setCaptions({ outlineColor })}
            />
            <Range
              id="caption-outline"
              label="Outline width"
              value={captions.outlineWidth}
              min={0}
              max={20}
              step={1}
              unit="%"
              disabled={captions.backgroundOpacity > 0}
              onChange={(v) => setCaptions({ outlineWidth: v })}
            />
            <Range
              id="caption-shadow"
              label="Shadow"
              value={captions.shadowDepth}
              min={0}
              max={20}
              step={1}
              unit="%"
              onChange={(v) => setCaptions({ shadowDepth: v })}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="caption-keywords">Words to highlight</Label>
            <Input
              id="caption-keywords"
              placeholder="growth, big idea"
              value={keywordValue}
              onChange={(e) => setKeywordText({ key: clip.key, text: e.target.value })}
              onBlur={commitKeywords}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitKeywords();
              }}
            />
            {captions.mode === "karaoke" && (
              <p className="text-xs text-muted-foreground">
                Karaoke uses the highlight colour for the fill, so these words are not coloured
                separately.
              </p>
            )}
          </div>
          <div className="space-y-1.5 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                className="size-4 accent-primary"
                checked={captions.autoKeywords}
                onChange={(e) => setCaptions({ autoKeywords: e.target.checked })}
              />
              Also highlight numbers and standout words
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                className="size-4 accent-primary"
                checked={captions.punctuation}
                onChange={(e) => setCaptions({ punctuation: e.target.checked })}
              />
              Add capitals and punctuation
            </label>
          </div>
          <Range
            id="caption-timing"
            label="Timing"
            value={captions.timingOffsetMs}
            min={-2000}
            max={2000}
            step={50}
            unit=" ms"
            onChange={(v) => setCaptions({ timingOffsetMs: v })}
          />
          <p className="-mt-2 text-xs text-muted-foreground">
            Positive shows captions later, negative earlier. Use it if they feel out of step.
          </p>
        </fieldset>
        <p className="text-xs text-muted-foreground">
          Captions come from the video&apos;s transcript, so the video needs to have been analysed.
          The preview here is an approximation; Preview export renders it for real.
        </p>
      </Section>
    </>
  );
}
