import { CheckCircle2, Film, Plus } from "lucide-react";
import Link from "next/link";
import { PageHeader } from "@/components/layout/page-header";
import { AutoRefresh } from "@/components/projects/project-actions";
import { ProjectList } from "@/components/projects/project-bits";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/feedback";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { formatBytes, formatDate, formatTimecode } from "@/lib/format";
import { requireUser } from "@/server/auth/session";
import { getUsage, listProjects } from "@/server/projects/service";
import { ensureUserProfile } from "@/server/users";

const newProject = (
  <Button asChild>
    <Link href="/dashboard/new">
      <Plus aria-hidden /> New project
    </Link>
  </Button>
);

export default async function DashboardPage() {
  const user = await requireUser();
  const profile = await ensureUserProfile(user);
  // Listing processing projects first brings their status up to date for the rest.
  const { items: processing } = await listProjects(user.id, {
    status: ["IMPORTING", "PROCESSING"],
  });
  const [{ items: projects }, { items: completed }, usage] = await Promise.all([
    listProjects(user.id, { limit: 5 }),
    listProjects(user.id, { status: "READY", limit: 5 }),
    getUsage(user.id),
  ]);
  const stats = [
    ["Projects", String(usage.projects)],
    ["Ready to edit", String(usage.ready)],
    ["Clips saved", String(usage.clips)],
    ["Video processed", usage.videoMs ? formatTimecode(usage.videoMs) : "0:00.0"],
    ["Storage used", formatBytes(usage.storageBytes)],
  ];

  return (
    <>
      <AutoRefresh active={processing.length > 0} />
      <PageHeader
        title={`Welcome${profile.displayName ? `, ${profile.displayName}` : ""}`}
        description={
          projects.length ? "Here's where your videos stand." : "Upload a video to get started."
        }
        actions={newProject}
      />

      <dl
        aria-label="Usage statistics"
        className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-5"
      >
        {stats.map(([label, value]) => (
          <div key={label} className="bg-surface px-4 py-3 last:col-span-2 sm:last:col-span-1">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="mt-0.5 text-lg font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="space-y-4">
          {processing.length > 0 && (
            <Panel>
              <PanelHeader title="Processing now" description="Updates on its own." />
              <ProjectList projects={processing} />
            </Panel>
          )}
          <Panel>
            <PanelHeader
              title="Recent projects"
              action={
                <Button asChild variant="ghost" size="sm">
                  <Link href="/dashboard/projects">View all</Link>
                </Button>
              }
            />
            {projects.length ? (
              <ProjectList projects={projects} />
            ) : (
              <EmptyState
                icon={Film}
                title="No projects yet"
                description="Your uploaded videos will appear here."
                action={newProject}
              />
            )}
          </Panel>
          <Panel>
            <PanelHeader title="Ready to edit" />
            {completed.length ? (
              <ProjectList projects={completed} />
            ) : (
              <EmptyState
                icon={CheckCircle2}
                title="Nothing ready yet"
                description="Videos move here once they've been processed."
              />
            )}
          </Panel>
        </div>
        <Panel className="self-start">
          <PanelHeader
            title="Account"
            action={
              <Button asChild variant="ghost" size="sm">
                <Link href="/dashboard/settings">Settings</Link>
              </Button>
            }
          />
          <dl className="space-y-3 p-4 text-sm">
            <div>
              <dt className="text-xs text-muted-foreground">Email</dt>
              <dd className="break-all">{user.email}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Member since</dt>
              <dd>{formatDate(profile.createdAt)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Plan</dt>
              <dd className="capitalize">{profile.plan.toLowerCase()}</dd>
            </div>
          </dl>
        </Panel>
      </div>
    </>
  );
}
