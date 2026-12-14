"use client";

import { Clapperboard, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useRenders } from "./renders-context";

/** Queues one suggested clip using the size, length and volume chosen in the rendered clips panel. */
export function RenderSuggestionButton({
  suggestionId,
  title,
}: {
  suggestionId: string;
  title: string;
}) {
  const { busy, request } = useRenders();
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={busy}
      aria-label={`Render ${title}`}
      onClick={() => void request({ suggestionIds: [suggestionId] })}
    >
      {busy ? <Loader2 aria-hidden className="animate-spin" /> : <Clapperboard aria-hidden />}
      Render clip
    </Button>
  );
}
