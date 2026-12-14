"use client";

import type { ExportSettings } from "@clipping/shared";
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { apiFetch } from "@/lib/api-client";

interface Queued {
  exports: { id: string; reused: boolean }[];
}

interface ExportsState {
  settings: ExportSettings;
  setSettings: (settings: ExportSettings) => void;
  /** Changes each time something is queued, so the history knows to look again. */
  revision: number;
  busy: boolean;
  error: string | undefined;
  notice: string | undefined;
  request: () => Promise<void>;
}

const Context = createContext<ExportsState | null>(null);

export function ExportsProvider({
  projectId,
  initial,
  children,
}: {
  projectId: string;
  initial: ExportSettings;
  children: ReactNode;
}) {
  const [settings, setSettings] = useState<ExportSettings>(initial);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const request = useCallback(async () => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const queued = await apiFetch<Queued>(`/api/projects/${projectId}/exports`, {
        method: "POST",
        body: settings,
      });
      const fresh = queued.exports.filter((e) => !e.reused).length;
      const reused = queued.exports.length - fresh;
      setNotice(
        [
          fresh ? `${fresh} export${fresh === 1 ? "" : "s"} started.` : "",
          reused
            ? `${reused} already ${reused === 1 ? "exists" : "exist"} with these clips and settings.`
            : "",
        ]
          .filter(Boolean)
          .join(" "),
      );
      setRevision((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The export could not be started.");
    } finally {
      setBusy(false);
    }
  }, [projectId, settings]);

  const value = useMemo(
    () => ({ settings, setSettings, revision, busy, error, notice, request }),
    [settings, revision, busy, error, notice, request],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useExports(): ExportsState {
  const value = useContext(Context);
  if (!value) throw new Error("useExports must be used inside ExportsProvider");
  return value;
}
