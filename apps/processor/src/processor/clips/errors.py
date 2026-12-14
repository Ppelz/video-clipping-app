"""Rendering failures. The code is what people are told; the detail only goes to the logs."""

from typing import Literal

RenderErrorCode = Literal[
    "invalid_range",
    "source_missing",
    "source_unreadable",
    "render_failed",
    "output_invalid",
    "storage_failed",
    "render_timeout",
    "captions_failed",
    "join_failed",
    "resolution_unavailable",
]


class RenderError(Exception):
    """A clip that could not be rendered. Its string form is the job's failure reason.

    The web app shows a fixed explanation per code (see parseRenderFailure), so the detail
    here may mention paths or FFmpeg's wording without leaking it.
    """

    def __init__(self, code: RenderErrorCode, detail: str, *, retryable: bool = False) -> None:
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail
        self.retryable = retryable
