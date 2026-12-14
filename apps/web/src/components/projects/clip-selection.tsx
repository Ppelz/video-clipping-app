"use client";

import { useOptimistic, useState, useTransition } from "react";
import { Alert } from "@/components/ui/alert";
import { formatTimecode } from "@/lib/format";
import { setClipSelectedAction } from "@/server/projects/actions";

export interface ClipRow {
  id: string;
  title: string;
  startMs: number;
  endMs: number;
  aspectRatio: string;
  selected: boolean;
}

export function ClipSelection({ clips }: { clips: ClipRow[] }) {
  const [rows, select] = useOptimistic(
    clips,
    (current, change: { id: string; selected: boolean }) =>
      current.map((c) => (c.id === change.id ? { ...c, selected: change.selected } : c)),
  );
  const [, start] = useTransition();
  const [error, setError] = useState<string>();

  return (
    <>
      <ul className="divide-y">
        {rows.map((clip) => (
          <li key={clip.id}>
            <label className="flex cursor-pointer items-center gap-3 px-4 py-2.5 hover:bg-raised">
              <input
                type="checkbox"
                className="size-4 accent-primary"
                checked={clip.selected}
                onChange={(e) => {
                  const selected = e.target.checked;
                  start(async () => {
                    select({ id: clip.id, selected });
                    const result = await setClipSelectedAction(clip.id, selected);
                    setError(result.ok ? undefined : result.error);
                  });
                }}
              />
              <span className="min-w-0 flex-1 truncate text-sm">{clip.title}</span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {formatTimecode(clip.startMs)} to {formatTimecode(clip.endMs)}, {clip.aspectRatio}
              </span>
            </label>
          </li>
        ))}
      </ul>
      {error && (
        <Alert variant="destructive" className="m-3 w-auto">
          {error}
        </Alert>
      )}
    </>
  );
}
