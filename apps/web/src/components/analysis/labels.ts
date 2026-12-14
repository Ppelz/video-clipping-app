import type { AnalysisNotice } from "@clipping/shared";

export const stageLabels: Record<string, string> = {
  preparing: "Extracting audio",
  transcribing: "Transcribing speech",
  visual: "Looking at video frames",
  moments: "Finding the best moments",
  saving: "Saving results",
  retrying: "A step failed. Trying again shortly",
};

export const noticeText: Record<AnalysisNotice, string> = {
  no_audio: "This video has no audio track, so there was nothing to transcribe or suggest.",
  no_speech:
    "No speech was found in this video. Moments are picked from what people say, so there are no suggestions.",
  no_clips:
    "No moment met the quality and length requirements. Try a wider length range, or run the analysis again.",
};

export const criteria = [
  ["hook", "Opening hook"],
  ["retention", "Retention"],
  ["story", "Story"],
  ["standalone", "Standalone"],
  ["information", "Information"],
  ["emotion", "Emotion"],
  ["visual", "Visuals"],
] as const;
