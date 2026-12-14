import { describe, expect, it } from "vitest";
import { formatBytes, formatTimecode, parseTimecode } from "@/lib/format";

describe("timecodes", () => {
  it("formats minutes and hours", () => {
    expect(formatTimecode(75_450)).toBe("1:15.4");
    expect(formatTimecode(3_723_000)).toBe("1:02:03.0");
  });

  it.each([
    ["75", 75_000],
    ["1:15.4", 75_400],
    ["1:02:03", 3_723_000],
  ])("parses %s", (text, ms) => expect(parseTimecode(text)).toBe(ms));

  it.each(["", "abc", "1:", "1.5:00", "-3", "1:2:3:4"])("rejects %j", (text) => {
    expect(parseTimecode(text)).toBeNull();
  });

  it("formats sizes", () => {
    expect([formatBytes(12), formatBytes(1536), formatBytes(2 * 1024 ** 3)]).toEqual([
      "12 B",
      "1.5 KB",
      "2.0 GB",
    ]);
  });
});
