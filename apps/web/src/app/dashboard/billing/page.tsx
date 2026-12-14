import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { BillingView } from "@/components/billing/billing-view";
import { PageHeader } from "@/components/layout/page-header";
import { requireUser } from "@/server/auth/session";
import { billingEnabled } from "@/server/billing/enabled";
import { getBillingSummary } from "@/server/billing/service";

export const metadata: Metadata = { title: "Plan and billing" };

export default async function BillingPage({
  searchParams,
}: {
  searchParams: Promise<{ reference?: string }>;
}) {
  if (!billingEnabled()) notFound();
  const user = await requireUser();
  const [summary, { reference }] = await Promise.all([getBillingSummary(user.id), searchParams]);
  return (
    <>
      <PageHeader
        title="Plan and billing"
        description="Your plan, what you have used this period, and your payments."
      />
      <BillingView initial={summary} reference={reference} />
    </>
  );
}
