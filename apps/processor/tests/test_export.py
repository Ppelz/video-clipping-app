"""Exporting: one or several clips become one finished MP4. Real FFmpeg and synthetic sources
whose every frame and sound has a known time, so the joins can be checked to the frame."""

from pathlib import Path
from typing import Any

import pytest

from processor.clips.errors import RenderError
from processor.config import Settings
from processor.tasks.handlers import Context, UnprocessableJobError, dispatch

from .conftest import FolderStorage
from .format_helpers import bright, caption_dict, picture_size, render_format, rgb_frame
from .test_format_render import HELLO, solid
from .test_render import (
    SOURCE,
    FlakyStorage,
    flash_video,
    mean_volume,
    no_scratch_left,
    onsets,
    plain_video,
    ramp_video,
    streams,
)

PREFIX = "uploads/u/p/exports/e1"


def segment(
    start_ms: int,
    end_ms: int,
    *,
    title: str = "A clip",
    fmt: dict[str, Any] | None = None,
    transcript: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "title": title,
        "startMs": start_ms,
        "endMs": end_ms,
        "format": fmt or render_format("9:16", "center"),
        "transcript": transcript or [],
    }


def job(segments: list[dict[str, Any]], **extra: Any) -> dict[str, Any]:
    return {
        "sourceKey": SOURCE,
        "outputPrefix": PREFIX,
        "resolution": "720p",
        "normalizeAudio": False,
        "segments": segments,
        **extra,
    }


async def export(
    context: Context, segments: list[dict[str, Any]], report: Any = None, **extra: Any
) -> dict[str, Any]:
    if report is None:
        return await dispatch("video.export", job(segments, **extra), context)
    return await dispatch("video.export", job(segments, **extra), context, report)


def exported(storage: FolderStorage) -> Path:
    return storage.root / PREFIX / "export.mp4"


# --- one clip ------------------------------------------------------------------------------


async def test_a_single_clip_is_exported_in_the_chosen_shape(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage, "640x360", 6)
    result = await export(context, [segment(1000, 4000)])

    assert result["videoKey"] == f"{PREFIX}/export.mp4"
    assert result["thumbnailKey"] == f"{PREFIX}/thumbnail.jpg"
    assert (result["width"], result["height"]) == picture_size(exported(storage))
    assert result["width"] / result["height"] == pytest.approx(9 / 16, abs=0.01)
    assert result["durationMs"] == pytest.approx(3000, abs=160)
    assert result["sizeBytes"] == exported(storage).stat().st_size
    assert len(result["segments"]) == 1
    codecs = {s["codec_name"] for s in streams(exported(storage))["streams"]}
    assert codecs == {"h264", "aac"}
    assert no_scratch_left(context.settings)


@pytest.mark.parametrize(
    ("aspect", "ratio"), [("9:16", 9 / 16), ("16:9", 16 / 9), ("1:1", 1.0), ("4:5", 0.8)]
)
async def test_every_social_shape_is_exact(
    context: Context, storage: FolderStorage, aspect: str, ratio: float
) -> None:
    solid(storage, "640x360", 4)
    result = await export(context, [segment(0, 2000, fmt=render_format(aspect, "center"))])
    assert result["width"] / result["height"] == pytest.approx(ratio, abs=0.01)
    assert (result["width"], result["height"]) == picture_size(exported(storage))


async def test_a_resolution_is_a_ceiling_never_an_upscale(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage, "640x360", 4)
    result = await export(
        context, [segment(0, 2000, fmt=render_format("16:9"))], resolution="1080p"
    )
    # The source is only 360 px on its short edge, so it stays that size.
    assert min(result["width"], result["height"]) == 360


async def test_a_silent_source_gives_a_silent_export(
    context: Context, storage: FolderStorage
) -> None:
    plain_video(storage.root / SOURCE, "320x240", audio=False)
    result = await export(context, [segment(0, 2000), segment(2000, 3500)])
    assert result["audioCodec"] is None
    assert {s["codec_type"] for s in streams(exported(storage))["streams"]} == {"video"}


# --- several clips, joined ---------------------------------------------------------------------


async def test_joined_clips_keep_their_order_length_and_sound_with_picture(
    context: Context, storage: FolderStorage
) -> None:
    # A flash and a beep at 4.0 s in the source. Clip 1 is 1.0 to 3.0 s, clip 2 is 3.5 to 6.0 s,
    # so in the export the flash comes 0.5 s after clip 1 ends: at 2.5 s.
    flash_video(storage.root / SOURCE, flash_at=4.0)
    result = await export(context, [segment(1000, 3000), segment(3500, 6000)])

    assert result["durationMs"] == pytest.approx(4500, abs=200)
    assert [(s["startMs"], s["endMs"]) for s in result["segments"]] == [(1000, 3000), (3500, 6000)]
    video_at, audio_at = onsets(exported(storage))
    # Every encoded clip starts about 0.08 s into its timeline (encoder delay), so allow for it.
    assert video_at == pytest.approx(2.5, abs=0.15)
    assert audio_at == pytest.approx(video_at, abs=0.1)
    facts = streams(exported(storage))
    video = next(s for s in facts["streams"] if s["codec_type"] == "video")
    audio = next(s for s in facts["streams"] if s["codec_type"] == "audio")
    assert abs(float(video["duration"]) - float(audio["duration"])) < 0.15


async def test_the_same_clip_can_be_used_twice_and_overlapping_clips_are_fine(
    context: Context, storage: FolderStorage
) -> None:
    ramp_video(storage.root / SOURCE)
    result = await export(context, [segment(2000, 4000), segment(2000, 4000), segment(3000, 5000)])
    assert result["durationMs"] == pytest.approx(6000, abs=250)
    assert len(result["segments"]) == 3


async def test_captions_appear_only_in_the_clip_that_has_them_and_at_the_right_time(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage, "640x360", 8)
    captions = render_format("9:16", "center", captions=caption_dict())
    result = await export(
        context,
        [
            segment(0, 2000),
            segment(3000, 6000, fmt=captions, transcript=HELLO),
        ],
    )
    assert [s["captionCues"] for s in result["segments"]] == [0, 1]

    def shows(seconds: float) -> bool:
        return int(bright(rgb_frame(exported(storage), seconds)).sum()) > 150

    # "again" is spoken 4.0 to 4.5 s in the source: 1.0 s into clip 2, which starts at 2.0 s.
    assert shows(3.1)
    assert not shows(2.6)
    assert not shows(1.0)


async def test_each_clip_is_loudness_normalized_when_asked(
    context: Context, storage: FolderStorage
) -> None:
    plain_video(storage.root / SOURCE, "320x240", volume=0.03)
    quiet = await export(context, [segment(0, 2000), segment(2000, 4000)])
    quiet_level = mean_volume(exported(storage))
    loud = await export(context, [segment(0, 2000), segment(2000, 4000)], normalizeAudio=True)
    assert quiet["audioNormalized"] is False and loud["audioNormalized"] is True
    assert mean_volume(exported(storage)) > quiet_level + 6


# --- progress ----------------------------------------------------------------------------------


async def test_progress_never_goes_backwards_and_names_the_clip(
    context: Context, storage: FolderStorage
) -> None:
    ramp_video(storage.root / SOURCE)
    seen: list[dict[str, Any]] = []

    async def report(progress: dict[str, Any]) -> None:
        seen.append(progress)

    await export(context, [segment(0, 2000), segment(3000, 5000), segment(6000, 8000)], report)

    percents = [p["percent"] for p in seen]
    assert percents == sorted(percents)
    assert percents[-1] == 100 and seen[-1]["stage"] == "storing"
    assert {p["stage"] for p in seen} >= {"preparing", "rendering", "joining", "checking"}
    assert {p["segment"] for p in seen if p["stage"] == "rendering"} == {1, 2, 3}
    assert all(p["segments"] == 3 for p in seen)


# --- refusing and failing safely ------------------------------------------------------------


async def test_4k_is_refused_unless_the_operator_allowed_it(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage, "640x360", 4)
    with pytest.raises(UnprocessableJobError, match="resolution_unavailable"):
        await export(context, [segment(0, 2000)], resolution="2160p")
    assert not (storage.root / PREFIX).exists()


async def test_4k_when_allowed_is_still_never_an_upscale(
    settings: Settings, storage: FolderStorage
) -> None:
    solid(storage, "640x360", 4)
    allowed = settings.model_copy(update={"export_allow_4k": True})
    result = await export(
        Context(settings=allowed, storage=storage), [segment(0, 2000)], resolution="2160p"
    )
    # 9:16 cut from a 360 px high source: the largest such picture, not an enlarged one.
    assert (result["width"], result["height"]) == (202, 360)


async def test_a_clip_beyond_the_end_of_the_video_fails_and_names_which_one(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage, "640x360", 4)
    with pytest.raises(UnprocessableJobError, match=r"invalid_range: Clip 2 of 2"):
        await export(context, [segment(0, 2000), segment(30_000, 40_000)])
    assert not (storage.root / PREFIX).exists()
    assert no_scratch_left(context.settings)


async def test_a_missing_source_is_not_retried(context: Context) -> None:
    with pytest.raises(UnprocessableJobError, match="source_missing"):
        await export(context, [segment(0, 2000)])


@pytest.mark.parametrize("bad", [[], [{"title": "x"}]])
async def test_a_malformed_job_is_refused(context: Context, bad: list[dict[str, Any]]) -> None:
    with pytest.raises(UnprocessableJobError, match="Invalid job payload"):
        await dispatch("video.export", job(bad), context)


@pytest.mark.parametrize("flaw", [{"fail_upload_of": "thumbnail.jpg"}, {"short": "export.mp4"}])
async def test_a_storage_failure_is_retryable_and_leaves_nothing_half_stored(
    tmp_path: Path, settings: Settings, flaw: dict[str, str]
) -> None:
    root = tmp_path / "flaky"
    root.mkdir()
    storage = FlakyStorage(root, **flaw)
    ramp_video(root / SOURCE)
    context = Context(settings=settings, storage=storage)

    with pytest.raises(RenderError) as failed:
        await export(context, [segment(0, 2000), segment(3000, 5000)])
    assert failed.value.code == "storage_failed" and failed.value.retryable
    assert not (root / PREFIX).exists() or not list((root / PREFIX).glob("*"))
    assert no_scratch_left(settings)


async def test_a_retry_overwrites_the_same_files(context: Context, storage: FolderStorage) -> None:
    ramp_video(storage.root / SOURCE)
    first = await export(context, [segment(0, 2000)])
    second = await export(context, [segment(0, 2000)])
    assert first["videoKey"] == second["videoKey"]
    assert sorted(p.name for p in (storage.root / PREFIX).iterdir()) == [
        "export.mp4",
        "thumbnail.jpg",
    ]


async def test_the_log_is_short_and_says_what_happened(
    context: Context, storage: FolderStorage
) -> None:
    ramp_video(storage.root / SOURCE)
    result = await export(context, [segment(0, 2000, title=f"Clip {i}") for i in range(1, 6)])
    messages = [e["message"] for e in result["log"]]
    assert len(messages) < 20
    assert any("Joined 5 clips" in m for m in messages)
    assert any(m.startswith("Checks passed") for m in messages)
    assert not any(e["level"] == "error" for e in result["log"])
