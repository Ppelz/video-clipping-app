"""Video metadata extraction."""

import json
import math
from pathlib import Path
from typing import Any

from ..contracts import AudioStream, VideoMetadata, VideoStream
from .errors import PermanentMediaError
from .process import INPUT_RESTRICTIONS, input_argument, run_tool


async def probe(path: Path, *, timeout: float) -> VideoMetadata:
    stdout = await run_tool(
        "ffprobe",
        [
            "-v",
            "error",
            *INPUT_RESTRICTIONS,
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            "-i",
            input_argument(path),
        ],
        timeout=timeout,
    )
    return parse_probe_output(json.loads(stdout))


def parse_probe_output(data: dict[str, Any]) -> VideoMetadata:
    streams = data.get("streams", [])
    container = data.get("format", {})

    # Cover art is reported as a video stream; it is not one.
    video = next(
        (
            s
            for s in streams
            if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")
        ),
        None,
    )
    if video is None or not video.get("width") or not video.get("height"):
        raise PermanentMediaError("The file has no video stream")

    duration = _number(container.get("duration")) or _number(video.get("duration"))
    if duration is None:
        raise PermanentMediaError("The video duration could not be determined")

    audio_streams = [s for s in streams if s.get("codec_type") == "audio"]
    audio = audio_streams[0] if audio_streams else None
    rotation = _rotation(video)
    width, height = video["width"], video["height"]
    if abs(rotation % 180) == 90:
        width, height = height, width

    return VideoMetadata(
        container=container.get("format_name", "unknown"),
        duration_seconds=duration,
        size_bytes=int(container.get("size", 0)),
        bit_rate=_integer(container.get("bit_rate")),
        aspect_ratio=aspect_ratio(width, height),
        audio_stream_count=len(audio_streams),
        video=VideoStream(
            codec=video.get("codec_name", "unknown"),
            width=video["width"],
            height=video["height"],
            frame_rate=_frame_rate(video.get("avg_frame_rate")),
            rotation=rotation,
        ),
        audio=None
        if audio is None
        else AudioStream(
            codec=audio.get("codec_name", "unknown"),
            sample_rate=_integer(audio.get("sample_rate")),
            channels=_integer(audio.get("channels")),
            bit_rate=_integer(audio.get("bit_rate")),
        ),
    )


COMMON_RATIOS = ((16, 9), (9, 16), (4, 3), (3, 4), (1, 1), (4, 5), (5, 4), (21, 9))


def aspect_ratio(width: int, height: int) -> str:
    """The familiar name when within 1% of one, otherwise the exact reduced ratio."""
    for w, h in COMMON_RATIOS:
        if abs(width / height - w / h) / (w / h) < 0.01:
            return f"{w}:{h}"
    divisor = math.gcd(width, height)
    return f"{width // divisor}:{height // divisor}"


def _number(value: object) -> float | None:
    """FFprobe reports numbers as strings, and unknown values as 'N/A'."""
    try:
        number = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    return number if 0 < number < float("inf") else None


def _integer(value: object) -> int | None:
    number = _number(value)
    return None if number is None else int(number)


def _frame_rate(value: str | None) -> float | None:
    numerator, _, denominator = (value or "").partition("/")
    top, bottom = _number(numerator), _number(denominator or "1")
    return round(top / bottom, 3) if top and bottom else None


def _rotation(stream: dict[str, Any]) -> int:
    for side_data in stream.get("side_data_list", []):
        if "rotation" in side_data:
            return int(side_data["rotation"])
    return int(stream.get("tags", {}).get("rotate", 0))
