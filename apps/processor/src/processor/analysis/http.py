"""POST to a model provider, retrying what may pass and naming what will not."""

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import Any

import httpx2

from .errors import AiError

logger = logging.getLogger(__name__)

ATTEMPTS = 3
MAX_WAIT_SECONDS = 60.0

Sleep = Callable[[float], Awaitable[None]]


def _wait(response: httpx2.Response | None, attempt: int) -> float:
    header = response.headers.get("retry-after", "") if response is not None else ""
    try:
        seconds = float(header)
    except ValueError:
        seconds = float(2**attempt)
    return min(max(seconds, 0.0), MAX_WAIT_SECONDS)


async def post(
    client: httpx2.AsyncClient,
    url: str,
    *,
    service: str,
    sleep: Sleep = asyncio.sleep,
    **request: Any,
) -> dict[str, Any]:
    failure = AiError("ai_unavailable", f"The {service} service did not respond.", retryable=True)
    for attempt in range(1, ATTEMPTS + 1):
        response: httpx2.Response | None = None
        try:
            response = await client.post(url, **request)
        except httpx2.HTTPError as error:
            logger.warning("%s request failed: %s", service, type(error).__name__)
        else:
            status = response.status_code
            if status < 300:
                try:
                    body = response.json()
                except ValueError:
                    body = None
                if not isinstance(body, dict):
                    raise AiError(
                        "ai_invalid_response",
                        f"The {service} service sent something that is not JSON.",
                    )
                return body
            # The body explains the refusal; it goes to the log, never to the user.
            logger.warning("%s answered %s: %s", service, status, response.text[:500])
            if status in (401, 403):
                raise AiError("ai_auth_failed", f"The {service} service refused the API key.")
            if status == 429:
                failure = AiError(
                    "ai_rate_limited",
                    f"The {service} service is limiting requests or the quota is used up.",
                    retryable=True,
                )
            elif status >= 500 or status == 408:
                failure = AiError(
                    "ai_unavailable", f"The {service} service is unavailable.", retryable=True
                )
            else:
                raise AiError(
                    "ai_request_rejected",
                    f"The {service} service rejected the request ({status}). "
                    "Check the model name and settings.",
                )
        if attempt < ATTEMPTS:
            await sleep(_wait(response, attempt))
    raise failure
