"use client";

import { classifyVideoUrl } from "@clipping/shared";
import { Link2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api-client";

export function ImportForm() {
  const router = useRouter();
  const [url, setUrl] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    // The server checks again; this just answers sooner.
    const link = classifyVideoUrl(url);
    if (!link.ok) return setError(link.message);
    setError(undefined);
    setBusy(true);
    try {
      const { id } = await apiFetch<{ id: string }>("/api/imports", {
        method: "POST",
        body: { url: link.url, rightsConfirmed: confirmed },
      });
      router.push(`/dashboard/projects/${id}`);
      router.refresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The import couldn't be started.");
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-3 p-4" noValidate>
      <div className="space-y-1.5">
        <Label htmlFor="url">Video link</Label>
        <div className="relative">
          <Link2 aria-hidden className="absolute top-2.5 left-3 size-4 text-muted-foreground" />
          <Input
            id="url"
            type="url"
            inputMode="url"
            value={url}
            disabled={busy}
            placeholder="https://…"
            className="pl-9"
            onChange={(e) => {
              setUrl(e.target.value);
              setError(undefined);
            }}
          />
        </div>
      </div>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-0.5 size-4 shrink-0 accent-primary"
          checked={confirmed}
          disabled={busy}
          onChange={(e) => setConfirmed(e.target.checked)}
        />
        I have the right to download and use this video.
      </label>
      {error && <Alert variant="destructive">{error}</Alert>}
      <Button type="submit" variant="outline" disabled={busy || !confirmed || !url.trim()}>
        {busy ? "Starting import…" : "Import video"}
      </Button>
      <p className="text-xs text-muted-foreground">
        Works with direct links to a video file, Dropbox shared links, and publicly shared Google
        Drive files (if this server has a Google API key). YouTube, TikTok and similar sites
        don&apos;t allow downloads: save your own video from them and upload the file.
      </p>
    </form>
  );
}
