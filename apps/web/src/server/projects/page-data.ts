import "server-only";
import { notFound } from "next/navigation";
import { requireUser } from "../auth/session";
import { AppError } from "../errors";
import { getProject, trySync } from "./service";

/** For project pages: authenticate, sync job status and turn "not yours" into a 404. */
export async function loadProject(id: string) {
  const user = await requireUser();
  const load = async () => {
    try {
      return await getProject(user.id, id);
    } catch (error) {
      if (error instanceof AppError && error.status === 404) notFound();
      throw error;
    }
  };
  const phase = await trySync(await load());
  const project = await load();
  return { user, project, phase };
}
