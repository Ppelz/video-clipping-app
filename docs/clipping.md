# Clip rendering

How a suggested or hand-trimmed clip becomes its own MP4 file. No AI is involved: this is
FFmpeg plus checks. It works with or without analysis configured.

## The flow

1. **Request.** A person asks for suggestions or ticked clips to be rendered
   (`POST /api/projects/{id}/renders`) with a size, an optional length ceiling and an optional
   volume setting. The web app snapshots each clip's start and end into a `clip_renders` row, so
   editing the clip later never changes a file that was already cut (the screen flags it
   "Trimmed since this was cut").
2. **Queue.** One `video.render` job per clip, id `render-{renderId}-{attempt}`, with up to 3
   tries and exponential backoff for temporary trouble.
3. **Render** (processor, `clips/pipeline.py`): download the source, read its real duration,
   validate the range, cut and encode, check the result, make the thumbnail, store both files,
   read their sizes back from storage.
4. **Ready.** The web app marks the clip `SUCCEEDED` only after it has itself confirmed that
   both stored objects exist with the sizes the processor reported. Until then it is `PENDING` or
   `RUNNING` and no playback URL is given out.

Identical requests (same video, times, size and volume setting) reuse the existing clip, or the
one in progress, instead of cutting it twice. A unique database index makes this hold even when
two requests arrive together.

## What is produced

| | |
| --- | --- |
| Container | MP4, `+faststart` so it plays while downloading |
| Video | H.264 (High profile, yuv420p), CRF 20, `veryfast` by default |
| Audio | AAC 160 kb/s, 48 kHz; more than two channels are mixed down to stereo |
| Aspect ratio | The original's. Nothing is cropped or padded |
| Size | `source` keeps the original size. `1080p`, `720p`, `480p` cap the **height**; a smaller video is never upscaled. Sizes are always even (H.264 needs it) |
| Metadata | Source tags (location, device) are not copied |
| Files | `{project folder}/clips/{renderId}/clip.mp4` and `thumbnail.jpg` |

The thumbnail is a frame taken from the finished clip (10% in, at most 2 s), not from the
source, so it also proves the clip can be decoded.

## Accurate trimming and sync

- Cuts use `-ss` before `-i` with a re-encode. FFmpeg seeks to the keyframe before the start, then
  decodes and drops frames until the exact time. The cut therefore lands on the requested frame,
  not on the previous keyframe (stream copy would be fast but can be seconds off).
- Audio is rebuilt with `aresample=async=1:first_pts=0` and timestamps are zeroed
  (`-avoid_negative_ts make_zero`), so a gap or overlap in the source cannot push sound against
  picture.
- Tests use synthetic sources where every frame and sound has a known time (see Tests).

## Presets: 15, 30, 45, 60 and 90 seconds

A preset is a **ceiling, not a target**. The default is each clip's natural length.

- A clip already within the preset is left alone. Nothing is padded or stretched.
- A longer clip is shortened only if a spoken sentence ends between 60% and 100% of the preset
  after the clip's start (found in the stored transcript). It then ends just after that sentence
  (0.3 s tail), and the screen says it was shortened and to check the ending.
- Otherwise the natural length is kept, with the reason: no sentence ends there, the only ending is
  too early to keep the point of the clip, or there is no transcript.

This logic is `apps/web/src/server/clips/presets.ts`.

## Validation

**Before queueing (web) and again before cutting (processor, against the real file):**
start before end; at least 0.5 s and at most 15 minutes; start inside the video; end at most
0.5 s past the video's end (rounding), in which case it is brought back to the end and logged,
otherwise refused.

**Before a clip is called ready (processor, `clips/verify.py`):**

1. MP4 container; exactly one H.264 video stream; yuv420p; even size; within the requested
   height cap.
2. AAC audio present if the source had sound (and absent if it had none).
3. Length within 0.12 s plus one frame of the requested length.
4. Sound and picture start within 0.1 s of each other and run within 0.15 s of the same length.
5. A full decode with every warning treated as an error.
6. The thumbnail is a real JPEG.
7. After upload, both objects exist in storage with exactly the sizes of the local files.

A file that fails any check is discarded and never uploaded (or, for a storage mismatch, deleted
again). It cannot be ready.

Check 4 compares the container's own timing; whether the sound is in the right place is covered by
the encoder tests below.

## Optional audio normalization

"Even out the volume" does two-pass EBU R128 loudness normalization to -16 LUFS, -1.5 dBTP
(`loudnorm` measured on the clip's own audio, then applied linearly). If the audio cannot be
measured (for example it is silent) the level is left alone and the log and the clip say it was
not normalized; the clip does not pretend otherwise. A video with no sound produces a clip with no
sound.

## Progress, retries and failures

- **Progress.** The encoder reports how much of the clip is done (`-progress`), mapped to a stage
  and percent: reading 0-8, cutting and encoding 8-80, checking 80-90, saving 90-100. The web
  app copies it into the row whenever the list is read, and maintenance does so for unattended
  clips.
- **Retried** (temporary): storage trouble, a killed FFmpeg, a size mismatch after upload.
- **Not retried** (the input is the problem): bad range, missing source, unreadable source,
  failed output checks, encoder error, timeout.
- **Reported.** Each failure has a code and a fixed plain explanation (`invalid_range`,
  `source_missing`, `source_unreadable`, `render_failed`, `output_invalid`, `storage_failed`,
  `render_timeout`). FFmpeg's own output may contain server paths, so it goes to the service log
  only. "Try again" on a failed clip reruns it with the same settings (new attempt number, same
  output files).
- **Timeout** is `RENDER_BASE_TIMEOUT_SECONDS` plus `RENDER_TIMEOUT_PER_CLIP_SECOND` per second
  of clip, and the FFmpeg process is killed on timeout or cancellation.
- **Cleanup.** Each job works in its own scratch folder that is removed on every outcome.
  Folders left by a killed process are removed by the processor's periodic sweep.
- **Processing log.** Timestamped entries (started, source details, range adjustments,
  normalization, checks passed or the check that failed, stored) are saved with the clip and shown
  under "Processing log".

## API

All routes need sign-in and only work on the caller's own projects; anything else is a 404.

| Route | Does |
| --- | --- |
| `GET /api/projects/{id}/renders` | Every clip with status, stage, progress, error, log, size and URLs |
| `POST /api/projects/{id}/renders` | Queue `suggestionIds` and/or `selectionIds` (up to 20), with `resolution`, `normalizeAudio`, `preset`. Returns each clip's id, whether it was reused, and any preset note |
| `GET /api/projects/{id}/renders/{renderId}` | One clip |
| `POST .../{renderId}/retry` | Run a failed clip again (409 if it is not failed) |
| `DELETE .../{renderId}` | Delete the clip and both files (409 while it is rendering) |
| `GET .../{renderId}/video` | Redirect to a short-lived storage URL for playback; `?download` saves it as `{title}.mp4`. 404 until the clip is ready. Supports byte ranges |
| `GET .../{renderId}/thumbnail` | The same for the thumbnail |

Playback and download URLs are only present in the list while a clip is ready. Storage URLs
expire after six hours and are never stored.

## Tests

- `apps/processor/tests/test_render.py` (real FFmpeg): cuts start and end on the requested frame
  when the only keyframe is at 0 s; a flash and a beep at a known time stay together after cuts at
  several offsets; stream start and length agree; format, codecs and thumbnail; resolution cap,
  no upscaling, odd sizes, portrait; normalization and the silent-audio case; no-audio sources;
  progress; every kind of invalid range; malformed jobs; missing, damaged sources; encoder failure;
  timeout; five kinds of damaged output (truncated, wrong length, sound cut short, wrong codec,
  garbage) never stored; storage failure and size mismatch leave nothing behind and are retryable;
  retry overwrites the same files; scratch folders removed after every outcome.
- `apps/web/test/unit/presets.test.ts`: presets never pad, shorten only at a sentence end, keep
  the natural length otherwise.
- `apps/web/test/integration/render.test.ts` (`pnpm smoke`): web service, queue, processor,
  storage and PostgreSQL together, including a downloaded clip probed as H.264/AAC MP4, reuse,
  invalid timestamps, isolation between users, a failed job and its retry, and delete.
- Contract fixtures for the render payload and result are checked from TypeScript and Python.

## Limits

- One clip per job and no cancellation of a running render (delete after it finishes).
- Re-encoding takes CPU: `WORKER_CONCURRENCY` (default 2) clips render at once per processor.
  Raise it only with the cores to match, or run more processors.
- Sources with rotation metadata are rotated upright; HDR sources are not tone-mapped and may look
  flat; only the first audio track is kept.
- The sound/picture check uses container timing. Content-level sync is tested on the encoder, not
  re-measured on every clip.
- Rendered files stay in storage until deleted or the project is deleted permanently. There are
  no per-user storage quotas.
- Joining clips into one video is separate work. Captions, shapes and reframing are described in
  [captions.md](captions.md).
