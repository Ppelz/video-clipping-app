import type { Prisma } from "@/generated/prisma/client";

/** A project's first live composition is the one the editor works on. */
const primaryComposition = {
  where: { deletedAt: null },
  orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  take: 1,
} satisfies Prisma.ClipCompositionFindManyArgs;

export const projectInclude = {
  sourceVideo: { include: { metadata: true } },
  compositions: {
    ...primaryComposition,
    include: { selections: { orderBy: { position: "asc" } } },
  },
} satisfies Prisma.ProjectInclude;

export const summaryInclude = {
  sourceVideo: { include: { metadata: true } },
  compositions: { ...primaryComposition, include: { _count: { select: { selections: true } } } },
} satisfies Prisma.ProjectInclude;

type Source = NonNullable<
  Prisma.ProjectGetPayload<{ include: typeof summaryInclude }>["sourceVideo"]
>;

function flatten(project: Prisma.ProjectGetPayload<object> & { sourceVideo: Source | null }) {
  const { sourceVideo: source, ...rest } = project;
  // Both are created with the project, so their absence means the data is damaged.
  if (!source) throw new Error(`Project ${project.id} has no source video`);
  const metadata = source.metadata;
  return {
    ...rest,
    sourceVideoId: source.id,
    origin: source.origin,
    sourceUrl: source.sourceUrl,
    provider: source.provider,
    fileName: source.fileName,
    sizeBytes: source.sizeBytes,
    storageKey: source.storageKey,
    uploadId: source.uploadId,
    /** The stored video, only once it has been verified. */
    sourcePath: source.verifiedAt ? source.storageKey : null,
    thumbnailPath: source.thumbnailKey,
    previewKeys: source.previewKeys,
    durationMs: metadata?.durationMs ?? null,
    width: metadata?.width ?? null,
    height: metadata?.height ?? null,
    frameRate: metadata?.frameRate ?? null,
    videoCodec: metadata?.videoCodec ?? null,
    audioCodec: metadata?.audioCodec ?? null,
    container: metadata?.container ?? null,
    bitRate: metadata?.bitRate ?? null,
    aspectRatio: metadata?.aspectRatio ?? null,
    audioSampleRate: metadata?.audioSampleRate ?? null,
    audioChannels: metadata?.audioChannels ?? null,
    audioBitRate: metadata?.audioBitRate ?? null,
    audioStreamCount: metadata?.audioStreamCount ?? null,
  };
}

export function toProjectView(
  project: Prisma.ProjectGetPayload<{ include: typeof projectInclude }>,
) {
  const { compositions, ...rest } = project;
  const composition = compositions[0];
  if (!composition) throw new Error(`Project ${project.id} has no composition`);
  return {
    ...flatten(rest),
    compositionId: composition.id,
    clipsVersion: composition.version,
    exportResolution: composition.exportResolution,
    clips: composition.selections,
  };
}

export function toProjectSummary(
  project: Prisma.ProjectGetPayload<{ include: typeof summaryInclude }>,
) {
  const { compositions, ...rest } = project;
  return { ...flatten(rest), clipCount: compositions[0]?._count.selections ?? 0 };
}

export type ProjectView = ReturnType<typeof toProjectView>;
export type ProjectSummary = ReturnType<typeof toProjectSummary>;
