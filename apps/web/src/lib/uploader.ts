import { ApiError, apiFetch } from "./api-client";

const CONCURRENCY = 3;
const ATTEMPTS = 3;

interface UploadState {
  partSize: number;
  partCount: number;
  uploaded: number[];
}

const aborted = () => new DOMException("Upload cancelled", "AbortError");

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(aborted());
    const onAbort = () => {
      clearTimeout(timer);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** fetch cannot report upload progress, so parts use XMLHttpRequest. */
function putPart(url: string, body: Blob, signal: AbortSignal, onSent: (bytes: number) => void) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(aborted());
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    signal.addEventListener("abort", abort, { once: true });
    request.open("PUT", url);
    request.upload.onprogress = (event) => onSent(event.loaded);
    request.onload = () =>
      request.status >= 200 && request.status < 300
        ? resolve()
        : reject(new Error(`Storage refused part of the file (${request.status}).`));
    request.onerror = () => reject(new Error("The connection to storage dropped."));
    request.onabort = () => reject(aborted());
    request.onloadend = () => signal.removeEventListener("abort", abort);
    request.send(body);
  });
}

/** Retries failures that may pass; a refusal from our own API (4xx) will not. */
async function withRetries<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      const final =
        signal.aborted || (error instanceof ApiError && error.status < 500) || attempt === ATTEMPTS;
      if (final) throw error;
      await pause(1000 * 2 ** (attempt - 1), signal);
    }
  }
}

/**
 * Sends whatever storage does not have yet, then asks the server to verify the file.
 * Calling it again after a failure resumes.
 */
export async function uploadParts(
  projectId: string,
  file: File,
  options: {
    signal: AbortSignal;
    onProgress: (sentBytes: number) => void;
    onVerifying: () => void;
  },
): Promise<void> {
  const { signal, onProgress, onVerifying } = options;
  const base = `/api/projects/${projectId}/upload`;
  // Safe to repeat: completing a finished upload does nothing.
  const complete = () =>
    withRetries(() => apiFetch(`${base}/complete`, { method: "POST", signal }), signal);

  let state: UploadState;
  try {
    state = await withRetries(() => apiFetch<UploadState>(base, { signal }), signal);
  } catch (error) {
    // No upload in progress: an earlier completion succeeded but its answer was lost.
    if (!(error instanceof ApiError) || error.status !== 409) throw error;
    onVerifying();
    await complete();
    return;
  }
  const sizeOf = (part: number) =>
    Math.min(state.partSize, file.size - (part - 1) * state.partSize);

  const done = new Set(state.uploaded);
  const sent = new Map<number, number>(state.uploaded.map((part) => [part, sizeOf(part)]));
  const report = () => onProgress([...sent.values()].reduce((sum, bytes) => sum + bytes, 0));
  report();

  const queue = Array.from({ length: state.partCount }, (_, i) => i + 1).filter(
    (part) => !done.has(part),
  );
  // One part failing for good stops the others.
  const stop = new AbortController();
  const both = AbortSignal.any([signal, stop.signal]);
  let failure: unknown;

  const worker = async () => {
    for (let part = queue.shift(); part !== undefined; part = queue.shift()) {
      const start = (part - 1) * state.partSize;
      const body = file.slice(start, start + sizeOf(part));
      try {
        await withRetries(async () => {
          // A fresh URL each attempt, so a slow upload never meets an expired one.
          const { urls } = await apiFetch<{ urls: { url: string }[] }>(`${base}/parts`, {
            method: "POST",
            body: { partNumbers: [part] },
            signal: both,
          });
          await putPart(urls[0]!.url, body, both, (bytes) => {
            sent.set(part, bytes);
            report();
          });
        }, both);
        sent.set(part, sizeOf(part));
        report();
      } catch (error) {
        sent.delete(part);
        failure ??= error;
        stop.abort();
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (signal.aborted) throw aborted();
  if (failure) throw failure;

  onVerifying();
  await complete();
}
