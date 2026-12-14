import { z } from "zod";
import { storageKeySchema } from "./media";

/** Contracts for AI analysis, mirrored in apps/processor/src/processor/contracts.py. */

export const CLIP_CATEGORIES = [
  "Hook",
  "Surprising",
  "Opinion",
  "Story",
  "Educational",
  "Revelation",
  "Funny",
  "Conclusion",
  "Question",
  "Memorable",
] as const;

export const analysisOptionsSchema = z
  .strictObject({
    minClipSeconds: z.number().min(5).max(600),
    maxClipSeconds: z.number().min(10).max(900),
    maxClips: z.int().min(1).max(30),
  })
  .refine((o) => o.maxClipSeconds >= o.minClipSeconds + 5, {
    message: "The longest clip must be at least 5 seconds longer than the shortest.",
    path: ["maxClipSeconds"],
  });
export type AnalysisOptions = z.infer<typeof analysisOptionsSchema>;

/** What a person may ask for; anything left out takes the server's default. */
export const analysisRequestSchema = z.strictObject({
  minClipSeconds: z.number().optional(),
  maxClipSeconds: z.number().optional(),
  maxClips: z.number().optional(),
  /** Ask the language models again instead of reusing earlier answers. */
  fresh: z.boolean().optional(),
});

export const analyzeJobPayloadSchema = z.strictObject({
  sourceKey: storageKeySchema,
  analysisPrefix: storageKeySchema,
  options: analysisOptionsSchema,
  freshId: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,64}$/)
    .nullable()
    .optional(),
});

const seconds = z.number().nonnegative();

export const transcriptSchema = z.strictObject({
  language: z.string().nullable(),
  duration: seconds,
  sentences: z.array(
    z.strictObject({
      start: seconds,
      end: seconds,
      text: z.string(),
      speaker: z.string().nullable(),
      confidence: z.number().nullable(),
      words: z.array(
        z.strictObject({
          start: seconds,
          end: seconds,
          text: z.string(),
          confidence: z.number().nullable(),
        }),
      ),
    }),
  ),
});

const rating = z.int().min(0).max(10);

export const clipScoresSchema = z.strictObject({
  hook: rating,
  emotion: rating,
  information: rating,
  story: rating,
  standalone: rating,
  retention: rating,
  /** Null when frames were not analyzed. */
  visual: rating.nullable(),
});
export type ClipScores = z.infer<typeof clipScoresSchema>;

export const clipSuggestionSchema = z
  .strictObject({
    rank: z.int().positive(),
    title: z.string().min(1),
    hook: z.string(),
    startTime: seconds,
    endTime: seconds,
    duration: z.number().positive(),
    transcript: z.string(),
    category: z.enum(CLIP_CATEGORIES),
    engagementScore: z.int().min(0).max(100),
    reason: z.string(),
    openingText: z.string(),
    scores: clipScoresSchema,
    contextNote: z.string().nullable(),
    overlapsRank: z.int().positive().nullable(),
  })
  .refine((clip) => clip.startTime < clip.endTime, { message: "A clip must end after it starts." });

export const usageEntrySchema = z.strictObject({
  id: z.string().min(1).max(100),
  operation: z.enum(["transcription", "vision", "moments"]),
  provider: z.string(),
  model: z.string(),
  audioSeconds: z.number().nonnegative().nullable(),
  inputTokens: z.int().nonnegative().nullable(),
  outputTokens: z.int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
});
export type UsageEntry = z.infer<typeof usageEntrySchema>;

export const ANALYSIS_NOTICES = ["no_audio", "no_speech", "no_clips"] as const;
export type AnalysisNotice = (typeof ANALYSIS_NOTICES)[number];

export const analysisResultSchema = z.strictObject({
  notice: z.enum(ANALYSIS_NOTICES).nullable(),
  transcriptKey: storageKeySchema.nullable(),
  language: z.string().nullable(),
  clips: z.array(clipSuggestionSchema).max(30),
  rejected: z.strictObject({
    tooShort: z.int(),
    tooLong: z.int(),
    duplicate: z.int(),
    invalid: z.int(),
  }),
  visual: z.array(
    z.strictObject({
      time: seconds,
      description: z.string(),
      onScreenText: z.string(),
      interest: rating,
      sceneChange: z.boolean(),
      speakerChange: z.boolean(),
    }),
  ),
  visionFailed: z.boolean(),
  models: z.strictObject({
    transcription: z.string().nullable(),
    llm: z.string().nullable(),
    vision: z.string().nullable(),
  }),
  promptVersions: z.record(z.string(), z.string()),
  scoringVersion: z.string(),
  usage: z.array(usageEntrySchema),
});
export type AnalysisResult = z.infer<typeof analysisResultSchema>;

export const ANALYSIS_STAGES = [
  "preparing",
  "transcribing",
  "visual",
  "moments",
  "saving",
] as const;
export type AnalysisStage = (typeof ANALYSIS_STAGES)[number];

export const analysisProgressSchema = z.object({
  stage: z.enum(ANALYSIS_STAGES),
  percent: z.int().min(0).max(100),
  usage: z.array(usageEntrySchema),
});

/** What the processor says it can do. Model names only. */
export const aiCapabilitiesSchema = z.object({
  transcription: z.string().nullable(),
  llm: z.string().nullable(),
  vision: z.string().nullable(),
});
export type AiCapabilities = z.infer<typeof aiCapabilitiesSchema>;

const ANALYSIS_ERROR_CODES = [
  "ai_not_configured",
  "ai_auth_failed",
  "ai_rate_limited",
  "ai_request_rejected",
  "ai_invalid_response",
  "ai_unavailable",
  "invalid_video",
  "analysis_failed",
] as const;
export type AnalysisErrorCode = (typeof ANALYSIS_ERROR_CODES)[number];

export function parseAnalysisFailure(reason: string): {
  code: AnalysisErrorCode;
  message: string;
} {
  const match = /^([a-z_]+): ([\s\S]+)$/.exec(reason);
  const code = ANALYSIS_ERROR_CODES.find((c) => c === match?.[1]);
  const message = match?.[2];
  if (code && message) return { code, message };
  // Anything else is an internal failure; its text is not meant for users.
  return { code: "analysis_failed", message: "The analysis failed. Try again." };
}
