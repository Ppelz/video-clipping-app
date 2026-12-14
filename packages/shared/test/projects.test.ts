import { describe, expect, it } from "vitest";
import { clipInputSchema, createProjectSchema, uploadProblem } from "../src";

describe("uploadProblem", () => {
  it("accepts supported containers regardless of case", () => {
    expect(uploadProblem({ name: "Talk.MP4", size: 10 }, 100)).toBeNull();
  });

  it.each([
    [{ name: "notes.pdf", size: 10 }, /MP4/],
    [{ name: "noextension", size: 10 }, /MP4/],
    [{ name: "a.mp4", size: 0 }, /empty/],
    [{ name: "a.mp4", size: 101 }, /limit/],
  ])("explains why %o is refused", (file, reason) => {
    expect(uploadProblem(file, 100)).toMatch(reason);
  });
});

describe("project input", () => {
  const clip = {
    title: "Hook",
    startMs: 0,
    endMs: 1000,
    aspectRatio: "9:16",
    captionsEnabled: true,
    captionStyle: "minimal",
    captionPosition: "bottom",
    selected: true,
  };

  it("accepts a valid clip", () =>
    expect(clipInputSchema.safeParse(clip).success).toBe(true));

  it.each([
    { endMs: 400 },
    { startMs: -1 },
    { aspectRatio: "3:2" },
    { title: "  " },
    { extra: 1 },
  ])("rejects a clip with %o", (change) =>
    expect(clipInputSchema.safeParse({ ...clip, ...change }).success).toBe(
      false,
    ),
  );

  it("does not let a caller set the owner", () => {
    const input = { title: "a", fileName: "a.mp4", sizeBytes: 1, userId: "x" };
    expect(createProjectSchema.safeParse(input).success).toBe(false);
  });

  it.each([
    "../../etc/passwd.mp4",
    "a/b.mp4",
    "a\\b.mp4",
    "a\u0000.mp4",
    "line\nbreak.mp4",
  ])("refuses the file name %j", (fileName) => {
    const input = { title: "a", fileName, sizeBytes: 1 };
    expect(createProjectSchema.safeParse(input).success).toBe(false);
  });

  it.each(["talk.mp4", "my video (final) – übung 2.MOV", "日本語.mkv"])(
    "accepts the ordinary file name %j",
    (fileName) => {
      expect(
        createProjectSchema.safeParse({ title: "a", fileName, sizeBytes: 1 })
          .success,
      ).toBe(true);
    },
  );
});
