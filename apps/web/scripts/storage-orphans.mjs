// Finds (and with --delete removes) stored project folders that no project record refers to.
// Normal cleanup removes a project's files when the project is deleted; this catches what a
// crash or an outage in the middle of that left behind.
//
//   pnpm storage:orphans [--delete] [--min-age-hours=48]
//
// Without --delete nothing is changed. A folder is only an orphan when no project has its id AND
// every object in it is older than the minimum age (default 48 hours), so an upload that is just
// starting is never touched.
import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import pg from "pg";

const doDelete = process.argv.includes("--delete");
const minAgeHours = Number(
  process.argv.find((a) => a.startsWith("--min-age-hours="))?.split("=")[1] ?? 48,
);
if (!Number.isFinite(minAgeHours) || minAgeHours < 0) {
  throw new Error("--min-age-hours must be a number, 0 or more");
}

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const Bucket = required("S3_BUCKET");
const s3 = new S3Client({
  endpoint: required("S3_ENDPOINT"),
  region: process.env.S3_REGION || "auto",
  forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== "false",
  credentials: {
    accessKeyId: required("S3_ACCESS_KEY_ID"),
    secretAccessKey: required("S3_SECRET_ACCESS_KEY"),
  },
});
const db = new pg.Client({ connectionString: process.env.DIRECT_DATABASE_URL || required("DATABASE_URL") });
await db.connect();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cutoff = Date.now() - minAgeHours * 3_600_000;

// uploads/<user id>/<project id>/<object>: gather every folder with its newest object's age.
const folders = new Map();
let token;
do {
  const page = await s3.send(
    new ListObjectsV2Command({ Bucket, Prefix: "uploads/", ContinuationToken: token }),
  );
  for (const object of page.Contents ?? []) {
    const [, user, project] = object.Key.split("/");
    if (!UUID.test(user ?? "") || !UUID.test(project ?? "")) continue;
    const folder = folders.get(project) ?? { prefix: `uploads/${user}/${project}/`, newest: 0, keys: [], bytes: 0 };
    folder.newest = Math.max(folder.newest, object.LastModified?.getTime() ?? Date.now());
    folder.bytes += object.Size ?? 0;
    folder.keys.push(object.Key);
    folders.set(project, folder);
  }
  token = page.IsTruncated ? page.NextContinuationToken : undefined;
} while (token);

const ids = [...folders.keys()];
const known = new Set();
for (let i = 0; i < ids.length; i += 1000) {
  const { rows } = await db.query("SELECT id::text FROM projects WHERE id = ANY($1::uuid[])", [
    ids.slice(i, i + 1000),
  ]);
  for (const row of rows) known.add(row.id.toLowerCase());
}
await db.end();

const orphans = [...folders].filter(
  ([id, folder]) => !known.has(id.toLowerCase()) && folder.newest < cutoff,
);
const young = [...folders].filter(([id, f]) => !known.has(id.toLowerCase()) && f.newest >= cutoff).length;
console.log(
  `${folders.size} project folder(s) in storage; ${orphans.length} orphaned` +
    (young ? `; ${young} unreferenced but newer than ${minAgeHours}h (left alone)` : "") +
    ".",
);

let removed = 0;
for (const [id, folder] of orphans) {
  const mb = (folder.bytes / 1e6).toFixed(1);
  if (!doDelete) {
    console.log(`  would remove ${folder.prefix} (${folder.keys.length} objects, ${mb} MB)`);
    continue;
  }
  for (let i = 0; i < folder.keys.length; i += 1000) {
    const result = await s3.send(
      new DeleteObjectsCommand({
        Bucket,
        Delete: { Objects: folder.keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
      }),
    );
    if (result.Errors?.length) throw new Error(`Could not delete ${result.Errors.length} object(s) in ${id}`);
  }
  removed += 1;
  console.log(`  removed ${folder.prefix} (${folder.keys.length} objects, ${mb} MB)`);
}
if (orphans.length && !doDelete) console.log("Run again with --delete to remove them.");
if (doDelete) console.log(`Removed ${removed} folder(s).`);
