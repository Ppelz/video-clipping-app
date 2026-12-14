import type { PlanLimits, UsageLine } from "@clipping/shared";
import { USAGE_METER_LABELS } from "@clipping/shared";
import { formatBytes } from "@/lib/format";

const SYMBOLS: Record<string, string> = { NGN: "₦", USD: "$", GBP: "£", EUR: "€" };

/**
 * "₦15,000" from kobo. Written out instead of asking the browser's currency formatter so the
 * server's page and the browser's page always agree (a mismatch breaks hydration).
 */
export function formatMoney(minor: number, currency: string): string {
  const amount = (minor / 100).toLocaleString("en", {
    minimumFractionDigits: minor % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  const symbol = SYMBOLS[currency.toUpperCase()];
  return symbol ? `${symbol}${amount}` : `${currency.toUpperCase()} ${amount}`;
}

const count = (n: number | null, noun: string, plural = `${noun}s`) =>
  n === null ? `Unlimited ${plural}` : `${n.toLocaleString("en")} ${n === 1 ? noun : plural}`;

/** What a plan includes, in the words shown on its card. */
export function describeLimits(l: PlanLimits): string[] {
  const lines = [
    count(l.maxProjects, "project"),
    `${count(l.monthlyUploadMinutes, "minute")} of video uploads a month`,
    `${count(l.monthlyProcessedMinutes, "minute")} of AI analysis a month`,
    `${count(l.monthlyAiClips, "AI clip suggestion")} a month`,
    `${count(l.monthlyExports, "export")} a month`,
    l.storageBytes === null ? "Unlimited storage" : `${formatBytes(l.storageBytes)} of storage`,
    `Exports up to ${l.maxExportResolution === "2160p" ? "4K" : l.maxExportResolution}`,
    `Up to ${l.maxClipsPerExport} clips in one export`,
    l.captionCustomization ? "Custom caption fonts, colours and timing" : "Caption presets",
  ];
  if (l.advancedEditing) lines.push("Hand-placed crops and blurred-background framing");
  lines.push(
    l.priority <= 1
      ? "Fastest processing queue"
      : l.priority <= 5
        ? "Priority processing"
        : "Standard processing",
  );
  return lines;
}

export function formatUsage(line: UsageLine): { used: string; limit: string | null } {
  const { unit } = USAGE_METER_LABELS[line.meter];
  const fmt = (n: number) =>
    unit === "bytes" ? formatBytes(n) : `${n.toLocaleString("en")}${unit ? ` ${unit}` : ""}`;
  return { used: fmt(line.used), limit: line.limit === null ? null : fmt(line.limit) };
}

/** 0 to 100 for the bar. No limit shows an empty bar. */
export function usagePercent(line: UsageLine): number {
  if (line.limit === null) return 0;
  if (line.limit === 0) return 100;
  return Math.min(100, ((line.used + line.inFlight) / line.limit) * 100);
}
