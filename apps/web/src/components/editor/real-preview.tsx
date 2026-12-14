"use client";

import { Clapperboard, Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/feedback";
import { apiFetch } from "@/lib/api-client";
import type { RenderView } from "@/server/clips/service";

const POLL_MS = 1500;

/**
 * Renders a few seconds of the saved clip through the real export pipeline, so the person sees
 * the actual captions, crop and framing instead of an approximation.
 */
export function RealPreview({
  projectId,
  clipId,
  fromMs,
  disabledReason,
}: {
  projectId: string;
  /** Saved clips only: the export uses what is saved. */
  clipId: string | undefined;
  fromMs: number;
  disabledReason: string | null;
}) {
  const [render, setRender] = useState<RenderView>();
  const [error, setError] = useState<string>();
  const [starting, setStarting] = useState(false);
  const watching = useRef(0);

  const follow = useCallback(
    async (id: string, token: number) => {
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        if (watching.current !== token) return;
        try {
          const next = await apiFetch<RenderView>(`/api/projects/${projectId}/renders/${id}`);
          if (watching.current !== token) return;
          setRender(next);
          if (next.status === "SUCCEEDED" || next.status === "FAILED") return;
        } catch (e) {
          if (watching.current === token) {
            setError(e instanceof Error ? e.message : "The preview could not be checked.");
          }
          return;
        }
      }
    },
    [projectId],
  );

  // A different clip means a different preview; stop following the old one.
  useEffect(() => {
    watching.current += 1;
    // Resetting when the clip changes is the point of this effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRender(undefined);
    setError(undefined);
    const token = watching.current;
    return () => {
      if (watching.current === token) watching.current += 1;
    };
  }, [clipId]);

  async function start() {
    if (!clipId) return;
    setStarting(true);
    setError(undefined);
    setRender(undefined);
    const token = ++watching.current;
    try {
      const queued = await apiFetch<{ renders: { id: string }[] }>(
        `/api/projects/${projectId}/renders`,
        {
          method: "POST",
          body: { selectionIds: [clipId], preview: true, previewFromMs: Math.round(fromMs) },
        },
      );
      const id = queued.renders[0]?.id;
      if (!id) throw new Error("The preview could not be queued.");
      setRender(await apiFetch<RenderView>(`/api/projects/${projectId}/renders/${id}`));
      void follow(id, token);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The preview could not be queued.");
    } finally {
      setStarting(false);
    }
  }

  const working = render?.status === "PENDING" || render?.status === "RUNNING";
  return (
    <div className="space-y-2 border-t pt-4" data-testid="real-preview">
      <h3 className="text-sm font-medium">Preview export</h3>
      <p className="text-xs text-muted-foreground">
        Renders about six seconds from the playhead with the saved settings, exactly as the export
        will look. It is small and removed automatically.
      </p>
      <Button
        size="sm"
        variant="outline"
        disabled={starting || working || disabledReason !== null}
        onClick={() => void start()}
      >
        {starting || working ? (
          <Loader2 aria-hidden className="animate-spin" />
        ) : (
          <Clapperboard aria-hidden />
        )}
        {starting || working ? "Rendering…" : "Preview export"}
      </Button>
      {disabledReason && <p className="text-xs text-muted-foreground">{disabledReason}</p>}
      {error && <Alert variant="destructive">{error}</Alert>}
      {working && <Progress value={render?.progress ?? 0} label="Rendering the preview" />}
      {render?.status === "FAILED" && (
        <Alert variant="destructive">
          {render.error?.message ?? "The preview could not be rendered."}
        </Alert>
      )}
      {render?.status === "SUCCEEDED" && render.playbackUrl && (
        <div className="space-y-1">
          <video
            data-testid="real-preview-video"
            src={render.playbackUrl}
            controls
            autoPlay
            muted
            playsInline
            className="max-h-96 w-full rounded-md border bg-black"
          />
          <p className="text-xs text-muted-foreground">
            {render.width}×{render.height},{" "}
            {render.captionCues
              ? `${render.captionCues} caption lines`
              : "no captions in this part"}
            {render.framingUsed && render.framingUsed !== "original"
              ? `, ${{ center: "centred crop", manual: "chosen position", tracked: "following the person", blur: "blurred background" }[render.framingUsed] ?? render.framingUsed}`
              : ""}
          </p>
        </div>
      )}
    </div>
  );
}
