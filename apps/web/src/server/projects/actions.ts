"use server";

import { EXPORT_RESOLUTIONS, type SaveClipsInput } from "@clipping/shared";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireUser } from "../auth/session";
import { AppError } from "../errors";
import * as clips from "./clips";
import * as projects from "./service";

export type ActionResult = { ok: true } | { ok: false; error: string };

/** Server actions are public endpoints: each one authenticates and validates. */
async function run(work: (userId: string) => Promise<void>): Promise<ActionResult> {
  const user = await requireUser();
  try {
    await work(user.id);
    revalidatePath("/dashboard", "layout");
    return { ok: true };
  } catch (error) {
    if (error instanceof AppError) return { ok: false, error: error.message };
    console.error("[projects action]", error);
    return { ok: false, error: "Something went wrong. Try again." };
  }
}

export async function deleteProjectAction(id: string): Promise<ActionResult> {
  const result = await run((userId) => projects.deleteProject(userId, z.uuid().parse(id)));
  if (result.ok) redirect("/dashboard/projects");
  return result;
}

export async function restoreProjectAction(id: string) {
  return run((userId) => projects.restoreProject(userId, z.uuid().parse(id)));
}

export async function purgeProjectAction(id: string) {
  return run((userId) => projects.purgeProject(userId, z.uuid().parse(id)));
}

export async function retryProjectAction(id: string) {
  return run((userId) => projects.retryProcessing(userId, z.uuid().parse(id)));
}

export async function setClipSelectedAction(clipId: string, selected: boolean) {
  return run((userId) =>
    clips.setClipSelected(userId, z.uuid().parse(clipId), z.boolean().parse(selected)),
  );
}

export async function setExportResolutionAction(id: string, resolution: string) {
  return run((userId) =>
    projects.setExportResolution(
      userId,
      z.uuid().parse(id),
      z.enum(EXPORT_RESOLUTIONS).parse(resolution),
    ),
  );
}

export async function saveClipsAction(input: SaveClipsInput) {
  let saved: Awaited<ReturnType<typeof clips.saveClips>> | undefined;
  const result = await run(async (userId) => {
    saved = await clips.saveClips(userId, input);
  });
  return result.ok && saved ? { ...result, ...saved } : (result as { ok: false; error: string });
}
