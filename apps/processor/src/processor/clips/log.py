"""The processing log kept for each rendered clip."""

import logging
from datetime import UTC, datetime

from ..contracts import LogLevel, RenderLogEntry

logger = logging.getLogger(__name__)
MAX_ENTRIES = 200


class RenderLog:
    def __init__(self) -> None:
        self.entries: list[RenderLogEntry] = []

    def add(self, level: LogLevel, message: str) -> None:
        # Mirrored to the service log so operators see it without opening the database.
        logger.log(
            {"info": logging.INFO, "warning": logging.WARNING, "error": logging.ERROR}[level],
            "render: %s",
            message,
        )
        if len(self.entries) < MAX_ENTRIES:
            self.entries.append(
                RenderLogEntry(
                    at=datetime.now(UTC).isoformat(timespec="milliseconds"),
                    level=level,
                    message=message[:500],
                )
            )

    def info(self, message: str) -> None:
        self.add("info", message)

    def warning(self, message: str) -> None:
        self.add("warning", message)

    def error(self, message: str) -> None:
        self.add("error", message)
