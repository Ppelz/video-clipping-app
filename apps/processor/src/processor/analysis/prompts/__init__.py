"""Versioned prompts. To change one, add a new file and bump its version here.

The version is part of every cache key and is saved with each analysis.
"""

from pathlib import Path

VERSIONS = {"visual": "v1", "moments": "v1"}


def load(name: str) -> str:
    return (Path(__file__).parent / f"{name}_{VERSIONS[name]}.txt").read_text(encoding="utf-8")
