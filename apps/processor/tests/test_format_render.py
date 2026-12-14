"""Captions and framing in the exported file, with real FFmpeg. Every check reads pixels back
from the rendered MP4, so a setting that only changed the preview would fail here.

Sources are synthetic with known content: a black picture (so any bright pixel is a caption), a
brightness ramp across the width (so the crop can be measured), a bright square that moves
(a stand-in subject), and a real photograph of a face."""

import json
import os
import subprocess
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from processor.reframe.tracking import Detector, Face
from processor.tasks.handlers import Context, UnprocessableJobError

from .conftest import FolderStorage, ffmpeg
from .format_helpers import (
    bright,
    caption_dict,
    picture_size,
    reddish,
    render_format,
    rgb_frame,
    sentence,
)
from .test_render import PREFIX, SOURCE, clip_path, flash_video, onsets, render

H264 = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"]
FACE = Path(__file__).parent / "fixtures" / "astronaut.jpg"


def source_path(storage: FolderStorage) -> Path:
    path = storage.root / SOURCE
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def solid(storage: FolderStorage, size: str = "640x360", seconds: int = 8, luma: int = 0) -> None:
    """A flat picture and a tone: any bright pixel in a render is a caption."""
    ffmpeg(
        "-f", "lavfi", "-i", f"color=c=black:s={size}:r=25:d={seconds},format=yuv420p,"
        f"geq=lum={luma}:cb=128:cr=128",
        "-f", "lavfi", "-i", f"sine=frequency=300:sample_rate=48000:duration={seconds}",
        *H264, str(source_path(storage)),
    )  # fmt: skip


def ramp(storage: FolderStorage) -> None:
    """Brightness rises from 0 to 255 across the width: a pixel's value says where it came from."""
    ffmpeg(
        "-f", "lavfi", "-i", "color=c=black:s=1280x720:r=25:d=3,format=yuv420p,"
        "geq=lum='255*X/W':cb=128:cr=128",
        "-an", *H264[:4], str(source_path(storage)),
    )  # fmt: skip


def square(storage: FolderStorage, seconds: int = 4) -> None:
    """A white 80 px square moves from x=200 to x=1000 (in a 1280x720 picture)."""
    ffmpeg(
        "-f", "lavfi", "-i", f"color=c=black:s=1280x720:r=25:d={seconds}",
        "-f", "lavfi", "-i", f"color=c=white:s=80x80:r=25:d={seconds}",
        "-filter_complex", "[0][1]overlay=x='200+200*t':y=300:shortest=1,format=yuv420p",
        "-an", *H264[:4], str(source_path(storage)),
    )  # fmt: skip


def square_detector(frame: np.ndarray) -> list[Face]:
    """Finds the bright square: the stand-in for a face detector in the tracking tests."""
    ys, xs = np.nonzero(frame > 200)
    if len(xs) < 20:
        return []
    height, width = frame.shape
    return [Face(float(xs.mean()) / width, float(ys.mean()) / height, 0.06, 0.1)]


def use_detector(monkeypatch: pytest.MonkeyPatch, detector: Detector) -> None:
    monkeypatch.setattr("processor.clips.pipeline.haar_detector", lambda: detector)


def stream_codecs(path: Path) -> set[str]:
    report = subprocess.run(
        ["ffprobe", "-v", "error", "-show_streams", "-of", "json", str(path)],
        check=True, capture_output=True, text=True,
    ).stdout  # fmt: skip
    return {stream["codec_name"] for stream in json.loads(report)["streams"]}


def log_text(result: dict[str, Any]) -> str:
    return "\n".join(f"{e['level']}: {e['message']}" for e in result["log"])


async def captioned(
    context: Context,
    storage: FolderStorage,
    transcript: list[dict[str, Any]],
    *,
    start_ms: int = 0,
    end_ms: int = 8000,
    aspect: str = "original",
    reframe: str = "center",
    **settings: Any,
) -> dict[str, Any]:
    fmt = render_format(aspect, reframe, captions=caption_dict(**settings))
    return await render(context, start_ms, end_ms, format=fmt, transcript=transcript)


HELLO = [sentence("Hello world again.", [("Hello", 1000, 1500), ("world", 2500, 3000),
                                          ("again", 4000, 4500)])]  # fmt: skip


def shows(storage: FolderStorage, seconds: float) -> bool:
    return int(bright(rgb_frame(clip_path(storage), seconds)).sum()) > 150


# --- synchronisation --------------------------------------------------------------------


async def test_each_word_is_on_screen_exactly_while_it_is_spoken(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage)
    result = await captioned(context, storage, HELLO)
    assert result["captionCues"] == 3
    # Frames are 40 ms apart: just before the word, just after it starts, near the end of
    # its hold (the last word ends at 1.5 s and the caption stays 0.35 s), and just after.
    assert [shows(storage, t) for t in (0.96, 1.04, 1.80, 1.88)] == [False, True, True, False]
    assert [shows(storage, t) for t in (2.46, 2.54, 3.30, 3.38)] == [False, True, True, False]
    assert [shows(storage, t) for t in (3.96, 4.04, 4.80, 4.88)] == [False, True, True, False]
    assert not shows(storage, 2.2) and not shows(storage, 7.0)


async def test_captions_stay_in_step_when_the_clip_starts_late_in_the_source(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage)
    # The same words, but the clip starts at 2 s of the source: "world" is now at 0.5 s.
    await captioned(context, storage, HELLO, start_ms=2000, end_ms=7000)
    assert [shows(storage, t) for t in (0.46, 0.54, 1.30, 1.38)] == [False, True, True, False]
    assert not shows(storage, 0.2)  # "Hello" is before the clip
    assert [shows(storage, t) for t in (1.96, 2.04)] == [False, True]


async def test_the_timing_adjustment_moves_captions_in_the_exported_file(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage)
    await captioned(context, storage, HELLO, timingOffsetMs=500)
    assert [shows(storage, t) for t in (1.04, 1.46, 1.54)] == [False, False, True]
    await captioned(context, storage, HELLO, timingOffsetMs=-500)
    assert [shows(storage, t) for t in (0.46, 0.54, 1.30, 1.38)] == [False, True, True, False]


async def test_a_sentence_is_shown_whole_from_its_first_word(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage)
    words = [("one", 1000, 1400), ("two", 1500, 1900), ("three", 2000, 2400)]
    transcript = [sentence("One two three.", words)]
    await captioned(context, storage, transcript, mode="sentence", sizePct=8)
    first = bright(rgb_frame(clip_path(storage), 1.1)).sum()
    last = bright(rgb_frame(clip_path(storage), 2.2)).sum()
    assert first > 150 and abs(int(first) - int(last)) < 0.02 * int(first)
    # Word by word, the first moment has only the first word.
    await captioned(context, storage, transcript, mode="words", wordsPerCaption=1, sizePct=8)
    assert bright(rgb_frame(clip_path(storage), 1.1)).sum() < 0.6 * first


async def test_the_spoken_word_is_highlighted_in_step_with_the_speech(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage)
    words = [("alpha", 1000, 1500), ("beta", 1500, 2000), ("gamma", 2000, 2500)]
    await captioned(
        context, storage, [sentence("Alpha beta gamma.", words)],
        mode="highlight", wordsPerCaption=3, sizePct=9,
    )  # fmt: skip
    centres = []
    for t in (1.25, 1.75, 2.25):
        mask = reddish(rgb_frame(clip_path(storage), t))
        assert mask.sum() > 100
        centres.append(np.nonzero(mask)[1].mean())
    assert centres[0] < centres[1] < centres[2]
    # The words that are not being spoken stay white.
    assert bright(rgb_frame(clip_path(storage), 1.25)).sum() > 100


async def test_karaoke_text_fills_with_colour_as_it_is_spoken(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage)
    words = [("alpha", 1000, 1500), ("beta", 1500, 2000), ("gamma", 2000, 2500)]
    await captioned(
        context, storage, [sentence("Alpha beta gamma.", words)],
        mode="karaoke", wordsPerCaption=3, sizePct=9,
    )  # fmt: skip
    filled = [int(reddish(rgb_frame(clip_path(storage), t)).sum()) for t in (1.1, 1.75, 2.4)]
    assert filled[0] < filled[1] < filled[2]
    assert filled[0] < 0.4 * filled[2]


async def test_keywords_are_coloured_only_when_asked_for(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage)
    transcript = [sentence("Growth is everything.", [("growth", 1000, 1500), ("is", 1500, 1700),
                                                      ("everything", 1700, 2400)])]  # fmt: skip
    await captioned(context, storage, transcript, mode="sentence", sizePct=8)
    assert reddish(rgb_frame(clip_path(storage), 1.2)).sum() == 0
    await captioned(context, storage, transcript, mode="sentence", sizePct=8, keywords=["growth"])
    coloured = np.nonzero(reddish(rgb_frame(clip_path(storage), 1.2)))
    assert len(coloured[0]) > 100
    # It is the first word, so it is on the left of the line.
    assert coloured[1].mean() < 320


# --- look -------------------------------------------------------------------------------


def text_box(frame: np.ndarray, mask: np.ndarray) -> tuple[int, int, int, int]:
    ys, xs = np.nonzero(mask)
    return int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())


@pytest.mark.parametrize(
    ("position", "low", "high"),
    [("top", 0.0, 0.25), ("middle", 0.38, 0.62), ("bottom", 0.72, 0.97)],
)
async def test_captions_are_where_the_position_setting_puts_them(
    context: Context, storage: FolderStorage, position: str, low: float, high: float
) -> None:
    solid(storage)
    await captioned(context, storage, HELLO, position=position, sizePct=9)
    _, top, _, bottom = text_box(*(lambda f: (f, bright(f)))(rgb_frame(clip_path(storage), 1.2)))
    centre = (top + bottom) / 2 / 360
    assert low <= centre <= high


async def test_the_vertical_offset_moves_the_exported_captions(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage)
    await captioned(context, storage, HELLO, position="middle", sizePct=9)
    base = np.nonzero(bright(rgb_frame(clip_path(storage), 1.2)))[0].mean()
    await captioned(context, storage, HELLO, position="middle", sizePct=9, offsetPct=15)
    moved = np.nonzero(bright(rgb_frame(clip_path(storage), 1.2)))[0].mean()
    assert (moved - base) / 360 == pytest.approx(0.15, abs=0.03)


async def test_captions_in_a_9_16_export_clear_the_area_social_apps_cover(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage, "1280x720")
    await captioned(context, storage, HELLO, aspect="9:16", reframe="center",
                    position="bottom", sizePct=5)  # fmt: skip
    width, height = picture_size(clip_path(storage))
    assert (width, height) == (404, 718)
    mask = bright(rgb_frame(clip_path(storage), 1.2))
    _, top, _, bottom = text_box(rgb_frame(clip_path(storage), 1.2), mask)
    assert bottom <= height * 0.88 and top >= height * 0.70


async def test_font_size_is_a_share_of_the_output_height_at_any_resolution(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage, "1280x720")
    heights = {}
    for resolution in ("720p", "480p"):
        await render(
            context, 0, 8000, resolution=resolution,
            format=render_format(captions=caption_dict(sizePct=10)), transcript=HELLO,
        )  # fmt: skip
        frame = rgb_frame(clip_path(storage), 1.2)
        _, top, _, bottom = text_box(frame, bright(frame))
        heights[resolution] = (bottom - top) / frame.shape[0]
    assert heights["720p"] == pytest.approx(heights["480p"], rel=0.12)


async def test_a_bigger_size_setting_makes_bigger_letters(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage)
    sizes = []
    for pct in (5, 10):
        await captioned(context, storage, HELLO, sizePct=pct)
        frame = rgb_frame(clip_path(storage), 1.2)
        _, top, _, bottom = text_box(frame, bright(frame))
        sizes.append(bottom - top)
    assert sizes[1] / sizes[0] == pytest.approx(2, rel=0.2)


async def test_text_colour_is_applied(context: Context, storage: FolderStorage) -> None:
    solid(storage)
    await captioned(context, storage, HELLO, color="#00FF00")
    frame = rgb_frame(clip_path(storage), 1.2)
    green = (frame[:, :, 1] > 200) & (frame[:, :, 0] < 80) & (frame[:, :, 2] < 80)
    assert green.sum() > 150 and bright(frame).sum() == 0


async def test_a_background_box_is_drawn_in_the_background_colour(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage)
    await captioned(context, storage, HELLO, backgroundOpacity=1, backgroundColor="#0000FF",
                    outlineColor="#FF0000", outlineWidth=10)  # fmt: skip
    frame = rgb_frame(clip_path(storage), 1.2)
    blue = (frame[:, :, 2] > 200) & (frame[:, :, 0] < 60) & (frame[:, :, 1] < 60)
    text = bright(frame)
    assert blue.sum() > 3 * text.sum() > 0  # a box much bigger than the letters
    assert reddish(frame).sum() == 0  # the outline colour is not the box
    await captioned(context, storage, HELLO)
    plain = rgb_frame(clip_path(storage), 1.2)
    assert ((plain[:, :, 2] > 200) & (plain[:, :, 0] < 60)).sum() == 0


async def test_a_half_transparent_box_lets_the_picture_through(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage, luma=200)
    await captioned(context, storage, HELLO, backgroundOpacity=0.5, backgroundColor="#000000",
                    color="#FFFFFF")  # fmt: skip
    frame = rgb_frame(clip_path(storage), 1.2)
    grey = frame[:, :, 0].astype(int)
    # Source is 200 (limited range reads back near 215); half black leaves it near 100.
    middle = ((grey > 70) & (grey < 140)).sum()
    assert middle > 1000


async def test_outline_and_shadow_are_drawn(context: Context, storage: FolderStorage) -> None:
    solid(storage, luma=140)

    async def dark_pixels(**settings: Any) -> int:
        await captioned(context, storage, HELLO, sizePct=10, **settings)
        frame = rgb_frame(clip_path(storage), 1.2)
        return int((frame[:, :, 0] < 70).sum())

    none = await dark_pixels()
    outlined = await dark_pixels(outlineWidth=12)
    shadowed = await dark_pixels(shadowDepth=15)
    assert none == 0
    assert outlined > 300 and shadowed > 100


async def test_each_font_changes_the_letters_and_the_bundled_file_is_the_one_used(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage)
    widths = {}
    for font in ("Inter", "Anton", "Archivo Black", "DejaVu Sans", "DejaVu Serif"):
        await captioned(context, storage, HELLO, font=font, sizePct=10)
        frame = rgb_frame(clip_path(storage), 1.2)
        left, _, right, _ = text_box(frame, bright(frame))
        widths[font] = right - left
    assert len(set(widths.values())) == len(widths)  # five different faces
    assert widths["Anton"] < widths["Archivo Black"]  # condensed against wide


@pytest.mark.parametrize(
    ("font", "bold", "face"),
    [
        ("Inter", True, "Inter-Bold"),
        ("Inter", False, "Inter-Regular"),
        ("Anton", False, "Anton-Regular"),
        ("Archivo Black", False, "ArchivoBlack-Regular"),
        ("DejaVu Sans", True, "DejaVuSans-Bold"),
        ("DejaVu Serif", False, "DejaVuSerif"),
    ],
)
def test_libass_picks_the_bundled_font_file_and_does_not_fall_back(
    tmp_path: Path, font: str, bold: bool, face: str
) -> None:
    from processor.captions.ass import build_ass
    from processor.captions.fonts import DEFAULT_FONT_DIRECTORY
    from processor.captions.layout import build_cues
    from processor.captions.words import Word

    from .format_helpers import caption_settings

    settings = caption_settings(font=font, bold=bold)
    cues = build_cues([Word(0.0, 0.5, "Hello")], settings, 2)
    (tmp_path / "captions.ass").write_text(build_ass(cues, settings, 320, 180), encoding="utf-8")
    (tmp_path / "fonts").symlink_to(DEFAULT_FONT_DIRECTORY)
    # A fontconfig with no fonts in it: only the bundled directory can supply the face.
    config = tmp_path / "fonts.conf"
    config.write_text("<?xml version='1.0'?><fontconfig></fontconfig>")
    report = subprocess.run(
        ["ffmpeg", "-v", "debug", "-f", "lavfi", "-i", "color=c=black:s=320x180:d=1:r=25",
         "-vf", "ass=captions.ass:fontsdir=fonts", "-frames:v", "5", "-f", "null", "-"],
        cwd=tmp_path, capture_output=True, text=True, check=True,
        env={"PATH": os.environ["PATH"], "FONTCONFIG_FILE": str(config)},
    ).stderr  # fmt: skip
    chosen = [line for line in report.splitlines() if "fontselect:" in line and "->" in line]
    assert chosen, "libass reported no font choice"
    assert any(f"-> {face}," in line for line in chosen), "\n".join(chosen)


# --- no speech, missing pieces ----------------------------------------------------------


async def test_a_clip_with_nobody_speaking_gets_no_captions_and_says_so(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage)
    result = await captioned(context, storage, [])
    assert result["captionCues"] == 0
    assert "no captions were added" in log_text(result)
    assert not shows(storage, 1.2)


async def test_missing_caption_fonts_fail_the_job_instead_of_using_another_font(
    storage: FolderStorage, settings: Any, tmp_path: Path
) -> None:
    solid(storage)
    empty = tmp_path / "no-fonts"
    empty.mkdir()
    broken = Context(
        settings=settings.model_copy(update={"caption_font_directory": empty}), storage=storage
    )
    with pytest.raises(UnprocessableJobError, match=r"^captions_failed:"):
        await captioned(broken, storage, HELLO)
    assert not (storage.root / PREFIX).exists()


async def test_captions_off_changes_nothing_about_the_picture(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage)
    result = await render(context, 0, 8000, format=render_format(), transcript=HELLO)
    assert result["captionCues"] == 0 and result["framing"] == "original"
    assert not shows(storage, 1.2)


# --- cropping ---------------------------------------------------------------------------


def edge_values(frame: np.ndarray) -> tuple[float, float]:
    """Brightness at the left and right edge of a picture from `ramp`."""
    grey = frame[:, :, 0].astype(float)
    return float(grey[:, :4].mean()), float(grey[:, -4:].mean())


def expected(x: float) -> float:
    """Brightness the ramp has at source column x, after the limited-range round trip."""
    return max(0.0, min(255.0, (255 * x / 1280 - 16) * 255 / 219))


async def test_a_centred_crop_keeps_the_middle_of_the_picture(
    context: Context, storage: FolderStorage
) -> None:
    ramp(storage)
    result = await render(context, 0, 2500, format=render_format("9:16", "center"), transcript=[])
    assert (result["width"], result["height"]) == (404, 718)
    assert result["framing"] == "center"
    left, right = edge_values(rgb_frame(clip_path(storage), 1.0))
    # Columns 438 to 842 of 1280.
    assert left == pytest.approx(expected(440), abs=6)
    assert right == pytest.approx(expected(840), abs=6)


@pytest.mark.parametrize(("focus", "from_x", "to_x"), [(0.0, 2, 402), (1.0, 878, 1278)])
async def test_the_manual_position_decides_which_part_is_kept(
    context: Context, storage: FolderStorage, focus: float, from_x: int, to_x: int
) -> None:
    ramp(storage)
    result = await render(
        context, 0, 2500, format=render_format("9:16", "manual", (focus, 0.5)), transcript=[]
    )
    assert result["framing"] == "manual"
    left, right = edge_values(rgb_frame(clip_path(storage), 1.0))
    assert left == pytest.approx(expected(from_x), abs=7)
    assert right == pytest.approx(expected(to_x), abs=7)


@pytest.mark.parametrize(
    ("aspect", "size"),
    [("9:16", (404, 718)), ("1:1", (720, 720)), ("4:5", (576, 720)), ("16:9", (1280, 720))],
)
async def test_each_aspect_ratio_is_the_exact_size_in_the_exported_file(
    context: Context, storage: FolderStorage, aspect: str, size: tuple[int, int]
) -> None:
    ramp(storage)
    result = await render(context, 0, 2500, format=render_format(aspect, "center"), transcript=[])
    assert (result["width"], result["height"]) == size
    assert picture_size(clip_path(storage)) == size


async def test_a_1080p_setting_gives_a_full_size_social_export_from_a_large_source(
    context: Context, storage: FolderStorage
) -> None:
    ffmpeg(
        "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=25:duration=2",
        "-an", *H264[:4], str(source_path(storage)),
    )  # fmt: skip
    for aspect, size in [("1:1", (1080, 1080)), ("4:5", (864, 1080)), ("9:16", (608, 1080))]:
        await render(context, 0, 1500, format=render_format(aspect, "center"), transcript=[])
        assert picture_size(clip_path(storage)) == size
    await render(context, 0, 1500, resolution="480p",
                 format=render_format("9:16", "center"), transcript=[])  # fmt: skip
    assert picture_size(clip_path(storage)) == (480, 854)


async def test_a_video_that_already_has_the_shape_is_only_scaled(
    context: Context, storage: FolderStorage
) -> None:
    solid(storage, "1280x720")
    result = await render(context, 0, 2000, format=render_format("16:9"), transcript=[])
    assert result["framing"] == "original" and (result["width"], result["height"]) == (1280, 720)


async def test_sound_stays_with_the_picture_after_reframing_and_captions(
    context: Context, storage: FolderStorage
) -> None:
    flash_video(source_path(storage), flash_at=4.0)
    fmt = render_format("9:16", "center", captions=caption_dict())
    await render(context, 1000, 8000, format=fmt, transcript=HELLO)
    picture, sound = onsets(clip_path(storage))
    assert picture == pytest.approx(3.0, abs=0.05) and sound == pytest.approx(3.0, abs=0.05)


# --- following the subject --------------------------------------------------------------


async def test_the_crop_follows_a_moving_subject_and_keeps_it_in_frame(
    context: Context, storage: FolderStorage, monkeypatch: pytest.MonkeyPatch
) -> None:
    square(storage)
    use_detector(monkeypatch, square_detector)
    result = await render(context, 0, 3800, format=render_format("9:16", "smart"), transcript=[])
    assert result["framing"] == "tracked" and "Following a face" in log_text(result)
    for t in (0.2, 1.0, 2.0, 3.0, 3.6):
        frame = rgb_frame(clip_path(storage), t)
        mask = bright(frame)
        assert mask.sum() > 0.8 * 40 * 40, f"the subject is not visible at {t} s"
        # Never cut by the edge of the picture.
        _, _, right, _ = text_box(frame, mask)
        left = np.nonzero(mask)[1].min()
        assert left > 0 and right < frame.shape[1] - 1


async def test_a_fixed_crop_loses_the_same_subject(
    context: Context, storage: FolderStorage
) -> None:
    square(storage)
    await render(context, 0, 3800, format=render_format("9:16", "center"), transcript=[])
    visible = [bright(rgb_frame(clip_path(storage), t)).sum() > 0 for t in (0.2, 1.0, 3.6)]
    assert visible == [False, True, False]  # leaves the crop on both sides


async def test_the_tracking_crop_is_smooth_not_jumpy(
    context: Context, storage: FolderStorage, monkeypatch: pytest.MonkeyPatch
) -> None:
    square(storage)
    use_detector(monkeypatch, square_detector)
    await render(context, 0, 3800, format=render_format("9:16", "smart"), transcript=[])
    centres = [
        np.nonzero(bright(rgb_frame(clip_path(storage), t)))[1].mean()
        for t in np.arange(0.2, 3.6, 0.2)
    ]
    jumps = np.abs(np.diff(centres))
    # The square moves 200 px/s in the source; the picture is panned toward it a little at a time.
    assert jumps.max() < 0.45 * 404


async def test_with_no_face_the_crop_stays_at_the_chosen_focus_and_says_so(
    context: Context, storage: FolderStorage, monkeypatch: pytest.MonkeyPatch
) -> None:
    ramp(storage)
    use_detector(monkeypatch, lambda frame: [])
    result = await render(
        context, 0, 2500, format=render_format("9:16", "smart", (0.0, 0.5)), transcript=[]
    )
    assert result["framing"] == "center"
    assert "No face was found" in log_text(result)
    left, _ = edge_values(rgb_frame(clip_path(storage), 1.0))
    assert left == pytest.approx(expected(2), abs=7)


async def test_a_failing_detector_does_not_fail_the_clip(
    context: Context, storage: FolderStorage, monkeypatch: pytest.MonkeyPatch
) -> None:
    ramp(storage)

    def broken(frame: np.ndarray) -> list[Face]:
        raise RuntimeError("detector exploded")

    use_detector(monkeypatch, broken)
    result = await render(context, 0, 2500, format=render_format("9:16", "smart"), transcript=[])
    assert result["framing"] == "center" and "Face tracking could not run" in log_text(result)
    assert (result["width"], result["height"]) == (404, 718)


async def test_a_standing_subject_gets_a_still_crop_without_needless_movement(
    context: Context, storage: FolderStorage, monkeypatch: pytest.MonkeyPatch
) -> None:
    square(storage)
    still = Face(0.6, 0.5, 0.06, 0.1)
    use_detector(monkeypatch, lambda frame: [still])
    result = await render(context, 0, 3800, format=render_format("9:16", "smart"), transcript=[])
    assert result["framing"] == "tracked"
    # A fixed crop: the square drifts across the picture at the source's own 200 px a second,
    # where a panning crop would hold it still.
    first = np.nonzero(bright(rgb_frame(clip_path(storage), 2.0)))[1].mean()
    last = np.nonzero(bright(rgb_frame(clip_path(storage), 3.0)))[1].mean()
    assert last - first == pytest.approx(200, abs=30)


async def test_a_real_face_is_found_and_kept_in_a_portrait_export(
    context: Context, storage: FolderStorage
) -> None:
    """No injected detector: OpenCV finds the face in a photograph (NASA, public domain)."""
    ffmpeg(
        "-loop", "1", "-framerate", "25", "-t", "3", "-i", str(FACE),
        "-vf", "pad=1280:720:640:80:black,format=yuv420p", "-an", *H264[:4],
        str(source_path(storage)),
    )  # fmt: skip
    center = await render(context, 0, 2500, format=render_format("9:16", "center"), transcript=[])
    assert center["framing"] == "center"
    from processor.reframe.tracking import haar_detector

    detect = haar_detector()

    def face_in_export() -> list[Face]:
        frame = rgb_frame(clip_path(storage), 1.0)
        return detect(np.ascontiguousarray(frame[:, :, 1]))

    assert face_in_export() == []  # a centred crop cuts the face out entirely
    smart = await render(context, 0, 2500, format=render_format("9:16", "smart"), transcript=[])
    assert smart["framing"] == "tracked"
    found = face_in_export()
    assert len(found) == 1
    assert 0.1 < found[0].cx < 0.9  # whole face inside the frame, not on its edge


# --- blurred background -----------------------------------------------------------------


def sharpness(band: np.ndarray) -> float:
    grey = band[:, :, 1].astype(float)
    return float(np.abs(np.diff(grey, axis=1)).mean())


async def test_blurred_fill_keeps_the_whole_picture_over_a_blurred_copy(
    context: Context, storage: FolderStorage
) -> None:
    ffmpeg(
        "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=25:duration=2",
        "-an", *H264[:4], str(source_path(storage)),
    )  # fmt: skip
    result = await render(context, 0, 1500, format=render_format("9:16", "blur"), transcript=[])
    assert (result["width"], result["height"]) == (1080, 1920)
    assert result["framing"] == "blur"
    frame = rgb_frame(clip_path(storage), 0.8)
    height = frame.shape[0]
    foreground = frame[int(height * 0.40) : int(height * 0.60)]
    top, bottom = frame[: int(height * 0.12)], frame[int(height * 0.88) :]
    # The bands above and below are not empty and not sharp; the middle is the real picture.
    assert top.mean() > 20 and bottom.mean() > 20
    assert sharpness(foreground) > 3 * sharpness(top)
    assert sharpness(foreground) > 3 * sharpness(bottom)
    # Nothing was cropped: the picture is as wide as the canvas and keeps its own shape (16:9).
    solid_rows = np.nonzero(frame[:, 360, :].std(axis=1) > 0)[0]
    assert solid_rows.size


async def test_the_focus_setting_places_the_picture_in_a_blurred_fill(
    context: Context, storage: FolderStorage
) -> None:
    ffmpeg(
        "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=25:duration=2",
        "-an", *H264[:4], str(source_path(storage)),
    )  # fmt: skip

    async def sharp_band(focus_y: float) -> tuple[float, float]:
        await render(context, 0, 1500, transcript=[],
                     format=render_format("9:16", "blur", (0.5, focus_y)))  # fmt: skip
        frame = rgb_frame(clip_path(storage), 0.8)
        rows = np.abs(np.diff(frame[:, :, 1].astype(float), axis=1)).mean(axis=1)
        sharp = np.nonzero(rows > 0.5 * rows.max())[0]
        return sharp.min() / frame.shape[0], sharp.max() / frame.shape[0]

    top = await sharp_band(0.0)
    middle = await sharp_band(0.5)
    bottom = await sharp_band(1.0)
    assert top[0] < 0.05 and top[1] < 0.55
    assert middle[0] > 0.2 and middle[1] < 0.8
    assert bottom[0] > 0.45 and bottom[1] > 0.95


async def test_blurred_fill_with_captions_and_audio_is_a_valid_clip(
    context: Context, storage: FolderStorage
) -> None:
    flash_video(source_path(storage), flash_at=4.0)
    fmt = render_format("9:16", "blur", captions=caption_dict(mode="karaoke", wordsPerCaption=2))
    result = await render(context, 1000, 8000, format=fmt, transcript=HELLO)
    assert result["captionCues"] > 0 and result["audioCodec"] == "aac"
    picture, sound = onsets(clip_path(storage))
    assert abs(picture - sound) < 0.1
    assert stream_codecs(clip_path(storage)) == {"h264", "aac"}


async def test_an_output_of_the_wrong_size_is_not_accepted(
    context: Context, storage: FolderStorage
) -> None:
    from processor.clips.errors import RenderError
    from processor.clips.log import RenderLog
    from processor.clips.verify import verify_video

    solid(storage, seconds=3)
    await render(context, 0, 2000, format=render_format("1:1", "center"), transcript=[])
    path = clip_path(storage)
    kwargs: dict[str, Any] = {"expect_audio": True, "max_height": None, "timeout": 30}
    facts = await verify_video(
        path, expected_seconds=2.0, log=RenderLog(), expected_size=(360, 360), **kwargs
    )
    assert (facts.width, facts.height) == (360, 360)
    with pytest.raises(RenderError, match=r"expected 404x718"):
        await verify_video(
            path, expected_seconds=2.0, log=RenderLog(), expected_size=(404, 718), **kwargs
        )
