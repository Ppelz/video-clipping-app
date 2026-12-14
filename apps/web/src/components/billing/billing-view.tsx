"use client";

import type { BillingSummary, PlanTier, PlanView } from "@clipping/shared";
import { Check, CreditCard, Loader2, Receipt } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Badge, EmptyState, Progress } from "@/components/ui/feedback";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { apiFetch } from "@/lib/api-client";
import { describeLimits, formatMoney, formatUsage, usagePercent } from "./describe";
import { USAGE_METER_LABELS } from "@clipping/shared";

type ChangeResult =
  | { action: "checkout"; url: string; reference: string }
  | { action: "scheduled"; plan: PlanTier; effectiveAt: string }
  | { action: "canceled"; accessUntil: string | null }
  | { action: "kept" };
type Verify = { status: "paid" | "pending" | "failed"; message: string };

const day = (iso: string) =>
  // In UTC so the server and the browser print the same day.
  new Date(iso).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

export function BillingView({
  initial,
  reference,
}: {
  initial: BillingSummary;
  reference?: string | undefined;
}) {
  const router = useRouter();
  const [summary, setSummary] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [returning, setReturning] = useState<
    | { state: "checking" }
    | ({ state: "done" } & Verify)
    | { state: "error"; message: string }
    | null
  >(reference ? { state: "checking" } : null);
  const asked = useRef(false);

  const reload = useCallback(async () => {
    setSummary(await apiFetch<BillingSummary>("/api/billing"));
    router.refresh();
  }, [router]);

  const verify = useCallback(
    async (ref: string) => {
      setReturning({ state: "checking" });
      try {
        const result = await apiFetch<Verify>("/api/billing/verify", {
          method: "POST",
          body: { reference: ref },
        });
        setReturning({ state: "done", ...result });
        await reload();
      } catch (e) {
        setReturning({
          state: "error",
          message: e instanceof Error ? e.message : "The payment could not be checked.",
        });
      }
    },
    [reload],
  );

  // Back from the payment page: ask the server to confirm with the provider.
  useEffect(() => {
    if (!reference || asked.current) return;
    asked.current = true;
    void verify(reference);
  }, [reference, verify]);

  async function run<T>(name: string, action: () => Promise<T>): Promise<T | undefined> {
    setBusy(name);
    setError(undefined);
    setNotice(undefined);
    try {
      return await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : "That did not work. Try again.");
      return undefined;
    } finally {
      setBusy(null);
    }
  }

  async function choose(plan: PlanView) {
    const result = await run(`plan:${plan.tier}`, () =>
      apiFetch<ChangeResult>("/api/billing/change", { method: "POST", body: { plan: plan.tier } }),
    );
    if (!result) return;
    if (result.action === "checkout") {
      window.location.assign(result.url);
      return;
    }
    if (result.action === "scheduled") {
      setNotice(
        `Your plan changes to ${plan.name} on ${day(result.effectiveAt)}. Nothing is charged now.`,
      );
    } else if (result.action === "canceled") {
      setNotice(
        result.accessUntil
          ? `Cancelled. You keep your plan until ${day(result.accessUntil)}.`
          : "Cancelled.",
      );
    } else {
      setNotice("Your plan stays as it is.");
    }
    setConfirmCancel(false);
    await reload();
  }

  async function post(path: string, name: string, done: string) {
    const ok = await run(name, () => apiFetch(path, { method: "POST" }));
    if (ok === undefined) return;
    setNotice(done);
    setConfirmCancel(false);
    await reload();
  }

  async function updateCard() {
    const result = await run("card", () => apiFetch<{ url: string }>("/api/billing/portal"));
    if (result) window.location.assign(result.url);
  }

  const current = summary.plans.find((p) => p.tier === summary.plan);
  const paid = summary.plan !== "FREE";
  const rank = (tier: PlanTier) => summary.plans.findIndex((p) => p.tier === tier);

  return (
    <div className="space-y-4">
      {returning?.state === "checking" && (
        <Alert aria-live="polite" data-testid="billing-return">
          <Loader2 aria-hidden className="mr-2 inline size-4 animate-spin" />
          Confirming your payment…
        </Alert>
      )}
      {returning?.state === "done" && (
        <Alert
          variant={
            returning.status === "paid"
              ? "success"
              : returning.status === "failed"
                ? "destructive"
                : "default"
          }
          data-testid="billing-return"
        >
          {returning.message}
          {returning.status === "pending" && reference && (
            <Button
              size="sm"
              variant="outline"
              className="ml-3"
              onClick={() => void verify(reference)}
            >
              Check again
            </Button>
          )}
        </Alert>
      )}
      {returning?.state === "error" && (
        <Alert variant="destructive" data-testid="billing-return">
          {returning.message}
          {reference && (
            <Button
              size="sm"
              variant="outline"
              className="ml-3"
              onClick={() => void verify(reference)}
            >
              Try again
            </Button>
          )}
        </Alert>
      )}
      {error && <Alert variant="destructive">{error}</Alert>}
      {notice && <Alert variant="success">{notice}</Alert>}
      {!summary.provider.configured && (
        <Alert>
          Payments aren&apos;t set up on this server, so paid plans can&apos;t be bought yet. Your
          plan and its limits still apply.
        </Alert>
      )}
      {summary.provider.configured && summary.provider.testMode && (
        <Alert>Payments are in test mode. No real money moves.</Alert>
      )}

      <Panel data-testid="current-plan">
        <PanelHeader
          title="Your plan"
          action={
            <Badge
              tone={
                summary.status === "PAST_DUE"
                  ? "danger"
                  : summary.cancelAtPeriodEnd
                    ? "warning"
                    : "success"
              }
            >
              {summary.status === "PAST_DUE"
                ? "Payment failed"
                : summary.cancelAtPeriodEnd
                  ? "Cancelled"
                  : "Active"}
            </Badge>
          }
        />
        <div className="space-y-3 p-4 text-sm">
          <p className="text-lg font-medium" data-testid="plan-name">
            {current?.name ?? summary.plan}
          </p>
          {summary.subscribedPlan !== summary.plan && (
            <p className="text-muted-foreground">
              You are subscribed to {summary.subscribedPlan.toLowerCase()}, but it is not active
              because the last payment did not go through. You are on the free plan until it does.
            </p>
          )}
          {paid ? (
            <p className="text-muted-foreground" data-testid="plan-period">
              {summary.cancelAtPeriodEnd
                ? `Ends on ${day(summary.periodEnd)}. After that you are on the free plan.`
                : summary.renews
                  ? `Renews on ${day(summary.periodEnd)}.`
                  : `Paid until ${day(summary.periodEnd)}. This payment will not renew by itself, so pay again before then to keep the plan.`}
            </p>
          ) : (
            <p className="text-muted-foreground" data-testid="plan-period">
              Allowances reset on {day(summary.periodEnd)}.
            </p>
          )}
          {summary.pendingPlan && (
            <p>
              Changing to {summary.pendingPlan.toLowerCase()} on {day(summary.periodEnd)}.
            </p>
          )}
          {summary.graceEndsAt && (
            <Alert variant="destructive">
              The last payment didn&apos;t go through. Your plan keeps working until{" "}
              {day(summary.graceEndsAt)}. Update your card to avoid losing it.
            </Alert>
          )}
          {summary.status === "PAST_DUE" && !summary.graceEndsAt && paid && (
            <Alert variant="destructive">
              The last payment didn&apos;t go through. Update your card.
            </Alert>
          )}
          <div className="flex flex-wrap gap-2">
            {paid && summary.renews && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy !== null}
                onClick={() => void updateCard()}
              >
                {busy === "card" ? (
                  <Loader2 aria-hidden className="animate-spin" />
                ) : (
                  <CreditCard aria-hidden />
                )}
                Update card
              </Button>
            )}
            {paid &&
              summary.cancelAtPeriodEnd &&
              summary.renews === false &&
              summary.paidPeriod && (
                <Button
                  size="sm"
                  disabled={busy !== null}
                  onClick={() =>
                    void post("/api/billing/resume", "resume", "Your plan will renew again.")
                  }
                >
                  {busy === "resume" && <Loader2 aria-hidden className="animate-spin" />}
                  Resume plan
                </Button>
              )}
            {paid &&
              !summary.cancelAtPeriodEnd &&
              (confirmCancel ? (
                <>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy !== null}
                    onClick={() =>
                      void post(
                        "/api/billing/cancel",
                        "cancel",
                        `Cancelled. You keep your plan until ${day(summary.periodEnd)}.`,
                      )
                    }
                  >
                    {busy === "cancel" && <Loader2 aria-hidden className="animate-spin" />}
                    Yes, cancel at the end of the period
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmCancel(false)}>
                    Keep my plan
                  </Button>
                </>
              ) : (
                <Button size="sm" variant="ghost" onClick={() => setConfirmCancel(true)}>
                  Cancel plan
                </Button>
              ))}
          </div>
        </div>
      </Panel>

      <Panel data-testid="usage">
        <PanelHeader
          title="Usage this period"
          description={`${day(summary.periodStart)} to ${day(summary.periodEnd)}`}
        />
        <ul className="divide-y" aria-label="Usage">
          {summary.usage.map((line) => {
            const { used, limit } = formatUsage(line);
            const percent = usagePercent(line);
            const { label } = USAGE_METER_LABELS[line.meter];
            return (
              <li
                key={line.meter}
                className="space-y-1.5 px-4 py-3 text-sm"
                data-testid={`usage-${line.meter}`}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span>{label}</span>
                  <span className="tabular-nums text-muted-foreground">
                    {used}
                    {limit ? ` of ${limit}` : " (no limit)"}
                    {line.inFlight > 0 ? `, ${line.inFlight} in progress` : ""}
                  </span>
                </div>
                <Progress value={percent} label={`${label} used`} />
                {percent >= 100 && (
                  <p className="text-xs text-destructive">This allowance is used up.</p>
                )}
              </li>
            );
          })}
        </ul>
      </Panel>

      <div className="grid gap-4 md:grid-cols-3" data-testid="plans">
        {summary.plans.map((plan) => {
          const isCurrent = plan.tier === summary.plan;
          const higher = rank(plan.tier) > rank(summary.plan);
          const blocked = higher && !plan.purchasable;
          return (
            <Panel key={plan.tier} className="flex flex-col" data-testid={`plan-${plan.tier}`}>
              <div className="space-y-1 border-b p-4">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="font-medium">{plan.name}</h2>
                  {isCurrent && <Badge tone="success">Current plan</Badge>}
                </div>
                <p className="text-2xl font-semibold tabular-nums">
                  {plan.priceMinor === 0 ? "Free" : formatMoney(plan.priceMinor, plan.currency)}
                  {plan.priceMinor > 0 && (
                    <span className="text-sm font-normal text-muted-foreground"> a month</span>
                  )}
                </p>
                <p className="text-sm text-muted-foreground">{plan.description}</p>
              </div>
              <ul className="flex-1 space-y-1.5 p-4 text-sm">
                {describeLimits(plan.limits).map((line) => (
                  <li key={line} className="flex gap-2">
                    <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
                    {line}
                  </li>
                ))}
              </ul>
              <div className="space-y-1.5 border-t p-4">
                {isCurrent ? (
                  summary.pendingPlan ? (
                    <Button
                      className="w-full"
                      variant="outline"
                      disabled={busy !== null}
                      onClick={() => void choose(plan)}
                    >
                      Keep {plan.name}
                    </Button>
                  ) : (
                    <Button className="w-full" variant="outline" disabled>
                      Your current plan
                    </Button>
                  )
                ) : (
                  <Button
                    className="w-full"
                    variant={higher ? "default" : "outline"}
                    disabled={busy !== null || blocked}
                    onClick={() => void choose(plan)}
                  >
                    {busy === `plan:${plan.tier}` && (
                      <Loader2 aria-hidden className="animate-spin" />
                    )}
                    {higher
                      ? `Upgrade to ${plan.name}`
                      : plan.tier === "FREE"
                        ? "Cancel and go free"
                        : `Switch to ${plan.name} at period end`}
                  </Button>
                )}
                {blocked && (
                  <p className="text-xs text-muted-foreground">
                    {summary.provider.configured
                      ? "This plan hasn't been created at the payment provider yet."
                      : "Payments aren't set up on this server."}
                  </p>
                )}
              </div>
            </Panel>
          );
        })}
      </div>

      <Panel data-testid="payments">
        <PanelHeader title="Payments" />
        {summary.payments.length === 0 ? (
          <EmptyState
            icon={Receipt}
            title="No payments yet"
            description="Payments for paid plans appear here, with failed attempts and the reason."
          />
        ) : (
          <ul className="divide-y" aria-label="Payments">
            {summary.payments.map((p) => (
              <li
                key={p.id}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm"
                data-testid="payment"
                data-status={p.status}
              >
                <span>
                  {day(p.paidAt ?? p.createdAt)}, {p.plan.toLowerCase()} plan
                  {p.failureReason ? (
                    <span className="block text-xs text-destructive">{p.failureReason}</span>
                  ) : null}
                </span>
                <span className="flex items-center gap-2 tabular-nums">
                  {formatMoney(p.amountMinor, p.currency)}
                  <Badge tone={p.status === "SUCCEEDED" ? "success" : "danger"}>
                    {p.status === "SUCCEEDED" ? "Paid" : "Failed"}
                  </Badge>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}
