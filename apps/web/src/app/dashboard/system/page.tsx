import type { CheckStatus } from "@clipping/shared";
import { PageHeader } from "@/components/layout/page-header";
import { Panel } from "@/components/ui/panel";
import { requireUser } from "@/server/auth/session";
import { getReadiness } from "@/server/health";

const labels: Record<CheckStatus, string> = {
  up: "Up",
  down: "Down",
  not_configured: "Not configured",
};

export default async function SystemStatusPage() {
  await requireUser();
  const report = await getReadiness();

  return (
    <>
      <PageHeader title="System status" description="Live results, checked when this page loads." />
      <Panel>
        <dl className="divide-y px-4">
          {Object.entries(report.checks).map(([name, status]) => (
            <div key={name} className="flex justify-between py-3 text-sm">
              <dt className="capitalize">{name}</dt>
              <dd className={status === "down" ? "font-medium text-destructive" : "font-medium"}>
                {labels[status]}
              </dd>
            </div>
          ))}
        </dl>
      </Panel>
    </>
  );
}
