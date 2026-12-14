# Video ingestion

Videos arrive by file upload or by link. Both end in the same state: an object in storage that
has been checked, followed by one processing job.

## Project states

```
upload:  UPLOADING ──verified──────────────> PROCESSING ──> READY
link:    IMPORTING ──downloaded, verified──> PROCESSING ──> READY
                   └──────────────── either step ───────> FAILED (errorCode, errorMessage)
```

`source_videos.verified_at` is set only after the stored object has been checked. Nothing treats
a video as present before that.

## File upload

The browser sends bytes straight to storage in multipart parts. The web app only signs and checks.

| Step | Request | Server does |
| --- | --- | --- |
| 1 | `POST /api/projects` `{title, fileName, sizeBytes, contentType?}` | validates, opens a multipart upload, returns `{id, partSize, partCount}` |
| 2 | `POST /api/projects/{id}/upload/parts` `{partNumbers}` | returns one-hour signed `PUT` URLs, each valid for that part's exact length |
| 3 | `PUT <signed URL>` (to storage) | |
| 4 | `POST /api/projects/{id}/upload/complete` | verifies, then moves to `PROCESSING` |
| resume | `GET /api/projects/{id}/upload` | lists the parts storage already has |
| cancel | `DELETE /api/projects/{id}` | aborts the upload and removes the project |

- Types: MP4, MOV, M4V, WEBM, MKV. Size limit: `MAX_UPLOAD_MB`.
- Parts are 16 MiB (larger only if needed to stay within 10,000).
- Keys are `uploads/{userId}/{projectId}/{random uuid}.{ext}`. Users never choose a path.
- The browser sends three parts at once and tries each three times. "Retry upload" resumes while
  the page stays open. After leaving the page, the upload cannot be resumed.

### Verification

Completion requires every part at its exact size, then a stored object of the declared size,
then first bytes that look like MP4/MOV or Matroska/WebM. A file that fails the last check is
deleted along with its project. The processing job then runs FFprobe and decodes a frame; a file
that passes the first bytes but is damaged ends as `FAILED` / `invalid_video`.

Calling `complete` again, or twice at once, is safe.

## Link import

`POST /api/imports` `{url, title?, rightsConfirmed: true}` returns `202 {id}`. The user must
confirm they have the right to use the video. At most 3 imports run per user.

| Provider | Accepts | Method |
| --- | --- | --- |
| `direct` | `https://` links to a video file | ordinary download |
| `dropbox` | `/s/...` and `/scl/fi/...` shared links | Dropbox's documented `dl=1` download |
| `google-drive` | files shared with anyone who has the link | Drive API v3; needs `GOOGLE_DRIVE_API_KEY`; honours `canDownload` |

YouTube, TikTok, Instagram, Facebook, X, Twitch, Vimeo, LinkedIn, Reddit and Netflix links are
refused: their terms do not allow downloading through third-party tools. Nothing here signs in,
uses cookies, removes DRM or scrapes a page for media.

To add a provider, add its id to `IMPORT_PROVIDERS` and its URL rule to `classifyVideoUrl`
(`packages/shared/src/ingest.ts`), mirror the id in `contracts.py`, and implement `resolve` in
`apps/processor/src/processor/ingest/providers.py`. Use only an API or download method the
service permits.

### Download safety

- https on port 443 only; no credentials in URLs; at most 5 redirects, each checked again.
- The host name is resolved once, all addresses must be public, and the connection goes to the
  checked address. This blocks links aimed at the server's own network, including via DNS changes.
- Size limit, overall deadline (`IMPORT_TIMEOUT_SECONDS`), truncation check and a first-bytes
  check. HTML pages and other non-video content are refused.
- The processor connects directly and ignores `HTTP(S)_PROXY`. It needs outbound HTTPS.

### Failure reasons

| Code | Meaning | Retried automatically |
| --- | --- | --- |
| `invalid_url` | not a usable public link | no |
| `unsupported_platform` | a site we do not import from | no |
| `private_video` | access refused | no |
| `auth_required` | sign-in needed | no |
| `deleted` | nothing at the link | no |
| `expired_link` | a signed link has run out | no |
| `region_restricted` | unavailable where the server is | no |
| `rate_limited` | the site is limiting requests | yes |
| `not_a_video` | the content is something else | no |
| `too_large` | over the limit | no |
| `download_failed` | network or server error | when temporary |
| `not_configured` | Drive key missing | no |
| `invalid_video` | FFprobe or FFmpeg cannot read it | no |
| `processing_failed` | anything else | yes |

Sites do not always say why they refuse, so the reason is the best reading of their answer. Import
jobs get 4 attempts, 30 s apart and doubling. "Try again" in the interface starts a new attempt.

## Processing

The `video.process` job downloads the object to a temporary folder, runs FFprobe, and writes
`thumbnail.jpg` and up to six `preview-N.jpg` under `{project folder}/derived/`. Saved in
`video_metadata`: duration, displayed width and height, frame rate, codecs, container, bit rate,
aspect ratio, audio sample rate, channels, bit rate and number of audio streams. File size is on
`source_videos`.

The worker needs free disk space for the largest video times `WORKER_CONCURRENCY`.

## Viewing

`GET /api/projects/{id}/video` (`?download`), `/thumbnail` and `/previews/{n}` check ownership and
redirect to a signed URL that lasts six hours. The bucket must stay private. Anyone holding a
signed URL can use it until it expires.

## Status updates and cleanup

A project advances when someone views it, and from a maintenance run every 60 s inside the web
server (`server/maintenance.ts`, one instance at a time through a Redis lock). The run also removes
uploads with no activity for `UPLOAD_EXPIRY_HOURS`, with their parts and records. It needs a
long-running server, so it does not run on serverless hosting.

Also: failed uploads to storage that the app never learns about are expired by the bucket's
lifecycle rule (7 days), and the processor removes leftover temporary folders at startup.

Not cleaned automatically: failed projects and deleted projects, which stay until you delete them
permanently.

## Storage setup

Local: `pnpm infra:up` starts [Garage](https://garagehq.deuxfleurs.fr/), then
`pnpm storage:setup` sets the bucket's rules. Compose creates the bucket.

Cloudflare R2 or S3:

1. Create a private bucket and an access key limited to it.
2. Set `S3_ENDPOINT` (R2: `https://<account id>.r2.cloudflarestorage.com`), `S3_REGION` (R2:
   `auto`), `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`. For AWS S3 also set
   `S3_FORCE_PATH_STYLE=false`.
3. Run `pnpm storage:setup`. If the key may not change bucket settings, set them in the console:

```json
[
  {
    "AllowedOrigins": ["https://your-app.example"],
    "AllowedMethods": ["GET", "HEAD", "PUT"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

and a lifecycle rule that aborts incomplete multipart uploads after 7 days.

## Tests

| Where | Covers |
| --- | --- |
| `packages/shared/test` | link classification, upload rules, job contracts |
| `apps/processor/tests` | address blocking, redirects, error mapping, sniffing, FFprobe, handlers |
| `apps/web/test/unit` | part planning, first-bytes check, configuration |
| `apps/web/test/integration` | real storage and processor: resume, verification, rejection, cleanup, isolation |
