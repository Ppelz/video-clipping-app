"""Shared builders for the caption and reframing tests."""

import subprocess
from pathlib import Path
from typing import Any

import numpy as np

from processor.contracts import CaptionSettings, TranscriptSentence

CAPTION_DEFAULTS: dict[str, Any] = {
    "preset": "modern",
    "mode": "words",
    "font": "Inter",
    "bold": True,
    "uppercase": False,
    "sizePct": 10,
    "color": "#FFFFFF",
    "highlightColor": "#FF0000",
    "backgroundColor": "#000000",
    "backgroundOpacity": 0,
    "outlineColor": "#000000",
    "outlineWidth": 0,
    "shadowDepth": 0,
    "position": "middle",
    "offsetPct": 0,
    "wordsPerCaption": 1,
    "maxCharsPerLine": 24,
    "timingOffsetMs": 0,
    "keywords": [],
    "autoKeywords": False,
    "punctuation": True,
}
PLAIN_FORMAT: dict[str, Any] = {
    "aspect": "original",
    "reframe": "center",
    "focusX": 0.5,
    "focusY": 0.5,
    "captions": None,
}


def caption_dict(**changes: Any) -> dict[str, Any]:
    return {**CAPTION_DEFAULTS, **changes}


def caption_settings(**changes: Any) -> CaptionSettings:
    return CaptionSettings.model_validate(caption_dict(**changes))


def render_format(
    aspect: str = "original",
    reframe: str = "center",
    focus: tuple[float, float] = (0.5, 0.5),
    captions: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "aspect": aspect,
        "reframe": reframe,
        "focusX": focus[0],
        "focusY": focus[1],
        "captions": captions,
    }


def sentence(
    text: str, words: list[tuple[str, int, int]], start: int | None = None, end: int | None = None
) -> dict[str, Any]:
    """A transcript sentence. `words` are (text, start ms, end ms)."""
    return {
        "startMs": words[0][1] if start is None else start,
        "endMs": words[-1][2] if end is None else end,
        "text": text,
        "words": [{"text": t, "startMs": s, "endMs": e} for t, s, e in words],
    }


def sentence_model(text: str, words: list[tuple[str, int, int]]) -> TranscriptSentence:
    return TranscriptSentence.model_validate(sentence(text, words))


def picture_size(path: Path) -> tuple[int, int]:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=width,height", "-of", "csv=p=0", str(path)],
        check=True, capture_output=True, text=True,
    ).stdout  # fmt: skip
    width, height = out.strip().split(",")[:2]
    return int(width), int(height)


def rgb_frame(path: Path, seconds: float) -> np.ndarray:
    """One frame, as height x width x 3 RGB."""
    width, height = picture_size(path)
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-ss", f"{seconds:.3f}", "-i", str(path), "-frames:v", "1",
         "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        check=True, capture_output=True,
    ).stdout  # fmt: skip
    return np.frombuffer(raw, dtype=np.uint8).reshape(height, width, 3)


def bright(frame: np.ndarray, level: int = 200) -> np.ndarray:
    """Mask of near-white pixels."""
    return np.all(frame > level, axis=2)


def reddish(frame: np.ndarray) -> np.ndarray:
    return (frame[:, :, 0] > 180) & (frame[:, :, 1] < 90) & (frame[:, :, 2] < 90)
