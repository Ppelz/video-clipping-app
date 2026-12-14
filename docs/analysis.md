# Video analysis and clip suggestions

This is how a video becomes a ranked list of suggested clips: what runs, what is stored, how a
clip is scored, what it costs and how it fails. Setup is in [Provider setup](#provider-setup).

## What it does

One background job, `video.analyze`, runs in the processor after a video has been verified.

| Stage | Module | What happens |
| --- | --- | --- |
| Preparing | `analysis/audio.py` | FFmpeg extracts mono 16 kHz FLAC. Quiet audio is levelled. Long audio is cut into chunks (`TRANSCRIPTION_CHUNK_SECONDS`, default 600 s) at the pause nearest the target (within 60 s, or a quarter of the chunk length if shorter), else exactly at the target, with 3 s of overlap so no word is lost. Chunk offsets are kept, so every timestamp is relative to the whole video. |
| Transcribing | `analysis/transcription.py` | Each chunk goes to an OpenAI-compatible `/audio/transcriptions` endpoint (`verbose_json`, word and segment timestamps). Chunks are merged, then rebuilt into sentences. |
| Visual | `analysis/visual.py` | FFmpeg picks frames: scene changes (threshold 0.3, at least 2 s apart) topped up to roughly one frame per 15 s, never more than `VISION_MAX_FRAMES`. A vision model describes them in batches of 8. |
| Moments | `analysis/moments.py` | A language model chooses clips from the numbered sentences. Code validates, scores, deduplicates and ranks them. |
| Saving | web service | The result is written to PostgreSQL in one transaction. |

The three AI steps (transcription, vision, moment detection) are separate modules behind small
interfaces (`Models` in `analysis/pipeline.py`). Each can be replaced on its own: a different
speech service needs only a new `transcription.py` client, and a different model for moments is
an environment variable.

### Videos with no usable speech

A video with no audio track, or audio that is silent, finishes with the notice `no_audio` or
`no_speech`. No AI call is made and nothing is charged. If the model finds nothing that passes
validation the notice is `no_clips`.

## Transcription

- **Provider.** Any service that speaks the OpenAI transcription API and returns `verbose_json`.
  Groq's `whisper-large-v3-turbo` is the suggested choice. OpenAI's `whisper-1` and
  `gpt-4o-*transcribe*` models are scheduled to shut down on 2027-02-26, so do not build on them.
- **Language** is whatever the provider detects, stored per transcription.
- **Confidence** is `exp(avg_logprob)` per segment, when the provider reports it. Segments with
  `no_speech_prob > 0.8` and `avg_logprob < -1` are dropped as hallucinations on silence.
- **Speakers.** Labels are stored only if the provider returns a `speaker` field. Whisper itself
  does not, and labels from different chunks are not guaranteed to refer to the same person, so
  the app never relies on them to cut a clip.
- **Sentences** end at sentence punctuation, at a pause of 1.2 s or more, or after 25 s.

Stored in `transcriptions` (language, model, provider, duration, full text) and
`transcript_segments` (one row per sentence: start and end in ms, text, confidence, speaker, and
the words with their own times).

## Clip detection

The model sees the transcript as numbered sentences with times, plus short notes on what is on
screen. It answers with **sentence numbers**, not timestamps and not quotes. That is deliberate:

- A clip can only start and end on a sentence boundary, so it never begins or ends mid-sentence.
- The clip's transcript is copied from the real transcript, so the model cannot invent a quote.
- Times come from the transcript, not from the model's arithmetic.

Long transcripts are read in windows (24,000 characters, 10 sentences of overlap). The prompt asks
for a clear beginning, a developed middle and a payoff, for the speaker to be represented fairly,
and for `needs_context: true` (with a note) when a viewer might misread the clip alone. Transcript
and screen notes are wrapped in tags and treated as material to analyze, never as instructions.

Categories: Hook, Surprising, Opinion, Story, Educational, Revelation, Funny, Conclusion,
Question, Memorable (the ten kinds of moment the prompt asks for).

### Validation

Every suggestion is checked in code (`moments.py`). A suggestion that fails is dropped and counted
in `rejected` with its reason, so a bad model answer is visible rather than silent.

- start is before end, and both are inside the video's duration;
- duration is within the run's minimum and maximum (defaults 15 and 90 s, from `CLIP_MIN_SECONDS`
  and `CLIP_MAX_SECONDS`, overridable per run);
- boundaries sit on sentence boundaries (with 0.15 s lead-in and 0.3 s tail so speech is not
  clipped);
- a suggestion that overlaps a better one by more than 50% is a duplicate and is dropped; one that
  overlaps by more than 15% is kept and flagged "Overlaps #N";
- at most `CLIP_MAX_COUNT` (default 10) are kept;
- every suggestion belongs to the source video it was found in.

## Scoring

The model rates seven criteria from 0 to 10. **The code, not the model, turns them into the 0 to
100 score**, so the method is fixed, documented and the same for every clip.

| Criterion | Weight | Asks |
| --- | --- | --- |
| Hook | 25 | Do the first seconds make someone keep watching? |
| Retention | 20 | Will a viewer likely watch to the end? |
| Story | 15 | Is there a clear beginning, middle and end? |
| Standalone | 15 | Can it be understood without the rest of the video? |
| Information | 10 | Does the viewer learn something useful or new? |
| Emotion | 10 | Is there real feeling, tension or humour? |
| Visual | 5 | Does the picture add something (from frame notes)? |

```
score = round( sum(weight x rating) x 10 / sum(weights of rated criteria) ) - penalty
penalty = 15 if the model flagged needs_context, otherwise 0     (result limited to 0..100)
```

When there is no frame analysis, the visual criterion is left out and the other weights are
rescaled; it is not counted as zero. Clips are ranked by score, then by earlier start.

**The score is an AI estimate of how well a clip could hold attention. It is not a prediction of
views, shares or virality.** Different models rate differently, so compare scores within one
analysis, not across models. The method is versioned (`scoring_version`, now `1`); change the
weights only together with a new version.

## Prompts and versions

Prompts are files: `analysis/prompts/moments_v1.txt` and `visual_v1.txt`. Never edit a released
prompt. To change one, add `moments_v2.txt` and set `VERSIONS["moments"] = "v2"` in
`analysis/prompts/__init__.py`. The version is part of every cache key and is saved with each
analysis (`prompt_versions`), so old results stay explainable and a new version never reuses
answers made by an old one.

## Caching, retries and reruns

- **Cache.** Model answers are saved in object storage under the project's folder
  (`analysis/*.json`), keyed by a digest of the model, prompt version and inputs. A retry or a
  rerun with the same settings reuses transcript chunks, frame descriptions and moment answers, so
  it costs nothing for what was already done.
- **Retries.** The job tries up to 4 times with exponential backoff (30 s base). Rate limits and
  provider outages are retried; a rejected request, a bad key or an invalid answer is not, and
  fails with a plain explanation. A failed vision step does not fail the analysis: it continues
  without visual scores (`visionFailed`).
- **Resume.** A retry continues from the cache, so a failure in the last stage does not repeat
  transcription.
- **Duplicate prevention.** A database index allows only one pending or running analysis per
  video, and the job id is `analyze-{analysisId}`. Starting a second run while one is active
  returns a conflict.
- **Reruns.** "Analyze again" creates a new analysis. Earlier suggestions stay until the new run
  succeeds. "Fresh run" (`fresh: true`) bypasses the model cache but still reuses transcript
  chunks, because the same audio gives the same transcript.
- **Auto-analysis.** With `ANALYSIS_AUTO=true` (default) every verified video is analyzed, but
  only when the AI services are configured. Videos longer than `ANALYSIS_MAX_MINUTES` (180) are
  not analyzed.

## Cost and usage tracking

Every model call is recorded in `ai_usage`: kind (transcription, vision, moments), provider,
model, tokens or audio seconds, cached or not, and an estimated cost. Usage is saved even when a
run fails, and idempotently (keyed by project and call), so a retried job is not charged twice.
The project page shows the total calls and cost.

Prices are not hard-coded because they change. Set `TRANSCRIPTION_COST_PER_HOUR`,
`LLM_INPUT_COST_PER_MTOK` and `LLM_OUTPUT_COST_PER_MTOK` to your provider's current prices; if
unset, calls are counted and the cost shows as unknown. Costs are estimates from those numbers,
not a bill.

## Provider setup

Set these in the root `.env` (see `.env.example`). Leave `TRANSCRIPTION_*` and `LLM_*` empty to
turn analysis off; the rest of the app is unaffected and the project page says analysis isn't
set up.

```
# Transcription (Groq, suggested)
TRANSCRIPTION_BASE_URL=https://api.groq.com/openai/v1
TRANSCRIPTION_API_KEY=...
TRANSCRIPTION_MODEL=whisper-large-v3-turbo

# Moments and frames, Anthropic
LLM_PROVIDER=anthropic
LLM_API_KEY=...
LLM_MODEL=<a model that accepts images and structured output>

# or any OpenAI-compatible chat API
# LLM_PROVIDER=openai
# LLM_BASE_URL=https://api.openai.com/v1
```

Notes:

- API keys exist only in the processor's environment. The web app asks the processor
  (`GET /capabilities`) which model names are configured, never the keys.
- The provider's upload size limit applies per chunk. Lower `TRANSCRIPTION_CHUNK_SECONDS` if a
  provider rejects the file as too large.
- `VISION_MODEL` can name a cheaper model for frames; `VISION_ENABLED=false` skips frame analysis.
- Frames are sent to the model provider. Do not enable this for videos you may not share with it.

## API

All routes require sign-in and only work on the caller's own projects.

| Route | Does |
| --- | --- |
| `GET /api/projects/{id}/analysis` | Status, progress, ranked suggestions, cost and capabilities. |
| `POST /api/projects/{id}/analysis` | Start or rerun (202). Optional `fresh`, `minClipSeconds`, `maxClipSeconds`, `maxClips`. 409 if one is running or the video isn't ready, 503 if the processor is unreachable or AI isn't configured. |
| `POST /api/projects/{id}/analysis/suggestions/{suggestionId}` | Copy a suggestion into the project's clips (safe to repeat). |
| `GET /api/projects/{id}/transcript?cursor=` | Transcript sentences, 50 per page, with a cursor for the next page. |

The payload and result shapes are zod schemas in `packages/shared/src/analysis.ts`, mirrored by
pydantic models in the processor and checked against the same JSON fixtures in both languages.

## Testing

- Processor (`apps/processor/tests/test_analysis.py`): the whole pipeline with real FFmpeg and
  stand-in model servers, including caching, retry and resume after a failure, a refused vision
  call, silent and no-audio videos, chunking, validation, scoring and prompt-injection tags.
- Shared: contract fixtures in TypeScript and Python.
- Web integration (`pnpm smoke`, `test/integration/analysis.test.ts`): web service, queue,
  processor, FFmpeg, storage and PostgreSQL together, against `apps/processor/tests/stub_ai_server.py`.
  The tests skip themselves unless the processor reports model names beginning `stub-`, so they can
  never spend money. To run them:

  ```bash
  cd apps/processor
  .venv/bin/python tests/stub_ai_server.py 8765 &
  TRANSCRIPTION_BASE_URL=http://127.0.0.1:8765/v1 TRANSCRIPTION_MODEL=stub-whisper \
  LLM_PROVIDER=openai LLM_BASE_URL=http://127.0.0.1:8765/v1 LLM_MODEL=stub-llm \
  .venv/bin/python -m processor
  ```

## Limits

- **Suggestion quality is unverified with real models.** The stub's answers are canned. Judge
  quality on your own videos and adjust the prompt (as a new version).
- Speech only: music, silence and on-screen text without speech give weak results.
- Frame analysis sees a few frames, not motion.
- Speaker labels depend on the provider and are not consistent across chunks.
- A transcript is as accurate as the speech model; names and jargon are often wrong.
- Suggested clips are not rendered here. Rendering is a separate phase.
