"""One handler per job name. Handlers are idempotent, so retries are safe."""

import asyncio
import logging
import secrets
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx2
from pydantic import ValidationError

from ..analysis.errors import AiError
from ..analysis.pipeline import Models, Report, Run, models_from
from ..clips.errors import RenderError
from ..clips.export import ExportRun
from ..clips.pipeline import RenderRun
from ..config import Settings
from ..contracts import (
    ANALYZE_JOB,
    EXPORT_JOB,
    IMPORT_JOB,
    PROCESS_JOB,
    RENDER_JOB,
    AnalyzeJobPayload,
    ExportJobPayload,
    ImportJobPayload,
    ImportResult,
    ProcessJobPayload,
    ProcessResult,
    RenderJobPayload,
)
from ..ingest.errors import IngestError
from ..ingest.fetch import open_url, save_body
from ..ingest.network import Connector, connect_public
from ..ingest.providers import PROVIDERS, name_from
from ..media.errors import PermanentMediaError
from ..media.ffmpeg import extract_frame
from ..media.ffprobe import probe
from ..media.scratch import job_directory
from ..media.sniff import CONTENT_TYPES, extension_for, sniff
from ..storage import ObjectStorage

logger = logging.getLogger(__name__)

JobResult = dict[str, Any]


@dataclass(frozen=True)
class Context:
    settings: Settings
    storage: ObjectStorage
    connector: Connector = connect_public
    # Replaced in tests; by default built from the settings for each analysis.
    models: Callable[[Settings, httpx2.AsyncClient], Models] = models_from


async def _ignore(_progress: dict[str, object]) -> None:
    return None


Handler = Callable[[object, Context, Report], Awaitable[JobResult]]


def _download(payload: ImportJobPayload, context: Context, folder: Path) -> ImportResult:
    """Blocking: fetch the link, check it is a video and put it in storage."""
    deadline = time.monotonic() + context.settings.import_timeout_seconds
    provider = PROVIDERS[payload.provider]
    target = folder / "download"
    download = provider.resolve(payload.url, context.settings, context.connector, payload.max_bytes)
    with open_url(download.url, context.connector) as (response, final_url):
        content_type = response.headers.get_content_type()
        if content_type.startswith(("text/", "application/json")):
            raise IngestError(
                "not_a_video",
                "The link opens a web page, not a video file. It may need you to sign in.",
            )
        name = download.suggested_name or name_from(
            response.headers.get("Content-Disposition"), final_url
        )
        size = save_body(response, target, max_bytes=payload.max_bytes, deadline=deadline)

    with target.open("rb") as file:
        head = file.read(64)
    family = sniff(head)
    if family is None:
        raise IngestError("not_a_video", "The link isn't an MP4, MOV, WEBM or MKV video.")
    extension = extension_for(family, head, name)
    if not name.lower().endswith(f".{extension}"):
        name = f"{name}.{extension}"
    key = f"{payload.key_prefix}/{secrets.token_hex(16)}.{extension}"
    context.storage.upload(target, key, CONTENT_TYPES[extension])
    return ImportResult(
        key=key, file_name=name[-255:], size_bytes=size, content_type=CONTENT_TYPES[extension]
    )


async def import_video(data: object, context: Context, _report: Report) -> JobResult:
    payload = ImportJobPayload.model_validate(data)
    with job_directory(context.settings.scratch_dir) as folder:
        result = await asyncio.to_thread(_download, payload, context, Path(folder))
    return result.model_dump(mode="json")


async def process_video(data: object, context: Context, _report: Report) -> JobResult:
    """Verify the stored file really is a video, read its details and make images."""
    payload = ProcessJobPayload.model_validate(data)
    settings = context.settings
    with job_directory(settings.scratch_dir) as name:
        folder = Path(name)
        source = folder / f"source{Path(payload.source_key).suffix}"
        await asyncio.to_thread(context.storage.download, payload.source_key, source)
        metadata = await probe(source, timeout=settings.ffprobe_timeout_seconds)
        # The file's own size, which FFprobe does not always report.
        metadata = metadata.model_copy(update={"size_bytes": source.stat().st_size})
        duration = metadata.duration_seconds

        async def frame(at: float, file_name: str) -> str:
            image = folder / file_name
            await extract_frame(
                source, image, at_seconds=at, timeout=settings.ffmpeg_timeout_seconds
            )
            key = f"{payload.derived_prefix}/{file_name}"
            await asyncio.to_thread(context.storage.upload, image, key, "image/jpeg")
            return key

        # A file with no decodable frame is not a usable video, so this one is required.
        thumbnail = await frame(min(1.0, duration / 2), "thumbnail.jpg")
        # A file cut off part way through can still announce its full length (its index is at the
        # start), so it probes fine and then fails later. Decoding near the end catches that now.
        if duration >= 2:
            try:
                await extract_frame(
                    source,
                    folder / "tail-check.jpg",
                    at_seconds=duration * 0.9,
                    timeout=settings.ffmpeg_timeout_seconds,
                )
            except PermanentMediaError as error:
                raise PermanentMediaError(
                    "The file ends before its stated length, so it looks cut off or damaged"
                ) from error
        previews: list[str] = []
        count = min(settings.preview_frames, max(1, int(duration)))
        for index in range(count):
            try:
                previews.append(
                    await frame(duration * (index + 0.5) / count, f"preview-{index + 1}.jpg")
                )
            except PermanentMediaError:
                # Damaged stretches leave gaps; the video itself is still usable.
                logger.warning("No preview at position %s of %s", index + 1, count, exc_info=True)

    return ProcessResult(
        metadata=metadata, thumbnail_key=thumbnail, preview_keys=previews
    ).model_dump(mode="json")


async def analyze_video(data: object, context: Context, report: Report) -> JobResult:
    """Transcribe, look at frames and suggest clips. Finished model calls are cached."""
    payload = AnalyzeJobPayload.model_validate(data)
    settings = context.settings
    async with httpx2.AsyncClient(timeout=settings.ai_timeout_seconds) as client:
        models = context.models(settings, client)
        with job_directory(settings.scratch_dir) as folder:
            run = Run(payload, settings, context.storage, models, Path(folder), report)
            result = await run.run()
    return result.model_dump(mode="json")


async def render_clip(data: object, context: Context, report: Report) -> JobResult:
    """Cut one clip, check it thoroughly and store it. Scratch files are always removed."""
    payload = RenderJobPayload.model_validate(data)
    with job_directory(context.settings.scratch_dir) as folder:
        run = RenderRun(payload, context.settings, context.storage, Path(folder), report)
        result = await run.run()
    return result.model_dump(mode="json")


async def export_video(data: object, context: Context, report: Report) -> JobResult:
    """Make one finished MP4 from one or more clips. Scratch files are always removed."""
    payload = ExportJobPayload.model_validate(data)
    with job_directory(context.settings.scratch_dir) as folder:
        run = ExportRun(payload, context.settings, context.storage, Path(folder), report)
        result = await run.run()
    return result.model_dump(mode="json")


HANDLERS: dict[str, Handler] = {
    IMPORT_JOB: import_video,
    PROCESS_JOB: process_video,
    ANALYZE_JOB: analyze_video,
    RENDER_JOB: render_clip,
    EXPORT_JOB: export_video,
}


class UnprocessableJobError(Exception):
    """The job can never succeed and must not be retried."""


async def dispatch(
    name: str, data: object, context: Context, report: Report = _ignore
) -> JobResult:
    handler = HANDLERS.get(name)
    if handler is None:
        raise UnprocessableJobError(f"Unknown job name: {name}")
    try:
        return await handler(data, context, report)
    except ValidationError as error:
        fields = ", ".join(".".join(map(str, e["loc"])) or "payload" for e in error.errors())
        raise UnprocessableJobError(f"Invalid job payload: {fields}") from error
    except PermanentMediaError as error:
        raise UnprocessableJobError(f"invalid_video: {error}") from error
    except (IngestError, AiError, RenderError) as error:
        if error.retryable:
            raise
        raise UnprocessableJobError(str(error)) from error
