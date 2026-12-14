"use client";

import { useState, useTransition } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { formatDate } from "@/lib/format";
import { purgeProjectAction, restoreProjectAction } from "@/server/projects/actions";

interface DeletedProject {
  id: string;
  title: string;
  deletedAt: Date | null;
}

function Row({ project }: { project: DeletedProject }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string>();
  const run = (action: (id: string) => Promise<{ ok: true } | { ok: false; error: string }>) =>
    start(async () => {
      const result = await action(project.id);
      setError(result.ok ? undefined : result.error);
    });

  return (
    <li className="space-y-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{project.title}</p>
          {project.deletedAt && (
            <p className="text-xs text-muted-foreground">Deleted {formatDate(project.deletedAt)}</p>
          )}
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={pending}
          onClick={() => run(restoreProjectAction)}
        >
          Restore
        </Button>
        <Dialog>
          <DialogTrigger asChild>
            <Button variant="danger" size="sm" disabled={pending}>
              Delete permanently
            </Button>
          </DialogTrigger>
          <DialogContent
            title="Delete permanently?"
            description={`"${project.title}", its video and its clips will be removed. This can't be undone.`}
          >
            <div className="mt-5 flex justify-end gap-2">
              <DialogClose asChild>
                <Button variant="outline">Keep it</Button>
              </DialogClose>
              <DialogClose asChild>
                <Button variant="danger" onClick={() => run(purgeProjectAction)}>
                  Delete permanently
                </Button>
              </DialogClose>
            </div>
          </DialogContent>
        </Dialog>
      </div>
      {error && <Alert variant="destructive">{error}</Alert>}
    </li>
  );
}

export function DeletedProjectList({ projects }: { projects: DeletedProject[] }) {
  return (
    <ul className="divide-y">
      {projects.map(({ id, title, deletedAt }) => (
        <Row key={id} project={{ id, title, deletedAt }} />
      ))}
    </ul>
  );
}
