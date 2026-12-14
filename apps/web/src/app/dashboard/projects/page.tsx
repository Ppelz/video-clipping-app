import { Film, Plus } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/layout/page-header";
import { DeletedProjectList } from "@/components/projects/deleted-projects";
import { AutoRefresh } from "@/components/projects/project-actions";
import { ProjectList } from "@/components/projects/project-bits";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/feedback";
import { Panel } from "@/components/ui/panel";
import { cn } from "@/lib/utils";
import { requireUser } from "@/server/auth/session";
import { pageSchema } from "@/server/pagination";
import { listProjects } from "@/server/projects/service";

export const metadata: Metadata = { title: "Projects" };

const filters = [
  { key: "all", label: "All" },
  { key: "processing", label: "Processing", status: ["IMPORTING", "PROCESSING"] },
  { key: "ready", label: "Ready", status: ["READY"] },
  { key: "failed", label: "Failed", status: ["FAILED"] },
  { key: "deleted", label: "Recently deleted", deleted: true },
] as const;

export default async function ProjectsPage({
  searchParams,
}: {
  searchParams: Promise<{ show?: string; after?: string }>;
}) {
  const user = await requireUser();
  const { show, after } = await searchParams;
  const filter = filters.find((f) => f.key === show) ?? filters[0];
  const deleted = "deleted" in filter;
  const cursor = pageSchema.shape.cursor.safeParse(after).data;
  const { items, nextCursor } = await listProjects(user.id, {
    status: "status" in filter ? [...filter.status] : undefined,
    deleted,
    cursor,
  });
  const pageHref = (next?: string) =>
    `/dashboard/projects?show=${filter.key}${next ? `&after=${next}` : ""}`;

  return (
    <>
      <AutoRefresh
        active={
          !deleted && items.some((p) => p.status === "IMPORTING" || p.status === "PROCESSING")
        }
      />
      <PageHeader
        title="Projects"
        actions={
          <Button asChild>
            <Link href="/dashboard/new">
              <Plus aria-hidden /> New project
            </Link>
          </Button>
        }
      />
      <nav aria-label="Filter projects" className="flex gap-1 overflow-x-auto">
        {filters.map((f) => (
          <Link
            key={f.key}
            href={`/dashboard/projects?show=${f.key}`}
            aria-current={f === filter ? "page" : undefined}
            className={cn(
              "shrink-0 rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground",
              f === filter && "bg-raised text-foreground",
            )}
          >
            {f.label}
          </Link>
        ))}
      </nav>
      <Panel>
        {items.length ? (
          deleted ? (
            <DeletedProjectList projects={items} />
          ) : (
            <ProjectList projects={items} />
          )
        ) : (
          <EmptyState
            icon={Film}
            title={filter.key === "all" ? "No projects yet" : "Nothing here"}
            description={
              deleted
                ? "Projects you delete can be restored from here."
                : filter.key === "all"
                  ? "Upload a video to create your first one."
                  : "Choose another filter."
            }
          />
        )}
      </Panel>
      {(cursor || nextCursor) && (
        <nav aria-label="Pages" className="flex justify-between gap-2">
          {cursor ? (
            <Button asChild variant="outline" size="sm">
              <Link href={pageHref()}>First page</Link>
            </Button>
          ) : (
            <span />
          )}
          {nextCursor && (
            <Button asChild variant="outline" size="sm">
              <Link href={pageHref(nextCursor)}>Next page</Link>
            </Button>
          )}
        </nav>
      )}
    </>
  );
}
