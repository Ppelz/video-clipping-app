"""FFmpeg operations."""

import os
import tempfile
from pathlib import Path

from .errors import PermanentMediaError
from .process import INPUT_RESTRICTIONS, input_argument, run_tool

PARTIAL_SUFFIX = ".partial.jpg"


async def extract_frame(source: Path, target: Path, *, at_seconds: float, timeout: float) -> None:
    """Write one JPEG frame (at most 640px wide). The target appears only when complete."""
    target.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary_name = tempfile.mkstemp(dir=target.parent, suffix=PARTIAL_SUFFIX)
    os.close(handle)
    temporary = Path(temporary_name)
    try:
        await run_tool(
            "ffmpeg",
            [
                "-nostdin",
                "-v",
                "error",
                "-y",
                "-ss",
                f"{at_seconds:.3f}",
                *INPUT_RESTRICTIONS,
                "-i",
                input_argument(source),
                "-frames:v",
                "1",
                "-vf",
                "scale='min(640,iw)':-2,format=yuvj420p",
                "-f",
                "image2",
                "-c:v",
                "mjpeg",
                input_argument(temporary),
            ],
            timeout=timeout,
        )
        if temporary.stat().st_size == 0:
            raise PermanentMediaError("No frame could be read at the requested time")
        temporary.chmod(0o644)
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)
