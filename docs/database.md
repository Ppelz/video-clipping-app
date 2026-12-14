# Database

PostgreSQL, accessed through Prisma. Supabase Auth owns identities and passwords; this database
holds application data only. Schema: `apps/web/prisma/schema.prisma`.

## Relationships

```
User 1─1 Profile
User 1─1 Subscription
User 1─* UsageRecord *─0..1 Project
User 1─* Project
Project 1─1 SourceVideo 1─0..1 VideoMetadata
                        1─* Transcription 1─* TranscriptSegment
                        1─* VideoAnalysis 1─* SuggestedClip
Project 1─* ClipComposition 1─* ClipSelection *─0..1 SuggestedClip
                            1─* Export
Project 1─* ProcessingJob
VideoAnalysis *─0..1 Transcription
```

| Table | Holds | Written today |
| --- | --- | --- |
| `users` | Supabase user id and email | yes |
| `profiles` | Display name and editing defaults | yes |
| `projects` | Title, processing status, soft-delete time | yes |
| `source_videos` | File name, size, storage keys, origin, link, verification time | yes |
| `video_metadata` | Duration, dimensions, codecs, audio details | yes |
| `clip_compositions` | An ordered set of clips and its export setting | yes, one per project |
| `clip_selections` | One clip: trim, order, shape, caption settings and framing (JSON) | yes |
| `processing_jobs` | Lasting record of import and processing jobs | yes |
| `subscriptions` | Plan, status, period, provider references, pending downgrade | a free row per user |
| `plans` | The three plans: price, Paystack plan code, limits (JSON) | seeded by the migration; no user data |
| `payments` | One row per checkout or renewal charge, with status and reason | yes |
| `billing_events` | Every verified webhook delivery, keyed by a hash of its body | no user data; not shown to users |
| `usage_records` | Idempotent ledger of uploads, minutes, analyses, clips, renders and exports | yes |
| `transcriptions`, `transcript_segments` | Speech to text | not yet: no engine |
| `video_analyses`, `suggested_clips` | AI analysis results | not yet: no engine |
| `exports` | Joined exports | not yet |

A project has at most one source video (unique `source_videos.project_id`). A source video can
have many analyses, so analysis can be re-run without losing earlier results.

## Analysis tables

- `video_analyses`: one row per run for a source video. Status, stage, progress, language, models,
  prompt and scoring versions, options, notice (`no_audio`, `no_speech`, `no_clips`), rejected
  suggestions with reasons, and the error if it failed. A partial unique index allows one
  `PENDING` or `RUNNING` run per video.
- `transcriptions` and `transcript_segments`: the transcript, one row per timed sentence, with
  confidence, optional speaker and word timings (`words`, JSON).
- `suggested_clips`: ranked suggestions (`rank` is unique within a run) with times, score, the
  seven 0 to 10 ratings (`scores`), hook, reason, opening text, category, transcript, context note,
  the rank it overlaps, and `source_video_id`. Deleting a video removes all of it.
- `ai_usage`: one row per paid model call. `idempotency_key` is unique, so a retried job cannot
  record a call twice. Rows outlive a deleted project (the project link is set to null).

## Clip renders

`clip_renders` has one row per rendered clip: a snapshot of the requested times, size and volume
setting, status, stage, progress, attempt number, the stored keys and verified facts (size,
duration, dimensions, codecs), a failure code and message, and the processing log (JSON). A
partial unique index allows one unfinished render per video, range and settings. Links to the
suggestion and the user's clip are set to null if those are deleted; deleting the video deletes
its renders (the files go with the project folder).

Phase 8 (migration `20261209000000_captions_formats`) adds to `clip_selections` the JSON columns
`caption_settings` and `framing`, and to `clip_renders` the requested `format` (JSON), its
`format_hash` (`plain` when no format was asked for), `preview`, `caption_cues` and `framing_used`.
The unfinished-render index now includes `format_hash` and `preview`, so the same range can render
in several formats at once. Previews are hidden from lists and removed after 30 minutes. Legacy
caption styles are mapped: clean to minimal, boxed to podcast, bold to bold-creator.

## Exports

`exports` has one row per output file: the settings as asked, a snapshot of the clips, a
`request_hash` (a unique partial index stops two identical unfinished exports), stage, progress,
attempt, stored keys, verified facts (size, duration, dimensions, codecs), failure code and
message, log, expiry, `files_removed_at` and download counters. Separate-file exports of one
request share a `batch_id`. Migration `20261210000000_exports` has no down migration.
See [exports.md](exports.md).

## Ownership and isolation

- `projects.user_id` is the root of ownership. Everything below a project is reached through it.
- Every service function takes the signed-in user's id and puts it in the query. Another user's
  row is reported as "not found", never "forbidden".
- The id comes from the verified Supabase session on the server, never from the request.
- Nothing depends on the interface hiding a control.
- Row level security is enabled on every table with **no policies**. If the database is reachable
  through an HTTP data API (as a Supabase database is), that API can read nothing. The app must
  connect as the role that owns the tables (the one that ran the migrations). Another role would
  see no rows. These rules do not separate users from each other; the application does that.
- A new table needs `ENABLE ROW LEVEL SECURITY` in its migration. A test checks this.

One rule the database cannot express: a `clip_selections.suggested_clip_id` must belong to the
same project as its composition. Nothing writes that column yet. Code that does must check it.

## Deletion

| Action | Effect |
| --- | --- |
| Delete a project | Sets `deleted_at`. Hidden everywhere, files and clips kept, can be restored |
| Delete permanently | Removes stored objects, then the project and everything under it |
| Cancel an upload | Removes the unfinished project permanently |
| Delete a composition | Sets `deleted_at`. The last one cannot be deleted |
| Remove a user row | Cascades to everything the user owns, but **not** stored objects |

Usage records survive project deletion (`project_id` becomes null). There is no automatic purge of
deleted projects and no account deletion screen yet.

## Consistency

- Every table has `created_at` and `updated_at` (`timestamptz`). Ids are UUIDs.
- Check constraints: clip and segment ranges, non-negative sizes and usage. They are written in
  the migration SQL, because Prisma's schema cannot express them.
- Transactions: first-visit user records, project creation, accepting an upload, recording probe
  results, saving clips, deleting a composition (serializable).
- Concurrency: status changes are conditional updates; clip saves check the composition
  `version`; usage records have a unique `idempotency_key` so retries are not counted twice.

## Indexes

| Index | Serves |
| --- | --- |
| `projects (user_id, deleted_at, created_at, id)` | A user's project list, paginated |
| `clip_selections (composition_id, position)` | Loading clips in order |
| `transcript_segments (transcription_id, position)` unique | Paging a transcript |
| `suggested_clips (analysis_id, rank)` unique | Best suggestions first |
| `exports (composition_id, created_at)` | Export history |
| `processing_jobs (project_id, created_at)`, `(status)` | Job history and monitoring |
| `usage_records (user_id, kind, created_at)` | Usage totals |

The rest cover foreign keys and unique references.

## Pagination

`server/pagination.ts`: cursor based, 20 rows by default, 100 at most. Results are
`{ items, nextCursor }`. Used for projects, compositions, transcript segments, suggestions,
exports and jobs. Clips of one composition are not paginated (capped at 100 on save).

## Migrations

| Command | Use |
| --- | --- |
| `pnpm db:migrate` | Create a migration after editing the schema |
| `pnpm db:deploy` | Apply migrations |

`20261205023000_data_model` moves Phase 2 data into the new tables (preferences, video details,
clips and usage). `migration.test.ts` checks this on a scratch database. It has no down
migration, so **back up a database you care about first**.

`20261211000000_billing` renames the plan names (`CREATOR` to `PRO`, `STUDIO` to `BUSINESS`),
adds `plans`, `payments`, `billing_events`, subscription columns for the provider and a booked
downgrade, and new usage kinds. It seeds the three plans. No down migration. See
[billing.md](billing.md).

`20261206000000_ingestion` adds import and verification columns and marks existing videos as
verified. Their files are moved with `storage:import` (see the README).

## Tests

`pnpm smoke` runs them against a real PostgreSQL. The migration test creates and drops a
temporary database, so the role needs `CREATEDB`. Run it against development databases only.
