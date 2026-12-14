"""Checks a requested start and end against the video that is really in storage."""

from ..contracts import MAX_RENDER_MS, MIN_RENDER_MS
from .errors import RenderError

# Durations are rounded to milliseconds somewhere along the way; this much past the end is
# a rounding error, not a mistake.
END_TOLERANCE_SECONDS = 0.5


def validate_range(
    start_ms: int, end_ms: int, duration_seconds: float
) -> tuple[float, float, str | None]:
    """The seconds to cut, and a note if the end had to be brought back to the video's end."""
    if end_ms <= start_ms:
        raise RenderError("invalid_range", f"start {start_ms} ms is not before end {end_ms} ms")
    length_ms = end_ms - start_ms
    if length_ms < MIN_RENDER_MS:
        raise RenderError("invalid_range", f"{length_ms} ms is shorter than {MIN_RENDER_MS} ms")
    if length_ms > MAX_RENDER_MS:
        raise RenderError("invalid_range", f"{length_ms} ms is longer than {MAX_RENDER_MS} ms")

    start, end = start_ms / 1000, end_ms / 1000
    if start >= duration_seconds:
        raise RenderError(
            "invalid_range",
            f"start {start:.3f} s is past the end of the video ({duration_seconds:.3f} s)",
        )
    note = None
    if end > duration_seconds:
        if end - duration_seconds > END_TOLERANCE_SECONDS:
            raise RenderError(
                "invalid_range",
                f"end {end:.3f} s is past the end of the video ({duration_seconds:.3f} s)",
            )
        note = f"End moved from {end:.3f} s to the end of the video, {duration_seconds:.3f} s"
        end = duration_seconds
    if (end - start) * 1000 < MIN_RENDER_MS:
        raise RenderError("invalid_range", "less than half a second of video is left to cut")
    return start, end, note
