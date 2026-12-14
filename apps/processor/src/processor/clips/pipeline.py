"""Cuts one clip out of the stored source video, checks it and stores it.

Nothing is reported as finished until every check has passed and the stored objects have
been read back. The job is idempotent: a retry overwrites the same two keys.
"""

import asyncio
import logging
import os
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from ..analysis.pipeline import Report
from ..captions.ass import build_ass
from ..captions.fonts import missing_fonts
from ..captions.layout import build_cues
from ..captions.words import spoken_words
from ..config import Settings
from ..contracts import (
    RenderFormat,
    RenderJobPayload,
    RenderProgress,
    RenderResult,
    RenderStage,
    VideoMetadata,
)
from ..media.errors import MediaError, PermanentMediaError
from ..media.ffmpeg import extract_frame
from ..media.ffprobe import probe
from ..reframe.geometry import Plan, Rect, fixed_crop, plan_blur, plan_crop
from ..reframe.graph import (
    CAPTION_FILE,
    FONT_LINK,
    VideoGraph,
    blur_graph,
    crop_graph,
    plain_graph,
)
from ..reframe.tracking import Detector, camera_path, find_subject, haar_detector
from ..storage import ObjectStorage
from .encode import HEIGHTS, EncodeOptions, encode, measure_loudness, video_filter
from .errors import RenderError
from .log import RenderLog
from .ranges import validate_range
from .verify import OutputFacts, verify_thumbnail, verify_video

logger = logging.getLogger(__name__)

VIDEO_NAME = "clip.mp4"
THUMBNAIL_NAME = "thumbnail.jpg"
# Percent of the job spent in each stage; encoding is by far the longest.
PREPARE_END, ENCODE_END, CHECK_END = 8, 80, 90


@dataclass(frozen=True)
class Shape:
    """The size of the output picture and how to build the filter graph that produces it."""

    width: int
    height: int
    build: Callable[[bool], VideoGraph]


def describe_format(fmt: RenderFormat) -> str:
    shape = "original shape" if fmt.aspect == "original" else f"{fmt.aspect}, {fmt.reframe} framing"
    captions = (
        "no captions"
        if fmt.captions is None
        else f"captions: {fmt.captions.preset} preset, {fmt.captions.mode} mode"
    )
    return f"Format: {shape}; {captions}"


def display_size(metadata: VideoMetadata) -> tuple[int, int]:
    """Width and height as shown: FFmpeg turns a rotated phone video upright."""
    video = metadata.video
    if abs(video.rotation % 180) == 90:
        return video.height, video.width
    return video.width, video.height


def original_size(src_w: int, src_h: int, resolution: str) -> tuple[int, int]:
    """What video_filter produces: the source's shape, capped in height, always even."""
    cap = HEIGHTS.get(resolution)
    if cap is None:
        return src_w // 2 * 2, src_h // 2 * 2
    height = min(cap, src_h) // 2 * 2
    return max(2, round(src_w * height / src_h / 2) * 2), height


@dataclass(frozen=True)
class Cut:
    """A clip that has been encoded and checked, waiting in the scratch folder."""

    path: Path
    facts: OutputFacts
    start: float
    end: float
    has_audio: bool
    normalized: bool
    cue_count: int
    framing: str
    width: int
    height: int


async def fetch_source(storage: ObjectStorage, key: str, target: Path) -> None:
    try:
        await asyncio.to_thread(storage.download, key, target)
    except PermanentMediaError as error:
        raise RenderError("source_missing", str(error)) from error
    except Exception as error:
        logger.warning("Could not fetch the source", exc_info=True)
        raise RenderError(
            "storage_failed",
            f"the source could not be fetched: {type(error).__name__}",
            retryable=True,
        ) from error


async def store_files(
    storage: ObjectStorage, files: dict[str, tuple[Path, str]], sizes: dict[str, int]
) -> None:
    """Upload the files, then read their sizes back. Undo everything on any doubt."""
    try:
        for key, (path, content_type) in files.items():
            await asyncio.to_thread(storage.upload, path, key, content_type)
        for key, expected in sizes.items():
            stored = await asyncio.to_thread(storage.size, key)
            if stored != expected:
                raise RenderError(
                    "storage_failed",
                    f"{key} is {stored} bytes in storage, expected {expected}",
                    retryable=True,
                )
    except Exception as error:
        for key in files:
            try:
                await asyncio.to_thread(storage.delete, key)
            except Exception:
                logger.warning("Could not remove %s after a failed upload", key, exc_info=True)
        if isinstance(error, RenderError):
            raise
        logger.warning("Storing the output failed", exc_info=True)
        raise RenderError(
            "storage_failed", f"upload failed: {type(error).__name__}", retryable=True
        ) from error


class RenderRun:
    def __init__(
        self,
        payload: RenderJobPayload,
        settings: Settings,
        storage: ObjectStorage,
        folder: Path,
        report: Report,
        detector: Detector | None = None,
    ) -> None:
        self.payload, self.settings, self.storage = payload, settings, storage
        self.folder, self.report = folder, report
        # Finds faces for smart reframing. Replaceable so tests can run without real faces.
        self.detector = detector
        self.log = RenderLog()
        self._last_percent = -1

    async def progress(self, stage: RenderStage, percent: float) -> None:
        shown = round(percent)
        if shown == self._last_percent and stage != "storing":
            return
        self._last_percent = shown
        await self.report(
            RenderProgress(stage=stage, percent=shown, log=self.log.entries).model_dump(mode="json")
        )

    async def run(self) -> RenderResult:
        try:
            return await self._run()
        except RenderError as error:
            self.log.error(f"Failed ({error.code}): {error.detail}")
            # Leave the log where the web app will find it, whatever the outcome.
            await self.report(
                RenderProgress(
                    stage="preparing" if self._last_percent < PREPARE_END else "trimming",
                    percent=max(0, self._last_percent),
                    log=self.log.entries,
                ).model_dump(mode="json")
            )
            raise

    async def _run(self) -> RenderResult:
        payload, settings = self.payload, self.settings
        await self.progress("preparing", 1)
        source = self.folder / f"source{Path(payload.source_key).suffix}"
        await fetch_source(self.storage, payload.source_key, source)
        cut = await self.cut(source)

        thumbnail = self.folder / THUMBNAIL_NAME
        try:
            await extract_frame(
                cut.path,
                thumbnail,
                at_seconds=min(max(cut.facts.duration * 0.1, 0.0), 2.0),
                timeout=settings.ffmpeg_timeout_seconds,
            )
        except MediaError as error:
            raise RenderError("output_invalid", f"no thumbnail could be made ({error})") from error
        thumbnail_bytes = verify_thumbnail(thumbnail, self.log)
        self.log.info("Checks passed: codecs, length, audio and picture alignment, full decode")
        await self.progress("checking", CHECK_END)

        video_key = f"{payload.output_prefix}/{VIDEO_NAME}"
        thumbnail_key = f"{payload.output_prefix}/{THUMBNAIL_NAME}"
        sizes = {video_key: cut.path.stat().st_size, thumbnail_key: thumbnail_bytes}
        await store_files(
            self.storage,
            {video_key: (cut.path, "video/mp4"), thumbnail_key: (thumbnail, "image/jpeg")},
            sizes,
        )
        self.log.info("Stored and verified in storage")
        await self.progress("storing", 100)

        return RenderResult(
            video_key=video_key,
            thumbnail_key=thumbnail_key,
            size_bytes=sizes[video_key],
            thumbnail_bytes=thumbnail_bytes,
            duration_ms=round(cut.facts.duration * 1000),
            width=cut.facts.width,
            height=cut.facts.height,
            video_codec=cut.facts.video_codec,
            audio_codec=cut.facts.audio_codec,
            start_ms=round(cut.start * 1000),
            end_ms=round(cut.end * 1000),
            audio_normalized=cut.normalized,
            caption_cues=cut.cue_count,
            framing=cut.framing,
            log=self.log.entries,
        )

    async def cut(self, source: Path) -> "Cut":
        """Cut, frame, caption and encode the clip from a downloaded source, then check it.

        Everything up to a verified clip file in this run's folder; storing is the caller's job.
        """
        payload, settings = self.payload, self.settings
        if payload.resolution == "2160p" and not settings.export_allow_4k:
            raise RenderError(
                "resolution_unavailable", "4K output is not enabled on this processor"
            )
        self.log.info(
            f"Started: {payload.start_ms} to {payload.end_ms} ms, {payload.resolution}, "
            f"normalize audio {'on' if payload.normalize_audio else 'off'}"
        )
        self.log.info(describe_format(payload.format))
        try:
            metadata = await probe(source, timeout=settings.ffprobe_timeout_seconds)
        except MediaError as error:
            raise RenderError("source_unreadable", str(error)) from error
        start, end, note = validate_range(
            payload.start_ms, payload.end_ms, metadata.duration_seconds
        )
        if note:
            self.log.warning(note)
        length = end - start
        has_audio = metadata.audio is not None
        self.log.info(
            f"Source is {metadata.duration_seconds:.2f} s, {metadata.video.width}x"
            f"{metadata.video.height}, {'with' if has_audio else 'without'} audio. "
            f"Cutting {start:.3f} s to {end:.3f} s ({length:.3f} s)"
        )
        # Four times the pixels takes about four times as long.
        effort = 4 if payload.resolution == "2160p" else 1
        timeout = effort * (
            settings.render_base_timeout_seconds + settings.render_timeout_per_clip_second * length
        )
        src_w, src_h = display_size(metadata)
        shape = await self._shape(source, src_w, src_h, start, length, timeout)
        cue_count = self._captions(shape, start, end)
        graph = shape.build(cue_count > 0)
        self.log.info(f"Output picture {shape.width}x{shape.height}, framing: {graph.framing}")

        loudnorm = None
        normalized = False
        if payload.normalize_audio:
            if has_audio:
                loudnorm = await measure_loudness(
                    source, start, length, timeout=timeout, log=self.log
                )
                normalized = loudnorm is not None
            else:
                self.log.warning("There is no audio to normalize")
        await self.progress("preparing", PREPARE_END)

        clip = self.folder / VIDEO_NAME
        options = EncodeOptions(
            start=start,
            end=end,
            resolution=payload.resolution,
            has_audio=has_audio,
            audio_channels=metadata.audio.channels if metadata.audio else None,
            x264_preset=settings.render_x264_preset,
            crf=settings.render_crf,
            loudnorm=loudnorm,
            graph=graph,
        )

        async def encoded(fraction: float) -> None:
            await self.progress("trimming", PREPARE_END + (ENCODE_END - PREPARE_END) * fraction)

        await encode(source, clip, options, timeout=timeout, on_progress=encoded)
        self.log.info(f"Encoded {clip.stat().st_size} bytes")

        await self.progress("checking", ENCODE_END)
        is_original = payload.format.aspect == "original"
        facts = await verify_video(
            clip,
            expected_seconds=length,
            expect_audio=has_audio,
            # The original shape is capped by height; a social format must be exactly its size.
            max_height=HEIGHTS.get(payload.resolution) if is_original else None,
            expected_size=None if is_original else (shape.width, shape.height),
            timeout=settings.ffprobe_timeout_seconds + length,
            log=self.log,
        )
        return Cut(
            path=clip,
            facts=facts,
            start=start,
            end=end,
            has_audio=has_audio,
            normalized=normalized,
            cue_count=cue_count,
            framing=graph.framing,
            width=shape.width,
            height=shape.height,
        )

    async def _shape(
        self, source: Path, src_w: int, src_h: int, start: float, length: float, timeout: float
    ) -> Shape:
        """Decide how the picture is cropped or filled. Face tracking happens here."""
        fmt, resolution = self.payload.format, self.payload.resolution

        if fmt.aspect == "original":
            width, height = original_size(src_w, src_h, resolution)
            return Shape(
                width,
                height,
                lambda c: plain_graph(video_filter(resolution), captions=c),
            )

        if fmt.reframe == "blur":
            plan = plan_blur(src_w, src_h, fmt.aspect, resolution)
            return Shape(
                plan.out_width,
                plan.out_height,
                lambda c: blur_graph(plan, src_w, src_h, focus_y=fmt.focus_y, captions=c),
            )

        plan = plan_crop(src_w, src_h, fmt.aspect, resolution)
        rect = fixed_crop(src_w, src_h, plan.crop.width, plan.crop.height, fmt.focus_x, fmt.focus_y)
        framing = "manual" if fmt.reframe == "manual" else "center"
        path: list[tuple[float, float]] | None = None
        axis = "x" if plan.crop.width < src_w else "y"
        if fmt.reframe == "smart" and not plan.same_shape:
            path, rect, framing = await self._track(
                source, src_w, src_h, start, length, timeout, plan, axis, rect
            )
        elif fmt.reframe == "smart":
            self.log.info("The video already has this shape, so no reframing is needed")
        return Shape(
            plan.out_width,
            plan.out_height,
            lambda c: crop_graph(
                plan, rect=rect, path=path, axis=axis, framing=framing, captions=c
            ),
        )

    async def _track(
        self,
        source: Path,
        src_w: int,
        src_h: int,
        start: float,
        length: float,
        timeout: float,
        plan: Plan,
        axis: str,
        rect: Rect,
    ) -> tuple[list[tuple[float, float]] | None, Rect, str]:
        """Follow the main face. Without one, a fixed crop at the focus point is used."""
        self.log.info("Looking for the main person to keep in frame")
        try:
            detector = self.detector or haar_detector()
            subject = await find_subject(
                source, start, length, src_w, src_h, detector=detector, timeout=timeout
            )
        except Exception as error:
            logger.warning("Face tracking failed", exc_info=True)
            self.log.warning(
                f"Face tracking could not run ({type(error).__name__}); a fixed crop is used"
            )
            return None, rect, "center"
        if subject is None:
            self.log.warning("No face was found, so the crop stays at the chosen focus point")
            return None, rect, "center"
        if axis == "x":
            crop, size, positions, anchor = plan.crop.width, src_w, subject.cx, 0.5
            positions = [v * src_w for v in positions]
        else:
            crop, size, positions, anchor = plan.crop.height, src_h, subject.cy, 0.4
            positions = [v * src_h for v in positions]
        path = camera_path(
            subject.times, positions, length=length, crop=crop, source=size, anchor=anchor
        )
        self.log.info(
            f"Following a face seen in {subject.coverage:.0%} of the clip "
            f"({len(path)} camera positions)"
        )
        origins = [origin for _, origin in path]
        if max(origins) - min(origins) < 1:
            origin = round(origins[0])
            moved = Rect(origin, rect.y, rect.width, rect.height)
            if axis == "y":
                moved = Rect(rect.x, origin, rect.width, rect.height)
            return None, moved, "tracked"
        return path, rect, "tracked"

    def _captions(self, shape: Shape, start: float, end: float) -> int:
        """Write the caption file for this clip. Returns how many captions it has."""
        captions = self.payload.format.captions
        if captions is None:
            return 0
        missing = missing_fonts(self.settings.caption_font_directory)
        if missing:
            raise RenderError("captions_failed", f"caption font files are missing: {missing}")
        spoken = spoken_words(
            self.payload.transcript,
            start=start,
            end=end,
            restore_punctuation=captions.punctuation,
        )
        for note in spoken.notes:
            self.log.warning(note)
        cues = build_cues(spoken.words, captions, end - start)
        if not cues:
            self.log.warning("Nobody is heard in this clip, so no captions were added")
            return 0
        (self.folder / CAPTION_FILE).write_text(
            build_ass(cues, captions, shape.width, shape.height), encoding="utf-8"
        )
        try:
            link = self.folder / FONT_LINK
            if not link.exists():
                os.symlink(self.settings.caption_font_directory.resolve(), link)
        except OSError as error:
            raise RenderError(
                "captions_failed", f"fonts could not be made available: {error}"
            ) from error
        self.log.info(
            f"Captions: {len(cues)} lines from {len(spoken.words)} words, font {captions.font}"
        )
        return len(cues)
