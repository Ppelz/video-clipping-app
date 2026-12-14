import { z } from "zod";

/** A storage object key. Relative, without traversal. */
export const storageKeySchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => !value.startsWith("/") && !value.includes("\\") && !value.includes("\0"), {
    message: "Must be a relative POSIX path",
  })
  .refine((value) => !value.split("/").includes(".."), { message: "Must not contain '..'" });

export const IMPORT_PROVIDERS = ["direct", "dropbox", "google-drive"] as const;
export type ImportProvider = (typeof IMPORT_PROVIDERS)[number];

/** Fetch a video from a link into storage. */
export const importJobPayloadSchema = z.strictObject({
  provider: z.enum(IMPORT_PROVIDERS),
  url: z.url({ protocol: /^https$/ }).max(2048),
  /** The object is written as `<keyPrefix>/<random>.<ext>`. */
  keyPrefix: storageKeySchema,
  maxBytes: z.int().positive(),
});

export const importResultSchema = z.strictObject({
  key: storageKeySchema,
  fileName: z.string().min(1).max(255),
  sizeBytes: z.int().positive(),
  contentType: z.string(),
});

/** Verify a stored video, read its metadata and make preview images. */
export const processJobPayloadSchema = z.strictObject({
  sourceKey: storageKeySchema,
  derivedPrefix: storageKeySchema,
});

export const videoStreamSchema = z.strictObject({
  codec: z.string(),
  width: z.int().positive(),
  height: z.int().positive(),
  frameRate: z.number().positive().nullable(),
  rotation: z.int(),
});

export const audioStreamSchema = z.strictObject({
  codec: z.string(),
  sampleRate: z.int().positive().nullable(),
  channels: z.int().positive().nullable(),
  bitRate: z.int().nonnegative().nullable(),
});

export const videoMetadataSchema = z.strictObject({
  container: z.string(),
  durationSeconds: z.number().nonnegative(),
  sizeBytes: z.int().nonnegative(),
  bitRate: z.int().nonnegative().nullable(),
  /** As displayed, after rotation, reduced ("16:9"). */
  aspectRatio: z.string(),
  video: videoStreamSchema,
  /** The first audio stream, which is the one used. */
  audio: audioStreamSchema.nullable(),
  audioStreamCount: z.int().nonnegative(),
});

export const processResultSchema = z.strictObject({
  metadata: videoMetadataSchema,
  thumbnailKey: storageKeySchema,
  previewKeys: z.array(storageKeySchema).max(12),
});

export type ImportJobPayload = z.infer<typeof importJobPayloadSchema>;
export type ImportResult = z.infer<typeof importResultSchema>;
export type ProcessJobPayload = z.infer<typeof processJobPayloadSchema>;
export type VideoMetadata = z.infer<typeof videoMetadataSchema>;
export type ProcessResult = z.infer<typeof processResultSchema>;
