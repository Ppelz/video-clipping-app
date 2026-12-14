"""The FFmpeg commands that cut, scale and encode a clip."""

import asyncio
import contextlib
import json
import logging
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path

from ..media.errors import MediaError
from ..media.process import INPUT_RESTRICTIONS, input_argument, run_tool
from ..reframe.graph import VideoGraph
from .errors import RenderError
from .log import RenderLog

logger = logging.getLogger(__name__)

HEIGHTS = {"2160p": 2160, "1080p": 1080, "720p": 720, "480p": 480}
TARGET_LUFS = -16.0
TRUE_PEAK_DB = -1.5
LOUDNESS_RANGE = 11.0
AUDIO_BITRATE = "160k"
AUDIO_RATE = 48_000
# Rebuilds audio timestamps so a gap or overlap in the source cannot move sound against picture.
SYNC_FILTER = "aresample=async=1:first_pts=0"

OnProgress = Callable[[float], Awaitable[None]]


@dataclass(frozen=True)
class EncodeOptions:
    start: float
    end: float
    resolution: str
    has_audio: bool
    audio_channels: int | None
    x264_preset: str
    crf: int
    # Extra audio filters from the loudness measurement, or None for no normalization.
    loudnorm: str | None = None
    # Crop, blurred fill and captions. None keeps the original shape (see video_filter).
    graph: VideoGraph | None = None

    @property
    def length(self) -> float:
        return self.end - self.start


def video_filter(resolution: str) -> str:
    """Original aspect ratio, never upscaled, and always even sizes (H.264 needs them)."""
    cap = HEIGHTS.get(resolution)
    if cap is None:
        return "scale=trunc(iw/2)*2:trunc(ih/2)*2"
    return f"scale=-2:'trunc(min({cap},ih)/2)*2'"


def _seek(source: Path, start: float, length: float) -> list[str]:
    # -ss before -i seeks fast, then FFmpeg decodes up to the exact time and drops the
    # frames before it, so the cut is on the requested frame, not the previous keyframe.
    return [
        "-ss",
        f"{start:.3f}",
        *INPUT_RESTRICTIONS,
        "-i",
        input_argument(source),
        "-t",
        f"{length:.3f}",
    ]


def graph_script(output: Path) -> Path:
    return output.with_name("video.filtergraph")


def _video_graph_arguments(output: Path, options: EncodeOptions) -> list[str]:
    if options.graph is None:
        return ["-map", "0:v:0", "-vf", video_filter(options.resolution)]
    # The graph is read from a file so that nothing in it is parsed from a command line.
    script = str(graph_script(output))
    if options.graph.complex:
        return ["-filter_complex_script", script, "-map", "[vout]"]
    return ["-map", "0:v:0", "-filter_script:v", script]


def encode_arguments(source: Path, output: Path, options: EncodeOptions) -> list[str]:
    arguments = [
        "-nostdin",
        "-v",
        "error",
        "-y",
        *_seek(source, options.start, options.length),
        *_video_graph_arguments(output, options),
        *["-c:v", "libx264", "-preset", options.x264_preset, "-crf", str(options.crf)],
        *["-profile:v", "high", "-pix_fmt", "yuv420p"],
    ]
    if options.has_audio:
        audio_filter = (
            SYNC_FILTER if options.loudnorm is None else f"{SYNC_FILTER},{options.loudnorm}"
        )
        arguments += ["-map", "0:a:0", "-af", audio_filter, "-c:a", "aac", "-b:a", AUDIO_BITRATE]
        arguments += ["-ar", str(AUDIO_RATE)]
        if options.audio_channels and options.audio_channels > 2:
            arguments += ["-ac", "2"]
    else:
        arguments += ["-an"]
    arguments += [
        # Nothing from the source's tags (location, device) is carried into the clip.
        *["-map_metadata", "-1", "-map_chapters", "-1"],
        *["-avoid_negative_ts", "make_zero", "-movflags", "+faststart"],
        *["-progress", "pipe:1", "-nostats", "-f", "mp4", input_argument(output)],
    ]
    return arguments


async def encode(
    source: Path,
    output: Path,
    options: EncodeOptions,
    *,
    timeout: float,
    on_progress: OnProgress,
) -> None:
    """Run the encode, reporting how much of the clip is done. No shell, killed on any exit."""
    arguments = encode_arguments(source, output, options)
    try:
        if options.graph is not None:
            graph_script(output).write_text(options.graph.text + "\n", encoding="utf-8")
        process = await asyncio.create_subprocess_exec(
            "ffmpeg",
            *arguments,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            # Caption files and fonts are named relative to the scratch folder, so no path
            # ever has to be escaped inside the filter graph.
            cwd=output.parent,
        )
    except OSError as error:
        raise RenderError("render_failed", "could not start ffmpeg", retryable=True) from error

    stdout, stderr_pipe = process.stdout, process.stderr
    if stdout is None or stderr_pipe is None:  # not possible with PIPE; keeps the types honest
        raise RenderError("render_failed", "ffmpeg pipes were not created", retryable=True)
    errors = asyncio.create_task(stderr_pipe.read())
    try:
        async with asyncio.timeout(timeout):
            async for raw in stdout:
                line = raw.decode(errors="replace").strip()
                if line.startswith("out_time_us="):
                    try:
                        done = int(line.partition("=")[2]) / 1_000_000
                    except ValueError:
                        continue
                    await on_progress(max(0.0, min(1.0, done / options.length)))
            await process.wait()
    except TimeoutError as error:
        raise RenderError(
            "render_timeout", f"ffmpeg ran longer than {timeout:g} s", retryable=False
        ) from error
    finally:
        if process.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                process.kill()
            await process.wait()
        stderr = (await errors).decode(errors="replace")[-2000:]

    code = process.returncode
    if code != 0:
        # FFmpeg's own words can contain server paths: logs only, never the job result.
        logger.warning("ffmpeg exited with %s: %s", code, stderr)
        raise RenderError(
            "render_failed",
            f"ffmpeg exited with {code}",
            retryable=code is not None and code < 0,
        )
    if stderr.strip():
        logger.info("ffmpeg reported: %s", stderr.strip())


_JSON_BLOCK = re.compile(r"\{[^{}]*\}", re.DOTALL)


async def measure_loudness(
    source: Path, start: float, length: float, *, timeout: float, log: RenderLog
) -> str | None:
    """First pass of two-pass loudness normalization.

    Returns the filter for the second pass, or None if the audio can't be measured (for
    example when it is silent), in which case the clip is left as it is.
    """
    first_pass = (
        f"{SYNC_FILTER},loudnorm=I={TARGET_LUFS}:TP={TRUE_PEAK_DB}:LRA={LOUDNESS_RANGE}"
        ":print_format=json"
    )
    try:
        report = await run_tool(
            "ffmpeg",
            [
                "-nostdin",
                *["-v", "info", "-hide_banner", "-nostats"],
                *_seek(source, start, length),
                *["-map", "0:a:0", "-af", first_pass, "-f", "null", "-"],
            ],
            timeout=timeout,
            return_stderr=True,
        )
    except MediaError as error:
        log.warning(f"Could not measure loudness ({error}); the audio level is left as it is")
        return None
    blocks = _JSON_BLOCK.findall(report.decode(errors="replace"))
    try:
        data = json.loads(blocks[-1])
        measured = {
            key: float(data[key])
            for key in ("input_i", "input_tp", "input_lra", "input_thresh", "target_offset")
        }
    except (IndexError, KeyError, ValueError):
        log.warning("Loudness could not be read; the audio level is left as it is")
        return None
    if any(value in (float("inf"), float("-inf")) or value != value for value in measured.values()):
        log.warning("The audio is silent or too quiet to measure; its level is left as it is")
        return None
    log.info(f"Measured loudness {measured['input_i']:.1f} LUFS; normalizing to {TARGET_LUFS:g}")
    return (
        f"loudnorm=I={TARGET_LUFS}:TP={TRUE_PEAK_DB}:LRA={LOUDNESS_RANGE}"
        f":measured_I={measured['input_i']}:measured_TP={measured['input_tp']}"
        f":measured_LRA={measured['input_lra']}:measured_thresh={measured['input_thresh']}"
        f":offset={measured['target_offset']}:linear=true"
    )
