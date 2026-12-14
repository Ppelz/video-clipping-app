"""Checks a finished clip before anything calls it ready."""

import json
from dataclasses import dataclass
from pathlib import Path

from ..media.errors import MediaError
from ..media.process import INPUT_RESTRICTIONS, input_argument, run_tool
from .errors import RenderError
from .log import RenderLog

# How far the clip's length may differ from what was asked: a little for rounding and
# audio frames, plus one video frame.
DURATION_SLACK_SECONDS = 0.12
# Picture and sound must start together and run for the same time (AAC pads by about 20 ms).
START_SLACK_SECONDS = 0.1
LENGTH_SLACK_SECONDS = 0.15
JPEG_START = b"\xff\xd8\xff"


@dataclass(frozen=True)
class OutputFacts:
    duration: float
    width: int
    height: int
    video_codec: str
    audio_codec: str | None


def _number(value: object) -> float | None:
    try:
        number = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    return number if number == number and abs(number) != float("inf") else None


def _frame_rate(value: object) -> float:
    top, _, bottom = str(value or "").partition("/")
    a, b = _number(top), _number(bottom or "1")
    return a / b if a and b else 25.0


async def verify_video(
    path: Path,
    *,
    expected_seconds: float,
    expect_audio: bool,
    max_height: int | None,
    timeout: float,
    log: RenderLog,
    expected_size: tuple[int, int] | None = None,
    extra_slack: float = 0.0,
) -> OutputFacts:
    """Raises RenderError("output_invalid") naming the first check that fails (in the log)."""

    def fail(reason: str) -> RenderError:
        log.error(f"Output check failed: {reason}")
        return RenderError("output_invalid", reason)

    try:
        raw = await run_tool(
            "ffprobe",
            [
                *["-v", "error", *INPUT_RESTRICTIONS, "-print_format", "json"],
                *["-show_format", "-show_streams", "-i", input_argument(path)],
            ],
            timeout=timeout,
        )
        data = json.loads(raw)
    except (MediaError, ValueError) as error:
        raise fail(f"the output could not be read back ({error})") from error

    streams = data.get("streams", [])
    videos = [s for s in streams if s.get("codec_type") == "video"]
    audios = [s for s in streams if s.get("codec_type") == "audio"]
    container = data.get("format", {})
    if "mp4" not in str(container.get("format_name", "")).split(","):
        raise fail(f"container is {container.get('format_name')}, not MP4")
    if len(videos) != 1 or videos[0].get("codec_name") != "h264":
        raise fail("the output does not have exactly one H.264 video stream")
    video = videos[0]
    width, height = int(video.get("width", 0)), int(video.get("height", 0))
    if width <= 0 or height <= 0 or width % 2 or height % 2:
        raise fail(f"unusable picture size {width}x{height}")
    if expected_size is not None and (width, height) != expected_size:
        raise fail(f"picture is {width}x{height}, expected {expected_size[0]}x{expected_size[1]}")
    if max_height is not None and height > max_height:
        raise fail(f"picture is {height} px high, over the {max_height} px limit")
    if video.get("pix_fmt") != "yuv420p":
        raise fail(f"pixel format {video.get('pix_fmt')} will not play everywhere")
    if expect_audio and not (len(audios) == 1 and audios[0].get("codec_name") == "aac"):
        raise fail("the source has sound but the output has no AAC audio stream")
    if not expect_audio and audios:
        raise fail("the output has sound the source did not have")

    duration = _number(container.get("duration")) or _number(video.get("duration"))
    if duration is None:
        raise fail("the output has no duration")
    allowed = DURATION_SLACK_SECONDS + extra_slack + 1 / _frame_rate(video.get("avg_frame_rate"))
    if abs(duration - expected_seconds) > allowed:
        raise fail(
            f"length is {duration:.3f} s, expected {expected_seconds:.3f} s (±{allowed:.3f} s)"
        )

    if audios:
        audio = audios[0]
        v_start, a_start = _number(video.get("start_time")), _number(audio.get("start_time"))
        if (
            v_start is not None
            and a_start is not None
            and abs(v_start - a_start) > START_SLACK_SECONDS
        ):
            raise fail(f"sound starts {a_start - v_start:+.3f} s from the picture")
        v_len, a_len = _number(video.get("duration")), _number(audio.get("duration"))
        if v_len is not None and a_len is not None and abs(v_len - a_len) > LENGTH_SLACK_SECONDS:
            raise fail(f"sound is {a_len:.3f} s long but the picture is {v_len:.3f} s")

    # Decode everything once. Any complaint at all means the file is not trustworthy.
    try:
        complaints = await run_tool(
            "ffmpeg",
            [
                *["-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file"],
                *["-i", input_argument(path), "-f", "null", "-"],
            ],
            timeout=timeout,
            return_stderr=True,
        )
    except MediaError as error:
        raise fail(f"the output does not decode cleanly ({error})") from error
    if complaints.strip():
        raise fail("decoding reported errors: " + complaints.decode(errors="replace")[:200])

    return OutputFacts(
        duration=duration,
        width=width,
        height=height,
        video_codec="h264",
        audio_codec="aac" if audios else None,
    )


def verify_thumbnail(path: Path, log: RenderLog) -> int:
    """A real JPEG with something in it. Returns its size."""
    try:
        with path.open("rb") as file:
            head = file.read(3)
        size = path.stat().st_size
    except OSError as error:
        log.error(f"Thumbnail check failed: {error}")
        raise RenderError("output_invalid", "the thumbnail could not be read") from error
    if head != JPEG_START or size < 200:
        log.error("Thumbnail check failed: not a usable JPEG")
        raise RenderError("output_invalid", "the thumbnail is not a usable JPEG")
    return size
