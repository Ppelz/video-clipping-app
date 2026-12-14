# Exports

An export is one finished MP4 of the clips you chose, rendered from the original video, stored,
and offered for download through a short-lived signed link. This page describes how it works, what
the settings mean and what has and has not been checked.

## What you can export

| Setting | Values |
| --- | --- |
| What to make | **One combined video** (the chosen clips joined in order) or **a separate file for each clip** (one export per clip, linked by a batch id) |
| Format | MP4, H.264 video and AAC audio (always) |
| Shape | 9:16, 16:9, 1:1, 4:5 |
| Framing | Each clip's own, follow the main person, centre, or the whole picture on a blurred background |
| Captions | Each clip's own, none, or one of the 7 presets applied to every clip (needs a transcript) |
| Quality | 720p, 1080p or 4K, a ceiling on the **short** side of the picture |
| Volume | Even out the volume (loudness normalisation, on by default) |

A smaller source is never enlarged: a 640x360 video exported at 1080p stays 360 pixels on its
short side. 4K needs a source at least 2160 pixels on the short side **and** an operator who has
set `EXPORT_ALLOW_4K=true` on the web app and the processor. Otherwise the 4K choice is disabled
in the form and the API answers 409 with the reason.

## Workflow

1. **Validate the composition.** The project must be yours and have chosen clips (or the
   `clipIds` asked for). Every clip must lie inside the video and be between 0.5 s and 15 minutes.
   A combined export is capped at 60 minutes and 100 clips.
2. **Validate the settings** with the shared zod schema (`packages/shared/src/export.ts`), the
   4K rule above, and "captions need a transcript".
3. **Create the export record** (`exports` table) holding the settings as asked, a snapshot of the
   clips, and a `requestHash`. The same clips and settings never render twice at once: an identical
   request reuses the pending, running or finished export (the form says "already exists").
4. **Submit the job**: `video.export` on the `media-processing` queue, job id
   `export-{id}-{attempt}`, 3 attempts with exponential backoff from 5 s.
5. **Process with FFmpeg** in the processor. Each clip goes through the same pipeline as a single
   render (crop or blur, face following, captions, loudness, encode, verify). With several clips
   the processor then joins them (below).
6. **Generate the file** and a thumbnail.
7. **Verify** with FFprobe: streams, codecs, dimensions, and a duration that matches the clips
   (a small allowance per join). A file that fails the checks is never uploaded.
8. **Upload** to object storage, then read the stored sizes back. Any doubt deletes the objects.
9. The web app **confirms the stored objects itself** (size read-back of video and thumbnail)
   before accepting the result. Only then does the record become Ready.
10. **Download links** are signed on demand (see Security) and never stored.

Progress is reported as stage (preparing, rendering, joining, checking, storing), the clip being
rendered ("clip 2 of 3") and a percentage. The estimated time left is computed on the server from
the elapsed time and progress, once progress is at least 5% and 2 s have passed.

## How clips are joined

Clips are encoded to the same picture size, frame rate and audio format, then joined with
FFmpeg's concat demuxer. Video is copied (no second encode); audio is re-encoded once so the
seams have no gap or click. These are **hard cuts**: there are no transitions or crossfades.
Loudness is normalised per clip, not across the whole export, so two clips of very different
loudness end up similar but not identical.

## Retries, failures and cleanup

- A failed attempt is retried automatically up to 3 times for transient problems (storage,
  timeouts, a killed processor). Permanent problems (bad range, source missing, 4K refused) fail at
  once.
- A failed export shows the reason and a **Try again** button (attempt number goes up, a new job
  id is used). Its partly written files are deleted.
- The maintenance loop queues exports that never reached the queue and settles ones whose result
  the web app has not recorded yet (it checks every active export, oldest first).
- **Delete** removes the record and its files. A running export cannot be deleted or cancelled
  (there is no cancel in this version).
- Finished files are removed after `EXPORT_RETENTION_DAYS` (default 30). The history row stays,
  marked "File removed", with its settings so it can be made again.
- Deleting the video or project deletes its exports and files.

## Security

- Every export route checks the signed-in owner. Someone else's project or export gets **404**,
  not 403, so existence is not revealed. Signed-out requests are refused.
- `/api/projects/{id}/exports/{exportId}/download` authenticates, then redirects (302) to a signed
  storage URL with `Content-Disposition: attachment` that expires after
  `EXPORT_DOWNLOAD_URL_SECONDS` (default 600 s). `?format=json` returns the URL, file name and
  expiry instead. Each use counts in `downloadCount`. Expired links are refused by storage.
- Storage credentials stay on the server. The browser only ever sees a signed URL.
- Write endpoints enforce same-origin checks like the rest of the API.

## API

| Route | Use |
| --- | --- |
| `POST /api/projects/{id}/exports` | Create (202). Body: settings (+ optional `clipIds`). Returns the exports, each marked `reused` or new |
| `GET /api/projects/{id}/exports` | History, newest first, cursor paginated (`cursor`, `limit`) |
| `GET /api/projects/{id}/exports/{exportId}` | One export with progress, ETA, errors |
| `POST .../retry` | Try a failed export again (202) |
| `DELETE .../{exportId}` | Delete the export and its files (204; 409 while running) |
| `GET .../download`, `GET .../thumbnail` | Signed redirect |

## Environment variables

| Variable | Where | Default | Meaning |
| --- | --- | --- | --- |
| `EXPORT_ALLOW_4K` | web and processor | `false` | Allow 4K output |
| `EXPORT_DOWNLOAD_URL_SECONDS` | web | `600` | Signed link lifetime (2 to 3600) |
| `EXPORT_RETENTION_DAYS` | web | `30` | Days a finished file is kept (1 to 365) |

Speed and quality come from the existing `RENDER_*` variables. The time allowed for a 4K clip is
four times the normal allowance.

## Database

Migration `20261210000000_exports` extends `exports` (title, mode, batch id, settings, request
hash, clip snapshot, stage, progress, segment counts, attempt, storage keys, verified facts,
error, log, result, expiry, removal, download counters and timestamps), adds the `EXPORT` job
type, and a unique partial index `exports_one_active` on (composition, request hash) for pending
and running exports. It has no down migration: back up first.

## Tests

- `packages/shared/test/export.test.ts` and the JSON fixtures shared with Python.
- `apps/processor/tests/test_export.py`: real FFmpeg; joined timing (flash and beep positions),
  captions per clip read from pixels, normalisation, progress, 4K refused and allowed without
  upscaling, bad ranges named by clip, missing source, malformed jobs, storage failures that are
  retried and leave nothing behind.
- `apps/web/test/integration/exports.test.ts`: the whole workflow through queue, processor,
  storage and PostgreSQL, including authorization, signed link expiry, retry, retention cleanup,
  dedupe and deletion.
- The scripted browser run: choose settings, watch an export finish, download a real MP4 and
  probe it, see the signed redirect, history, separate files, delete, and another user refused.

## Not verified

- 4K end to end: only the refusal and the "never enlarge" rule are tested. No source of 2160
  pixels or more was rendered, and the `EXPORT_ALLOW_4K=true` path through the web app was not run.
- Real footage: joins were tested with synthetic clips (flash and beep), not phone video, variable
  frame rate or long sources.
- Speed on production hardware, R2, and the processor Docker image.
- No cancel for a running export.
- No transitions between clips; loudness is per clip.
