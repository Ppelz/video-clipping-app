"""Which words to colour with the highlight colour."""

import re

from .words import normalize

# Common English words never worth highlighting. Other languages fall back to the length and
# digit rules, which do not depend on the language.
_COMMON = """
a about after again all also am an and any are as at be because been before being both but by
can could did do does doing don done down for from had has have having he her here hers him his
how i if in into is it its just like me more most my no nor not now of off on once only or other
our out over own same she should so some such than that the their them then there these they
this those through to too under until up very was we were what when where which while who why
will with would you your yours yeah okay oh um uh gonna really think know going get got one
"""
STOPWORDS = frozenset(_COMMON.split())
_DIGITS = re.compile(r"\d")
MIN_LONG_WORD = 9


def keyword_set(user_keywords: list[str]) -> set[str]:
    """Normalized forms of the words the person asked for, including each word of a phrase."""
    result: set[str] = set()
    for keyword in user_keywords:
        for part in keyword.split():
            normalized = normalize(part)
            if normalized:
                result.add(normalized)
    return result


def is_auto_keyword(text: str, *, sentence_start: bool) -> bool:
    """Numbers, names in the middle of a sentence and long distinctive words."""
    plain = normalize(text)
    if not plain or plain in STOPWORDS:
        return False
    if _DIGITS.search(plain):
        return True
    stripped = text.strip("\"'([")
    if not sentence_start and stripped[:1].isupper() and len(plain) > 2 and stripped != "I":
        return True
    return len(plain) >= MIN_LONG_WORD
