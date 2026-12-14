# Integrations

## Supabase Auth

- Code: `apps/web/src/server/auth`, `apps/web/src/proxy.ts`, `apps/web/src/app/auth/callback`.
- Server-side only, with `@supabase/ssr` and cookie sessions (PKCE).
- Sign-up confirmation returns to `/auth/callback`, which exchanges the code for a session. The
  link must be opened in the browser that started the sign-up.
- An auth outage raises an error. It is not shown as "signed out".
- Setup steps are in the [README](../README.md#authentication-supabase).
- Email verification: `/verify-email` resends the link. Links return through `/auth/callback`
  (same browser), or `/auth/confirm` (any browser) if the email templates are changed.
- Sessions are cookies refreshed by `proxy.ts`. Sign out ends the user's sessions on all devices.
- Password reset sends a link through `/auth/callback?next=/reset-password`. The request form gives
  the same answer whether or not the account exists.
- Google sign-in uses Supabase's OAuth flow and is shown only when `AUTH_GOOGLE_ENABLED=true`.
- Not built yet: other OAuth providers, changing email, account deletion.

## PostgreSQL and Prisma

- Schema and migrations: `apps/web/prisma`. Client: `apps/web/src/server/db.ts`.
- Prisma 7 with the `pg` driver adapter. The client is generated into `src/generated/prisma`
  (not committed).
- `users.id` is the Supabase user id. The user, profile and subscription rows are created on the
  first visit.
- Tables, ownership and deletion rules: [database.md](database.md).
- Prisma downloads engine files from `binaries.prisma.sh` the first time it runs.

## Redis and BullMQ

- Producer: `apps/web/src/server/queue.ts`. Consumer: `apps/processor/src/processor/worker.py`.
- The Node and Python libraries share the Redis scripts that implement the queue. Upgrade
  `bullmq` on both sides together and run `pnpm smoke`.
- Redis must use `maxmemory-policy noeviction`, or queued jobs can be lost.

## FFmpeg and FFprobe

- Code: `apps/processor/src/processor/media`.
- Invoked directly as subprocesses; no wrapper library.
- Uploads and imports accept MP4/MOV and Matroska/WebM.
- Metadata reports coded width and height; `rotation` is separate.

## shadcn/ui

- Components live in `apps/web/src/components/ui` and are ours to edit.
- Fonts come from the `geist` package, so builds do not download them.
- `components.json` is set up, so `pnpm dlx shadcn@latest add <name>` works from `apps/web`.
  The initial components were written by hand in the shadcn style.

## Cloudflare R2 / S3-compatible storage

- Web: `apps/web/src/server/storage.ts` (AWS SDK v3). Processor:
  `apps/processor/src/processor/storage.py` (boto3).
- Browsers upload and download with signed URLs, so the bucket needs CORS for the app's origin.
- Local development uses Garage (`infrastructure/garage`). Setup, R2 steps and the CORS rule:
  [ingestion.md](ingestion.md#storage-setup).

## Link providers

Direct files, Dropbox shared links and the Google Drive API v3. For Drive, enable the API in a
Google Cloud project and put an API key restricted to it in `GOOGLE_DRIVE_API_KEY`. Details and
limits: [ingestion.md](ingestion.md#link-import).

## Transcription and language models

Both are optional and configured in the processor only (API keys never reach the web app or the
browser). Transcription is any OpenAI-compatible `/audio/transcriptions` endpoint (Groq
`whisper-large-v3-turbo` suggested). Moment detection and frame description use the Anthropic
Messages API or any OpenAI-compatible chat completions API, with JSON-schema structured output
checked again by pydantic. Both were tested against stand-in servers only; no real provider has
been called. Setup, prices, caching and failure behaviour: [analysis.md](analysis.md).

## FFmpeg clip rendering

Rendering needs the same FFmpeg and FFprobe as the rest of the processor, with libx264 and the
native AAC encoder (both standard). Options for speed and quality are the `RENDER_*` variables.
See [clipping.md](clipping.md).

## Captions and reframing

Captions are drawn by libass inside FFmpeg from fonts bundled in `apps/processor/fonts/`; face
following uses OpenCV's bundled Haar cascade on the processor. No external service or key is
involved. `CAPTION_FONT_DIRECTORY` is optional. See [captions.md](captions.md).

## Paystack

Payments, subscriptions and webhooks go through `apps/web/src/server/billing/paystack.ts` only.
Server-side keys, webhook at `/api/billing/webhook`, signed with HMAC-SHA512. Setup, recurring
limits per payment method and what is not verified: [billing.md](billing.md).

## Export downloads

Downloads use presigned `GetObject` URLs from the S3-compatible store (R2 or any S3 API) with a
`Content-Disposition: attachment` override and an expiry of `EXPORT_DOWNLOAD_URL_SECONDS`. The
browser must be able to reach `S3_PUBLIC_ENDPOINT`. 4K needs `EXPORT_ALLOW_4K=true` on web and
processor. See [exports.md](exports.md).
