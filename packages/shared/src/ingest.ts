/**
 * Which links can be imported. The web app uses this for instant feedback and as the
 * gate before queueing; the processor applies network checks when it fetches.
 */
import { z } from "zod";
import type { ImportProvider } from "./media";
import { fileExtension, isUploadExtension } from "./projects";

/** Upload and import job failures are reported as `code: message`. */
export const INGEST_ERROR_CODES = [
  "invalid_url",
  "unsupported_platform",
  "private_video",
  "auth_required",
  "deleted",
  "expired_link",
  "region_restricted",
  "rate_limited",
  "not_a_video",
  "too_large",
  "download_failed",
  "not_configured",
  "invalid_video",
  "processing_failed",
  "plan_limit",
] as const;
export type IngestErrorCode = (typeof INGEST_ERROR_CODES)[number];

export function parseJobFailure(reason: string): { code: IngestErrorCode; message: string } {
  const match = /^([a-z_]+): ([\s\S]+)$/.exec(reason);
  const code = INGEST_ERROR_CODES.find((c) => c === match?.[1]);
  const message = match?.[2];
  if (message && code) return { code, message };
  // Anything else is an internal failure; its text is not meant for users.
  return { code: "processing_failed", message: "Processing failed. Try again." };
}

/**
 * Sites whose terms do not allow downloading through third-party tools. We do not
 * attempt to get around that.
 */
const BLOCKED_PLATFORMS: [string, string[]][] = [
  ["YouTube", ["youtube.com", "youtu.be", "youtube-nocookie.com"]],
  ["TikTok", ["tiktok.com"]],
  ["Instagram", ["instagram.com"]],
  ["Facebook", ["facebook.com", "fb.watch"]],
  ["X", ["x.com", "twitter.com"]],
  ["Twitch", ["twitch.tv"]],
  ["Vimeo", ["vimeo.com"]],
  ["LinkedIn", ["linkedin.com"]],
  ["Reddit", ["reddit.com", "redd.it"]],
  ["Netflix", ["netflix.com"]],
];

const onDomain = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

export type UrlCheck =
  | { ok: true; provider: ImportProvider; url: string }
  | { ok: false; code: "invalid_url" | "unsupported_platform"; message: string };

const invalid = (message: string): UrlCheck => ({ ok: false, code: "invalid_url", message });

export function classifyVideoUrl(input: string): UrlCheck {
  const text = input.trim();
  if (text.length > 2048) return invalid("That link is too long.");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return invalid("Enter a full link, starting with https://");
  }
  if (url.protocol !== "https:") return invalid("Only https:// links can be imported.");
  if (url.username || url.password) return invalid("Links containing a password aren't accepted.");
  if (url.port) return invalid("Links with a custom port aren't accepted.");

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  // Addresses are checked again by the processor after DNS resolution.
  if (!host.includes(".") || /^[\d.]+$/.test(host) || host.startsWith("[")) {
    return invalid("Use a link with a public domain name.");
  }
  if (host === "localhost" || /\.(localhost|local|internal|home\.arpa)$/.test(host)) {
    return invalid("Use a link with a public domain name.");
  }

  const blocked = BLOCKED_PLATFORMS.find(([, domains]) => domains.some((d) => onDomain(host, d)));
  if (blocked) {
    return {
      ok: false,
      code: "unsupported_platform",
      message: `${blocked[0]} videos can't be imported because its terms don't allow it. If the video is yours, download it from your ${blocked[0]} account and upload the file.`,
    };
  }

  url.hash = "";
  const link = url.toString();
  if (onDomain(host, "dropbox.com")) {
    if (!/^\/(s|scl\/fi)\//.test(url.pathname)) {
      return invalid("Use a Dropbox link to a single shared file.");
    }
    return { ok: true, provider: "dropbox", url: link };
  }
  if (host === "drive.google.com" || host === "docs.google.com") {
    if (!googleDriveFileId(url)) return invalid("Use a Google Drive link to a single file.");
    return { ok: true, provider: "google-drive", url: link };
  }

  // Anything else must point straight at a video file. The response is checked too.
  const extension = fileExtension(url.pathname);
  if (extension && !isUploadExtension(extension)) {
    return {
      ok: false,
      code: "unsupported_platform",
      message:
        "That site isn't supported. Link directly to a video file, or use a Dropbox or Google Drive share link.",
    };
  }
  return { ok: true, provider: "direct", url: link };
}

export function googleDriveFileId(url: URL): string | null {
  const id = /\/file\/d\/([\w-]{10,200})/.exec(url.pathname)?.[1] ?? url.searchParams.get("id");
  return id && /^[\w-]{10,200}$/.test(id) ? id : null;
}

export const importRequestSchema = z.strictObject({
  url: z.string().min(1).max(2048),
  title: z.string().trim().max(120).optional(),
  /** The user states they may use this video. */
  rightsConfirmed: z.literal(true, { error: "Confirm that you have the right to use this video." }),
});
