"""The fonts captions may use. They ship with the processor so the result never depends on
what happens to be installed on the machine, and nothing is silently swapped for another face."""

from pathlib import Path

# processor/captions/fonts.py -> apps/processor/fonts
DEFAULT_FONT_DIRECTORY = Path(__file__).resolve().parents[3] / "fonts"

# Family name as libass sees it -> the files that must be present.
FONT_FILES: dict[str, tuple[str, ...]] = {
    "Inter": ("Inter-Regular.otf", "Inter-Bold.otf"),
    "Anton": ("Anton-Regular.ttf",),
    "Archivo Black": ("ArchivoBlack-Regular.ttf",),
    "DejaVu Sans": ("DejaVuSans.ttf", "DejaVuSans-Bold.ttf"),
    "DejaVu Serif": ("DejaVuSerif.ttf", "DejaVuSerif-Bold.ttf"),
}
# Families with a real bold face. For the others "bold" is ignored rather than faked.
HAS_BOLD = frozenset({"Inter", "DejaVu Sans", "DejaVu Serif"})


def missing_fonts(directory: Path = DEFAULT_FONT_DIRECTORY) -> list[str]:
    """Font files that should be in the directory and are not."""
    return [
        name for files in FONT_FILES.values() for name in files if not (directory / name).is_file()
    ]
