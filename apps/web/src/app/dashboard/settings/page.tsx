import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/layout/page-header";
import { PreferencesForm } from "@/components/projects/preferences-form";
import { Button } from "@/components/ui/button";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { formatBytes, formatDate, formatTimecode } from "@/lib/format";
import { signOut } from "@/server/auth/actions";
import { billingEnabled } from "@/server/billing/enabled";
import { requireUser } from "@/server/auth/session";
import { getUsage, maxUploadBytes } from "@/server/projects/service";
import { ensureUserProfile } from "@/server/users";

export const metadata: Metadata = { title: "Settings" };

function Rows({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="space-y-2 p-4 text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="flex justify-between gap-4">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="text-right break-all tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export default async function SettingsPage() {
  const user = await requireUser();
  const [profile, usage] = await Promise.all([ensureUserProfile(user), getUsage(user.id)]);

  return (
    <>
      <PageHeader title="Settings" />
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
        <Panel>
          <PanelHeader title="Profile and preferences" />
          <PreferencesForm
            displayName={profile.displayName ?? ""}
            defaultAspectRatio={profile.defaultAspectRatio}
            defaultCaptions={profile.defaultCaptions}
          />
        </Panel>
        <div className="space-y-4">
          <Panel>
            <PanelHeader title="Account" />
            <Rows
              rows={[
                ["Email", user.email],
                ["Member since", formatDate(profile.createdAt)],
              ]}
            />
            <div className="flex flex-wrap gap-2 border-t p-4">
              <Button asChild variant="outline" size="sm">
                <Link href="/reset-password">Change password</Link>
              </Button>
              <form action={signOut}>
                <Button type="submit" variant="outline" size="sm">
                  Sign out
                </Button>
              </form>
            </div>
          </Panel>
          {billingEnabled() && (
          <Panel>
              <PanelHeader title="Subscription" />
              <p className="p-4 text-sm text-muted-foreground">
                You&apos;re on the {profile.plan.toLowerCase()} plan.{" "}
                <Link href="/dashboard/billing" className="underline underline-offset-2">
                  Change plan, see usage and payments
                </Link>
                .
              </p>
            </Panel>
          )}
          <Panel>
            <PanelHeader
              title="Usage"
              description={
                billingEnabled() ? "Your plan limits are on the billing page." : "No limits apply."
              }
            />
            <Rows
              rows={[
                ["Projects", String(usage.projects)],
                ["Clips", String(usage.clips)],
                ["Video processed, all time", formatTimecode(usage.videoMs)],
                ["Storage used, including deleted", formatBytes(usage.storageBytes)],
                ["Largest upload allowed", formatBytes(maxUploadBytes())],
              ]}
            />
          </Panel>
          <Panel>
            <PanelHeader title="API" />
            <p className="p-4 text-sm text-muted-foreground">
              There is no public API yet, so there are no keys to manage.
            </p>
          </Panel>
        </div>
      </div>
    </>
  );
}
