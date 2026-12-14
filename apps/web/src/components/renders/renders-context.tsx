"use client";

import {
  CLIP_PRESETS,
  type CaptionPresetId,
  type FormatAspect,
  type ReframeMode,
  type RenderResolution,
} from "@clipping/shared";
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { apiFetch } from "@/lib/api-client";

export interface RenderOptions {
  resolution: RenderResolution;
  normalizeAudio: boolean;
  /** Seconds, or undefined for each clip's natural length. */
  preset: (typeof CLIP_PRESETS)[number] | undefined;
  /** Shape, framing and captions for suggestions. Clips from the editor use their saved ones. */
  aspect: FormatAspect;
  reframe: ReframeMode;
  captionPreset: CaptionPresetId | null;
}

interface Queued {
  renders: { id: string; reused: boolean; fitNote: string | null }[];
}

interface RendersState {
  options: RenderOptions;
  setOptions: (options: RenderOptions) => void;
  /** Changes each time clips are queued, so the list knows to look again. */
  revision: number;
  busy: boolean;
  error: string | undefined;
  notice: string | undefined;
  request: (clips: { suggestionIds?: string[]; selectionIds?: string[] }) => Promise<void>;
}

const Context = createContext<RendersState | null>(null);

export function RendersProvider({
  projectId,
  children,
}: {
  projectId: string;
  children: ReactNode;
}) {
  const [options, setOptions] = useState<RenderOptions>({
    resolution: "source",
    normalizeAudio: false,
    preset: undefined,
    aspect: "original",
    reframe: "smart",
    captionPreset: null,
  });
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const request = useCallback(
    async (clips: { suggestionIds?: string[]; selectionIds?: string[] }) => {
      setBusy(true);
      setError(undefined);
      setNotice(undefined);
      try {
        const queued = await apiFetch<Queued>(`/api/projects/${projectId}/renders`, {
          method: "POST",
          body: { ...clips, ...options },
        });
        const fresh = queued.renders.filter((r) => !r.reused).length;
        const reused = queued.renders.length - fresh;
        const notes = queued.renders.flatMap((r) => (r.fitNote ? [r.fitNote] : []));
        setNotice(
          [
            fresh ? `${fresh} clip${fresh === 1 ? "" : "s"} queued.` : "",
            reused ? `${reused} already rendered or in progress with these settings.` : "",
            ...notes,
          ]
            .filter(Boolean)
            .join(" "),
        );
        setRevision((n) => n + 1);
      } catch (e) {
        setError(e instanceof Error ? e.message : "The clips could not be queued.");
      } finally {
        setBusy(false);
      }
    },
    [projectId, options],
  );

  const value = useMemo(
    () => ({ options, setOptions, revision, busy, error, notice, request }),
    [options, revision, busy, error, notice, request],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useRenders(): RendersState {
  const value = useContext(Context);
  if (!value) throw new Error("useRenders must be used inside RendersProvider");
  return value;
}
