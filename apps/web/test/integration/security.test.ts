/** The rate limiter against a real Redis, and the browser security policy built from real settings. */
import { randomUUID } from "node:crypto";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { afterAll, describe, expect, it, vi } from "vitest";
import { buildCsp, hstsHeader, makeNonce } from "@/server/csp";
import { getEnv } from "@/server/env";
import { checkRate, clientAddress, enforceRate, limitPublic, RULES } from "@/server/rate-limit";
import { closeRedis } from "@/server/redis";
import { deleteObject, signViewUrl } from "@/server/storage";

afterAll(async () => {
  vi.unstubAllEnvs();
  await closeRedis();
});

describe("rate limiting", () => {
  const rule = { name: `test-${randomUUID()}`, max: 3, windowSeconds: 60 };

  it("allows up to the limit, then refuses with a wait time", async () => {
    const who = randomUUID();
    for (let i = 0; i < 3; i += 1) expect((await checkRate(rule, who)).allowed).toBe(true);
    const refused = await checkRate(rule, who);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBeGreaterThan(0);
    expect(refused.retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  it("counts each person separately", async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    for (let i = 0; i < 4; i += 1) await checkRate(rule, a);
    expect((await checkRate(rule, a)).allowed).toBe(false);
    expect((await checkRate(rule, b)).allowed).toBe(true);
  });

  it("lets someone back in when the window ends", async () => {
    const quick = { name: `quick-${randomUUID()}`, max: 1, windowSeconds: 1 };
    const who = randomUUID();
    expect((await checkRate(quick, who)).allowed).toBe(true);
    expect((await checkRate(quick, who)).allowed).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect((await checkRate(quick, who)).allowed).toBe(true);
  });

  it("never lets a counter live forever, even if it was created without an expiry", async () => {
    const { getRedis } = await import("@/server/redis");
    const name = `stuck-${randomUUID()}`;
    const who = randomUUID();
    await getRedis().set(`rl:${name}:${who}`, "5"); // no TTL, as if a crash had left it
    await checkRate({ name, max: 100, windowSeconds: 30 }, who);
    expect(await getRedis().ttl(`rl:${name}:${who}`)).toBeGreaterThan(0);
  });

  it("is exact under a burst of simultaneous requests", async () => {
    const who = randomUUID();
    const results = await Promise.all(Array.from({ length: 10 }, () => checkRate(rule, who)));
    expect(results.filter((r) => r.allowed)).toHaveLength(3);
  });

  it("throws a 429 that carries Retry-After for the caller to send", async () => {
    const who = randomUUID();
    for (let i = 0; i < 3; i += 1) await enforceRate(rule, who);
    const error = (await enforceRate(rule, who).then(
      () => null,
      (e: unknown) => e,
    )) as { status?: number; code?: string; retryAfterSeconds?: number; message?: string };
    expect(error).toMatchObject({ status: 429, code: "rate_limited" });
    expect(error.retryAfterSeconds).toBeGreaterThan(0);
    expect(error.message).toMatch(/Try again in \d+ seconds/);
  });

  it("limits the public routes by address only where the address can be trusted", async () => {
    const forged = new Request("http://x/", { headers: { "x-forwarded-for": "1.2.3.4, 9.9.9.9" } });
    // Not behind a trusted proxy (the default): the header means nothing.
    expect(getEnv().TRUST_PROXY).toBe("false");
    expect(clientAddress(forged)).toBe("shared");
    expect(await limitPublic(forged, RULES.authReturn)).toBeNull(); // needs a trusted address
    // Behind one proxy that appends the real address, the last entry is the one to use.
    vi.spyOn(getEnv(), "TRUST_PROXY", "get").mockReturnValue("true");
    expect(clientAddress(forged)).toBe("9.9.9.9");
  });

  it("has a tighter limit for what costs money than for reading", () => {
    expect(RULES.jobs.max).toBeLessThan(RULES.write.max);
    expect(RULES.write.max).toBeLessThan(RULES.read.max);
    expect(RULES.billing.max).toBeLessThanOrEqual(RULES.jobs.max);
    expect(RULES.ingest.max).toBeLessThanOrEqual(RULES.jobs.max);
  });
});

describe("content security policy", () => {
  it("allows only this site, storage and sign-in, with a nonce for scripts", () => {
    vi.stubEnv("NODE_ENV", "production");
    const nonce = makeNonce();
    const policy = buildCsp(nonce);
    const storage = new URL(getEnv().S3_PUBLIC_ENDPOINT ?? getEnv().S3_ENDPOINT).origin;
    expect(policy).toContain(`script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`);
    expect(policy).not.toContain("unsafe-eval");
    expect(policy).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("base-uri 'self'");
    expect(policy).toContain("form-action 'self'");
    for (const directive of ["img-src", "media-src", "connect-src"]) {
      expect(policy).toMatch(
        new RegExp(`${directive}[^;]*${storage.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`),
      );
    }
    expect(makeNonce()).not.toBe(nonce);
  });

  it("sends HSTS only for an https site", () => {
    expect(hstsHeader()).toBe(getEnv().APP_URL.startsWith("https:") ? expect.any(String) : null);
  });
});

describe("storage is private", () => {
  const env = getEnv();
  const key = `audit/${randomUUID()}.txt`;
  const other = `audit/${randomUUID()}.txt`;
  const client = new S3Client({
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    forcePathStyle: env.S3_FORCE_PATH_STYLE === "true",
    credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
  });
  const publicUrl = (k: string) =>
    `${env.S3_PUBLIC_ENDPOINT ?? env.S3_ENDPOINT}/${env.S3_BUCKET}/${k}`;

  afterAll(async () => {
    await deleteObject(key);
    await deleteObject(other);
  });

  it("refuses anyone without a signed link, and honours a signed one", async () => {
    for (const k of [key, other]) {
      await client.send(
        new PutObjectCommand({
          Bucket: env.S3_BUCKET,
          Key: k,
          Body: `secret ${k}`,
          ContentType: "text/plain",
        }),
      );
    }
    expect((await fetch(publicUrl(key))).status).toBe(403);
    const signed = await fetch(await signViewUrl(key));
    expect(signed.status).toBe(200);
    expect(await signed.text()).toBe(`secret ${key}`);
  });

  it("does not let a link for one file read another, or a changed signature", async () => {
    const url = await signViewUrl(key);
    expect((await fetch(url.replace(key, other))).status).toBe(403);
    expect((await fetch(url.replace(/Signature=[0-9a-f]{4}/, "Signature=0000"))).status).toBe(403);
  });

  it("stops working when the link expires", async () => {
    const url = await signViewUrl(key, undefined, 1);
    expect((await fetch(url)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    // Storage services differ on the code (AWS says 403, Garage says 400); both refuse.
    expect([400, 403]).toContain((await fetch(url)).status);
  });

  it("forces a download, never inline display, for named downloads", async () => {
    const response = await fetch(await signViewUrl(key, 'evil".html'));
    expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename\*=UTF-8''/);
    expect(response.headers.get("content-disposition")).not.toContain('"');
  });
});
