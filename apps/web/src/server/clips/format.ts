/**
 * What the renderer is told about framing and captions: a stable digest of the settings (so
 * identical requests are reused and different ones are not) and the transcript words for a clip.
 */
import "server-only";
import { createHash } from "node:crypto";
import {
  canonicalJson,
  isPlainFormat,
  transcriptSentenceSchema,
  type RenderFormat,
  type TranscriptSentence,
} from "@clipping/shared";
import { z } from "zod";
import { getDb } from "../db";

/** "plain" is the original shape without captions: how clips were rendered before formats. */
export function formatHash(format: RenderFormat): string {
  if (isPlainFormat(format)) return "plain";
  return createHash("sha256").update(canonicalJson(format)).digest("hex").slice(0, 24);
}

/** Providers add fields (confidence, speaker); only what captions need is kept. */
const storedWord = z.looseObject({
  startMs: z.number(),
  endMs: z.number(),
  text: z.string(),
});

export async function hasTranscript(sourceVideoId: string): Promise<boolean> {
  const found = await getDb().transcription.findFirst({
    where: { sourceVideoId, status: "SUCCEEDED" },
    select: { id: true },
  });
  return found !== null;
}

/** The sentences, with word times, that overlap the range. Empty without a transcript. */
export async function transcriptForRange(
  sourceVideoId: string,
  startMs: number,
  endMs: number,
): Promise<TranscriptSentence[]> {
  const transcription = await getDb().transcription.findFirst({
    where: { sourceVideoId, status: "SUCCEEDED" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true },
  });
  if (!transcription) return [];
  const segments = await getDb().transcriptSegment.findMany({
    where: {
      transcriptionId: transcription.id,
      endMs: { gt: startMs },
      startMs: { lt: endMs },
    },
    orderBy: { position: "asc" },
    take: 3000,
  });
  return segments.flatMap((segment) => {
    const words = z.array(storedWord).safeParse(segment.words);
    const kept = (words.success ? words.data : []).flatMap((word) => {
      const text = word.text.trim().slice(0, 80);
      const start = Math.round(word.startMs);
      const end = Math.round(word.endMs);
      return text && start >= 0 && end >= 0 ? [{ startMs: start, endMs: end, text }] : [];
    });
    const parsed = transcriptSentenceSchema.safeParse({
      startMs: segment.startMs,
      endMs: segment.endMs,
      text: segment.text.slice(0, 4000),
      words: kept.slice(0, 1000),
    });
    return parsed.success ? [parsed.data] : [];
  });
}
