"""The words spoken inside a clip, on the clip's own clock, with punctuation restored.

Speech-to-text word lists are usually bare ("hello", "world") while the sentence text next to
them carries the capitals and punctuation. The two are aligned token by token so the words
keep their own times and gain the sentence's punctuation. Where a sentence has no word times
they are estimated from its length, and the caller is told so.
"""

import re
from dataclasses import dataclass
from difflib import SequenceMatcher

from ..contracts import TranscriptSentence, TranscriptWord


@dataclass(frozen=True)
class Word:
    """Seconds from the start of the clip."""

    start: float
    end: float
    text: str


@dataclass(frozen=True)
class SpokenWords:
    words: list[Word]
    # Plain statements for the processing log (estimated timing, nothing spoken, ...).
    notes: list[str]


_EDGE = re.compile(r"^[\W_]+|[\W_]+$")
_SENTENCE_END = re.compile(r"[.!?…]['\")\]]*$")


def normalize(token: str) -> str:
    """The token without punctuation or case, for comparing spellings."""
    return _EDGE.sub("", token).casefold()


def _estimate(sentence: TranscriptSentence) -> list[TranscriptWord]:
    """Spread the sentence's words over its time by length. Only used when no word times exist."""
    tokens = sentence.text.split()
    span = max(0, sentence.end_ms - sentence.start_ms)
    weights = [len(normalize(t)) + 1 for t in tokens]
    total = sum(weights)
    if not tokens or total == 0 or span == 0:
        return []
    words: list[TranscriptWord] = []
    cursor = 0.0
    for token, weight in zip(tokens, weights, strict=True):
        begin = sentence.start_ms + round(span * cursor / total)
        cursor += weight
        finish = sentence.start_ms + round(span * cursor / total)
        words.append(TranscriptWord(start_ms=begin, end_ms=max(begin, finish), text=token))
    return words


def restore_text(words: list[TranscriptWord], sentence_text: str) -> list[str]:
    """Each word's text with the punctuation and capitals the sentence text has for it.

    Matches by spelling, so a word the sentence text spells differently keeps its own text.
    """
    own = [w.text for w in words]
    tokens = sentence_text.split()
    if not tokens:
        return own
    matcher = SequenceMatcher(
        a=[normalize(t) for t in tokens], b=[normalize(t) for t in own], autojunk=False
    )
    restored = list(own)
    for block in matcher.get_matching_blocks():
        for offset in range(block.size):
            restored[block.b + offset] = tokens[block.a + offset]
    return restored


def _finish(texts: list[str], sentence_starts: list[bool]) -> list[str]:
    """Capital after a full stop, the pronoun "I", and a full stop at the end of a sentence."""
    out: list[str] = []
    capital_next = True
    for index, text in enumerate(texts):
        if text and capital_next and text[0].isalpha():
            text = text[0].upper() + text[1:]
        text = re.sub(r"^i(?=$|['\u2019])", "I", text)
        last_of_sentence = index + 1 == len(texts) or sentence_starts[index + 1]
        if last_of_sentence and not _SENTENCE_END.search(text) and text[-1:].isalnum():
            text += "."
        capital_next = bool(_SENTENCE_END.search(text))
        out.append(text)
    return out


def spoken_words(
    transcript: list[TranscriptSentence],
    *,
    start: float,
    end: float,
    restore_punctuation: bool,
) -> SpokenWords:
    """Words between `start` and `end` (source seconds), shifted to start at 0."""
    notes: list[str] = []
    collected: list[tuple[TranscriptWord, bool]] = []
    estimated = 0
    for sentence in sorted(transcript, key=lambda s: s.start_ms):
        if sentence.end_ms / 1000 <= start or sentence.start_ms / 1000 >= end:
            continue
        words = sentence.words
        if not words:
            words = _estimate(sentence)
            estimated += 1
        elif restore_punctuation:
            texts = restore_text(words, sentence.text)
            words = [
                TranscriptWord(start_ms=w.start_ms, end_ms=w.end_ms, text=t)
                for w, t in zip(words, texts, strict=True)
            ]
        for index, word in enumerate(words):
            collected.append((word, index == 0))
    if estimated:
        notes.append(
            f"{estimated} sentence(s) had no word times; word timing was estimated from the "
            "sentence's length, so word-by-word captions may be slightly off there"
        )

    inside = [
        (w, first)
        for w, first in collected
        if w.end_ms / 1000 > start and w.start_ms / 1000 < end and w.text.strip()
    ]
    texts = [w.text.strip() for w, _ in inside]
    if restore_punctuation and texts:
        texts = _finish(texts, [first for _, first in inside])
    length = end - start
    words_out = [
        Word(
            start=max(0.0, w.start_ms / 1000 - start),
            end=min(length, max(w.end_ms, w.start_ms) / 1000 - start),
            text=text,
        )
        for (w, _), text in zip(inside, texts, strict=True)
    ]
    # Zero-length words (some providers) still need a moment on screen.
    words_out = [Word(w.start, max(w.end, min(length, w.start + 0.12)), w.text) for w in words_out]
    return SpokenWords(words_out, notes)
