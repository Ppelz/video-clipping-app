"""Downloads a file from a URL, following checked redirects, with limits."""

import contextlib
import http.client
import time
from collections.abc import Iterator
from pathlib import Path
from urllib.parse import SplitResult, urljoin, urlsplit

from .errors import IngestError
from .network import Connector

MAX_REDIRECTS = 5
SOCKET_TIMEOUT_SECONDS = 60.0
CHUNK_BYTES = 1024 * 1024
USER_AGENT = "ClippingImporter/1.0"


def _checked(url: str) -> SplitResult:
    parts = urlsplit(url)
    try:
        port = parts.port
    except ValueError as error:
        raise IngestError("invalid_url", "That link is not valid.") from error
    if parts.scheme != "https" or not parts.hostname or port not in (None, 443):
        raise IngestError("invalid_url", "Only ordinary https:// links can be imported.")
    if parts.username or parts.password:
        raise IngestError("invalid_url", "Links containing a password aren't accepted.")
    return parts


def status_error(status: int, url: str, body: str) -> IngestError:
    """Turns an HTTP failure into a reason a person can act on."""
    signed = any(k in url.lower() for k in ("expires=", "x-amz-expires", "x-goog-expires"))
    if status in (400, 401, 403) and ("expired" in body.lower() or (signed and status == 403)):
        return IngestError("expired_link", "That link has expired. Get a fresh one and try again.")
    if status == 401:
        return IngestError("auth_required", "That video requires signing in, so it can't be read.")
    if status == 403:
        return IngestError("private_video", "That video is private or access was refused.")
    if status in (404, 410):
        return IngestError("deleted", "There is no video at that link. It may have been removed.")
    if status == 451:
        return IngestError(
            "region_restricted", "That video isn't available in the server's region."
        )
    if status == 429:
        return IngestError(
            "rate_limited", "The site is limiting requests. Try again later.", retryable=True
        )
    return IngestError(
        "download_failed",
        f"The site answered with an error ({status}).",
        retryable=status == 408 or status >= 500,
    )


@contextlib.contextmanager
def open_url(url: str, connector: Connector) -> Iterator[tuple[http.client.HTTPResponse, str]]:
    """Yields a successful response and the final URL after redirects."""
    connection: http.client.HTTPConnection | None = None
    try:
        for _ in range(MAX_REDIRECTS + 1):
            parts = _checked(url)
            assert parts.hostname  # noqa: S101 - guaranteed by _checked
            connection = connector(parts.hostname, 443, SOCKET_TIMEOUT_SECONDS)
            path = (parts.path or "/") + (f"?{parts.query}" if parts.query else "")
            try:
                connection.request("GET", path, headers={"User-Agent": USER_AGENT, "Accept": "*/*"})
                response = connection.getresponse()
            except (OSError, http.client.HTTPException) as error:
                raise IngestError(
                    "download_failed", "The site could not be reached.", retryable=True
                ) from error

            if response.status in (301, 302, 303, 307, 308):
                location = response.headers.get("Location")
                if not location:
                    raise IngestError("download_failed", "The site sent a broken redirect.")
                url = urljoin(url, location)
                connection.close()
                continue
            if response.status != 200:
                body = response.read(4096).decode(errors="replace")
                raise status_error(response.status, url, body)
            yield response, url
            return
        raise IngestError("download_failed", "The link redirects too many times.")
    finally:
        if connection:
            connection.close()


def save_body(
    response: http.client.HTTPResponse, target: Path, *, max_bytes: int, deadline: float
) -> int:
    too_large = IngestError(
        "too_large", f"The video is larger than the {max_bytes // 1024 // 1024} MB limit."
    )
    interrupted = IngestError("download_failed", "The download was interrupted.", retryable=True)

    declared = response.headers.get("Content-Length")
    expected = int(declared) if declared and declared.isdigit() else None
    if expected is not None and expected > max_bytes:
        raise too_large

    received = 0
    with target.open("wb") as file:
        while True:
            if time.monotonic() > deadline:
                raise IngestError("download_failed", "The download took too long.")
            try:
                # read1 returns as data arrives, so the deadline is checked often.
                chunk = response.read1(CHUNK_BYTES)
            except (OSError, http.client.HTTPException) as error:
                raise interrupted from error
            if not chunk:
                break
            received += len(chunk)
            if received > max_bytes:
                raise too_large
            file.write(chunk)

    if expected is not None and received != expected:
        raise interrupted
    if received == 0:
        raise IngestError("not_a_video", "The link returned an empty file.")
    return received
