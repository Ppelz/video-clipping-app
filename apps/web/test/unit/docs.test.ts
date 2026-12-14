import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../../../..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const reference = read("docs/environment.md");

const webVariables = [...read("apps/web/src/server/env.ts").matchAll(/^ {4}([A-Z][A-Z0-9_]+):/gm)].map(
  (m) => m[1]!,
);
const processorVariables = [
  ...read("apps/processor/src/processor/config.py").matchAll(/^ {4}([a-z][a-z0-9_]+): /gm),
].map((m) => m[1]!.toUpperCase());

describe("docs/environment.md", () => {
  it("found the variables to check", () => {
    expect(webVariables.length).toBeGreaterThan(30);
    expect(processorVariables.length).toBeGreaterThan(30);
  });

  it.each([...new Set([...webVariables, ...processorVariables])])("documents %s", (name) => {
    expect(reference).toContain(`\`${name}\``);
  });
});

describe("production env templates", () => {
  const key = (text: string) => new Set([...text.matchAll(/^([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]!));
  const web = key(read("infrastructure/env/web.env.example"));
  const processor = key(read("infrastructure/env/processor.env.example"));

  it("web template lists every web variable", () => {
    const missing = webVariables.filter((name) => !web.has(name));
    expect(missing).toEqual([]);
  });

  it("processor template lists every processor variable except health-server and font internals", () => {
    const optional = new Set(["PROCESSOR_HOST", "PROCESSOR_PORT", "CAPTION_FONT_DIRECTORY", "PREVIEW_FRAMES"]);
    const missing = processorVariables.filter((name) => !processor.has(name) && !optional.has(name));
    expect(missing).toEqual([]);
  });

  it("the processor template holds no web-only secrets", () => {
    for (const name of ["DATABASE_URL", "SUPABASE_URL", "PAYSTACK_SECRET_KEY", "OPS_TOKEN", "CRON_SECRET"]) {
      expect(processor.has(name)).toBe(false);
    }
  });

  it("templates contain no real-looking secrets", () => {
    for (const file of ["web", "processor"]) {
      const text = read(`infrastructure/env/${file}.env.example`);
      expect(text).not.toMatch(/sk_(live|test)_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{12,}/);
    }
  });
});
