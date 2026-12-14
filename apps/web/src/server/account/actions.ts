"use server";

import { preferencesSchema } from "@clipping/shared";
import { revalidatePath } from "next/cache";
import { requireUser } from "../auth/session";
import { getDb } from "../db";
import { ensureUserProfile } from "../users";

export interface PreferencesState {
  error?: string;
  saved?: boolean;
}

export async function updatePreferences(
  _previous: PreferencesState,
  formData: FormData,
): Promise<PreferencesState> {
  const user = await requireUser();
  const parsed = preferencesSchema.safeParse({
    displayName: formData.get("displayName") ?? "",
    defaultAspectRatio: formData.get("defaultAspectRatio"),
    defaultCaptions: formData.get("defaultCaptions") === "on",
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input." };

  try {
    await ensureUserProfile(user);
    await getDb().profile.update({
      where: { userId: user.id },
      data: { ...parsed.data, displayName: parsed.data.displayName || null },
    });
  } catch (error) {
    console.error("[account]", error);
    return { error: "Your changes could not be saved. Try again." };
  }
  revalidatePath("/dashboard", "layout");
  return { saved: true };
}
