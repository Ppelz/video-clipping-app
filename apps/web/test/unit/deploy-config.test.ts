import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../../../..");
const folder = mkdtempSync(path.join(tmpdir(), "env-check-"));

function check(contents: string) {
  const file = path.join(folder, `${Math.random().toString(36).slice(2)}.env`);
  writeFileSync(file, contents);
  const result = spawnSync(
    "node",
    [
      "--experimental-strip-types",
      "--no-warnings",
      "scripts/check-production-env.mjs",
      file,
    ],
    { cwd: root, encoding: "utf8" },
  );
  return { code: result.status, out: result.stdout + result.stderr };
}

const complete = `
APP_ENV=production
APP_URL=https://app.example.com
DATABASE_URL=postgresql://u:pw@db.example.com:5432/app?sslmode=require
REDIS_URL=rediss://default:pw@redis.example.com:6379
S3_ENDPOINT=https://acc.r2.cloudflarestorage.com
S3_BUCKET=media
S3_ACCESS_KEY_ID=k
S3_SECRET_ACCESS_KEY=s
SUPABASE_URL=https://ref.supabase.co
SUPABASE_PUBLISHABLE_KEY=pk
PAYSTACK_SECRET_KEY=sk_live_abc
LOG_FORMAT=json
ERROR_REPORTING_DSN=https://k@errors.example.com/1
OPS_TOKEN=${"t".repeat(40)}
ALLOWED_EMAILS=me@example.com
`;

describe("pnpm env:check-production", () => {
  it("passes a complete configuration", () => {
    const result = check(complete);
    expect(result.out).toContain("No blocking problems");
    expect(result.code).toBe(0);
  });

  it("fails on placeholders, insecure URLs and missing required values, without printing values", () => {
    const result = check(
      complete.replace("https://app.example.com", "http://app.example.com") +
        "\nS3_SECRET_ACCESS_KEY=__SET_ME__\nDATABASE_URL=\n",
    );
    expect(result.code).toBe(1);
    expect(result.out).toContain(
      "S3_SECRET_ACCESS_KEY still has a placeholder",
    );
    expect(result.out).toMatch(/DATABASE_URL/);
    expect(result.out).not.toContain("__SET_ME__");
  });

  it("requires APP_ENV=production", () => {
    expect(
      check(complete.replace("APP_ENV=production", "APP_ENV=development")).code,
    ).toBe(1);
  });
});

describe("shipped environment templates", () => {
  const webTemplate = readFileSync(
    path.join(root, "infrastructure/env/web.env.example"),
    "utf8",
  );

  it("only the placeholders stop the web template from passing", () => {
    const filled = webTemplate.replace(/__[A-Z_]+__/g, "x1");
    const result = check(filled);
    // Placeholders replaced: whatever remains must be about real values, not template mistakes.
    expect(result.out).not.toMatch(/Invalid option|expected one of/);
  });
});

const hasCompose = spawnSync("docker", ["compose", "version"]).status === 0;

describe.skipIf(!hasCompose)("production compose file", () => {
  it("is valid and publishes nothing from the processor", () => {
    for (const name of ["web", "processor"]) {
      writeFileSync(path.join(folder, `${name}.env`), "X=1\n");
    }
    const text = readFileSync(
      path.join(root, "compose.production.yaml"),
      "utf8",
    ).replaceAll("infrastructure/env/", `${folder}/`);
    const file = path.join(folder, "compose.yaml");
    writeFileSync(file, text);
    const rendered = JSON.parse(
      execFileSync(
        "docker",
        [
          "compose",
          "-f",
          file,
          "--profile",
          "web",
          "--profile",
          "tools",
          "config",
          "--format",
          "json",
        ],
        {
          cwd: root,
          encoding: "utf8",
        },
      ),
    );
    expect(Object.keys(rendered.services).sort()).toEqual([
      "migrate",
      "processor",
      "storage-setup",
      "web",
    ]);
    expect(rendered.services.processor.ports).toBeUndefined();
    expect(rendered.services.processor.restart).toBe("unless-stopped");
    expect(rendered.services.processor.stop_grace_period).toBe("2m0s");
    expect(rendered.services.processor.healthcheck.test.join(" ")).toContain(
      "/health/ready",
    );
  });
});

describe("Vercel project configuration (vercel.json)", () => {
  const config = JSON.parse(
    readFileSync(path.join(root, "vercel.json"), "utf8"),
  ) as {
    services: Record<
      string,
      { root: string; bindings?: { service: string; env: string }[] }
    >;
    daemons: Record<
      string,
      { root: string; entrypoint: string; instances: object }
    >;
    rewrites: { source: string; destination: { service: string } }[];
    crons?: { path: string }[];
    [key: string]: unknown;
  };

  it("keeps build and runtime keys inside the service, as services mode requires", () => {
    for (const key of [
      "framework",
      "installCommand",
      "buildCommand",
      "functions",
      "outputDirectory",
    ]) {
      expect(config, key).not.toHaveProperty(key);
    }
  });

  it("points every service and daemon at a real folder", () => {
    for (const item of [
      ...Object.values(config.services),
      ...Object.values(config.daemons),
    ]) {
      expect(existsSync(path.join(root, item.root)), item.root).toBe(true);
    }
    for (const daemon of Object.values(config.daemons)) {
      expect(existsSync(path.join(root, daemon.root, daemon.entrypoint))).toBe(
        true,
      );
    }
  });

  it("makes only the web app public, with the catch-all last", () => {
    const targets = config.rewrites.map((r) => r.destination.service);
    expect(new Set(targets)).toEqual(new Set(["web"]));
    expect(config.rewrites.at(-1)?.source).toBe("/(.*)");
    // A worker cannot be the target of a rewrite, and the web app never calls it over HTTP.
    expect(config.services).not.toHaveProperty("processor");
  });

  it("only binds to services that exist, and the cron reaches an existing route", () => {
    for (const service of Object.values(config.services)) {
      for (const binding of service.bindings ?? []) {
        expect(config.services).toHaveProperty(binding.service);
      }
    }
    for (const cron of config.crons ?? []) {
      expect(
        existsSync(path.join(root, "apps/web/src/app", cron.path, "route.ts")),
        cron.path,
      ).toBe(true);
    }
  });
});
