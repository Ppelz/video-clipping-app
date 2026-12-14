"""Follows the main person in a clip so a portrait crop keeps them in frame.

This finds the most prominent face that stays in view. It is NOT a speaker detector: with two
people on screen it follows whoever is largest and most persistent, not whoever is talking. With
no face found it says so and the caller uses a fixed crop instead.
"""

import asyncio
import contextlib
import logging
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from ..media.process import INPUT_RESTRICTIONS, input_argument
from .errors import TrackingError

logger = logging.getLogger(__name__)

SAMPLE_WIDTH = 480
SAMPLES_PER_SECOND = 2.0
MAX_SAMPLES = 600
# A face must be at least this wide (share of the picture width) to count.
MIN_FACE_SHARE = 0.05
# Detections of one person may jump this far (share of width) between samples.
TRACK_REACH = 0.2
TRACK_MEMORY_SECONDS = 2.5
# Fewer detections than this share of the samples is noise, not a subject.
MIN_COVERAGE = 0.15
GRID_SECONDS = 0.25
DEADBAND = 0.10
FOLLOW_GAIN = 0.35
MAX_SPEED = 0.6  # crop widths per second
SIMPLIFY_TOLERANCE = 0.012  # share of the crop size
MAX_KEYFRAMES = 40


@dataclass(frozen=True)
class Face:
    """Centre and size as shares of the picture (0 to 1)."""

    cx: float
    cy: float
    width: float
    height: float


Detector = Callable[[np.ndarray], list[Face]]


@dataclass(frozen=True)
class Subject:
    """Where the main face is over time, on the clip's clock."""

    times: list[float]
    cx: list[float]
    cy: list[float]
    coverage: float


def haar_detector() -> Detector:
    """OpenCV's frontal-face cascade. Fast, runs anywhere, and good enough for talking heads."""
    import cv2  # imported here so the rest of the service starts without it

    cascade = cv2.CascadeClassifier(
        str(Path(cv2.data.haarcascades) / "haarcascade_frontalface_default.xml")  # type: ignore[attr-defined]
    )
    if cascade.empty():
        raise TrackingError("the face detector could not be loaded")

    def detect(frame: np.ndarray) -> list[Face]:
        height, width = frame.shape
        found = cascade.detectMultiScale(
            frame, scaleFactor=1.1, minNeighbors=5, minSize=(int(width * MIN_FACE_SHARE),) * 2
        )
        return [
            Face((x + w / 2) / width, (y + h / 2) / height, w / width, h / height)
            for x, y, w, h in found
        ]

    return detect


def sample_geometry(src_w: int, src_h: int) -> tuple[int, int]:
    return SAMPLE_WIDTH, max(2, round(SAMPLE_WIDTH * src_h / src_w / 2) * 2)


async def read_samples(
    source: Path, start: float, length: float, src_w: int, src_h: int, *, timeout: float
) -> tuple[list[np.ndarray], float]:
    """Small grey frames at a steady rate; returns them and their spacing in seconds."""
    rate = min(SAMPLES_PER_SECOND, MAX_SAMPLES / max(length, 0.1))
    width, height = sample_geometry(src_w, src_h)
    process = await asyncio.create_subprocess_exec(
        "ffmpeg",
        *["-nostdin", "-v", "error", "-ss", f"{start:.3f}", *INPUT_RESTRICTIONS],
        *["-i", input_argument(source), "-t", f"{length:.3f}", "-an"],
        *["-vf", f"fps={rate:.4f},scale={width}:{height},format=gray"],
        *["-f", "rawvideo", "-"],
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        async with asyncio.timeout(timeout):
            raw, errors = await process.communicate()
    except TimeoutError as error:
        raise TrackingError("looking for faces took too long") from error
    finally:
        if process.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                process.kill()
            await process.wait()
    if process.returncode != 0:
        logger.warning("ffmpeg face sampling failed: %s", errors.decode(errors="replace")[-500:])
        raise TrackingError("frames could not be read for face detection")
    size = width * height
    count = len(raw) // size
    frames = [
        np.frombuffer(raw, dtype=np.uint8, count=size, offset=i * size).reshape(height, width)
        for i in range(count)
    ]
    return frames, 1 / rate


@dataclass
class _Track:
    last: Face
    last_time: float
    area: float
    hits: list[tuple[float, Face]]


def main_subject(detections: list[tuple[float, list[Face]]]) -> Subject | None:
    """The face that is biggest over the clip, followed from sample to sample."""
    tracks: list[_Track] = []
    for time, faces in detections:
        for face in sorted(faces, key=lambda f: -f.width * f.height):
            near = [
                t
                for t in tracks
                if time - t.last_time <= TRACK_MEMORY_SECONDS
                and abs(t.last.cx - face.cx) <= TRACK_REACH
                and abs(t.last.cy - face.cy) <= TRACK_REACH * 1.5
                and t.last_time < time
            ]
            if near:
                track = min(near, key=lambda t: abs(t.last.cx - face.cx))
                track.last, track.last_time = face, time
                track.area += face.width * face.height
                track.hits.append((time, face))
            else:
                tracks.append(_Track(face, time, face.width * face.height, [(time, face)]))
    if not tracks or not detections:
        return None
    best = max(tracks, key=lambda t: t.area)
    coverage = len(best.hits) / len(detections)
    if coverage < MIN_COVERAGE:
        return None
    return Subject(
        [t for t, _ in best.hits],
        [f.cx for _, f in best.hits],
        [f.cy for _, f in best.hits],
        coverage,
    )


async def find_subject(
    source: Path,
    start: float,
    length: float,
    src_w: int,
    src_h: int,
    *,
    detector: Detector,
    timeout: float,
) -> Subject | None:
    frames, spacing = await read_samples(source, start, length, src_w, src_h, timeout=timeout)
    if not frames:
        return None

    def detect() -> list[tuple[float, list[Face]]]:
        return [(i * spacing, detector(frame)) for i, frame in enumerate(frames)]

    return main_subject(await asyncio.wait_for(asyncio.to_thread(detect), timeout))


def _interpolate(times: list[float], values: list[float], at: float) -> float:
    return float(np.interp(at, times, values))


def camera_path(
    times: list[float],
    positions: list[float],
    *,
    length: float,
    crop: float,
    source: float,
    anchor: float = 0.5,
) -> list[tuple[float, float]]:
    """Crop origins (pixels) over time that follow `positions` (pixels along the free axis).

    The crop holds still while the subject stays near its centre (a dead band), then eases
    toward them at a limited speed, so the picture pans like an operator rather than twitching
    with every detection. `anchor` is where in the crop the subject sits (0.5 is the centre).
    """
    grid = [i * GRID_SECONDS for i in range(int(length / GRID_SECONDS) + 1)]
    if grid[-1] < length:
        grid.append(length)
    target = [_interpolate(times, positions, t) - (anchor - 0.5) * crop for t in grid]
    low, high = crop / 2, source - crop / 2
    current = min(max(target[0], low), high)
    path = [current]
    for step in range(1, len(grid)):
        error = target[step] - current
        dt = grid[step] - grid[step - 1]
        if abs(error) > DEADBAND * crop:
            move = error * FOLLOW_GAIN
            limit = MAX_SPEED * crop * dt
            current += max(-limit, min(limit, move))
        current = min(max(current, low), high)
        path.append(current)
    origins = [c - crop / 2 for c in path]
    return simplify(list(zip(grid, origins, strict=True)), SIMPLIFY_TOLERANCE * crop)


def simplify(points: list[tuple[float, float]], tolerance: float) -> list[tuple[float, float]]:
    """Fewest keyframes that stay within `tolerance` of the path (Ramer-Douglas-Peucker)."""
    if len(points) <= 2:
        return points
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        a, b = stack.pop()
        (t0, v0), (t1, v1) = points[a], points[b]
        worst, index = 0.0, -1
        for i in range(a + 1, b):
            t, v = points[i]
            line = v0 + (v1 - v0) * (t - t0) / (t1 - t0) if t1 > t0 else v0
            if abs(v - line) > worst:
                worst, index = abs(v - line), i
        if worst > tolerance and index >= 0:
            keep[index] = True
            stack += [(a, index), (index, b)]
    result = [p for p, k in zip(points, keep, strict=True) if k]
    if len(result) > MAX_KEYFRAMES:
        # Rare (a very busy path): thin evenly, the crop still follows within a wider tolerance.
        step = len(result) / MAX_KEYFRAMES
        result = [result[int(i * step)] for i in range(MAX_KEYFRAMES - 1)] + [result[-1]]
    return result
