from typing import Literal

AiErrorCode = Literal[
    "ai_not_configured",
    "ai_auth_failed",
    "ai_rate_limited",
    "ai_request_rejected",
    "ai_invalid_response",
    "ai_unavailable",
]


class AiError(Exception):
    """A model call that failed. Its string form is the job's failure reason."""

    def __init__(self, code: AiErrorCode, message: str, *, retryable: bool = False) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.retryable = retryable
