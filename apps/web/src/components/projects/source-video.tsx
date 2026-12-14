"use client";

import { useState } from "react";
import { Alert } from "@/components/ui/alert";

export function SourceVideo({ projectId, poster }: { projectId: string; poster: boolean }) {
  const [failed, setFailed] = useState(false);
  return (
    <div className="space-y-2">
      <video
        src={`/api/projects/${projectId}/video`}
        poster={poster ? `/api/projects/${projectId}/thumbnail` : undefined}
        controls
        playsInline
        preload="metadata"
        className="aspect-video w-full rounded-lg border bg-black"
        onError={() => setFailed(true)}
      />
      {failed && (
        <Alert variant="destructive">
          This browser can&apos;t play the video&apos;s format. The file is stored and can still be
          downloaded from Export.
        </Alert>
      )}
    </div>
  );
}
