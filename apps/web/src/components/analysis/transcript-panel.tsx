"use client";

import { Captions, Loader2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/feedback";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { apiFetch } from "@/lib/api-client";
import { formatTimecode } from "@/lib/format";

interface Segment {
  id: string;
  startMs: number;
  text: string;
  speaker: string | null;
}
interface Page {
  items: Segment[];
  nextCursor: string | null;
}

/** The newest transcript, loaded a page at a time. Reloads when `version` changes. */
export function TranscriptPanel({ projectId, version }: { projectId: string; version: string }) {
  const [segments, setSegments] = useState<Segment[]>();
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  const load = useCallback(
    async (cursor?: string) => {
      setLoading(true);
      try {
        const query = cursor ? `?cursor=${cursor}` : "";
        const page = await apiFetch<Page>(`/api/projects/${projectId}/transcript${query}`);
        setSegments((current) => (cursor ? [...(current ?? []), ...page.items] : page.items));
        setNext(page.nextCursor);
        setError(undefined);
      } catch (e) {
        setError(e instanceof Error ? e.message : "The transcript could not be loaded.");
      } finally {
        setLoading(false);
      }
    },
    [projectId],
  );

  useEffect(() => {
    // Fetching when the transcript changes is the point of this effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load, version]);

  return (
    <Panel>
      <PanelHeader title="Transcript" />
      {error && (
        <div className="space-y-2 p-3">
          <Alert variant="destructive">{error}</Alert>
          <Button size="sm" variant="outline" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      )}
      {segments && segments.length > 0 && (
        <>
          <ol className="max-h-96 divide-y overflow-y-auto" aria-label="Transcript">
            {segments.map((segment) => (
              <li key={segment.id} className="flex gap-3 px-4 py-2 text-sm">
                <span className="w-11 shrink-0 pt-0.5 text-xs text-muted-foreground tabular-nums">
                  {formatTimecode(segment.startMs).replace(/\.\d$/, "")}
                </span>
                <span>
                  {segment.speaker && (
                    <span className="mr-1.5 text-xs text-muted-foreground">{segment.speaker}</span>
                  )}
                  {segment.text}
                </span>
              </li>
            ))}
          </ol>
          {next && (
            <div className="border-t p-2">
              <Button
                size="sm"
                variant="ghost"
                className="w-full"
                disabled={loading}
                onClick={() => void load(next)}
              >
                {loading ? <Loader2 aria-hidden className="animate-spin" /> : null}
                {loading ? "Loading…" : "Show more"}
              </Button>
            </div>
          )}
        </>
      )}
      {segments?.length === 0 && !error && (
        <EmptyState
          icon={Captions}
          title="No transcript"
          description="Run the analysis to transcribe the speech in this video."
        />
      )}
      {!segments && !error && (
        <p className="p-4 text-sm text-muted-foreground" aria-busy="true">
          Loading…
        </p>
      )}
    </Panel>
  );
}
