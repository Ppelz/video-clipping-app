"""Clip rendering with real FFmpeg: trimming accuracy, sound and picture together, bad ranges,
failed jobs and cleanup. The sources are synthetic so that every frame and every sound has a
known time: picture brightness is 25 x seconds, and a flash plus a beep mark one moment."""

import array
import subprocess
from pathlib import Path
from typing import Any

import pytest

from processor.clips import encode as encoding
from processor.clips import pipeline
from processor.clips.errors import RenderError
from processor.clips.log import RenderLog
from processor.clips.ranges import validate_range
from processor.clips.verify import verify_video
from processor.config import Settings
from processor.media.errors import PermanentMediaError
from processor.tasks.handlers import Context, UnprocessableJobError, dispatch

from .conftest import FolderStorage, ffmpeg

H264 = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"]
SOURCE = "uploads/u/p/source.mp4"
PREFIX = "uploads/u/p/clips/c1"
PLAIN_FORMAT = {
    "aspect": "original",
    "reframe": "center",
    "focusX": 0.5,
    "focusY": 0.5,
    "captions": None,
}


def ramp_video(target: Path, seconds: int = 10) -> None:
    """Brightness is 25 x time, and the only keyframe is the first: a cut that snaps to the
    previous keyframe would start at 0 s instead of the requested time."""
    target.parent.mkdir(parents=True, exist_ok=True)
    ffmpeg(
        "-f", "lavfi", "-i",
        f"color=c=black:s=64x48:r=25:d={seconds},format=yuv420p,"
        "geq=lum='min(255,25*T)':cb=128:cr=128",
        "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=48000:duration={seconds}",
        *H264, "-g", "500", "-keyint_min", "500", "-sc_threshold", "0", "-shortest", str(target),
    )  # fmt: skip


def flash_video(target: Path, flash_at: float = 4.0, seconds: int = 10) -> None:
    """Dark picture and silence, except for a bright flash and a loud beep from flash_at."""
    target.parent.mkdir(parents=True, exist_ok=True)
    end = flash_at + 0.4
    ffmpeg(
        "-f", "lavfi", "-i",
        f"color=c=black:s=64x48:r=25:d={seconds},format=yuv420p,"
        f"geq=lum='if(between(T,{flash_at},{end}),235,20)':cb=128:cr=128",
        "-f", "lavfi", "-i",
        f"aevalsrc='if(between(t,{flash_at},{end}),0.8*sin(2*PI*1000*t),0)':s=48000:d={seconds}",
        *H264, "-g", "500", "-keyint_min", "500", "-sc_threshold", "0", "-shortest", str(target),
    )  # fmt: skip


def plain_video(target: Path, size: str, *, audio: bool = True, volume: float = 0.5) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    inputs = ["-f", "lavfi", "-i", f"testsrc2=size={size}:rate=25:duration=4"]
    if audio:
        inputs += [
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=300:sample_rate=48000:duration=4,volume={volume}",
        ]
    ffmpeg(*inputs, *H264, *([] if audio else ["-an"]), str(target))


def shown(seconds: float) -> float:
    """The brightness a frame at this time should show once read back as full-range gray."""
    return max(0.0, min(255.0, (25 * seconds - 16) * 255 / 219))


def frame_lumas(path: Path) -> list[float]:
    """Average brightness of each frame, in order."""
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-vf", "scale=16:12", "-f", "rawvideo",
         "-pix_fmt", "gray", "-"],
        check=True, capture_output=True,
    ).stdout  # fmt: skip
    size = 16 * 12
    return [sum(raw[i : i + size]) / size for i in range(0, len(raw) - size + 1, size)]


def samples(path: Path) -> array.array[int]:
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-vn", "-ac", "1", "-ar", "8000",
         "-f", "s16le", "-"],
        check=True, capture_output=True,
    ).stdout  # fmt: skip
    data = array.array("h")
    data.frombytes(raw)
    return data


def onsets(path: Path) -> tuple[float, float]:
    """When the flash and the beep begin, in seconds from the start of the file."""
    video = next(i for i, luma in enumerate(frame_lumas(path)) if luma > 128) / 25
    audio = next(i for i, value in enumerate(samples(path)) if abs(value) > 8000) / 8000
    return video, audio


def mean_volume(path: Path) -> float:
    report = subprocess.run(
        ["ffmpeg", "-i", str(path), "-vn", "-af", "volumedetect", "-f", "null", "-"],
        check=True, capture_output=True, text=True,
    ).stderr  # fmt: skip
    line = next(x for x in report.splitlines() if "mean_volume" in x)
    return float(line.split("mean_volume:")[1].split("dB")[0])


def streams(path: Path) -> dict[str, Any]:
    import json

    out = subprocess.run(
        ["ffprobe", "-v", "error", "-print_format", "json", "-show_streams",
         "-show_format", str(path)],
        check=True, capture_output=True,
    ).stdout  # fmt: skip
    return json.loads(out)  # type: ignore[no-any-return]


def payload(start_ms: int, end_ms: int, **extra: object) -> dict[str, object]:
    return {
        "sourceKey": SOURCE,
        "outputPrefix": PREFIX,
        "startMs": start_ms,
        "endMs": end_ms,
        "resolution": "source",
        "normalizeAudio": False,
        "format": PLAIN_FORMAT,
        "transcript": [],
        **extra,
    }


async def render(context: Context, start_ms: int, end_ms: int, **extra: object) -> dict[str, Any]:
    return await dispatch("video.render", payload(start_ms, end_ms, **extra), context)


def clip_path(storage: FolderStorage) -> Path:
    return storage.root / PREFIX / "clip.mp4"


def no_scratch_left(settings: Settings) -> bool:
    return not settings.scratch_dir or not list(settings.scratch_dir.glob("clipping-job-*"))


# --- trimming accuracy ------------------------------------------------------------------


async def test_the_cut_starts_and_ends_on_the_requested_frames(
    context: Context, storage: FolderStorage
) -> None:
    ramp_video(storage.root / SOURCE)
    result = await render(context, 3400, 7200)

    assert result["durationMs"] == pytest.approx(3800, abs=160)
    assert (result["startMs"], result["endMs"]) == (3400, 7200)
    lumas = frame_lumas(clip_path(storage))
    # Brightness is 25 x time, one frame (40 ms) is one step, and lossy coding adds a little.
    assert lumas[0] == pytest.approx(shown(3.4), abs=5)
    assert lumas[-1] == pytest.approx(shown(7.16), abs=5)
    assert len(lumas) == pytest.approx(3.8 * 25, abs=2)


async def test_a_cut_at_the_very_start_and_very_end_of_the_video(
    context: Context, storage: FolderStorage
) -> None:
    ramp_video(storage.root / SOURCE)
    result = await render(context, 0, 10_000)
    assert result["durationMs"] == pytest.approx(10_000, abs=160)
    lumas = frame_lumas(clip_path(storage))
    assert lumas[0] == pytest.approx(0, abs=5)
    assert lumas[-1] == pytest.approx(shown(9.96), abs=6)


async def test_an_end_a_hair_past_the_video_is_brought_back_and_logged(
    context: Context, storage: FolderStorage
) -> None:
    ramp_video(storage.root / SOURCE)
    result = await render(context, 6000, 10_300)
    assert result["endMs"] == pytest.approx(10_000, abs=50)
    assert any("End moved" in entry["message"] for entry in result["log"])


# --- sound and picture ----------------------------------------------------------------------


@pytest.mark.parametrize(("start_ms", "end_ms"), [(2000, 8000), (1370, 7000), (3950, 6000)])
async def test_sound_and_picture_stay_together(
    context: Context, storage: FolderStorage, start_ms: int, end_ms: int
) -> None:
    flash_video(storage.root / SOURCE, flash_at=4.0)
    await render(context, start_ms, end_ms)

    video, audio = onsets(clip_path(storage))
    expected = max(0.0, 4.0 - start_ms / 1000)
    assert video == pytest.approx(expected, abs=0.08)
    assert audio == pytest.approx(expected, abs=0.08)
    assert abs(video - audio) < 0.08


async def test_stream_lengths_and_start_times_agree(
    context: Context, storage: FolderStorage
) -> None:
    flash_video(storage.root / SOURCE)
    await render(context, 1370, 8130)
    found = {s["codec_type"]: s for s in streams(clip_path(storage))["streams"]}
    assert abs(float(found["video"]["start_time"]) - float(found["audio"]["start_time"])) < 0.1
    assert abs(float(found["video"]["duration"]) - float(found["audio"]["duration"])) < 0.15


# --- format, size and audio options -----------------------------------------------------------


async def test_the_output_is_a_playable_h264_aac_mp4_with_a_thumbnail(
    context: Context, storage: FolderStorage
) -> None:
    ramp_video(storage.root / SOURCE)
    result = await render(context, 1000, 4000)

    info = streams(clip_path(storage))
    assert "mp4" in info["format"]["format_name"]
    kinds = {s["codec_type"]: s for s in info["streams"]}
    assert kinds["video"]["codec_name"] == "h264"
    assert kinds["video"]["pix_fmt"] == "yuv420p"
    assert kinds["audio"]["codec_name"] == "aac"
    assert (result["videoCodec"], result["audioCodec"]) == ("h264", "aac")
    assert result["sizeBytes"] == clip_path(storage).stat().st_size
    assert storage.content_types[f"{PREFIX}/clip.mp4"] == "video/mp4"
    thumbnail = storage.root / result["thumbnailKey"]
    assert thumbnail.read_bytes()[:3] == b"\xff\xd8\xff"
    assert result["thumbnailBytes"] == thumbnail.stat().st_size
    assert storage.content_types[result["thumbnailKey"]] == "image/jpeg"
    assert any("Checks passed" in entry["message"] for entry in result["log"])


@pytest.mark.parametrize(
    ("resolution", "expected"),
    [("source", (1280, 720)), ("1080p", (1280, 720)), ("720p", (1280, 720)), ("480p", (854, 480))],
)
async def test_resolution_is_capped_never_upscaled_and_keeps_the_aspect_ratio(
    context: Context, storage: FolderStorage, resolution: str, expected: tuple[int, int]
) -> None:
    plain_video(storage.root / SOURCE, "1280x720")
    result = await render(context, 500, 3000, resolution=resolution)
    assert (result["width"], result["height"]) == expected
    assert result["width"] / result["height"] == pytest.approx(16 / 9, rel=0.01)


async def test_odd_sizes_are_made_even_and_a_portrait_video_keeps_its_shape(
    context: Context, storage: FolderStorage
) -> None:
    plain_video(storage.root / SOURCE, "361x641")
    result = await render(context, 0, 2000)
    assert (result["width"], result["height"]) == (360, 640)
    plain_video(storage.root / SOURCE, "720x1280")
    result = await render(context, 0, 2000, resolution="480p")
    assert (result["width"], result["height"]) == (270, 480)


async def test_audio_can_be_normalized(context: Context, storage: FolderStorage) -> None:
    plain_video(storage.root / SOURCE, "320x180", volume=0.03)
    plain = await render(context, 0, 3000)
    quiet = mean_volume(clip_path(storage))
    normalized = await render(context, 0, 3000, normalizeAudio=True)
    loud = mean_volume(clip_path(storage))

    assert plain["audioNormalized"] is False
    assert normalized["audioNormalized"] is True
    assert loud > quiet + 8
    assert loud == pytest.approx(-16, abs=5)


async def test_a_silent_track_is_left_alone_and_the_log_says_so(
    context: Context, storage: FolderStorage
) -> None:
    (storage.root / SOURCE).parent.mkdir(parents=True)
    ffmpeg(
        "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=25:duration=3",
        "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", *H264, "-t", "3",
        str(storage.root / SOURCE),
    )  # fmt: skip
    result = await render(context, 0, 2000, normalizeAudio=True)
    assert result["audioNormalized"] is False
    assert any("silent" in e["message"] or "measure" in e["message"] for e in result["log"])


async def test_a_video_without_sound_gives_a_clip_without_sound(
    context: Context, storage: FolderStorage
) -> None:
    plain_video(storage.root / SOURCE, "320x180", audio=False)
    result = await render(context, 500, 2500, normalizeAudio=True)
    assert result["audioCodec"] is None
    assert [s["codec_type"] for s in streams(clip_path(storage))["streams"]] == ["video"]
    assert any("no audio" in e["message"].lower() for e in result["log"])


async def test_progress_and_the_log_are_reported_while_working(
    context: Context, storage: FolderStorage
) -> None:
    ramp_video(storage.root / SOURCE)
    seen: list[dict[str, object]] = []

    async def report(progress: dict[str, object]) -> None:
        seen.append(progress)

    await dispatch("video.render", payload(1000, 6000), context, report)
    percents = [p["percent"] for p in seen]
    assert percents == sorted(percents)  # type: ignore[type-var]
    assert percents[-1] == 100
    assert {p["stage"] for p in seen} == {"preparing", "trimming", "checking", "storing"}
    assert seen[-1]["log"]


# --- invalid timestamps ---------------------------------------------------------------------


@pytest.mark.parametrize(
    ("start_ms", "end_ms"),
    [
        (5000, 5000),  # empty
        (6000, 2000),  # backwards
        (1000, 1300),  # shorter than half a second
        (0, 16 * 60 * 1000),  # longer than the limit
        (10_000, 12_000),  # starts at the end of a 10 s video
        (4000, 30_000),  # ends far beyond it
    ],
)
def test_impossible_ranges_are_refused(start_ms: int, end_ms: int) -> None:
    with pytest.raises(RenderError) as refused:
        validate_range(start_ms, end_ms, 10.0)
    assert refused.value.code == "invalid_range"
    assert not refused.value.retryable


@pytest.mark.parametrize(
    "bad", [{"startMs": -1}, {"endMs": 0}, {"startMs": 1.5}, {"resolution": "8k"}, {"extra": 1}]
)
async def test_a_malformed_job_is_refused_before_any_work(
    context: Context, storage: FolderStorage, settings: Settings, bad: dict[str, object]
) -> None:
    ramp_video(storage.root / SOURCE)
    with pytest.raises(UnprocessableJobError, match="Invalid job payload"):
        await dispatch("video.render", {**payload(1000, 3000), **bad}, context)
    assert not (storage.root / PREFIX).exists()
    assert no_scratch_left(settings)


async def test_a_range_outside_the_video_fails_for_good_and_stores_nothing(
    context: Context, storage: FolderStorage, settings: Settings
) -> None:
    ramp_video(storage.root / SOURCE)
    with pytest.raises(UnprocessableJobError, match=r"^invalid_range:"):
        await render(context, 12_000, 15_000)
    assert not (storage.root / PREFIX).exists()
    assert no_scratch_left(settings)


# --- failed jobs --------------------------------------------------------------------------------


async def test_a_missing_source_fails_for_good(
    context: Context, storage: FolderStorage, settings: Settings
) -> None:
    with pytest.raises(UnprocessableJobError, match=r"^source_missing:"):
        await render(context, 0, 2000)
    assert no_scratch_left(settings)


async def test_a_damaged_source_fails_for_good(
    context: Context, storage: FolderStorage, settings: Settings
) -> None:
    target = storage.root / SOURCE
    target.parent.mkdir(parents=True)
    target.write_bytes(b"this is not a video" * 100)
    with pytest.raises(UnprocessableJobError, match=r"^source_unreadable:"):
        await render(context, 0, 2000)
    assert not (storage.root / PREFIX).exists()
    assert no_scratch_left(settings)


async def test_an_encoder_failure_fails_the_job_and_stores_nothing(
    context: Context,
    storage: FolderStorage,
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ramp_video(storage.root / SOURCE)
    original = encoding.encode_arguments
    monkeypatch.setattr(
        encoding,
        "encode_arguments",
        lambda *a, **k: [*original(*a, **k)[:-4], "-c:v", "no_such_encoder", "-f", "mp4", "x.mp4"],
    )
    with pytest.raises(UnprocessableJobError, match=r"^render_failed:"):
        await render(context, 0, 2000)
    assert not (storage.root / PREFIX).exists()
    assert no_scratch_left(settings)


async def test_a_clip_that_runs_too_long_is_stopped(
    storage: FolderStorage, settings: Settings
) -> None:
    ramp_video(storage.root / SOURCE)
    slow = settings.model_copy(
        update={"render_base_timeout_seconds": 0.001, "render_timeout_per_clip_second": 0.001}
    )
    with pytest.raises(UnprocessableJobError, match=r"^render_timeout:"):
        await render(Context(settings=slow, storage=storage), 0, 8000)
    assert not (storage.root / PREFIX).exists()
    assert no_scratch_left(settings)


def broken_encoder(make: Any) -> Any:
    """An encoder that 'succeeds' but writes a file that should fail the checks."""

    async def encode(source: Path, output: Path, options: Any, **_: Any) -> None:
        make(source, output, options)

    return encode


@pytest.mark.parametrize(
    "damage",
    [
        "truncated",
        "wrong_length",
        "sound_cut_short",
        "wrong_codec",
        "garbage",
    ],
)
async def test_a_file_that_fails_its_checks_is_never_stored_or_marked_ready(
    context: Context,
    storage: FolderStorage,
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
    damage: str,
) -> None:
    ramp_video(storage.root / SOURCE)

    def make(source: Path, output: Path, options: Any) -> None:
        good = ["-f", "mp4", "-movflags", "+faststart"]
        seek = ["-ss", f"{options.start}", "-i", str(source)]
        if damage == "wrong_length":
            ffmpeg(*seek, "-t", "1", *H264, *good, str(output))
        elif damage == "sound_cut_short":
            ffmpeg(*seek, "-t", f"{options.length}", "-af", "atrim=0:1", "-c:v", "libx264",
                   "-pix_fmt", "yuv420p", "-c:a", "aac", *good, str(output))  # fmt: skip
        elif damage == "wrong_codec":
            ffmpeg(
                *seek, "-t", f"{options.length}", "-c:v", "mpeg4", "-c:a", "aac", *good, str(output)
            )
        elif damage == "garbage":
            output.write_bytes(b"\x00" * 5000)
        else:
            ffmpeg(*seek, "-t", f"{options.length}", *H264, *good, str(output))
            data = output.read_bytes()
            output.write_bytes(data[: len(data) // 2])

    monkeypatch.setattr(pipeline, "encode", broken_encoder(make))
    with pytest.raises(UnprocessableJobError, match=r"^output_invalid:"):
        await render(context, 1000, 5000)
    assert not (storage.root / PREFIX).exists()
    assert no_scratch_left(settings)


async def test_the_checker_names_what_is_wrong(tmp_path: Path) -> None:
    ramp_video(tmp_path / "ok.mp4", seconds=4)
    log = RenderLog()
    facts = await verify_video(
        tmp_path / "ok.mp4", expected_seconds=4, expect_audio=True, max_height=None,
        timeout=30, log=log,
    )  # fmt: skip
    assert (facts.video_codec, facts.audio_codec) == ("h264", "aac")
    with pytest.raises(RenderError):
        await verify_video(
            tmp_path / "ok.mp4", expected_seconds=2, expect_audio=True, max_height=None,
            timeout=30, log=log,
        )  # fmt: skip
    with pytest.raises(RenderError):
        await verify_video(
            tmp_path / "ok.mp4", expected_seconds=4, expect_audio=True, max_height=32,
            timeout=30, log=log,
        )  # fmt: skip
    assert [e.level for e in log.entries] == ["error", "error"]


class FlakyStorage(FolderStorage):
    def __init__(self, root: Path, *, fail_upload_of: str | None = None, short: str | None = None):
        super().__init__(root)
        self.fail_upload_of, self.short = fail_upload_of, short

    def upload(self, source: Path, key: str, content_type: str) -> None:
        if self.fail_upload_of and key.endswith(self.fail_upload_of):
            raise OSError("connection reset")
        super().upload(source, key, content_type)

    def size(self, key: str) -> int | None:
        real = super().size(key)
        return real - 1 if real and self.short and key.endswith(self.short) else real


@pytest.mark.parametrize("flaw", [{"fail_upload_of": "thumbnail.jpg"}, {"short": "clip.mp4"}])
async def test_a_storage_failure_is_retryable_and_leaves_no_half_stored_clip(
    tmp_path: Path, settings: Settings, flaw: dict[str, str]
) -> None:
    root = tmp_path / "flaky"
    root.mkdir()
    storage = FlakyStorage(root, **flaw)
    ramp_video(root / SOURCE)
    context = Context(settings=settings, storage=storage)

    with pytest.raises(RenderError) as failed:
        await render(context, 1000, 4000)
    assert failed.value.code == "storage_failed"
    assert failed.value.retryable
    assert not list((root / PREFIX).glob("*")) if (root / PREFIX).exists() else True
    assert no_scratch_left(settings)


async def test_a_retry_after_a_failure_succeeds_and_overwrites_the_same_files(
    tmp_path: Path, settings: Settings
) -> None:
    root = tmp_path / "retry"
    root.mkdir()
    ramp_video(root / SOURCE)
    with pytest.raises(RenderError):
        await render(
            Context(settings=settings, storage=FlakyStorage(root, fail_upload_of="thumbnail.jpg")),
            1000,
            4000,
        )
    result = await render(Context(settings=settings, storage=FolderStorage(root)), 1000, 4000)
    assert result["videoKey"] == f"{PREFIX}/clip.mp4"
    assert (root / result["videoKey"]).is_file()


async def test_scratch_files_are_removed_after_success(
    context: Context, storage: FolderStorage, settings: Settings
) -> None:
    ramp_video(storage.root / SOURCE)
    await render(context, 0, 3000)
    assert no_scratch_left(settings)


async def test_a_source_that_vanishes_from_storage_is_reported_as_missing(
    context: Context, storage: FolderStorage, monkeypatch: pytest.MonkeyPatch
) -> None:
    def gone(self: FolderStorage, key: str, target: Path) -> None:
        raise PermanentMediaError("The stored video is missing")

    monkeypatch.setattr(FolderStorage, "download", gone)
    with pytest.raises(UnprocessableJobError, match=r"^source_missing:"):
        await render(context, 0, 2000)
