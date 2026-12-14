"""Makes one finished MP4 from one or more clips of the stored source video.

Each clip goes through the same pipeline as a single rendered clip (cut, frame, caption,
normalize, check). A single clip is the export itself. Several clips are joined: the picture is
copied as it is, and the sound is encoded once more across the joins so that no gap or drift can
open between sound and picture. The finished file is checked again before it is stored, and
nothing is reported until the stored sizes have been read back. A retry overwrites the same keys.
"""

import logging
import shutil
from pathlib import Path

from ..analysis.pipeline import Report
from ..config import Settings
from ..contracts import (
    ExportJobPayload,
    ExportProgress,
    ExportResult,
    ExportSegment,
    ExportSegmentResult,
    ExportStage,
    RenderJobPayload,
)
from ..media.errors import MediaError
from ..media.ffmpeg import extract_frame
from ..media.ffprobe import probe
from ..media.process import input_argument, run_tool
from ..reframe.tracking import Detector
from ..storage import ObjectStorage
from .encode import AUDIO_BITRATE, AUDIO_RATE, SYNC_FILTER
from .errors import RenderError
from .log import RenderLog
from .pipeline import ENCODE_END, Cut, RenderRun, fetch_source, store_files
from .verify import verify_thumbnail, verify_video

logger = logging.getLogger(__name__)

VIDEO_NAME = "export.mp4"
THUMBNAIL_NAME = "thumbnail.jpg"
# Percent of the job spent in each stage. Cutting the clips is the long part.
PREPARE_END, RENDER_END, JOIN_END, CHECK_END = 3, 82, 88, 95
# Each join may move the total length a little (audio frames are not the same length as video).
JOIN_SLACK_SECONDS = 0.05


class ExportRun:
    def __init__(
        self,
        payload: ExportJobPayload,
        settings: Settings,
        storage: ObjectStorage,
        folder: Path,
        report: Report,
        detector: Detector | None = None,
    ) -> None:
        self.payload, self.settings, self.storage = payload, settings, storage
        self.folder, self.report, self.detector = folder, report, detector
        self.log = RenderLog()
        self._last: tuple[str, int, int] | None = None
        self._stage: ExportStage = "preparing"
        self._percent = 0

    async def progress(self, stage: ExportStage, percent: float, segment: int = 0) -> None:
        shown = round(percent)
        key = (stage, shown, segment)
        if key == self._last and stage != "storing":
            return
        self._last = key
        self._stage, self._percent = stage, shown
        await self.report(
            ExportProgress(
                stage=stage,
                percent=shown,
                segment=segment,
                segments=len(self.payload.segments),
                log=self.log.entries,
            ).model_dump(mode="json")
        )

    async def run(self) -> ExportResult:
        try:
            return await self._run()
        except RenderError as error:
            self.log.error(f"Failed ({error.code}): {error.detail}")
            # Leave the log where the web app will find it, whatever the outcome.
            await self.report(
                ExportProgress(
                    stage=self._stage,
                    percent=max(0, self._percent),
                    segment=self._last[2] if self._last else 0,
                    segments=len(self.payload.segments),
                    log=self.log.entries,
                ).model_dump(mode="json")
            )
            raise

    async def _run(self) -> ExportResult:
        payload, settings = self.payload, self.settings
        count = len(payload.segments)
        if payload.resolution == "2160p" and not settings.export_allow_4k:
            raise RenderError(
                "resolution_unavailable", "4K output is not enabled on this processor"
            )
        self.log.info(
            f"Started: {count} clip{'s' if count != 1 else ''}, up to {payload.resolution}, "
            f"normalize audio {'on' if payload.normalize_audio else 'off'}"
        )
        await self.progress("preparing", 1)
        source = self.folder / f"source{Path(payload.source_key).suffix}"
        await fetch_source(self.storage, payload.source_key, source)
        try:
            await probe(source, timeout=settings.ffprobe_timeout_seconds)
        except MediaError as error:
            raise RenderError("source_unreadable", str(error)) from error
        await self.progress("preparing", PREPARE_END)

        cuts: list[Cut] = []
        for index, segment in enumerate(payload.segments):
            cuts.append(await self._cut(source, index, segment))
        self._same_picture(cuts)

        total = sum(cut.facts.duration for cut in cuts)
        final = self.folder / VIDEO_NAME
        if count == 1:
            shutil.move(cuts[0].path, final)
            self.log.info("One clip: no joining needed")
        else:
            await self.progress("joining", RENDER_END, count)
            await self._join(cuts, final, total)
            self.log.info(f"Joined {count} clips")
        await self.progress("checking", JOIN_END, count)

        first = cuts[0]
        facts = await verify_video(
            final,
            expected_seconds=total,
            expect_audio=first.has_audio,
            max_height=None,
            expected_size=(first.width, first.height),
            timeout=settings.ffprobe_timeout_seconds + total,
            log=self.log,
            extra_slack=JOIN_SLACK_SECONDS * (count - 1),
        )
        thumbnail = self.folder / THUMBNAIL_NAME
        try:
            await extract_frame(
                final,
                thumbnail,
                at_seconds=min(max(facts.duration * 0.1, 0.0), 2.0),
                timeout=settings.ffmpeg_timeout_seconds,
            )
        except MediaError as error:
            raise RenderError("output_invalid", f"no thumbnail could be made ({error})") from error
        thumbnail_bytes = verify_thumbnail(thumbnail, self.log)
        self.log.info("Checks passed: codecs, size, length, audio and picture alignment, decode")
        await self.progress("checking", CHECK_END, count)

        video_key = f"{payload.output_prefix}/{VIDEO_NAME}"
        thumbnail_key = f"{payload.output_prefix}/{THUMBNAIL_NAME}"
        sizes = {video_key: final.stat().st_size, thumbnail_key: thumbnail_bytes}
        await store_files(
            self.storage,
            {video_key: (final, "video/mp4"), thumbnail_key: (thumbnail, "image/jpeg")},
            sizes,
        )
        self.log.info("Stored and verified in storage")
        await self.progress("storing", 100, count)

        return ExportResult(
            video_key=video_key,
            thumbnail_key=thumbnail_key,
            size_bytes=sizes[video_key],
            thumbnail_bytes=thumbnail_bytes,
            duration_ms=round(facts.duration * 1000),
            width=facts.width,
            height=facts.height,
            video_codec=facts.video_codec,
            audio_codec=facts.audio_codec,
            audio_normalized=any(cut.normalized for cut in cuts),
            segments=[
                ExportSegmentResult(
                    start_ms=round(cut.start * 1000),
                    end_ms=round(cut.end * 1000),
                    duration_ms=max(1, round(cut.facts.duration * 1000)),
                    caption_cues=cut.cue_count,
                    framing=cut.framing,
                )
                for cut in cuts
            ],
            log=self.log.entries,
        )

    async def _cut(self, source: Path, index: int, segment: ExportSegment) -> Cut:
        """One clip, through the same pipeline as a single rendered clip."""
        count = len(self.payload.segments)
        label = f"Clip {index + 1} of {count}"
        folder = self.folder / f"clip-{index + 1}"
        folder.mkdir()
        job = RenderJobPayload(
            source_key=self.payload.source_key,
            output_prefix=self.payload.output_prefix,
            start_ms=segment.start_ms,
            end_ms=segment.end_ms,
            resolution=self.payload.resolution,
            normalize_audio=self.payload.normalize_audio,
            format=segment.format,
            transcript=segment.transcript,
        )

        async def inside(report: dict[str, object]) -> None:
            percent = report.get("percent", 0)
            done = min(float(percent if isinstance(percent, int | float) else 0), ENCODE_END)
            overall = PREPARE_END + (RENDER_END - PREPARE_END) * (index + done / ENCODE_END) / count
            await self.progress("rendering", overall, index + 1)

        await self.progress(
            "rendering", PREPARE_END + (RENDER_END - PREPARE_END) * index / count, index + 1
        )
        run = RenderRun(job, self.settings, self.storage, folder, inside, self.detector)
        try:
            cut = await run.cut(source)
        except RenderError as error:
            self._merge(label, run.log)
            raise RenderError(
                error.code, f"{label}: {error.detail}", retryable=error.retryable
            ) from error
        self._merge(label, run.log)
        self.log.info(
            f"{label} ({segment.title[:60]}): {cut.facts.duration:.2f} s, "
            f"{cut.width}x{cut.height}, framing {cut.framing}, {cut.cue_count} caption lines"
        )
        return cut

    def _merge(self, label: str, log: RenderLog) -> None:
        """Keep what went wrong or was unusual from a clip, so the export's log stays short."""
        for entry in log.entries:
            if entry.level != "info":
                self.log.add(entry.level, f"{label}: {entry.message}")

    @staticmethod
    def _same_picture(cuts: list[Cut]) -> None:
        sizes = {(cut.width, cut.height) for cut in cuts}
        audio = {cut.has_audio for cut in cuts}
        if len(sizes) != 1 or len(audio) != 1:
            raise RenderError("join_failed", "the clips do not have the same size or sound")

    async def _join(self, cuts: list[Cut], target: Path, total: float) -> None:
        listing = self.folder / "clips.txt"
        # Relative names inside this folder: nothing from outside ever reaches the list.
        listing.write_text(
            "".join(f"file '{cut.path.relative_to(self.folder).as_posix()}'\n" for cut in cuts),
            encoding="utf-8",
        )
        audio = (
            [
                *["-c:a", "aac", "-b:a", AUDIO_BITRATE, "-ar", str(AUDIO_RATE)],
                *["-af", SYNC_FILTER],
            ]
            if cuts[0].has_audio
            else ["-an"]
        )
        timeout = (
            self.settings.render_base_timeout_seconds
            + total * self.settings.render_timeout_per_clip_second / 2
        )
        arguments = [
            # Only our own list of our own files: names are relative to the list's folder, which
            # the default "safe" mode of the concat reader enforces.
            *["-nostdin", "-v", "error", "-y", "-protocol_whitelist", "file"],
            *["-f", "concat", "-i", input_argument(listing)],
            *["-map", "0:v:0", *(["-map", "0:a:0"] if cuts[0].has_audio else [])],
            *["-c:v", "copy", *audio],
            *["-map_metadata", "-1", "-map_chapters", "-1"],
            *["-avoid_negative_ts", "make_zero", "-movflags", "+faststart"],
            *["-f", "mp4", input_argument(target)],
        ]
        try:
            await run_tool("ffmpeg", arguments, timeout=timeout)
        except MediaError as error:
            logger.warning("Joining the clips failed: %s", error)
            raise RenderError(
                "join_failed", f"ffmpeg could not join the clips ({error})"
            ) from error
        if not target.exists():
            raise RenderError("join_failed", "the joined file was not created")
