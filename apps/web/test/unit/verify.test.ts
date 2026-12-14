import { describe, expect, it } from "vitest";
import { looksLikeVideo, PART_BYTES, planParts } from "@/server/projects/verify";

describe("planParts", () => {
  it("covers the file exactly with equal parts and a smaller last one", () => {
    const plan = planParts(PART_BYTES * 2 + 10);
    expect(plan).toMatchObject({ partSize: PART_BYTES, partCount: 3 });
    expect([1, 2, 3].map(plan.sizeOf)).toEqual([PART_BYTES, PART_BYTES, 10]);
    expect(planParts(PART_BYTES).sizeOf(1)).toBe(PART_BYTES);
    expect(planParts(5)).toMatchObject({ partCount: 1 });
  });

  it("grows the parts so a huge file stays within 10,000", () => {
    const size = PART_BYTES * 20_000 + 1;
    const plan = planParts(size);
    expect(plan.partCount).toBeLessThanOrEqual(10_000);
    expect(plan.partSize * (plan.partCount - 1) + plan.sizeOf(plan.partCount)).toBe(size);
  });
});

describe("looksLikeVideo", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);

  it("accepts MP4/MOV and Matroska/WebM beginnings", () => {
    expect(looksLikeVideo(bytes("\0\0\0 ftypisom"))).toBe(true);
    expect(looksLikeVideo(bytes("\0\0\0\u0008wide"))).toBe(true);
    expect(looksLikeVideo(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2]))).toBe(true);
  });

  it("rejects other content, whatever the file was called", () => {
    for (const text of ["<!doctype html>", "this is not a video", "%PDF-1.7", ""]) {
      expect(looksLikeVideo(bytes(text))).toBe(false);
    }
  });
});
