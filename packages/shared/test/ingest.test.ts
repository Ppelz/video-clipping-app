import { describe, expect, it } from "vitest";
import { classifyVideoUrl, parseJobFailure, uploadProblem } from "../src";

describe("classifyVideoUrl", () => {
  it.each([
    ["https://cdn.example.com/talks/a.mp4", "direct"],
    ["https://cdn.example.com/download?id=5", "direct"],
    ["https://www.dropbox.com/scl/fi/abc/talk.mp4?rlkey=k&dl=0", "dropbox"],
    ["https://drive.google.com/file/d/1AbCdEfGhIjKlMn/view?usp=sharing", "google-drive"],
    ["https://drive.google.com/open?id=1AbCdEfGhIjKlMn", "google-drive"],
  ])("accepts %s as %s", (url, provider) => {
    expect(classifyVideoUrl(url)).toMatchObject({ ok: true, provider });
  });

  it.each([
    "not a url",
    "http://example.com/a.mp4",
    "ftp://example.com/a.mp4",
    "https://user:pw@example.com/a.mp4",
    "https://example.com:8443/a.mp4",
    "https://127.0.0.1/a.mp4",
    "https://2130706433/a.mp4",
    "https://[::1]/a.mp4",
    "https://localhost/a.mp4",
    "https://printer.local/a.mp4",
    "https://metadata.google.internal/a.mp4",
    "https://intranet/a.mp4",
    "https://www.dropbox.com/home",
    "https://drive.google.com/drive/folders/1AbCdEfGhIjKlMn",
  ])("rejects %s as invalid", (url) => {
    expect(classifyVideoUrl(url)).toMatchObject({ ok: false, code: "invalid_url" });
  });

  it.each([
    "https://www.youtube.com/watch?v=x",
    "https://youtu.be/x",
    "https://m.tiktok.com/@a/video/1",
    "https://vimeo.com/123",
    "https://example.com/page.html",
  ])("refuses %s as unsupported", (url) => {
    expect(classifyVideoUrl(url)).toMatchObject({ ok: false, code: "unsupported_platform" });
  });

  it("does not treat a lookalike domain as the real platform", () => {
    expect(classifyVideoUrl("https://notyoutube.com/a.mp4")).toMatchObject({ ok: true });
  });
});

describe("parseJobFailure", () => {
  it("keeps known codes and hides anything else", () => {
    expect(parseJobFailure("deleted: It's gone.")).toEqual({
      code: "deleted",
      message: "It's gone.",
    });
    expect(parseJobFailure("KeyError: '/srv/secret'")).toEqual({
      code: "processing_failed",
      message: "Processing failed. Try again.",
    });
  });
});

describe("uploadProblem MIME check", () => {
  it("accepts MKV with no reported type", () => {
    expect(uploadProblem({ name: "a.mkv", size: 1, type: "" }, 10)).toBeNull();
  });

  it("rejects a file whose type is not video", () => {
    expect(uploadProblem({ name: "a.mp4", size: 1, type: "text/html" }, 10)).toMatch(/text\/html/);
  });
});
