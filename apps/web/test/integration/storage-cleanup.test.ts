/** The orphan sweeper, against the real database and bucket. */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb } from "@/server/db";
import { deleteObject, objectSize, projectFolder } from "@/server/storage";
import { putObjectForTest } from "./storage-helper";
import { purgeProject } from "@/server/projects/service";
import { closeMediaQueue } from "@/server/queue";
import { closeRedis } from "@/server/redis";
import { ensureUserProfile } from "@/server/users";
import { startUpload } from "@/server/projects/uploads";

const user = randomUUID();
const orphanProject = randomUUID();
let keptProject = "";
const orphanKey = `${projectFolder(user, orphanProject)}/old.mp4`;
let keptKey = "";

function sweep(...args: string[]) {
  return execFileSync("node", ["scripts/storage-orphans.mjs", ...args], {
    env: process.env,
    encoding: "utf8",
  });
}

beforeAll(async () => {
  await ensureUserProfile({ id: user, email: `${user}@test.invalid` });
  keptProject = (await startUpload(user, { title: "Kept", fileName: "a.mp4", sizeBytes: 1000 })).id;
  keptKey = `${projectFolder(user, keptProject)}/side.txt`;
  await putObjectForTest(orphanKey, "orphan");
  await putObjectForTest(keptKey, "kept");
});

afterAll(async () => {
  await deleteObject(orphanKey);
  await deleteObject(keptKey);
  await purgeProject(user, keptProject).catch(() => undefined);
  await getDb().user.deleteMany({ where: { id: user } }).catch(() => undefined);
  await closeMediaQueue();
  await closeRedis();
});

describe("storage-orphans", () => {
  it("leaves a recent unreferenced folder alone", () => {
    const out = sweep();
    expect(out).toContain("left alone");
    expect(out).not.toContain(orphanProject);
  });

  it("reports an orphan without deleting it in a dry run", async () => {
    const out = sweep("--min-age-hours=0");
    expect(out).toContain(`would remove uploads/${user}/${orphanProject}/`);
    expect(out).not.toContain(keptProject);
    expect(await objectSize(orphanKey)).toBe(6);
  });

  it("removes only the orphan with --delete", async () => {
    const out = sweep("--delete", "--min-age-hours=0");
    expect(out).toContain(`removed uploads/${user}/${orphanProject}/`);
    expect(await objectSize(orphanKey)).toBeNull();
    expect(await objectSize(keptKey)).toBe(4);
  });

  it("refuses a nonsense age", () => {
    expect(() => sweep("--min-age-hours=abc")).toThrow();
  });
});
