import "server-only";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { getEnv } from "./env";

/**
 * Cloudflare R2 / S3-compatible storage. Video bytes go straight between the browser and
 * the bucket with short-lived signed URLs; they do not pass through this server.
 */
const UPLOAD_URL_SECONDS = 60 * 60;
/** Long enough to watch and seek through a long video without the link expiring. */
const VIEW_URL_SECONDS = 6 * 60 * 60;

export const projectFolder = (userId: string, projectId: string) =>
  `uploads/${userId}/${projectId}`;

function createClient(endpoint: string) {
  const env = getEnv();
  return new S3Client({
    endpoint,
    region: env.S3_REGION,
    forcePathStyle: env.S3_FORCE_PATH_STYLE === "true",
    credentials: {
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    },
    // Otherwise signed upload URLs carry a checksum of an empty body, and not every
    // S3-compatible service accepts the newer checksum headers.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

let clients: { internal: S3Client; browser: S3Client } | undefined;
function getClients() {
  const env = getEnv();
  clients ??= {
    internal: createClient(env.S3_ENDPOINT),
    browser: createClient(env.S3_PUBLIC_ENDPOINT ?? env.S3_ENDPOINT),
  };
  return clients;
}
const s3 = () => getClients().internal;
const bucket = () => getEnv().S3_BUCKET;

const isMissing = (error: unknown) =>
  error instanceof Error && ["NoSuchUpload", "NoSuchKey", "NotFound"].includes(error.name);

export async function createMultipartUpload(key: string, contentType: string): Promise<string> {
  const { UploadId } = await s3().send(
    new CreateMultipartUploadCommand({ Bucket: bucket(), Key: key, ContentType: contentType }),
  );
  if (!UploadId) throw new Error("Storage did not return an upload id");
  return UploadId;
}

/** The signature covers the length, so the URL accepts exactly the bytes expected. */
export function signPartUrl(key: string, uploadId: string, partNumber: number, size: number) {
  return getSignedUrl(
    getClients().browser,
    new UploadPartCommand({
      Bucket: bucket(),
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
      ContentLength: size,
    }),
    { expiresIn: UPLOAD_URL_SECONDS, signableHeaders: new Set(["content-length"]) },
  );
}

export interface StoredPart {
  partNumber: number;
  size: number;
  etag: string;
}

/** Parts the bucket has received, or null if there is no such upload any more. */
export async function listParts(key: string, uploadId: string): Promise<StoredPart[] | null> {
  const parts: StoredPart[] = [];
  let marker: string | undefined;
  try {
    do {
      const page = await s3().send(
        new ListPartsCommand({
          Bucket: bucket(),
          Key: key,
          UploadId: uploadId,
          PartNumberMarker: marker,
        }),
      );
      for (const part of page.Parts ?? []) {
        parts.push({ partNumber: part.PartNumber!, size: part.Size!, etag: part.ETag! });
      }
      marker = page.IsTruncated ? page.NextPartNumberMarker : undefined;
    } while (marker);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  return parts;
}

/**
 * An upload that no longer exists was completed by another request (or aborted).
 * The caller must check the object itself afterwards either way.
 */
export async function completeMultipartUpload(key: string, uploadId: string, parts: StoredPart[]) {
  try {
    await s3().send(
      new CompleteMultipartUploadCommand({
        Bucket: bucket(),
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
        },
      }),
    );
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

export async function abortMultipartUpload(key: string, uploadId: string): Promise<void> {
  try {
    await s3().send(
      new AbortMultipartUploadCommand({ Bucket: bucket(), Key: key, UploadId: uploadId }),
    );
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

export async function objectSize(key: string): Promise<number | null> {
  try {
    const head = await s3().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }));
    return head.ContentLength ?? null;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export async function readStart(key: string, length: number): Promise<Uint8Array> {
  const response = await s3().send(
    new GetObjectCommand({ Bucket: bucket(), Key: key, Range: `bytes=0-${length - 1}` }),
  );
  return response.Body ? response.Body.transformToByteArray() : new Uint8Array();
}

export async function readText(key: string): Promise<string | null> {
  try {
    const response = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
    return (await response.Body?.transformToString()) ?? null;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export async function deleteObject(key: string): Promise<void> {
  await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }));
}

/** Removes every object under a folder. The trailing slash keeps siblings safe. */
export async function deleteFolder(folder: string): Promise<void> {
  const prefix = `${folder}/`;
  for (;;) {
    const page = await s3().send(new ListObjectsV2Command({ Bucket: bucket(), Prefix: prefix }));
    const keys = (page.Contents ?? []).map((object) => ({ Key: object.Key! }));
    if (keys.length === 0) return;
    const result = await s3().send(
      new DeleteObjectsCommand({ Bucket: bucket(), Delete: { Objects: keys, Quiet: true } }),
    );
    if (result.Errors?.length) {
      throw new Error(`Could not delete ${result.Errors.length} object(s) under ${prefix}`);
    }
  }
}

/** A temporary URL for viewing or, with `downloadName`, saving a private object. */
export function signViewUrl(
  key: string,
  downloadName?: string,
  expiresIn: number = VIEW_URL_SECONDS,
) {
  return getSignedUrl(
    getClients().browser,
    new GetObjectCommand({
      Bucket: bucket(),
      Key: key,
      ResponseContentDisposition: downloadName
        ? `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`
        : undefined,
    }),
    { expiresIn },
  );
}

export async function checkBucket(): Promise<void> {
  await s3().send(new HeadBucketCommand({ Bucket: bucket() }));
}
