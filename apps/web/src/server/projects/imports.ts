import "server-only";
import { assertCanStartUpload } from "../billing/entitlements";
import { withUserLock } from "../billing/lock";
import { classifyVideoUrl, importRequestSchema } from "@clipping/shared";
import { getDb } from "../db";
import { AppError } from "../errors";
import { getProject, trySync, UNTITLED_IMPORT } from "./service";

/** Links fetched at once per user, so one account cannot take all the download capacity. */
const MAX_ACTIVE_IMPORTS = 3;

export async function importFromUrl(userId: string, input: unknown) {
  const parsed = importRequestSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError("invalid_request", parsed.error.issues[0]?.message ?? "Invalid input.", 400);
  }
  const link = classifyVideoUrl(parsed.data.url);
  if (!link.ok) throw new AppError(link.code, link.message, 400);

  return withUserLock(userId, async () => {
    await assertCanStartUpload(userId, null);
    const active = await getDb().project.count({
      where: { userId, status: "IMPORTING", deletedAt: null },
    });
    if (active >= MAX_ACTIVE_IMPORTS) {
      throw new AppError(
        "conflict",
        `Wait for one of your ${MAX_ACTIVE_IMPORTS} running imports to finish.`,
        409,
      );
    }

    const host = new URL(link.url).hostname;
    const { id } = await getDb().project.create({
      data: {
        userId,
        title: parsed.data.title || UNTITLED_IMPORT,
        status: "IMPORTING",
        sourceVideo: {
          // The real file name and size are known once it has been fetched.
          create: { origin: "URL", fileName: host, sourceUrl: link.url, provider: link.provider },
        },
        compositions: { create: { title: "Main" } },
      },
      select: { id: true },
    });
    await trySync(await getProject(userId, id));
    return { id };
  });
}
