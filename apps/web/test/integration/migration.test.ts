/** Applies the migrations to a scratch database holding Phase 2 data, so none is lost. */
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEnv } from "@/server/env";

const folder = fileURLToPath(new URL("../../prisma/migrations/", import.meta.url));
const database = `migration_test_${randomUUID().slice(0, 8)}`;
const scratch = new URL(getEnv().DATABASE_URL);
scratch.pathname = `/${database}`;

const user = randomUUID();
const ready = randomUUID();
const unfinished = randomUUID();
const clip = randomUUID();

let admin: Client;
let db: Client;
const rows = async (sql: string) => (await db.query(sql)).rows;

beforeAll(async () => {
  admin = new Client({ connectionString: getEnv().DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${database}`);
  db = new Client({ connectionString: scratch.toString() });
  await db.connect();

  const names = (await readdir(folder)).filter((name) => /^\d+_/.test(name)).sort();
  for (const name of names) {
    if (name.endsWith("_data_model")) {
      await db.query(`
        INSERT INTO users (id, email, display_name, default_captions, updated_at)
          VALUES ('${user}', 'old@test.invalid', 'Old', false, now());
        INSERT INTO projects (id, user_id, title, status, file_name, size_bytes, source_path,
            duration_ms, width, height, video_codec, thumbnail_path, clips_version,
            export_resolution, updated_at)
          VALUES ('${ready}', '${user}', 'Ready', 'READY', 'a.mp4', 500, 'uploads/a.mp4',
            9000, 1280, 720, 'h264', 'derived/t.jpg', 3, '720p', now());
        INSERT INTO projects (id, user_id, title, file_name, size_bytes, updated_at)
          VALUES ('${unfinished}', '${user}', 'Unfinished', 'b.mp4', 7, now());
        INSERT INTO clips (id, project_id, title, start_ms, end_ms, position, aspect_ratio,
            captions_enabled, caption_style, caption_position, updated_at)
          VALUES ('${clip}', '${ready}', 'Hook', 100, 900, 0, '1:1', true, 'bold', 'top', now());
      `);
    }
    await db.query(await readFile(`${folder}${name}/migration.sql`, "utf8"));
  }
});

afterAll(async () => {
  await db?.end();
  await admin.query(`DROP DATABASE IF EXISTS ${database}`);
  await admin.end();
});

describe("data model migration", () => {
  it("moves preferences to the profile and adds a subscription", async () => {
    expect(await rows("SELECT display_name, default_captions FROM profiles")).toEqual([
      { display_name: "Old", default_captions: false },
    ]);
    expect(await rows("SELECT user_id, plan FROM subscriptions")).toEqual([
      { user_id: user, plan: "FREE" },
    ]);
  });

  it("moves video details to the source video and its metadata", async () => {
    expect(
      await rows(`SELECT s.storage_key, s.thumbnail_key, s.size_bytes, m.duration_ms, m.width
        FROM source_videos s LEFT JOIN video_metadata m ON m.source_video_id = s.id
        ORDER BY s.file_name`),
    ).toEqual([
      {
        storage_key: "uploads/a.mp4",
        thumbnail_key: "derived/t.jpg",
        size_bytes: "500",
        duration_ms: 9000,
        width: 1280,
      },
      { storage_key: null, thumbnail_key: null, size_bytes: "7", duration_ms: null, width: null },
    ]);
  });

  it("keeps clips, their ids, order version and export setting, and maps old caption styles", async () => {
    expect(
      await rows(`SELECT c.id, c.title, c.caption_style, cc.version, cc.export_resolution
        FROM clip_selections c JOIN clip_compositions cc ON cc.id = c.composition_id`),
    ).toEqual([
      // The old "bold" style became the Bold creator preset (migration captions_formats).
      {
        id: clip,
        title: "Hook",
        caption_style: "bold-creator",
        version: 3,
        export_resolution: "720p",
      },
    ]);
    expect(await rows("SELECT count(*)::int AS n FROM clip_compositions")).toEqual([{ n: 2 }]);
  });

  it("starts the usage ledger from what was already uploaded", async () => {
    expect(await rows("SELECT kind, quantity FROM usage_records ORDER BY kind")).toEqual([
      { kind: "UPLOAD_BYTES", quantity: "500" },
      { kind: "VIDEO_MS", quantity: "9000" },
    ]);
  });
});
