"""The 0 to 100 score. Documented in docs/analysis.md; bump VERSION when it changes.

The model rates each criterion 0 to 10; this code, not the model, combines them.
"""

from ..contracts import Scores

VERSION = "1"

WEIGHTS = {
    "hook": 25,
    "retention": 20,
    "story": 15,
    "standalone": 15,
    "information": 10,
    "emotion": 10,
    "visual": 5,
}
# A clip a viewer could misread is worth less, however gripping.
CONTEXT_PENALTY = 15


def score(scores: Scores, *, needs_context: bool) -> int:
    values: dict[str, int | None] = scores.model_dump()
    rated = {name: value for name, value in values.items() if value is not None}
    # Without frame analysis the visual weight is left out, not counted as zero.
    total = sum(WEIGHTS[name] for name in rated)
    points = sum(WEIGHTS[name] * value for name, value in rated.items()) * 10 / total
    if needs_context:
        points -= CONTEXT_PENALTY
    return max(0, min(100, round(points)))
