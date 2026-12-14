"""Temporary working directories, one per job."""

import shutil
import tempfile
import time
from pathlib import Path

PREFIX = "clipping-job-"


def job_directory(base: Path | None) -> tempfile.TemporaryDirectory[str]:
    if base:
        base.mkdir(parents=True, exist_ok=True)
    return tempfile.TemporaryDirectory(prefix=PREFIX, dir=base)


def remove_abandoned(base: Path | None, *, older_than_seconds: float) -> int:
    """Delete directories left by a killed process. The age limit protects live replicas."""
    root = base or Path(tempfile.gettempdir())
    cutoff = time.time() - older_than_seconds
    removed = 0
    for path in root.glob(f"{PREFIX}*"):
        try:
            if path.is_dir() and path.stat().st_mtime < cutoff:
                shutil.rmtree(path)
                removed += 1
        except FileNotFoundError:
            continue  # removed meanwhile
    return removed
