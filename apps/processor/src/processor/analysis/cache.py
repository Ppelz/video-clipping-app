"""Model answers kept in storage, so retries and reruns do not pay twice."""

import asyncio
import hashlib
import json
import logging
from collections.abc import Awaitable, Callable

from pydantic import BaseModel, ValidationError

from ..contracts import UsageEntry
from ..storage import ObjectStorage

logger = logging.getLogger(__name__)


def digest(*parts: object) -> str:
    text = json.dumps(parts, sort_keys=True, default=str)
    return hashlib.sha256(text.encode()).hexdigest()[:24]


class Entry[T: BaseModel](BaseModel):
    data: T
    usage: UsageEntry


class Cache:
    def __init__(self, storage: ObjectStorage, prefix: str) -> None:
        self.storage, self.prefix = storage, prefix
        # Everything this run relied on, whether paid for now or earlier. Recording is
        # idempotent by id, so listing a cached answer again never counts it twice.
        self.usage: list[UsageEntry] = []

    async def get_or_create[T: BaseModel](
        self,
        name: str,
        kind: type[T],
        create: Callable[[str], Awaitable[tuple[T, UsageEntry]]],
    ) -> T:
        key = f"{self.prefix}/{name}.json"
        entry_type = Entry[kind]  # type: ignore[valid-type]
        stored = await asyncio.to_thread(self.storage.read, key)
        if stored is not None:
            try:
                entry = entry_type.model_validate_json(stored)
            except ValidationError:
                logger.warning("Ignoring unreadable cache entry %s", key, exc_info=True)
            else:
                self.usage.append(entry.usage)
                result: T = entry.data
                return result
        data, usage = await create(name)
        self.usage.append(usage)
        body = entry_type(data=data, usage=usage).model_dump_json().encode()
        await asyncio.to_thread(self.storage.write, key, body, "application/json")
        return data
