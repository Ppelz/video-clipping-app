/** `m:ss.t` or `h:mm:ss.t`, as shown on editing timelines. */
export function formatTimecode(ms: number): string {
  const tenths = Math.max(0, Math.floor(ms / 100));
  const seconds = Math.floor(tenths / 10);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor(seconds / 60) % 60;
  const s = String(seconds % 60).padStart(2, "0");
  const base = h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
  return `${base}.${tenths % 10}`;
}

/** Accepts `75`, `1:15`, `1:15.5` or `1:02:03`. Returns null for anything else. */
export function parseTimecode(text: string): number | null {
  const parts = text.trim().split(":");
  if (
    parts.length > 3 ||
    !parts.every((p, i) => (i === parts.length - 1 ? /^\d+(\.\d+)?$/ : /^\d+$/).test(p))
  ) {
    return null;
  }
  return Math.round(parts.reduce((total, part) => total * 60 + Number(part), 0) * 1000);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

// Fixed locale and time zone so server and browser render the same text.
const date = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
export const formatDate = (value: Date) => date.format(value);
