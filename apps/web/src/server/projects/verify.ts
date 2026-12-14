/** Sizing and first-bytes checks for uploads. FFprobe verifies the whole file afterwards. */

export const PART_BYTES = 16 * 1024 * 1024;
const MAX_PARTS = 10_000;

/** Every part is the same size except the last, as S3 and R2 require. */
export function planParts(sizeBytes: number) {
  const partSize = Math.max(PART_BYTES, Math.ceil(sizeBytes / MAX_PARTS));
  const partCount = Math.ceil(sizeBytes / partSize);
  const sizeOf = (partNumber: number) =>
    partNumber < partCount ? partSize : sizeBytes - partSize * (partCount - 1);
  return { partSize, partCount, sizeOf };
}

const ascii = (bytes: Uint8Array, start: number, end: number) =>
  String.fromCharCode(...bytes.subarray(start, end));

/** True when the file starts like an MP4/MOV or a Matroska/WebM container. */
export function looksLikeVideo(head: Uint8Array): boolean {
  if (["ftyp", "moov", "mdat", "wide", "free", "skip"].includes(ascii(head, 4, 8))) return true;
  return head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
}
