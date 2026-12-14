"""Tells the web app this processor is alive, through Redis."""

import asyncio
import contextlib
import json
import logging
import os
import socket
import uuid
from datetime import UTC, datetime

from redis.asyncio import Redis

from .config import Settings
from .contracts import HEARTBEAT_KEY_PREFIX, HEARTBEAT_TTL_SECONDS
from .worker import WorkerSupervisor

logger = logging.getLogger(__name__)

INTERVAL_SECONDS = 10


class Heartbeat:
    def __init__(self, redis: Redis, supervisor: WorkerSupervisor, settings: Settings) -> None:
        self._redis = redis
        self._supervisor = supervisor
        self._settings = settings
        self._instance = f"{socket.gethostname()}-{os.getpid()}-{uuid.uuid4().hex[:6]}"
        self._started = datetime.now(UTC).isoformat()
        self._task: asyncio.Task[None] | None = None

    @property
    def key(self) -> str:
        return f"{HEARTBEAT_KEY_PREFIX}{self._instance}"

    def payload(self) -> str:
        return json.dumps(
            {
                "instance": self._instance,
                "startedAt": self._started,
                "workerRunning": self._supervisor.running,
                "concurrency": self._settings.worker_concurrency,
                "active": self._supervisor.active,
                "release": self._settings.app_release,
                "capabilities": self._settings.capabilities,
            }
        )

    async def beat(self) -> None:
        await self._redis.set(self.key, self.payload(), ex=HEARTBEAT_TTL_SECONDS)

    async def _run(self) -> None:
        while True:
            try:
                await self.beat()
            except Exception as error:
                # Redis being down is reported by the readiness check; keep trying.
                logger.warning("Heartbeat not written: %s", error)
            await asyncio.sleep(INTERVAL_SECONDS)

    def start(self) -> None:
        self._task = asyncio.create_task(self._run())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task
        # Remove the key at once so the web app sees this instance leave, not time out.
        with contextlib.suppress(Exception):
            await self._redis.delete(self.key)
