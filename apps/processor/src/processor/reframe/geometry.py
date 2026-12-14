"""Sizes and crop rectangles. Pure arithmetic, so every rule here is unit-tested directly.

Output sizes are chosen by the SHORT edge (1080p means 1080 across the short side: 1080x1920 for
9:16, 1920x1080 for 16:9) and a picture is never enlarged by a resolution setting.
"""

from dataclasses import dataclass

ASPECT_VALUES = {"9:16": 9 / 16, "16:9": 16 / 9, "1:1": 1.0, "4:5": 4 / 5}
SHORT_EDGE_CAPS = {"2160p": 2160, "1080p": 1080, "720p": 720, "480p": 480}
# "source" keeps the picture as sharp as the source allows, up to 1080 on the short edge.
SOURCE_SHORT_EDGE_CAP = 1080
# Sources this close to the target shape (relative difference) are left as they are.
SAME_SHAPE_TOLERANCE = 0.01


def even(value: float) -> int:
    return max(2, round(value / 2) * 2)


@dataclass(frozen=True)
class Rect:
    x: int
    y: int
    width: int
    height: int


@dataclass(frozen=True)
class Plan:
    """How the source becomes the output picture."""

    out_width: int
    out_height: int
    # The part of the source that is kept (crop modes); the whole source otherwise.
    crop: Rect
    # True when the source already has the target shape and nothing needs cropping or filling.
    same_shape: bool


def target_ratio(aspect: str) -> float:
    return ASPECT_VALUES[aspect]


def _canvas(ratio: float, short_edge_available: float, resolution: str) -> tuple[int, int]:
    """Output size for `ratio`: the short edge is at most the resolution's cap and at most
    what the source provides."""
    cap = SHORT_EDGE_CAPS.get(resolution, SOURCE_SHORT_EDGE_CAP)
    short = even(min(cap, short_edge_available))
    if ratio >= 1:
        return even(short * ratio), short
    return short, even(short / ratio)


def crop_size(src_w: int, src_h: int, ratio: float) -> tuple[int, int]:
    """The largest rectangle of `ratio` that fits inside the source."""
    if src_w / src_h > ratio:
        return round(src_h * ratio), src_h
    return src_w, round(src_w / ratio)


def plan_crop(src_w: int, src_h: int, aspect: str, resolution: str) -> Plan:
    ratio = target_ratio(aspect)
    crop_w, crop_h = crop_size(src_w, src_h, ratio)
    out_w, out_h = _canvas(ratio, min(crop_w, crop_h), resolution)
    same = abs(src_w / src_h - ratio) / ratio < SAME_SHAPE_TOLERANCE
    crop = Rect(0, 0, src_w, src_h) if same else Rect(0, 0, crop_w, crop_h)
    return Plan(out_w, out_h, crop, same)


def plan_blur(src_w: int, src_h: int, aspect: str, resolution: str) -> Plan:
    """Canvas for blurred fill: the smallest picture of the target shape that holds the source."""
    ratio = target_ratio(aspect)
    if src_w / src_h > ratio:
        base_w, base_h = src_w, round(src_w / ratio)
    else:
        base_w, base_h = round(src_h * ratio), src_h
    out_w, out_h = _canvas(ratio, min(base_w, base_h), resolution)
    same = abs(src_w / src_h - ratio) / ratio < SAME_SHAPE_TOLERANCE
    return Plan(out_w, out_h, Rect(0, 0, src_w, src_h), same)


def clamp_origin(center: float, crop: float, source: float) -> int:
    """Left (or top) edge of a crop centred on `center`, kept inside the source."""
    return round(min(max(center - crop / 2, 0), source - crop))


def fixed_crop(
    src_w: int, src_h: int, crop_w: int, crop_h: int, focus_x: float, focus_y: float
) -> Rect:
    """A crop around a focus point (0 to 1 across, 0 to 1 down). Only the axis with room moves."""
    x = clamp_origin(focus_x * src_w, crop_w, src_w)
    y = clamp_origin(focus_y * src_h, crop_h, src_h)
    return Rect(x, y, crop_w, crop_h)


def fit_inside(src_w: int, src_h: int, box_w: int, box_h: int) -> tuple[int, int]:
    """Size of the source scaled to fit a box without cropping; never enlarged past the box."""
    scale = min(box_w / src_w, box_h / src_h)
    return even(src_w * scale), even(src_h * scale)
