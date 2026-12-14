"use client";

import { UPLOAD_EXTENSIONS, uploadProblem } from "@clipping/shared";
import { FileVideo, Upload } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/feedback";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError, apiFetch } from "@/lib/api-client";
import { formatBytes } from "@/lib/format";
import { uploadParts } from "@/lib/uploader";
import { cn } from "@/lib/utils";

type Stage =
  | { name: "idle" }
  | { name: "uploading"; percent: number }
  | { name: "verifying" }
  /** Stopped, with what was sent kept in storage. */
  | { name: "interrupted" };

export function UploadForm({ maxBytes }: { maxBytes: number }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const controller = useRef<AbortController | null>(null);
  const projectId = useRef<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [stage, setStage] = useState<Stage>({ name: "idle" });
  const [dragging, setDragging] = useState(false);
  const busy = stage.name === "uploading" || stage.name === "verifying";
  const locked = stage.name !== "idle";

  useEffect(() => {
    if (!busy) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);
  // Leaving the page inside the app stops the transfer. Cleanup removes it later.
  useEffect(() => () => controller.current?.abort("left"), []);

  const choose = (chosen: File | undefined) => {
    if (!chosen || locked) return;
    setNotice(undefined);
    const problem = uploadProblem(chosen, maxBytes);
    setError(problem ?? undefined);
    if (problem) return setFile(null);
    setFile(chosen);
    setTitle(chosen.name.replace(/\.[^.]+$/, "").slice(0, 120));
  };

  /** Removes the unfinished project and what was uploaded for it. */
  const discard = async (message: string) => {
    const id = projectId.current;
    projectId.current = null;
    setStage({ name: "idle" });
    setError(undefined);
    if (!id) return setNotice(message);
    try {
      await apiFetch(`/api/projects/${id}`, { method: "DELETE" });
      setNotice(message);
    } catch (failure) {
      console.error("Could not remove the unfinished upload", id, failure);
      setNotice("Upload stopped. The unfinished project will be removed automatically.");
    }
  };

  const run = async () => {
    if (!file || busy) return;
    setError(undefined);
    setNotice(undefined);
    const abort = new AbortController();
    controller.current = abort;
    setStage({ name: "uploading", percent: 0 });
    try {
      if (!projectId.current) {
        // Not abortable: if it were, a project could be created that we never learn of.
        const started = await apiFetch<{ id: string }>("/api/projects", {
          method: "POST",
          body: { title, fileName: file.name, sizeBytes: file.size, contentType: file.type },
        });
        projectId.current = started.id;
      }
      abort.signal.throwIfAborted();
      const id = projectId.current;
      await uploadParts(id, file, {
        signal: abort.signal,
        onProgress: (sent) => setStage({ name: "uploading", percent: (sent / file.size) * 100 }),
        onVerifying: () => setStage({ name: "verifying" }),
      });
      projectId.current = null;
      router.push(`/dashboard/projects/${id}`);
      router.refresh();
    } catch (failure) {
      if (abort.signal.aborted) {
        if (abort.signal.reason !== "left") await discard("Upload cancelled. Nothing was saved.");
        return;
      }
      setError(failure instanceof Error ? failure.message : "The upload failed.");
      // A rejected file (or a project that is gone) can't be resumed.
      const rejected = failure instanceof ApiError && [400, 404].includes(failure.status);
      if (rejected) projectId.current = null;
      setStage(!rejected && projectId.current ? { name: "interrupted" } : { name: "idle" });
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void run();
      }}
      className="space-y-4"
    >
      <input
        ref={input}
        type="file"
        className="sr-only"
        aria-label="Video file"
        accept={UPLOAD_EXTENSIONS.map((e) => `.${e}`).join(",")}
        onChange={(e) => {
          choose(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          choose(e.dataTransfer.files[0]);
        }}
        className={cn(
          "rounded-lg border border-dashed border-input bg-surface px-4 py-10 text-center transition-colors",
          dragging && "border-primary bg-primary/5",
        )}
      >
        {file ? (
          <FileVideo aria-hidden className="mx-auto mb-2 size-6 text-primary" />
        ) : (
          <Upload aria-hidden className="mx-auto mb-2 size-6 text-primary" />
        )}
        <p className="font-medium break-all">{file ? file.name : "Drag a video here"}</p>
        <p className="mt-0.5 text-sm text-muted-foreground">
          {file ? formatBytes(file.size) : "or choose one from your device"}
        </p>
        <Button
          variant="outline"
          className="mt-3"
          disabled={locked}
          onClick={() => input.current?.click()}
        >
          {file ? "Choose another" : "Browse files"}
        </Button>
      </div>

      {file && (
        <div className="space-y-1.5">
          <Label htmlFor="title">Project title</Label>
          <Input
            id="title"
            value={title}
            maxLength={120}
            required
            disabled={locked}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
      )}

      <div aria-live="polite" className="space-y-3">
        {stage.name === "uploading" && (
          <>
            <Progress value={stage.percent} label="Upload progress" />
            <p className="text-sm tabular-nums">Uploading, {Math.floor(stage.percent)}%</p>
          </>
        )}
        {stage.name === "verifying" && <p className="text-sm">Upload sent. Checking the file…</p>}
        {error && <Alert variant="destructive">{error}</Alert>}
        {stage.name === "interrupted" && (
          <p className="text-sm">What was already sent is kept. Retry to send the rest.</p>
        )}
        {notice && <Alert>{notice}</Alert>}
      </div>

      <div className="flex gap-2">
        <Button type="submit" disabled={!file || busy}>
          {busy ? "Uploading…" : stage.name === "interrupted" ? "Retry upload" : "Upload video"}
        </Button>
        {stage.name === "uploading" && (
          <Button variant="outline" onClick={() => controller.current?.abort()}>
            Cancel upload
          </Button>
        )}
        {stage.name === "interrupted" && (
          <Button variant="outline" onClick={() => void discard("Upload discarded.")}>
            Discard
          </Button>
        )}
      </div>
    </form>
  );
}
