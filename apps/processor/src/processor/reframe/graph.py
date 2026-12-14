"""The FFmpeg filter graph for a clip: crop or blurred fill, scaling and caption burn-in."""

import itertools
from dataclasses import dataclass, field

from .geometry import Plan, Rect, even, fit_inside

CAPTION_FILE = "captions.ass"
FONT_LINK = "fonts"
BLUR_SIGMA = 5
BLUR_DOWNSCALE = 4
BLUR_DIM = -0.06


@dataclass(frozen=True)
class VideoGraph:
    """Written to a script file and given to FFmpeg, so no value is parsed from a command line."""

    text: str
    # A graph with several inputs to one filter (blurred fill) needs -filter_complex.
    complex: bool
    framing: str
    notes: list[str] = field(default_factory=list)


def piecewise(points: list[tuple[float, float]]) -> str:
    """An FFmpeg expression in `t` that moves in straight lines between (time, value) points."""
    if len(points) == 1 or all(abs(v - points[0][1]) < 0.5 for _, v in points):
        return str(round(points[0][1]))
    expression = f"{points[-1][1]:.2f}"
    for (t0, v0), (t1, v1) in reversed(list(itertools.pairwise(points))):
        if t1 <= t0:
            continue
        segment = f"{v0:.2f}+({v1 - v0:.4f})*(t-{t0:.3f})/{t1 - t0:.3f}"
        expression = f"if(lt(t,{t1:.3f}),{segment},{expression})"
    return expression


def captions_filter() -> str:
    # Relative names: FFmpeg runs in the scratch folder, so no path ever needs escaping.
    return f"ass={CAPTION_FILE}:fontsdir={FONT_LINK}"


def plain_graph(scale: str, *, captions: bool) -> VideoGraph:
    """The original shape: Phase 6's scaling, plus captions."""
    chain = [scale] + ([captions_filter()] if captions else [])
    return VideoGraph(",".join(chain), False, "original")


def crop_graph(
    plan: Plan,
    *,
    rect: Rect,
    path: list[tuple[float, float]] | None,
    axis: str,
    framing: str,
    captions: bool,
    notes: list[str] | None = None,
) -> VideoGraph:
    """Keep a part of the picture, fixed (`rect`) or moving along `axis` (`path` of origins)."""
    chain: list[str] = []
    if not plan.same_shape:
        if path is None:
            x, y = str(rect.x), str(rect.y)
        elif axis == "x":
            x, y = f"'{piecewise(path)}'", str(rect.y)
        else:
            x, y = str(rect.x), f"'{piecewise(path)}'"
        chain.append(f"crop=w={rect.width}:h={rect.height}:x={x}:y={y}")
    chain.append(f"scale={plan.out_width}:{plan.out_height}:flags=lanczos")
    chain.append("setsar=1")
    if captions:
        chain.append(captions_filter())
    label = "original" if plan.same_shape else framing
    return VideoGraph(",".join(chain), False, label, notes or [])


def blur_graph(plan: Plan, src_w: int, src_h: int, *, focus_y: float, captions: bool) -> VideoGraph:
    """The whole picture, uncropped, over a blurred and enlarged copy of itself."""
    width, height = plan.out_width, plan.out_height
    if plan.same_shape:
        chain = [f"scale={width}:{height}:flags=lanczos", "setsar=1"]
        if captions:
            chain.append(captions_filter())
        return VideoGraph(",".join(chain), False, "original")
    fg_w, fg_h = fit_inside(src_w, src_h, width, height)
    small_w, small_h = even(width / BLUR_DOWNSCALE), even(height / BLUR_DOWNSCALE)
    x = round((width - fg_w) / 2)
    y = round(max(0.0, min(1.0, focus_y)) * (height - fg_h) / 2) * 2
    steps = [
        "[0:v]split=2[bg0][fg0]",
        f"[bg0]scale={small_w}:{small_h}:force_original_aspect_ratio=increase,"
        f"crop={small_w}:{small_h},gblur=sigma={BLUR_SIGMA}:steps=2,"
        f"eq=brightness={BLUR_DIM},scale={width}:{height}:flags=bilinear[bg]",
        f"[fg0]scale={fg_w}:{fg_h}:flags=lanczos[fg]",
        f"[bg][fg]overlay=x={x}:y={y}:shortest=1,setsar=1"
        + (f",{captions_filter()}" if captions else "")
        + "[vout]",
    ]
    return VideoGraph(";\n".join(steps), True, "blur")
