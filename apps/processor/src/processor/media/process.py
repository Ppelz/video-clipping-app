"""Runs FFmpeg tools without a shell, with a timeout and no orphaned processes."""

import asyncio
import contextlib
import logging
from pathlib import Path

from .errors import PermanentMediaError, TransientMediaError

logger = logging.getLogger(__name__)

# Only local files in ordinary video containers. This stops a crafted upload (an HLS or
# concat playlist, say) from making FFmpeg read other files or fetch URLs.
INPUT_RESTRICTIONS = (
    "-protocol_whitelist",
    "file",
    "-format_whitelist",
    "mov,matroska,avi,mpegts,mpeg,flv,asf,ogg",
)


def input_argument(path: Path) -> str:
    return f"file:{path}"


async def run_tool(
    program: str, args: list[str], *, timeout: float, return_stderr: bool = False
) -> bytes:
    """Return stdout (or stderr, where some FFmpeg filters report). No shell is involved."""
    try:
        process = await asyncio.create_subprocess_exec(
            program,
            *args,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except OSError as error:
        raise TransientMediaError(f"Could not start {program}") from error

    try:
        stdout, stderr = await asyncio.wait_for(process.communicate(), timeout)
    except TimeoutError as error:
        raise TransientMediaError(f"{program} timed out after {timeout:g}s") from error
    finally:
        # Covers both timeout and task cancellation.
        if process.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                process.kill()
            await process.wait()

    code = process.returncode
    if code != 0:
        # stderr can contain server paths: log it, keep it out of the job result.
        logger.warning(
            "%s exited with %s: %s", program, code, stderr.decode(errors="replace")[-2000:]
        )
        if code is not None and code < 0:
            raise TransientMediaError(f"{program} was terminated by signal {-code}")
        raise PermanentMediaError(f"{program} could not process this file")
    return stderr if return_stderr else stdout
