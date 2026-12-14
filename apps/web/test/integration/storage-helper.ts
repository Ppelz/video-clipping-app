import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

/** Writes a small object straight to the bucket, as a stray leftover would be. */
export async function putObjectForTest(key: string, body: string) {
  const s3 = new S3Client({
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION || "auto",
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== "false",
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID!,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
    },
  });
  await s3.send(
    new PutObjectCommand({
      Bucket: process.env.S3_BUCKET,
      Key: key,
      Body: body,
      ContentLength: Buffer.byteLength(body),
    }),
  );
}
