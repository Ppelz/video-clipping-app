// One-off upgrade from local disk storage: copies the files under .data/media into the
// bucket with the same keys the database already holds. Existing objects are skipped.
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PutObjectCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";

const root = path.resolve(
  process.argv[2] ?? fileURLToPath(new URL("../../../.data/media", import.meta.url)),
);
const Bucket = process.env.S3_BUCKET;
const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT,
  region: process.env.S3_REGION || "auto",
  forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== "false",
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
  },
  requestChecksumCalculation: "WHEN_REQUIRED",
});
const types = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".jpg": "image/jpeg",
};

const entries = await readdir(root, { recursive: true, withFileTypes: true });
let copied = 0;
for (const entry of entries) {
  const file = path.join(entry.parentPath, entry.name);
  const Key = path.relative(root, file).split(path.sep).join("/");
  const ContentType = types[path.extname(file).toLowerCase()];
  if (!entry.isFile() || !Key.startsWith("uploads/") || !ContentType) continue;
  const exists = await s3.send(new HeadObjectCommand({ Bucket, Key })).then(
    () => true,
    (error) => {
      if (error.$metadata?.httpStatusCode === 404) return false;
      throw error;
    },
  );
  if (exists) continue;
  const { size } = await stat(file);
  // A single upload is limited to 5 GB by S3 and R2, well above the upload limit.
  await s3.send(
    new PutObjectCommand({
      Bucket,
      Key,
      ContentType,
      ContentLength: size,
      Body: createReadStream(file),
    }),
  );
  copied += 1;
  console.log(`Copied ${Key}`);
}
console.log(`Done: ${copied} file(s) copied from ${root}.`);
