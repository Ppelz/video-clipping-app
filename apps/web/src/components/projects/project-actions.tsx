"use client";

import { RotateCcw, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { deleteProjectAction, retryProjectAction } from "@/server/projects/actions";

/** Re-reads server data while jobs are running. */
export function AutoRefresh({ active, everyMs = 3000 }: { active: boolean; everyMs?: number }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => router.refresh(), everyMs);
    return () => clearInterval(timer);
  }, [active, everyMs, router]);
  return null;
}

export function DeleteProject({ id, title }: { id: string; title: string }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string>();
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="danger" size="sm">
          <Trash2 aria-hidden /> Delete
        </Button>
      </DialogTrigger>
      <DialogContent
        title="Delete this project?"
        description={`"${title}" moves to Recently deleted, where you can restore it.`}
      >
        {error && (
          <Alert variant="destructive" className="mt-3">
            {error}
          </Alert>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <DialogClose asChild>
            <Button variant="outline">Keep it</Button>
          </DialogClose>
          <Button
            variant="danger"
            disabled={pending}
            onClick={() =>
              start(async () => {
                const result = await deleteProjectAction(id);
                if (result && !result.ok) setError(result.error);
              })
            }
          >
            {pending ? "Deleting…" : "Delete project"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function RetryProcessing({ id }: { id: string }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string>();
  return (
    <div className="space-y-2">
      <Button
        size="sm"
        disabled={pending}
        onClick={() =>
          start(async () => {
            const result = await retryProjectAction(id);
            setError(result.ok ? undefined : result.error);
          })
        }
      >
        <RotateCcw aria-hidden /> {pending ? "Retrying…" : "Try again"}
      </Button>
      {error && <Alert variant="destructive">{error}</Alert>}
    </div>
  );
}
