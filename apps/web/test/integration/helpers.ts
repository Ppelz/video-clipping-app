import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getDb } from "@/server/db";
import { completeUpload, signUploadParts, startUpload } from "@/server/projects/uploads";

/** What the browser does: put one part at its signed URL. */
export async function putPart(userId: string, id: string, partNumber: number, body: Buffer) {
  const { urls } = await signUploadParts(userId, id, { partNumbers: [partNumber] });
  return fetch(urls[0]!.url, { method: "PUT", body: new Uint8Array(body) });
}

export async function startVideo(userId: string, data: Buffer, fileName = "talk.mp4") {
  return startUpload(userId, { title: "Test", fileName, sizeBytes: data.length });
}

export async function uploadVideo(userId: string, data: Buffer, fileName?: string) {
  const { id, partSize, partCount } = await startVideo(userId, data, fileName);
  for (let n = 1; n <= partCount; n += 1) {
    const response = await putPart(userId, id, n, data.subarray((n - 1) * partSize, n * partSize));
    if (!response.ok) throw new Error(`Storage refused part ${n}: ${response.status}`);
  }
  await completeUpload(userId, id);
  return id;
}

/** A real video bigger than one part, so multipart behaviour is exercised. */
export function makeLargeVideo(): Buffer {
  const folder = mkdtempSync(path.join(tmpdir(), "clip-test-"));
  const file = path.join(folder, "large.mkv");
  try {
    execFileSync("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30"],
      ...["-f", "lavfi", "-i", "sine=frequency=440", "-t", "6"],
      // Uncompressed video: large without being slow to make.
      ...["-c:v", "rawvideo", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file],
    ]);
    return readFileSync(file);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * Puts a test user on a paid plan, so a test about something else is not stopped by the free
 * plan's small allowances. Billing's own tests use the plans as they are.
 */
export async function grantPlan(userId: string, plan: "FREE" | "PRO" | "BUSINESS" = "BUSINESS") {
  const start = new Date();
  const end = new Date(start.getTime() + 30 * 86_400_000);
  await getDb().subscription.update({
    where: { userId },
    data: { plan, status: "ACTIVE", currentPeriodStart: start, currentPeriodEnd: end },
  });
}
