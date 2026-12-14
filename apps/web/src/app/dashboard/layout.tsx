import type { Metadata } from "next";
import { AppShell } from "@/components/layout/app-shell";
import { requireUser } from "@/server/auth/session";
import { billingEnabled } from "@/server/billing/enabled";
import { ensureUserProfile } from "@/server/users";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Dashboard" };

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  await ensureUserProfile(user);
  return <AppShell email={user.email} billing={billingEnabled()}>{children}</AppShell>;
}
