"""Chooses a few representative frames and has a vision model describe them."""

import logging
import re
from dataclasses import dataclass
from pathlib import Path

from pydantic import BaseModel, Field

from ..contracts import VisualObservation
from ..media.errors import PermanentMediaError
from ..media.ffmpeg import extract_frame
from ..media.process import INPUT_RESTRICTIONS, input_argument, run_tool
from . import prompts
from .llm import Image, LanguageModel, Part, Tokens, generate_valid

logger = logging.getLogger(__name__)

SCENE_THRESHOLD = 0.3
MIN_GAP_SECONDS = 2.0
SECONDS_PER_FRAME = 15.0
BATCH_SIZE = 8


@dataclass(frozen=True)
class SceneChange:
    time: float
    score: float


def parse_scenes(output: str) -> list[SceneChange]:
    times = re.findall(r"pts_time:([\d.]+)\s*\n\s*lavfi\.scene_score=([\d.]+)", output)
    return [SceneChange(float(t), float(s)) for t, s in times]


async def detect_scenes(source: Path, *, duration: float, timeout: float) -> list[SceneChange]:
    output = await run_tool(
        "ffmpeg",
        [
            "-nostdin",
            "-v",
            "error",
            *INPUT_RESTRICTIONS,
            "-i",
            input_argument(source),
            "-an",
            "-vf",
            f"fps=2,scale=160:-2,select='gt(scene,{SCENE_THRESHOLD})',metadata=print:file=-",
            "-f",
            "null",
            "-",
        ],
        timeout=max(timeout, duration),
    )
    return parse_scenes(output.decode(errors="replace"))


def sample_times(
    duration: float, scenes: list[SceneChange], max_frames: int
) -> list[tuple[float, bool]]:
    """(time, is a scene change): the biggest changes first, then even coverage of the rest."""
    budget = min(max_frames, max(4, int(duration / SECONDS_PER_FRAME)))
    chosen: dict[float, bool] = {}

    def add(time: float, changed: bool) -> None:
        time = round(min(max(time, 0.0), max(duration - 0.1, 0.0)), 2)
        if len(chosen) < budget and all(abs(time - other) >= MIN_GAP_SECONDS for other in chosen):
            chosen[time] = changed

    for scene in sorted(scenes, key=lambda s: -s.score)[: max(1, budget * 2 // 3)]:
        add(scene.time + 0.25, True)  # just inside the new shot
    # Even positions, finest last, so gaps are filled across the whole video.
    for parts in (budget - len(chosen), budget, budget * 2):
        for index in range(max(parts, 0)):
            add(duration * (index + 0.5) / parts, False)
    return sorted(chosen.items())


class FrameNote(BaseModel):
    frame: int
    description: str
    on_screen_text: str
    visual_interest: int = Field(ge=0, le=10)
    new_scene: bool
    speaker_change: bool


class FrameNotes(BaseModel):
    frames: list[FrameNote]


@dataclass(frozen=True)
class Frame:
    time: float
    scene_change: bool
    path: Path


async def extract_frames(
    source: Path, folder: Path, times: list[tuple[float, bool]], *, timeout: float
) -> list[Frame]:
    frames = []
    for index, (time, changed) in enumerate(times):
        path = folder / f"frame-{index:03}.jpg"
        try:
            await extract_frame(source, path, at_seconds=time, timeout=timeout)
        except PermanentMediaError:
            logger.warning("No frame at %.1fs", time, exc_info=True)
            continue
        frames.append(Frame(time, changed, path))
    return frames


async def describe(
    model: LanguageModel, frames: list[Frame]
) -> tuple[list[VisualObservation], Tokens]:
    """One request for a batch of frames."""
    parts: list[Part] = []
    for number, frame in enumerate(frames, start=1):
        parts += [f"Frame {number} at {frame.time:.1f}s:", Image(frame.path.read_bytes())]
    notes, tokens = await generate_valid(model, prompts.load("visual"), parts, FrameNotes)
    observations = {
        note.frame: VisualObservation(
            time=frames[note.frame - 1].time,
            description=note.description[:300],
            on_screen_text=note.on_screen_text[:300],
            interest=note.visual_interest,
            scene_change=note.new_scene or frames[note.frame - 1].scene_change,
            speaker_change=note.speaker_change,
        )
        for note in notes.frames
        # A number outside the batch refers to nothing.
        if 1 <= note.frame <= len(frames)
    }
    return [observations[n] for n in sorted(observations)], tokens
