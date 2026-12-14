import { addSuggestionToClips } from "@/server/analysis/service";
import { withUser } from "@/server/api";

/** Adds a suggested clip to the project's clips. Repeating it changes nothing. */
export function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; suggestionId: string }> },
) {
  return withUser(request, async (user) => {
    const { id, suggestionId } = await params;
    await addSuggestionToClips(user.id, id, suggestionId);
    return new Response(null, { status: 204 });
  });
}
