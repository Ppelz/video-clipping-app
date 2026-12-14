# Captions, formats and reframing

Phase 8. Every clip can be exported in a chosen shape (9:16, 16:9, 1:1, 4:5) with captions burned
into the picture. Everything here is done by FFmpeg in the final render, so what you export is
what the settings say. The editor's preview is an approximation; **Preview export** renders a real
six-second sample with the same code as the final export.

## How a render uses the settings

1. The web app turns a clip (or a suggestion) into explicit **format settings**: aspect, framing
   and caption settings. Presets are resolved to full values in `packages/shared`, so the
   processor never interprets a preset name.
2. The render job carries those settings and, when captions are on, the transcript words that
   overlap the clip.
3. The processor builds an ASS subtitle file, a crop or blur filter graph, and runs one FFmpeg
   encode with libass (`ass=captions.ass:fontsdir=fonts`). Both are written to the scratch folder
   and FFmpeg runs there, so no path needs escaping.
4. The result is checked (size, duration, codecs, exact output dimensions) before it is stored.
   The result also records the number of caption cues and the framing actually used.

## Captions

Source: the stored transcript. **Captions need a transcript**; a clip from a video that was not
analysed gets a clear refusal (HTTP 409), never a silent export without captions.

| Mode | What appears |
| --- | --- |
| Word by word | Groups of one to eight words (setting), each shown while it is spoken |
| Sentence | Up to two lines per sentence, wrapped to the characters-per-line setting |
| Highlighted words | One event per word; the spoken word takes the highlight colour |
| Karaoke fill | The line fills with the highlight colour as each word is spoken (`\kf`) |

- **Automatic punctuation**: sentence text is aligned to the word timings, then capitals follow
  sentence ends, a lone "i" becomes "I" and a final full stop is added. Turn it off for the
  provider's words verbatim.
- **Highlighted keywords**: your own list (up to 30), plus optionally numbers, capitalised words
  mid-sentence and long uncommon words (at most one in five). In karaoke mode the fill colour
  already carries the highlight, so keywords are not coloured separately.
- **Timing**: an offset of up to two seconds either way. Captions stay on screen briefly after the
  last word (0.35 s), a pause longer than 0.8 s ends a line, and no caption shows for less than
  0.4 s.
- **Position and safe margins**: top, middle or bottom plus an offset (percent of the picture
  height). In tall formats captions stay clear of the areas the social apps cover with buttons
  and text (9:16: 10 % top, 14 % bottom; 4:5: 5 % and 8 %; others 5 % and 6 %).
- **Missing word times**: if the provider returned sentences without word timings, word times are
  estimated in proportion to word length and a warning is logged. Synchronisation is then only as
  good as the sentence times.

### Presets and customising

Minimal, Modern, Bold creator, Podcast, Highlighted words, Karaoke and Professional subtitles each
set every option below to a distinct look. Choosing one fills the controls; changing any control
keeps the rest, and the clip then stores its own explicit settings.

Font (Inter, Anton, Archivo Black, DejaVu Sans, DejaVu Serif), bold, capitals, size, text colour,
highlight colour, background colour and strength, outline colour and width, shadow, position,
offset, words per caption, characters per line and timing.

- Sizes are percentages of the **output** height, outline and shadow are percentages of the font
  size, so a style looks the same at 480p and 1080p.
- A background box **replaces the outline** (an ASS limitation of box mode).
- Fonts ship with the processor in `apps/processor/fonts/` with their licences (OFL for Anton and
  Archivo Black, the Inter licence, the DejaVu licence). A missing font fails the render with
  `captions_failed` rather than substituting another; a test proves the bundled files are used
  even when the system has no fonts.

## Shapes

| Shape | Use | Output size |
| --- | --- | --- |
| 9:16 | TikTok, Reels, Shorts | short edge up to 1080 (720, 480 by the resolution choice) |
| 16:9 | YouTube, landscape | same rule |
| 1:1 | Square posts | same rule |
| 4:5 | Instagram feed | same rule |
| Original | The source's own shape | Phase 6 behaviour (height cap) |

The output is sized by its **short edge** and never enlarged: a 1280×720 source exported as 9:16
at "up to 480p" is 404×718, the largest 9:16 rectangle that fits. A source that already has the
target shape (within 1 %) is not cropped.

## Reframing

| Mode | Behaviour |
| --- | --- |
| Follow the main person | Finds the most prominent face and moves the crop to keep it in view |
| Centre | Fixed crop on the middle |
| Choose the position | Fixed crop at the point you set (drag the picture or use sliders) |
| Whole picture on a blurred background | Nothing is cropped; the picture sits on a blurred, enlarged copy of itself, at the vertical position you set |

How "follow" works: the clip is sampled at two frames per second (at most 600 samples, 480 px
wide), faces are found with OpenCV's Haar cascade, detections are joined into tracks, and the
largest face that persists for at least 15 % of the clip is the subject. A smoothed camera path
(10 % dead band, limited speed, so it does not jitter) is reduced to at most 40 keyframes and
written as an FFmpeg crop expression.

**This is not an active-speaker detector.** It follows the most prominent face, which in a
single-speaker talk is the speaker; in an interview it may follow the wrong person. Use *Choose
the position* in that case. If no face is found, or the detector fails, the crop stays at the
focus point, the render's framing is reported as "Centre", and a warning is logged. Haar cascades
are weak on profile views, small faces and poor light; they were tested on a still photograph and
synthetic footage only.

## Using it

- **Editor**: aspect, framing and caption controls per clip, a live approximation (CSS) of the
  crop and captions, drag to position, and **Preview export** for the real thing. Save before
  previewing; the preview uses what is saved.
- **Rendered clips panel**: shape, framing and caption style for suggestions. Clips added in the
  editor always render with their saved settings.
- A preview is a normal render at 480p, up to six seconds from the playhead, one clip at a time.
  It is hidden from the list, replaced by the next preview and removed after 30 minutes by the
  maintenance run.
- Asking for the same clip with the same format again reuses the existing file; a different format
  renders again.

## Setup

- FFmpeg must include **libass** (Debian/Ubuntu `ffmpeg` does).
- New Python dependencies in the processor: `opencv-python-headless` (4.x) and `numpy`.
- `CAPTION_FONT_DIRECTORY` (optional) overrides where fonts are loaded from; the Docker image sets
  it to `/app/fonts`.
- Database: migration `20261209000000_captions_formats` (see [database.md](database.md)).
  Existing caption styles map clean→minimal, boxed→podcast, bold→bold-creator.

## Tests

- `apps/processor/tests/test_captions.py`: punctuation alignment, estimated times, keyword rules,
  grouping, pauses, two-line wrapping, ASS timing and colours, positions and safe margins.
- `apps/processor/tests/test_reframe.py`: crop geometry for every shape, same-shape detection,
  blur canvas, track building, camera path smoothing, keyframe simplification, filter graphs.
- `apps/processor/tests/test_format_render.py` (real FFmpeg, pixel-level): exact output sizes;
  caption pixels appear at the cue time and not before or after (synchronisation); position top,
  middle and bottom; text, highlight, background, outline and shadow colours in the output;
  centre, manual and tracked crops contain the expected picture content; blur fills the frame;
  a subject that walks across the picture stays in view; no face falls back and says so; bundled
  fonts are used.
- `packages/shared/test/format.test.ts`, `apps/web/test/unit/clip-format.test.ts`: presets,
  validation, the TypeScript crop geometry is checked against the Python results through shared
  fixtures (`crop-cases.json`).
- `apps/web/test/integration/captions.test.ts` (`pnpm smoke`): captions refused without a
  transcript, settings saved, invalid settings rejected, **captions present in the exported file
  (pixel check)**, reuse by format, preview lifecycle and expiry.
- The Chromium run covers choosing a preset and customisation, aspect, manual position, a 9:16
  suggestion render of the right shape, and a real preview export.

## Not verified

- Real footage: faces in varied light and angles, several people, fast motion, phone video.
- Caption quality with a real transcription provider's word timings (tested with stand-ins and
  synthetic timings).
- Other languages and right-to-left or complex scripts: the bundled fonts cover Latin text only.
- The processor Docker image (fonts copied, OpenCV installed) was not built.
- Render speed with captions and tracking on production hardware.
