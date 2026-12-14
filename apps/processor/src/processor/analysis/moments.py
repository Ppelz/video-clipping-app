"""Finds candidate clips with a language model, then validates and ranks them in code."""

from typing import Annotated

from pydantic import BaseModel, Field

from ..contracts import (
    AnalysisOptions,
    Category,
    ClipSuggestion,
    Rejected,
    Scores,
    Sentence,
    VisualObservation,
)
from . import prompts
from .llm import LanguageModel, Tokens, generate_valid
from .scoring import score

WINDOW_CHARS = 24_000
OVERLAP_SENTENCES = 10
LEAD_SECONDS = 0.15
TAIL_SECONDS = 0.3
# Of the shorter clip: above the first it is a duplicate, above the second it is flagged.
DUPLICATE_OVERLAP = 0.5
NOTABLE_OVERLAP = 0.15

Rating = Annotated[int, Field(ge=0, le=10)]


class Ratings(BaseModel):
    hook: Rating
    emotion: Rating
    information: Rating
    story: Rating
    standalone: Rating
    retention: Rating
    visual: Rating


class Candidate(BaseModel):
    start_sentence: int
    end_sentence: int
    title: str
    hook: str
    opening_text: str
    category: Category
    reason: str
    scores: Ratings
    needs_context: bool
    context_note: str


class Candidates(BaseModel):
    clips: list[Candidate]


def windows(lines: list[str], limit: int = WINDOW_CHARS) -> list[range]:
    """Overlapping ranges of sentence indexes, each small enough for one request."""
    result: list[range] = []
    start = 0
    while start < len(lines):
        end, size = start, 0
        while end < len(lines) and (end == start or size + len(lines[end]) <= limit):
            size += len(lines[end]) + 1
            end += 1
        result.append(range(start, end))
        if end == len(lines):
            break
        start = max(end - OVERLAP_SENTENCES, start + 1)
    return result


def transcript_lines(sentences: list[Sentence], visual: list[VisualObservation]) -> list[str]:
    """One line per sentence, with screen notes placed before the sentence they precede."""
    notes = sorted(visual, key=lambda v: v.time)
    lines, index = [], 0
    for number, sentence in enumerate(sentences):
        before = ""
        while index < len(notes) and notes[index].time <= sentence.end:
            note = notes[index]
            text = f' Text: "{note.on_screen_text}".' if note.on_screen_text else ""
            before += f"(screen at {note.time:.0f}s: {note.description}{text})\n"
            index += 1
        speaker = f"{sentence.speaker}: " if sentence.speaker else ""
        # Angle brackets are removed so spoken text cannot close the transcript tag.
        said = sentence.text.replace("<", "(").replace(">", ")")
        lines.append(
            f"{before.replace('<', '(').replace('>', ')')}"
            f"[{number}] {sentence.start:.1f}-{sentence.end:.1f}s {speaker}{said}"
        )
    return lines


async def find_candidates(
    model: LanguageModel,
    lines: list[str],
    window: range,
    options: AnalysisOptions,
    language: str | None,
) -> tuple[list[Candidate], Tokens]:
    request = (
        f"Transcript language: {language or 'unknown'}.\n"
        f"Choose up to {options.max_clips} clips, each between "
        f"{options.min_clip_seconds:g} and {options.max_clip_seconds:g} seconds long.\n"
        "<transcript>\n" + "\n".join(lines[i] for i in window) + "\n</transcript>"
    )
    answer, tokens = await generate_valid(model, prompts.load("moments"), [request], Candidates)
    # Only sentences the model was shown count.
    return [
        c for c in answer.clips if c.start_sentence in window and c.end_sentence in window
    ], tokens


def _bounds(
    sentences: list[Sentence], first: int, last: int, duration: float
) -> tuple[float, float]:
    """A little breathing room that never reaches into a neighbouring sentence."""
    floor = sentences[first - 1].end if first > 0 else 0.0
    ceiling = sentences[last + 1].start if last + 1 < len(sentences) else duration
    start = max(sentences[first].start - LEAD_SECONDS, min(floor, sentences[first].start))
    end = min(sentences[last].end + TAIL_SECONDS, max(ceiling, sentences[last].end))
    return round(max(start, 0.0), 3), round(min(end, duration), 3)


def _overlap(a: ClipSuggestion, b: ClipSuggestion) -> float:
    shared = min(a.end_time, b.end_time) - max(a.start_time, b.start_time)
    return max(shared, 0.0) / min(a.duration, b.duration)


def validate_and_rank(
    candidates: list[Candidate],
    sentences: list[Sentence],
    duration: float,
    options: AnalysisOptions,
    *,
    has_visual: bool,
) -> tuple[list[ClipSuggestion], Rejected]:
    rejected = Rejected()
    clips: list[ClipSuggestion] = []
    for item in candidates:
        first, last = item.start_sentence, item.end_sentence
        if not (0 <= first <= last < len(sentences)) or not item.title.strip():
            rejected.invalid += 1
            continue
        start, end = _bounds(sentences, first, last, duration)
        if end <= start:
            rejected.invalid += 1
        elif end - start < options.min_clip_seconds:
            rejected.too_short += 1
        elif end - start > options.max_clip_seconds:
            rejected.too_long += 1
        else:
            ratings = item.scores.model_dump()
            if not has_visual:
                ratings["visual"] = None
            scores = Scores(**ratings)
            note = item.context_note.strip() or "May need more context to be understood."
            clips.append(
                ClipSuggestion(
                    rank=1,
                    title=item.title.strip()[:120],
                    hook=item.hook.strip()[:500],
                    start_time=start,
                    end_time=end,
                    duration=round(end - start, 3),
                    # Taken from the transcript, never from the model, so it cannot misquote.
                    transcript=" ".join(s.text for s in sentences[first : last + 1]),
                    category=item.category,
                    engagement_score=score(scores, needs_context=item.needs_context),
                    reason=item.reason.strip()[:600],
                    opening_text=item.opening_text.strip()[:160],
                    scores=scores,
                    context_note=note[:400] if item.needs_context else None,
                    overlaps_rank=None,
                )
            )

    kept: list[ClipSuggestion] = []
    for clip in sorted(clips, key=lambda c: (-c.engagement_score, c.start_time, c.end_time)):
        if any(_overlap(clip, other) > DUPLICATE_OVERLAP for other in kept):
            rejected.duplicate += 1
            continue
        if len(kept) == options.max_clips:
            break
        overlapping = next((o for o in kept if _overlap(clip, o) > NOTABLE_OVERLAP), None)
        kept.append(
            clip.model_copy(
                update={
                    "rank": len(kept) + 1,
                    "overlaps_rank": overlapping.rank if overlapping else None,
                }
            )
        )
    return kept, rejected
