"""Sends unexpected errors to a Sentry-compatible service (Sentry, GlitchTip, Bugsink).

Speaks the documented envelope protocol with the standard library, so it adds no dependency.
It sends the error type, a redacted message and the stack, and never request bodies, headers
or job payloads. Reporting is best effort: it never raises and never blocks a job.
"""

import json
import logging
import re
import socket
import threading
import time
import traceback
import urllib.request
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from types import TracebackType
from urllib.parse import urlsplit

logger = logging.getLogger(__name__)

SEND_TIMEOUT_SECONDS = 3.0
DUPLICATE_WINDOW_SECONDS = 60.0
MAX_PER_MINUTE = 30
_QUERY = re.compile(r"\?[^\s'\")>]+")
_BEARER = re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+")
_CREDENTIALS_IN_URL = re.compile(r"(://)[^/\s:@]+:[^/\s@]+@")


def redact(text: str) -> str:
    """Strips what commonly carries secrets: URL query strings, URL credentials, auth headers."""
    text = _CREDENTIALS_IN_URL.sub(r"\1[redacted]@", text)
    text = _QUERY.sub("?[redacted]", text)
    return _BEARER.sub(r"\1 [redacted]", text)[:2000]


@dataclass(frozen=True)
class Dsn:
    endpoint: str
    public_key: str
    raw: str


def parse_dsn(dsn: str) -> Dsn:
    parts = urlsplit(dsn)
    if parts.scheme not in ("http", "https") or not parts.username or not parts.hostname:
        raise ValueError("The error reporting DSN must look like https://<key>@<host>/<project>")
    segments = [part for part in parts.path.split("/") if part]
    if not segments:
        raise ValueError("The error reporting DSN has no project id")
    project, prefix = segments[-1], "/".join(segments[:-1])
    host = parts.hostname + (f":{parts.port}" if parts.port else "")
    base = f"{parts.scheme}://{host}" + (f"/{prefix}" if prefix else "")
    return Dsn(f"{base}/api/{project}/envelope/", parts.username, dsn)


def _frames(tb: TracebackType | None) -> list[dict[str, object]]:
    return [
        {"filename": frame.filename, "function": frame.name, "lineno": frame.lineno}
        for frame in traceback.extract_tb(tb)
    ]


class ErrorReporter:
    def __init__(self, dsn: str, *, environment: str, release: str | None) -> None:
        self._dsn = parse_dsn(dsn)
        self._environment = environment
        self._release = release
        self._server = socket.gethostname()
        self._lock = threading.Lock()
        self._recent: dict[str, float] = {}
        self._sent: list[float] = []
        self.pending: list[threading.Thread] = []

    def _allowed(self, fingerprint: str) -> bool:
        now = time.monotonic()
        with self._lock:
            self._recent = {
                k: t for k, t in self._recent.items() if now - t < DUPLICATE_WINDOW_SECONDS
            }
            self._sent = [t for t in self._sent if now - t < 60]
            if fingerprint in self._recent or len(self._sent) >= MAX_PER_MINUTE:
                return False
            self._recent[fingerprint] = now
            self._sent.append(now)
            return True

    def build_event(
        self,
        message: str,
        *,
        logger_name: str,
        exc: tuple[type[BaseException], BaseException, TracebackType | None] | None = None,
    ) -> dict[str, object]:
        event: dict[str, object] = {
            "event_id": uuid.uuid4().hex,
            "timestamp": datetime.now(UTC).isoformat(),
            "platform": "python",
            "level": "error",
            "logger": logger_name,
            "server_name": self._server,
            "environment": self._environment,
            "tags": {"service": "processor"},
            "message": redact(message),
        }
        if self._release:
            event["release"] = self._release
        if exc:
            event["exception"] = {
                "values": [
                    {
                        "type": exc[0].__name__,
                        "value": redact(str(exc[1])),
                        "stacktrace": {"frames": _frames(exc[2])},
                    }
                ]
            }
        return event

    def capture(
        self,
        message: str,
        *,
        logger_name: str,
        exc: tuple[type[BaseException], BaseException, TracebackType | None] | None = None,
    ) -> None:
        try:
            fingerprint = f"{exc[0].__name__ if exc else ''}|{logger_name}|{message[:80]}"
            if not self._allowed(fingerprint):
                return
            event = self.build_event(message, logger_name=logger_name, exc=exc)
            thread = threading.Thread(target=self._send, args=(event,), daemon=True)
            self.pending = [t for t in self.pending if t.is_alive()] + [thread]
            thread.start()
        except Exception:
            logger.warning("Could not prepare an error report", exc_info=True)

    def flush(self, timeout: float = 5.0) -> None:
        for thread in list(self.pending):
            thread.join(timeout)

    def _send(self, event: dict[str, object]) -> None:
        header = {"event_id": event["event_id"], "sent_at": datetime.now(UTC).isoformat()}
        body = "\n".join(
            [json.dumps(header), json.dumps({"type": "event"}), json.dumps(event)]
        ).encode()
        request = urllib.request.Request(  # noqa: S310 - scheme is checked in parse_dsn
            self._dsn.endpoint,
            data=body,
            method="POST",
            headers={
                "Content-Type": "application/x-sentry-envelope",
                "X-Sentry-Auth": (
                    f"Sentry sentry_version=7, sentry_client=clipping-processor/1, "
                    f"sentry_key={self._dsn.public_key}"
                ),
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=SEND_TIMEOUT_SECONDS):  # noqa: S310
                pass
        except Exception as error:
            logger.warning("Error report was not delivered: %s", type(error).__name__)


class ReportingHandler(logging.Handler):
    """Forwards ERROR records (with their exception, when there is one) to the reporter."""

    def __init__(self, reporter: ErrorReporter) -> None:
        super().__init__(level=logging.ERROR)
        self.reporter = reporter

    def emit(self, record: logging.LogRecord) -> None:
        if record.name == __name__:  # never report a failure to report
            return
        info = record.exc_info
        exc = info if info and info[0] is not None and info[1] is not None else None
        self.reporter.capture(record.getMessage(), logger_name=record.name, exc=exc)


_installed: ReportingHandler | None = None


def install_error_reporting(
    dsn: str | None, *, environment: str, release: str | None
) -> ErrorReporter | None:
    """Idempotent. Returns None when no DSN is set."""
    global _installed
    root = logging.getLogger()
    if _installed:
        root.removeHandler(_installed)
        _installed = None
    if not dsn:
        return None
    handler = ReportingHandler(ErrorReporter(dsn, environment=environment, release=release))
    root.addHandler(handler)
    _installed = handler
    return handler.reporter
