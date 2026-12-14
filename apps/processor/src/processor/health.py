import asyncio
import logging
from typing import Literal

from pydantic import BaseModel
from redis.asyncio import Redis

from .media.process import run_tool
from .storage import ObjectStorage

logger = logging.getLogger(__name__)

CHECK_TIMEOUT_SECONDS = 3.0
CheckStatus = Literal["up", "down"]


class HealthReport(BaseModel):
    service: str = "processor"
    status: Literal["ok", "unavailable"]
    checks: dict[str, CheckStatus]


async def check_redis(redis: Redis) -> CheckStatus:
    try:
        async with asyncio.timeout(CHECK_TIMEOUT_SECONDS):
            await redis.ping()
    except Exception as error:
        logger.warning("Redis check failed: %s", error)
        return "down"
    return "up"


async def check_tool(program: str) -> CheckStatus:
    try:
        await run_tool(program, ["-version"], timeout=CHECK_TIMEOUT_SECONDS)
    except Exception as error:
        logger.warning("%s check failed: %s", program, error)
        return "down"
    return "up"


async def check_storage(storage: ObjectStorage) -> CheckStatus:
    try:
        async with asyncio.timeout(CHECK_TIMEOUT_SECONDS):
            await asyncio.to_thread(storage.check)
    except Exception as error:
        logger.warning("Storage check failed: %s", error)
        return "down"
    return "up"


async def readiness(storage: ObjectStorage, redis: Redis, *, worker_running: bool) -> HealthReport:
    redis_status, ffmpeg, ffprobe, storage_status = await asyncio.gather(
        check_redis(redis), check_tool("ffmpeg"), check_tool("ffprobe"), check_storage(storage)
    )
    checks: dict[str, CheckStatus] = {
        "redis": redis_status,
        "ffmpeg": ffmpeg,
        "ffprobe": ffprobe,
        # A running loop that cannot reach Redis is not consuming anything.
        "worker": "up" if worker_running and redis_status == "up" else "down",
        "storage": storage_status,
    }
    healthy = all(value == "up" for value in checks.values())
    return HealthReport(status="ok" if healthy else "unavailable", checks=checks)
