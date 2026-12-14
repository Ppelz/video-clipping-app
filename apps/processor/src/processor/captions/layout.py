"""Turns timed words into caption cues: what is on screen, and when."""

from dataclasses import dataclass

from ..contracts import CaptionSettings
from .keywords import is_auto_keyword, keyword_set
from .words import Word, normalize

# Pauses longer than this end a caption even if it has room for more words.
PAUSE_BREAK = 0.8
# A caption stays up this long after its last word if nothing follows soon, and for at least
# MIN_DISPLAY when there is room, so a single short word can still be read.
HOLD = 0.35
MIN_DISPLAY = 0.4
SENTENCE_END_CHARS = ".!?…"
AUTO_KEYWORD_SHARE = 0.2
MAX_LINES = 2


@dataclass(frozen=True)
class Token:
    text: str
    start: float
    end: float
    emphasis: bool


@dataclass(frozen=True)
class Cue:
    start: float
    end: float
    # Each inner list is one line on screen. Token times are the words' own.
    lines: tuple[tuple[Token, ...], ...]

    @property
    def tokens(self) -> list[Token]:
        return [t for line in self.lines for t in line]


def _ends_sentence(text: str) -> bool:
    return text.rstrip("\"')]”\u2019").endswith(tuple(SENTENCE_END_CHARS))


def _tokens(words: list[Word], settings: CaptionSettings) -> list[Token]:
    wanted = keyword_set(settings.keywords)
    flags: list[bool] = []
    previous_ended = True
    for word in words:
        plain = normalize(word.text)
        flag = plain in wanted
        if not flag and settings.auto_keywords:
            flag = is_auto_keyword(word.text, sentence_start=previous_ended)
        flags.append(flag)
        previous_ended = _ends_sentence(word.text)
    if settings.auto_keywords:
        # Highlighting most of a sentence highlights nothing: keep the automatic ones sparse.
        automatic = [i for i, f in enumerate(flags) if f and normalize(words[i].text) not in wanted]
        allowed = max(1, int(len(words) * AUTO_KEYWORD_SHARE))
        for index in automatic[allowed:]:
            flags[index] = False
    return [
        Token(w.text.upper() if settings.uppercase else w.text, w.start, w.end, flag)
        for w, flag in zip(words, flags, strict=True)
    ]


def wrap(tokens: list[Token], max_chars: int) -> tuple[tuple[Token, ...], ...]:
    """Greedy line breaks: a line holds as many words as fit in `max_chars`."""
    lines: list[list[Token]] = []
    width = 0
    for token in tokens:
        extra = len(token.text) + (1 if lines and lines[-1] else 0)
        if not lines or (width + extra > max_chars and lines[-1]):
            lines.append([token])
            width = len(token.text)
        else:
            lines[-1].append(token)
            width += extra
    return tuple(tuple(line) for line in lines)


def _groups(tokens: list[Token], settings: CaptionSettings) -> list[list[Token]]:
    groups: list[list[Token]] = []
    current: list[Token] = []
    for token in tokens:
        if current:
            gap = token.start - current[-1].end
            if settings.mode == "sentence":
                # At most two lines of text per caption, as they will actually wrap.
                full = len(wrap([*current, token], settings.max_chars_per_line)) > MAX_LINES
            else:
                full = len(current) >= settings.words_per_caption
            if full or gap > PAUSE_BREAK or _ends_sentence(current[-1].text):
                groups.append(current)
                current = []
        current.append(token)
    if current:
        groups.append(current)
    return groups


def build_cues(words: list[Word], settings: CaptionSettings, length: float) -> list[Cue]:
    """Cues for a clip `length` seconds long. Cues never overlap and stay inside the clip."""
    if not words:
        return []
    shift = settings.timing_offset_ms / 1000
    tokens = [
        Token(t.text, t.start + shift, t.end + shift, t.emphasis) for t in _tokens(words, settings)
    ]
    tokens = [t for t in tokens if t.end > 0 and t.start < length]
    tokens = [Token(t.text, max(0.0, t.start), min(length, t.end), t.emphasis) for t in tokens]
    groups = _groups(tokens, settings)

    cues: list[Cue] = []
    for index, group in enumerate(groups):
        following = groups[index + 1][0].start if index + 1 < len(groups) else length
        start = group[0].start
        end = max(group[-1].end, min(group[-1].end + HOLD, following))
        end = max(end, min(start + MIN_DISPLAY, following))
        end = min(end, length)
        if end <= start:
            continue
        lines = wrap(group, settings.max_chars_per_line)
        cues.append(Cue(start, end, lines))
    return cues
