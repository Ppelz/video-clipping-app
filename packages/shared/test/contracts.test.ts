import { describe, expect, it } from "vitest";
import analyzePayload from "../contracts/analyze-payload.json";
import analyzeResult from "../contracts/analyze-result.json";
import importPayload from "../contracts/import-payload.json";
import importResult from "../contracts/import-result.json";
import processPayload from "../contracts/process-payload.json";
import processResult from "../contracts/process-result.json";
import queue from "../contracts/queue.json";
import renderPayload from "../contracts/render-payload.json";
import renderResult from "../contracts/render-result.json";
import videoMetadata from "../contracts/video-metadata.json";
import {
  analysisResultSchema,
  analyzeJobPayloadSchema,
  parseAnalysisFailure,
  importJobPayloadSchema,
  importResultSchema,
  JOB_NAMES,
  MEDIA_QUEUE_NAME,
  PROCESSOR_HEARTBEAT_PREFIX,
  parseRenderFailure,
  renderJobPayloadSchema,
  renderRequestSchema,
  renderResultSchema,
  processJobPayloadSchema,
  processResultSchema,
  storageKeySchema,
  videoMetadataSchema,
} from "../src";

describe("web/processor contract", () => {
  it("agrees on queue and job names", () => {
    expect(queue.queueName).toBe(MEDIA_QUEUE_NAME);
    expect(queue.jobNames).toEqual(JOB_NAMES);
    expect(queue.heartbeatKeyPrefix).toBe(PROCESSOR_HEARTBEAT_PREFIX);
  });

  it("accepts the fixtures the processor is also tested against", () => {
    expect(importJobPayloadSchema.parse(importPayload)).toEqual(importPayload);
    expect(importResultSchema.parse(importResult)).toEqual(importResult);
    expect(processJobPayloadSchema.parse(processPayload)).toEqual(processPayload);
    expect(processResultSchema.parse(processResult)).toEqual(processResult);
    expect(videoMetadataSchema.parse(videoMetadata)).toEqual(videoMetadata);
    expect(analyzeJobPayloadSchema.parse(analyzePayload)).toEqual(analyzePayload);
    expect(analysisResultSchema.parse(analyzeResult)).toEqual(analyzeResult);
    expect(renderJobPayloadSchema.parse(renderPayload)).toEqual(renderPayload);
    expect(renderResultSchema.parse(renderResult)).toEqual(renderResult);
  });

  it("rejects render payloads that could escape the project folder", () => {
    for (const sourceKey of ["/etc/passwd", "a/../b.mp4", "a\\b.mp4"]) {
      expect(renderJobPayloadSchema.safeParse({ ...renderPayload, sourceKey }).success).toBe(false);
    }
    expect(renderJobPayloadSchema.safeParse({ ...renderPayload, resolution: "8k" }).success).toBe(
      false,
    );
    expect(renderJobPayloadSchema.safeParse({ ...renderPayload, startMs: -1 }).success).toBe(false);
  });

  it("rejects caption settings that are not explicit, in range or from the font list", () => {
    const captions = renderPayload.format.captions;
    const withCaptions = (change: object) => ({
      ...renderPayload,
      format: { ...renderPayload.format, captions: { ...captions, ...change } },
    });
    expect(renderJobPayloadSchema.safeParse(withCaptions({})).success).toBe(true);
    for (const change of [
      { font: "Comic Sans" },
      { color: "red" },
      { sizePct: 40 },
      { timingOffsetMs: 9000 },
      { mode: "typewriter" },
      { unknown: 1 },
    ]) {
      expect(renderJobPayloadSchema.safeParse(withCaptions(change)).success).toBe(false);
    }
    const incomplete: Record<string, unknown> = { ...renderPayload.format };
    delete incomplete.focusX;
    expect(renderJobPayloadSchema.safeParse({ ...renderPayload, format: incomplete }).success).toBe(
      false,
    );
  });

  it("validates render requests", () => {
    const id = "6f1c1f4e-8b6a-4a53-9d58-4b0f8e3a2c11";
    expect(renderRequestSchema.safeParse({}).success).toBe(false);
    expect(renderRequestSchema.safeParse({ suggestionIds: [id], preset: 45 }).success).toBe(true);
    expect(renderRequestSchema.safeParse({ suggestionIds: [id], preset: 40 }).success).toBe(false);
    expect(renderRequestSchema.safeParse({ selectionIds: ["x"] }).success).toBe(false);
    expect(renderRequestSchema.parse({ selectionIds: [id] })).toMatchObject({
      resolution: "source",
      normalizeAudio: false,
      aspect: "original",
      captionPreset: null,
      preview: false,
    });
    expect(renderRequestSchema.safeParse({ selectionIds: [id], aspect: "2:1" }).success).toBe(
      false,
    );
    expect(
      renderRequestSchema.safeParse({ suggestionIds: [id], captionPreset: "neon" }).success,
    ).toBe(false);
  });

  it("shows render failure reasons by code and hides internal ones", () => {
    expect(parseRenderFailure("invalid_range: raw detail").message).toMatch(/start and end/);
    expect(parseRenderFailure("Error: /srv/secret/path").code).toBe("render_failed");
  });

  it("rejects a suggestion that does not end after it starts", () => {
    const clip = { ...analyzeResult.clips[0], endTime: 1 };
    expect(analysisResultSchema.safeParse({ ...analyzeResult, clips: [clip] }).success).toBe(false);
  });

  it("shows AI failure reasons and hides internal ones", () => {
    expect(parseAnalysisFailure("ai_auth_failed: The key was refused.")).toEqual({
      code: "ai_auth_failed",
      message: "The key was refused.",
    });
    expect(parseAnalysisFailure("Traceback: /srv/secret").code).toBe("analysis_failed");
  });
});

describe("storageKeySchema", () => {
  it.each(["../secret", "a/../../b", "/etc/passwd", "a\\b", "", "a\0b"])("rejects %j", (path) => {
    expect(storageKeySchema.safeParse(path).success).toBe(false);
  });

  it("accepts a nested relative key", () => {
    expect(storageKeySchema.safeParse("uploads/u1/video..final.mp4").success).toBe(true);
  });
});
