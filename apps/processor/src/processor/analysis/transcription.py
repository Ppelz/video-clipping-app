"""Speech to text, and turning its output into timed sentences."""

import difflib
import math
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

import httpx2
from pydantic import BaseModel

from ..config import Settings
from ..contracts import Sentence, Word
from .errors import AiError
from .http import post

# A pause this long, or a sentence this long, ends a sentence even without punctuation.
PAUSE_SECONDS = 1.2
MAX_SENTENCE_SECONDS = 25.0
# Full stops, question and exclamation marks (also CJK ones), then any closing quotes.
_ENDS_SENTENCE = re.compile("[.!?\u2026\u3002\uff01\uff1f]['\"\u201d\u2019)\\]]*$")


class RawWord(BaseModel):
    start: float
    end: float
    text: str
    confidence: float | None = None
    speaker: str | None = None


class RawSegment(BaseModel):
    start: float
    end: float
    text: str
    confidence: float | None = None
    speaker: str | None = None


class ChunkTranscript(BaseModel):
    language: str | None
    words: list[RawWord]
    segments: list[RawSegment]


class Transcriber(Protocol):
    provider: str
    model: str

    async def transcribe(self, audio: Path) -> ChunkTranscript: ...


def parse_response(body: dict[str, Any]) -> ChunkTranscript:
    """Reads the `verbose_json` format."""
    if not isinstance(body.get("segments"), list):
        raise AiError(
            "ai_invalid_response",
            "The transcription service returned no timestamps. Use a model that supports them.",
        )
    segments = []
    for item in body["segments"]:
        logprob = item.get("avg_logprob")
        # Whisper's own sign of text invented over silence.
        if item.get("no_speech_prob", 0) > 0.8 and (logprob or 0) < -1:
            continue
        text = str(item.get("text", "")).strip()
        if text:
            segments.append(
                RawSegment(
                    start=max(0.0, float(item["start"])),
                    end=max(0.0, float(item["end"])),
                    text=text,
                    confidence=None if logprob is None else round(math.exp(min(logprob, 0)), 3),
                    speaker=item.get("speaker"),
                )
            )
    words = [
        RawWord(
            start=max(0.0, float(w["start"])),
            end=max(0.0, float(w["end"])),
            text=str(w.get("word", w.get("text", ""))).strip(),
            confidence=w.get("probability", w.get("confidence")),
            speaker=w.get("speaker"),
        )
        for w in body.get("words") or [w for s in body["segments"] for w in s.get("words") or []]
        if str(w.get("word", w.get("text", ""))).strip() and "start" in w and "end" in w
    ]
    return ChunkTranscript(language=body.get("language"), words=words, segments=segments)


class OpenAICompatibleTranscriber:
    provider = "openai-compatible"

    def __init__(
        self, client: httpx2.AsyncClient, base_url: str, key: str | None, model: str
    ) -> None:
        self._client, self._url, self._key, self.model = client, base_url.rstrip("/"), key, model

    async def transcribe(self, audio: Path) -> ChunkTranscript:
        body = await post(
            self._client,
            f"{self._url}/audio/transcriptions",
            service="transcription",
            headers={"Authorization": f"Bearer {self._key}"} if self._key else {},
            data={
                "model": self.model,
                "response_format": "verbose_json",
                "timestamp_granularities[]": ["word", "segment"],
                "temperature": "0",
            },
            files={"file": (audio.name, audio.read_bytes(), "audio/flac")},
        )
        return parse_response(body)


def transcriber(settings: Settings, client: httpx2.AsyncClient) -> Transcriber:
    if not settings.transcription_configured:
        raise AiError("ai_not_configured", "No transcription service is configured.")
    assert settings.transcription_base_url and settings.transcription_model  # noqa: S101
    key = settings.transcription_api_key
    return OpenAICompatibleTranscriber(
        client,
        settings.transcription_base_url,
        key.get_secret_value() if key else None,
        settings.transcription_model,
    )


@dataclass(frozen=True)
class Offset:
    transcript: ChunkTranscript
    start: float
    end: float


def merge(chunks: list[Offset]) -> ChunkTranscript:
    """Shift each chunk to video time and drop what the next chunk's overlap repeats."""
    words: list[RawWord] = []
    segments: list[RawSegment] = []
    languages: dict[str, float] = {}
    for index, chunk in enumerate(chunks):
        last = index == len(chunks) - 1

        def keep[T: (RawWord, RawSegment)](item: T) -> T | None:
            middle = chunk.start + (item.start + item.end) / 2  # noqa: B023
            if middle >= chunk.end and not last:  # noqa: B023
                return None
            return item.model_copy(
                update={
                    "start": round(chunk.start + item.start, 3),  # noqa: B023
                    "end": round(chunk.start + item.end, 3),  # noqa: B023
                }
            )

        words += [kept for w in chunk.transcript.words if (kept := keep(w))]
        segments += [s2 for s in chunk.transcript.segments if (s2 := keep(s))]
        if language := chunk.transcript.language:
            languages[language] = languages.get(language, 0) + chunk.end - chunk.start
    return ChunkTranscript(
        language=max(languages, key=lambda k: languages[k]) if languages else None,
        words=words,
        segments=segments,
    )


def _plain(text: str) -> str:
    return re.sub(r"[^\w]", "", text.lower())


def _punctuate(words: list[RawWord], text: str) -> list[str]:
    """Word timings often lack punctuation; borrow it from the segment's text."""
    tokens = text.split()
    texts = [w.text for w in words]
    matcher = difflib.SequenceMatcher(
        a=[_plain(t) for t in texts], b=[_plain(t) for t in tokens], autojunk=False
    )
    for block in matcher.get_matching_blocks():
        for i in range(block.size):
            texts[block.a + i] = tokens[block.b + i]
    return texts


def _clean(words: list[RawWord], segments: list[RawSegment]) -> list[RawWord]:
    """Words with punctuation, speakers and confidence, in time order."""
    out: list[RawWord] = []
    pending = sorted(words, key=lambda w: w.start)
    index = 0
    for number, segment in enumerate(segments):
        inside = []
        limit = segments[number + 1].start if number + 1 < len(segments) else math.inf
        while index < len(pending) and (pending[index].start + pending[index].end) / 2 < limit:
            inside.append(pending[index])
            index += 1
        for word, text in zip(inside, _punctuate(inside, segment.text), strict=True):
            out.append(
                word.model_copy(
                    update={
                        "text": text,
                        "speaker": word.speaker or segment.speaker,
                        "confidence": word.confidence
                        if word.confidence is not None
                        else segment.confidence,
                    }
                )
            )
    return out + pending[index:]


def sentences(transcript: ChunkTranscript) -> list[Sentence]:
    """Group words (or, without word timings, segments) into sentences."""
    segments = sorted(transcript.segments, key=lambda s: s.start)
    has_words = bool(transcript.words)
    units: list[RawWord] = (
        _clean(transcript.words, segments)
        if has_words
        else [
            RawWord(
                start=s.start,
                end=s.end,
                text=s.text,
                confidence=s.confidence,
                speaker=s.speaker,
            )
            for s in segments
        ]
    )
    result: list[Sentence] = []
    group: list[RawWord] = []

    def close() -> None:
        if not group:
            return
        known = [w.confidence for w in group if w.confidence is not None]
        start = max(group[0].start, result[-1].end if result else 0.0)
        result.append(
            Sentence(
                start=round(start, 3),
                end=round(max(group[-1].end, start), 3),
                text=" ".join(w.text for w in group),
                speaker=group[0].speaker,
                confidence=round(sum(known) / len(known), 3) if known else None,
                words=[
                    Word(start=w.start, end=w.end, text=w.text, confidence=w.confidence)
                    for w in group
                ]
                if has_words
                else [],
            )
        )
        group.clear()

    for unit in units:
        if group and (
            unit.start - group[-1].end >= PAUSE_SECONDS
            or unit.speaker != group[-1].speaker
            or unit.end - group[0].start > MAX_SENTENCE_SECONDS
        ):
            close()
        group.append(unit)
        if _ENDS_SENTENCE.search(unit.text):
            close()
    close()
    return result
