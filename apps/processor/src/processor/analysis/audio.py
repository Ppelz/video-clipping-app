"""Extracts speech-ready audio, levels it if quiet, and cuts it into chunks at pauses."""

import re
from dataclasses import dataclass
from pathlib import Path

from ..media.process import INPUT_RESTRICTIONS, input_argument, run_tool

SAMPLE_RATE = 16_000
# Mean level below this is boosted; a peak below the second means there is nothing to hear.
QUIET_MEAN_DB = -27.0
SILENT_PEAK_DB = -55.0
SEARCH_SECONDS = 60.0
OVERLAP_SECONDS = 3.0

_OWN_AUDIO = ("-protocol_whitelist", "file", "-format_whitelist", "flac")
_OUTPUT = ("-ac", "1", "-ar", str(SAMPLE_RATE), "-c:a", "flac")


@dataclass(frozen=True)
class Chunk:
    path: Path
    # Words are kept if their middle falls in [start, end); the file runs a little longer.
    start: float
    end: float


@dataclass(frozen=True)
class Levels:
    mean_db: float
    peak_db: float
    silences: list[tuple[float, float]]


def parse_levels(log: str) -> Levels:
    def last(name: str) -> float:
        found = re.findall(rf"{name}: (-?[\d.]+|-inf) dB", log)
        return float(found[-1]) if found else float("-inf")

    starts = [float(v) for v in re.findall(r"silence_start: (-?[\d.]+)", log)]
    ends = [float(v) for v in re.findall(r"silence_end: (-?[\d.]+)", log)]
    return Levels(last("mean_volume"), last("max_volume"), list(zip(starts, ends, strict=False)))


def chunk_bounds(
    duration: float, silences: list[tuple[float, float]], target: float
) -> list[tuple[float, float]]:
    """Cut about every `target` seconds, preferring the middle of a nearby pause."""
    pauses = [(start + end) / 2 for start, end in silences]
    bounds: list[tuple[float, float]] = []
    start = 0.0
    while duration - start > target * 1.15:
        goal = start + target
        window = min(SEARCH_SECONDS, target / 4)
        near = [p for p in pauses if abs(p - goal) <= window]
        end = min(near, key=lambda p: abs(p - goal)) if near else goal
        bounds.append((start, end))
        start = end
    bounds.append((start, duration))
    return bounds


async def _levels(audio: Path, timeout: float) -> Levels:
    log = await run_tool(
        "ffmpeg",
        [
            "-nostdin",
            "-hide_banner",
            *_OWN_AUDIO,
            "-i",
            input_argument(audio),
            "-af",
            "volumedetect,silencedetect=noise=-35dB:d=0.4",
            "-f",
            "null",
            "-",
        ],
        timeout=timeout,
        return_stderr=True,
    )
    return parse_levels(log.decode(errors="replace"))


async def prepare_chunks(
    source: Path, folder: Path, *, duration: float, chunk_seconds: float, timeout: float
) -> list[Chunk]:
    """An empty list means the track is silent."""
    # Decoding a long video takes longer than the usual single-operation limit.
    timeout = max(timeout, duration)
    audio = folder / "audio.flac"
    await run_tool(
        "ffmpeg",
        [
            "-nostdin",
            "-v",
            "error",
            "-y",
            *INPUT_RESTRICTIONS,
            "-i",
            input_argument(source),
            "-map",
            "0:a:0",
            "-vn",
            # Pads gaps and a late start, so audio times stay equal to video times.
            "-af",
            "aresample=async=1:first_pts=0",
            *_OUTPUT,
            input_argument(audio),
        ],
        timeout=timeout,
    )
    levels = await _levels(audio, timeout)
    if levels.peak_db < SILENT_PEAK_DB:
        return []
    if levels.mean_db < QUIET_MEAN_DB:
        louder = folder / "audio-normalized.flac"
        await run_tool(
            "ffmpeg",
            [
                "-nostdin",
                "-v",
                "error",
                "-y",
                *_OWN_AUDIO,
                "-i",
                input_argument(audio),
                "-af",
                "loudnorm=I=-18:TP=-2",
                *_OUTPUT,
                input_argument(louder),
            ],
            timeout=timeout,
        )
        audio = louder
        levels = await _levels(audio, timeout)

    chunks = []
    for index, (start, end) in enumerate(chunk_bounds(duration, levels.silences, chunk_seconds)):
        path = folder / f"chunk-{index:03}.flac"
        await run_tool(
            "ffmpeg",
            [
                "-nostdin",
                "-v",
                "error",
                "-y",
                "-ss",
                f"{start:.3f}",
                "-t",
                f"{end - start + OVERLAP_SECONDS:.3f}",
                *_OWN_AUDIO,
                "-i",
                input_argument(audio),
                *_OUTPUT,
                input_argument(path),
            ],
            timeout=timeout,
        )
        chunks.append(Chunk(path, start, end))
    return chunks
