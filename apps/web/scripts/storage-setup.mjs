// Prepares the bucket: creates it if allowed, lets the web app's origin upload to it
// (CORS), and expires unfinished multipart uploads. Safe to run again.
import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketCorsCommand,
  PutBucketLifecycleConfigurationCommand,
  S3Client,
} from "@aws-sdk/client-s3";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const Bucket = required("S3_BUCKET");
const origin = new URL(required("APP_URL")).origin;
// The app's own origin, plus any others named in CORS_ALLOWED_ORIGINS (comma separated).
const origins = [
  ...new Set([
    origin,
    ...(process.env.CORS_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => {
        const parsed = new URL(value);
        if (!/^https?:$/.test(parsed.protocol)) throw new Error(`Not an origin: ${value}`);
        return parsed.origin;
      }),
  ]),
];
const s3 = new S3Client({
  endpoint: required("S3_ENDPOINT"),
  region: process.env.S3_REGION || "auto",
  forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== "false",
  credentials: {
    accessKeyId: required("S3_ACCESS_KEY_ID"),
    secretAccessKey: required("S3_SECRET_ACCESS_KEY"),
  },
});

try {
  await s3.send(new HeadBucketCommand({ Bucket }));
} catch (error) {
  if (error.$metadata?.httpStatusCode !== 404) throw error;
  await s3.send(new CreateBucketCommand({ Bucket }));
  console.log(`Created bucket ${Bucket}.`);
}

let failed = false;
async function apply(label, command) {
  try {
    await s3.send(command);
    console.log(`${label}: set.`);
  } catch (error) {
    failed = true;
    console.error(`${label}: could not be set (${error.name}). Set it in your provider's console.`);
  }
}

await apply(
  `CORS for ${origins.join(", ")}`,
  new PutBucketCorsCommand({
    Bucket,
    CORSConfiguration: {
      CORSRules: [
        {
          AllowedOrigins: origins,
          AllowedMethods: ["GET", "HEAD", "PUT"],
          AllowedHeaders: ["*"],
          ExposeHeaders: ["ETag"],
          MaxAgeSeconds: 3600,
        },
      ],
    },
  }),
);
await apply(
  "Expiry of unfinished uploads",
  new PutBucketLifecycleConfigurationCommand({
    Bucket,
    LifecycleConfiguration: {
      Rules: [
        {
          ID: "abort-incomplete-uploads",
          Status: "Enabled",
          Filter: { Prefix: "" },
          AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 },
        },
      ],
    },
  }),
);
process.exitCode = failed ? 1 : 0;
