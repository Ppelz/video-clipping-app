"""Writes caption cues as an Advanced SubStation Alpha file that FFmpeg's libass burns in.

Sizes are relative to the output picture (PlayRes is the output size) so a caption looks the
same at 480p and 1080p. Colours are ASS BGR; opacity is ASS alpha (00 is opaque).
"""

import re

from ..contracts import CaptionSettings
from .fonts import HAS_BOLD
from .layout import Cue, Token

STYLE = "Caption"
# Margins that keep captions clear of the buttons and text the social apps draw over a video,
# as a share of the picture height: (top, bottom).
SAFE_PORTRAIT = (0.10, 0.14)
SAFE_FOUR_FIVE = (0.05, 0.08)
SAFE_DEFAULT = (0.05, 0.06)
# Text is kept within this share of the picture width.
SIDE_MARGIN = 0.06
BOX_PADDING = 0.22
BOX_SHADOW_ALPHA = 0.55


def safe_margins(width: int, height: int) -> tuple[float, float]:
    ratio = width / height
    if ratio <= 0.6:
        return SAFE_PORTRAIT
    if ratio <= 0.85:
        return SAFE_FOUR_FIVE
    return SAFE_DEFAULT


def ass_color(hex_color: str) -> str:
    """#RRGGBB to the BGR digits ASS uses."""
    r, g, b = hex_color[1:3], hex_color[3:5], hex_color[5:7]
    return f"{b}{g}{r}".upper()


def ass_alpha(opacity: float) -> str:
    return f"{round((1 - min(1.0, max(0.0, opacity))) * 255):02X}"


def ass_time(seconds: float) -> str:
    centiseconds = max(0, round(seconds * 100))
    h, rest = divmod(centiseconds, 360_000)
    m, rest = divmod(rest, 6000)
    s, cs = divmod(rest, 100)
    return f"{h}:{m:02d}:{s:02d}.{cs:02d}"


_UNSAFE = re.compile(r"[{}\\\r]")


def clean(text: str) -> str:
    """Characters that ASS would read as formatting are dropped; nobody speaks them."""
    return _UNSAFE.sub("", text).replace("\n", " ")


def caption_position(settings: CaptionSettings, width: int, height: int) -> tuple[int, int, int]:
    """Alignment code, x and y in output pixels."""
    top, bottom = safe_margins(width, height)
    shift = settings.offset_pct / 100 * height
    if settings.position == "top":
        alignment, y = 8, height * top + shift
    elif settings.position == "middle":
        alignment, y = 5, height * 0.5 + shift
    else:
        alignment, y = 2, height * (1 - bottom) + shift
    y = min(height * 0.98, max(height * 0.02, y))
    return alignment, round(width / 2), round(y)


def font_size_px(settings: CaptionSettings, height: int) -> int:
    return max(8, round(settings.size_pct / 100 * height))


def _style(settings: CaptionSettings, width: int, height: int) -> str:
    size = font_size_px(settings, height)
    boxed = settings.background_opacity > 0
    primary = ass_color(settings.highlight_color if settings.mode == "karaoke" else settings.color)
    # In karaoke the unsung text is the main colour and it fills with the highlight colour.
    secondary = ass_color(settings.color)
    if boxed:
        # libass draws the box in the outline colour; the outline width becomes its padding.
        border_style = 3
        outline = f"{ass_alpha(settings.background_opacity)}{ass_color(settings.background_color)}"
        outline_width = round(size * BOX_PADDING, 1)
        shadow = round(settings.shadow_depth / 100 * size, 1)
        back = f"{ass_alpha(BOX_SHADOW_ALPHA)}000000"
    else:
        border_style = 1
        outline = f"00{ass_color(settings.outline_color)}"
        outline_width = round(settings.outline_width / 100 * size, 1)
        shadow = round(settings.shadow_depth / 100 * size, 1)
        back = f"{ass_alpha(BOX_SHADOW_ALPHA)}000000"
    bold = -1 if settings.bold and settings.font in HAS_BOLD else 0
    margin = round(width * SIDE_MARGIN)
    fields = [
        STYLE,
        settings.font,
        str(size),
        f"&H00{primary}",
        f"&H00{secondary}",
        f"&H{outline}",
        f"&H{back}",
        str(bold),
        "0,0,0,100,100,0,0",
        str(border_style),
        str(outline_width),
        str(shadow),
        "2",
        f"{margin},{margin},0",
        "1",
    ]
    return "Style: " + ",".join(fields)


def _word(token: Token, settings: CaptionSettings, *, active: bool = False) -> str:
    text = clean(token.text)
    if active or token.emphasis:
        return f"{{\\c&H{ass_color(settings.highlight_color)}&}}{text}{{\\c}}"
    return text


def _plain_text(cue: Cue, settings: CaptionSettings, active: Token | None = None) -> str:
    lines = [" ".join(_word(t, settings, active=t is active) for t in line) for line in cue.lines]
    return "\\N".join(lines)


def _karaoke_text(cue: Cue) -> str:
    """Each word fills in over the time from its start to the next word's start."""
    tokens = cue.tokens
    parts: list[str] = []
    for index, token in enumerate(tokens):
        following = tokens[index + 1].start if index + 1 < len(tokens) else token.end
        centiseconds = max(1, round((following - token.start) * 100))
        parts.append(f"{{\\kf{centiseconds}}}{clean(token.text)}")
    # Lines break after the last word of each line.
    out: list[str] = []
    cursor = 0
    for line in cue.lines:
        out.append(" ".join(parts[cursor : cursor + len(line)]))
        cursor += len(line)
    return "\\N".join(out)


def build_ass(cues: list[Cue], settings: CaptionSettings, width: int, height: int) -> str:
    alignment, x, y = caption_position(settings, width, height)
    place = f"{{\\an{alignment}\\pos({x},{y})}}"
    lines = [
        "[Script Info]",
        "ScriptType: v4.00+",
        f"PlayResX: {width}",
        f"PlayResY: {height}",
        "WrapStyle: 0",
        "ScaledBorderAndShadow: yes",
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, "
        "BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, "
        "BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        _style(settings, width, height),
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]

    def event(start: float, end: float, text: str) -> str:
        return f"Dialogue: 0,{ass_time(start)},{ass_time(end)},{STYLE},,0,0,0,,{place}{text}"

    for cue in cues:
        if settings.mode == "karaoke":
            lines.append(event(cue.start, cue.end, _karaoke_text(cue)))
        elif settings.mode == "highlight":
            tokens = cue.tokens
            for index, token in enumerate(tokens):
                begin = token.start if index else cue.start
                finish = tokens[index + 1].start if index + 1 < len(tokens) else cue.end
                if finish > begin:
                    lines.append(event(begin, finish, _plain_text(cue, settings, active=token)))
        else:
            lines.append(event(cue.start, cue.end, _plain_text(cue, settings)))
    return "\n".join(lines) + "\n"
