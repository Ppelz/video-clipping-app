import { Film } from "lucide-react";
import Link from "next/link";
import type { ProjectStatus } from "@/generated/prisma/enums";
import { Badge } from "@/components/ui/feedback";
import { formatBytes, formatDate, formatTimecode } from "@/lib/format";
import type { ProjectSummary } from "@/server/projects/service";

const statuses = {
  UPLOADING: { label: "Upload not finished", tone: "neutral" },
  IMPORTING: { label: "Importing", tone: "warning" },
  PROCESSING: { label: "Processing", tone: "warning" },
  READY: { label: "Ready", tone: "success" },
  FAILED: { label: "Failed", tone: "danger" },
} as const;

export function StatusBadge({ status }: { status: ProjectStatus }) {
  const { label, tone } = statuses[status];
  return <Badge tone={tone}>{label}</Badge>;
}

export function ProjectList({ projects }: { projects: ProjectSummary[] }) {
  return (
    <ul className="divide-y">
      {projects.map((project) => (
        <li key={project.id}>
          <Link
            href={`/dashboard/projects/${project.id}`}
            className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-raised"
          >
            <span className="flex aspect-video w-20 shrink-0 items-center justify-center overflow-hidden rounded border bg-background sm:w-24">
              {project.thumbnailPath ? (
                // Served by an authenticated route, which the image optimiser cannot call.
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={`/api/projects/${project.id}/thumbnail`}
                  alt=""
                  className="size-full object-cover"
                  loading="lazy"
                />
              ) : (
                <Film aria-hidden className="size-4 text-muted-foreground" />
              )}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{project.title}</span>
              <span className="block truncate text-xs text-muted-foreground tabular-nums">
                {formatDate(project.createdAt)}
                {project.sizeBytes ? `, ${formatBytes(Number(project.sizeBytes))}` : ""}
                {project.durationMs ? `, ${formatTimecode(project.durationMs)}` : ""}
                {project.clipCount
                  ? `, ${project.clipCount} ${project.clipCount === 1 ? "clip" : "clips"}`
                  : ""}
              </span>
            </span>
            <StatusBadge status={project.status} />
          </Link>
        </li>
      ))}
    </ul>
  );
}
