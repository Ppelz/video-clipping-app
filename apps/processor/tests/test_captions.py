"""Caption text, timing, grouping and the ASS file. No FFmpeg: the rendered result is tested in
test_format_render.py."""

import itertools
import re
from pathlib import Path

import pytest

from processor.captions.ass import ass_alpha, ass_color, ass_time, build_ass, caption_position
from processor.captions.fonts import DEFAULT_FONT_DIRECTORY, FONT_FILES, missing_fonts
from processor.captions.keywords import is_auto_keyword
from processor.captions.layout import HOLD, MIN_DISPLAY, build_cues
from processor.captions.words import Word, restore_text, spoken_words
from processor.contracts import TranscriptSentence, TranscriptWord

from .format_helpers import caption_settings, sentence_model


def style_fields(script: str) -> list[str]:
    return next(line for line in script.splitlines() if line.startswith("Style:")).split(",")


def words(*items: tuple[str, float, float]) -> list[Word]:
    return [Word(start, end, text) for text, start, end in items]


# --- punctuation ------------------------------------------------------------------------


def test_punctuation_from_the_sentence_text_is_given_to_bare_words() -> None:
    bare = [TranscriptWord(start_ms=i * 300, end_ms=i * 300 + 250, text=t)
            for i, t in enumerate(["hello", "world", "how", "are", "you"])]  # fmt: skip
    assert restore_text(bare, "Hello, world! How are you?") == [
        "Hello,", "world!", "How", "are", "you?",
    ]  # fmt: skip


def test_a_word_the_sentence_spells_differently_keeps_its_own_text() -> None:
    bare = [TranscriptWord(start_ms=i * 300, end_ms=i * 300 + 250, text=t)
            for i, t in enumerate(["we", "gonna", "win"])]  # fmt: skip
    assert restore_text(bare, "We are going to win.") == ["We", "gonna", "win."]


def test_missing_capitals_and_full_stops_are_added_and_the_pronoun_is_fixed() -> None:
    sentence = sentence_model("", [("i", 0, 200), ("think", 200, 500), ("so", 500, 800)])
    result = spoken_words([sentence], start=0, end=2, restore_punctuation=True)
    assert [w.text for w in result.words] == ["I", "think", "so."]


def test_a_new_sentence_starts_with_a_capital() -> None:
    first = sentence_model("", [("it", 0, 200), ("works", 200, 500)])
    second = sentence_model("", [("really", 800, 1100), ("well", 1100, 1400)])
    result = spoken_words([first, second], start=0, end=3, restore_punctuation=True)
    assert [w.text for w in result.words] == ["It", "works.", "Really", "well."]


def test_punctuation_can_be_left_exactly_as_transcribed() -> None:
    sentence = sentence_model("Hello, world!", [("hello", 0, 300), ("world", 300, 700)])
    result = spoken_words([sentence], start=0, end=2, restore_punctuation=False)
    assert [w.text for w in result.words] == ["hello", "world"]


# --- timing -----------------------------------------------------------------------------


def test_words_are_shifted_to_the_clips_own_clock_and_clipped_to_it() -> None:
    sentence = sentence_model(
        "", [("a", 9_800, 10_300), ("b", 10_500, 11_000), ("c", 14_900, 15_400)]
    )
    result = spoken_words([sentence], start=10.0, end=15.0, restore_punctuation=False)
    assert [(w.text, round(w.start, 3), round(w.end, 3)) for w in result.words] == [
        ("a", 0.0, 0.3),
        ("b", 0.5, 1.0),
        ("c", 4.9, 5.0),
    ]


def test_sentences_outside_the_clip_are_ignored() -> None:
    before = sentence_model("", [("early", 1_000, 1_500)])
    after = sentence_model("", [("late", 30_000, 30_500)])
    assert spoken_words([before, after], start=10, end=20, restore_punctuation=True).words == []


def test_a_sentence_without_word_times_gets_estimated_times_and_says_so() -> None:
    bare = TranscriptSentence(start_ms=1000, end_ms=3000, text="This has no word times.", words=[])
    result = spoken_words([bare], start=0, end=5, restore_punctuation=True)
    assert [w.text for w in result.words] == ["This", "has", "no", "word", "times."]
    assert result.words[0].start == pytest.approx(1.0)
    assert result.words[-1].end == pytest.approx(3.0)
    assert all(a.end <= b.start + 1e-9 for a, b in itertools.pairwise(result.words))
    assert result.notes
    assert "estimated" in result.notes[0]


def test_zero_length_words_still_get_a_moment_on_screen() -> None:
    sentence = sentence_model("", [("hm", 1000, 1000)])
    result = spoken_words([sentence], start=0, end=5, restore_punctuation=False)
    assert result.words[0].end > result.words[0].start


# --- keywords ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "expected"),
    [("2026", True), ("extraordinary", True), ("the", False), ("really", False), ("so", False)],
)
def test_automatic_keywords(text: str, expected: bool) -> None:
    assert is_auto_keyword(text, sentence_start=False) is expected


def test_a_name_in_the_middle_of_a_sentence_is_a_keyword_but_a_sentence_start_is_not() -> None:
    assert is_auto_keyword("Berlin", sentence_start=False)
    assert not is_auto_keyword("Berlin", sentence_start=True)


def test_requested_keywords_are_highlighted_whatever_their_case_or_punctuation() -> None:
    settings = caption_settings(mode="sentence", keywords=["growth", "big idea"])
    spoken = words(
        ("Growth,", 0, 0.5),
        ("is", 0.5, 0.7),
        ("a", 0.7, 0.8),
        ("big", 0.8, 1.0),
        ("idea.", 1.0, 1.4),
    )
    cues = build_cues(spoken, settings, 5)
    flagged = [t.text for t in cues[0].tokens if t.emphasis]
    assert flagged == ["Growth,", "big", "idea."]


def test_automatic_keywords_stay_sparse() -> None:
    spoken = words(*[(f"extraordinary{i}", i * 0.3, i * 0.3 + 0.25) for i in range(10)])
    settings = caption_settings(mode="sentence", autoKeywords=True)
    cues = build_cues(spoken, settings, 10)
    flagged = sum(t.emphasis for cue in cues for t in cue.tokens)
    assert 1 <= flagged <= 2


# --- grouping and timing of captions ----------------------------------------------------


def test_word_mode_shows_the_chosen_number_of_words_at_a_time() -> None:
    spoken = words(*[(f"w{i}", i * 0.4, i * 0.4 + 0.3) for i in range(7)])
    cues = build_cues(spoken, caption_settings(mode="words", wordsPerCaption=3), 10)
    assert [len(c.tokens) for c in cues] == [3, 3, 1]


def test_a_sentence_end_closes_a_caption_even_if_it_has_room() -> None:
    spoken = words(("Hi.", 0, 0.3), ("There", 0.4, 0.7), ("you", 0.7, 1.0))
    cues = build_cues(spoken, caption_settings(mode="words", wordsPerCaption=5), 10)
    assert [[t.text for t in c.tokens] for c in cues] == [["Hi."], ["There", "you"]]


def test_a_long_pause_closes_a_caption() -> None:
    spoken = words(("one", 0, 0.3), ("two", 2.0, 2.3))
    cues = build_cues(spoken, caption_settings(mode="words", wordsPerCaption=5), 10)
    assert len(cues) == 2


def test_sentence_mode_wraps_into_at_most_two_lines() -> None:
    text = "this is a fairly long sentence that keeps going and going for quite a while longer"
    spoken = words(*[(w, i * 0.3, i * 0.3 + 0.25) for i, w in enumerate(text.split())])
    cues = build_cues(spoken, caption_settings(mode="sentence", maxCharsPerLine=20), 30)
    assert len(cues) > 1
    for cue in cues:
        assert len(cue.lines) <= 2
        assert all(len(" ".join(t.text for t in line)) <= 20 for line in cue.lines)


def test_captions_never_overlap_and_stay_inside_the_clip() -> None:
    spoken = words(*[(f"w{i}", i * 0.25, i * 0.25 + 0.2) for i in range(40)])
    for mode in ("words", "sentence", "highlight", "karaoke"):
        cues = build_cues(spoken, caption_settings(mode=mode, wordsPerCaption=2), 9.5)
        assert cues
        for cue in cues:
            assert 0 <= cue.start < cue.end <= 9.5
        assert all(a.end <= b.start + 1e-9 for a, b in itertools.pairwise(cues))


def test_a_caption_appears_with_its_first_word_and_stays_a_moment_after_the_last() -> None:
    cues = build_cues(words(("Hello", 2.0, 2.2)), caption_settings(), 10)
    assert cues[0].start == pytest.approx(2.0)
    assert cues[0].end >= 2.0 + MIN_DISPLAY
    assert cues[0].end <= 2.2 + HOLD + 1e-9


def test_a_caption_ends_when_the_next_one_begins() -> None:
    cues = build_cues(words(("one", 1.0, 1.1), ("two", 1.2, 1.3)), caption_settings(), 10)
    assert cues[0].end == pytest.approx(1.2)


def test_the_timing_offset_moves_every_caption() -> None:
    spoken = words(("one", 1.0, 1.4), ("two", 3.0, 3.4))
    later = build_cues(spoken, caption_settings(timingOffsetMs=500), 10)
    earlier = build_cues(spoken, caption_settings(timingOffsetMs=-500), 10)
    assert [round(c.start, 3) for c in later] == [1.5, 3.5]
    assert [round(c.start, 3) for c in earlier] == [0.5, 2.5]


def test_an_offset_that_pushes_words_out_of_the_clip_drops_them() -> None:
    spoken = words(("one", 0.1, 0.9), ("two", 9.0, 9.8))
    cues = build_cues(spoken, caption_settings(timingOffsetMs=-500), 10)
    assert [t.text for c in cues for t in c.tokens] == ["one", "two"]
    gone = build_cues(spoken, caption_settings(timingOffsetMs=2000), 10)
    assert [t.text for c in gone for t in c.tokens] == ["one"]


def test_uppercase_changes_the_text_shown() -> None:
    cues = build_cues(words(("hello", 0, 0.5)), caption_settings(uppercase=True), 5)
    assert cues[0].tokens[0].text == "HELLO"


def test_no_words_means_no_captions() -> None:
    assert build_cues([], caption_settings(), 5) == []


# --- the ASS file -----------------------------------------------------------------------


def test_colours_and_alpha_use_the_ass_byte_order() -> None:
    assert ass_color("#FF8000") == "0080FF"
    assert ass_alpha(1) == "00"
    assert ass_alpha(0) == "FF"
    assert ass_time(3725.456) == "1:02:05.46"


def test_the_script_uses_the_output_size_and_a_font_size_relative_to_its_height() -> None:
    cues = build_cues(words(("Hello", 0, 1)), caption_settings(sizePct=5), 5)
    for width, height in [(1080, 1920), (540, 960)]:
        text = build_ass(cues, caption_settings(sizePct=5), width, height)
        assert f"PlayResX: {width}" in text and f"PlayResY: {height}" in text
        style = next(line for line in text.splitlines() if line.startswith("Style:"))
        assert style.split(",")[2] == str(round(height * 0.05))


def test_each_event_has_the_cues_own_start_and_end() -> None:
    cues = build_cues(words(("Hello", 1.25, 1.75)), caption_settings(), 5)
    text = build_ass(cues, caption_settings(), 640, 360)
    event = next(line for line in text.splitlines() if line.startswith("Dialogue:"))
    assert event.startswith(f"Dialogue: 0,{ass_time(cues[0].start)},{ass_time(cues[0].end)},")
    assert event.endswith("Hello")


@pytest.mark.parametrize(
    ("position", "alignment", "low", "high"),
    [("top", 8, 0.05, 0.15), ("middle", 5, 0.45, 0.55), ("bottom", 2, 0.80, 0.90)],
)
def test_vertical_position_and_social_safe_margins_for_9_16(
    position: str, alignment: int, low: float, high: float
) -> None:
    code, x, y = caption_position(caption_settings(position=position), 1080, 1920)
    assert code == alignment and x == 540
    assert low * 1920 <= y <= high * 1920


def test_the_offset_moves_captions_down_and_is_kept_on_screen() -> None:
    base = caption_position(caption_settings(position="middle"), 1000, 1000)[2]
    assert (
        caption_position(caption_settings(position="middle", offsetPct=10), 1000, 1000)[2]
        == base + 100
    )
    assert caption_position(caption_settings(position="bottom", offsetPct=30), 1000, 1000)[2] <= 980
    assert caption_position(caption_settings(position="top", offsetPct=-30), 1000, 1000)[2] >= 20


def test_landscape_captions_sit_closer_to_the_edge_than_portrait_ones() -> None:
    portrait = caption_position(caption_settings(position="bottom"), 1080, 1920)[2] / 1920
    landscape = caption_position(caption_settings(position="bottom"), 1920, 1080)[2] / 1080
    assert landscape > portrait


def test_a_background_turns_on_the_box_style_with_its_colour_and_opacity() -> None:
    cues = build_cues(words(("Hi", 0, 1)), caption_settings(), 5)
    plain = build_ass(cues, caption_settings(), 640, 360)
    boxed = build_ass(
        cues, caption_settings(backgroundOpacity=0.5, backgroundColor="#0000FF"), 640, 360
    )
    assert style_fields(plain)[15] == "1"
    assert style_fields(boxed)[15] == "3"
    assert style_fields(boxed)[5] == "&H80FF0000"


def test_outline_and_shadow_are_a_share_of_the_font_size() -> None:
    cues = build_cues(words(("Hi", 0, 1)), caption_settings(), 5)
    text = build_ass(cues, caption_settings(sizePct=10, outlineWidth=10, shadowDepth=5), 600, 1000)
    fields = style_fields(text)
    assert fields[2] == "100"
    assert float(fields[16]) == pytest.approx(10.0)
    assert float(fields[17]) == pytest.approx(5.0)


def test_text_that_ass_would_read_as_formatting_is_removed() -> None:
    cues = build_cues(words(("{\\an9}Hi", 0, 1)), caption_settings(), 5)
    text = build_ass(cues, caption_settings(), 640, 360)
    event = next(line for line in text.splitlines() if line.startswith("Dialogue:"))
    assert event.endswith("an9Hi") and event.count("{") == 1


def test_highlight_mode_has_one_event_per_word_colouring_only_the_spoken_word() -> None:
    spoken = words(("one", 0, 0.4), ("two", 0.4, 0.8), ("three", 0.8, 1.2))
    settings = caption_settings(mode="highlight", wordsPerCaption=3, highlightColor="#00FF00")
    cues = build_cues(spoken, settings, 5)
    events = [
        line
        for line in build_ass(cues, settings, 640, 360).splitlines()
        if line.startswith("Dialogue")
    ]
    assert len(events) == 3
    for index, event in enumerate(events):
        assert event.count("\\c&H00FF00&") == 1
        coloured = re.search(r"\\c&H00FF00&\}(\w+)", event)
        assert coloured and coloured.group(1) == ["one", "two", "three"][index]
    # Back to back: each word's highlight ends exactly when the next begins.
    times = [re.match(r"Dialogue: 0,([^,]+),([^,]+)", e).groups() for e in events]  # type: ignore[union-attr]
    assert times[0][1] == times[1][0] and times[1][1] == times[2][0]


def test_karaoke_fill_times_add_up_to_the_spoken_time() -> None:
    spoken = words(("one", 1.0, 1.4), ("two", 1.5, 1.9), ("three", 2.0, 2.6))
    settings = caption_settings(mode="karaoke", wordsPerCaption=3)
    cues = build_cues(spoken, settings, 5)
    event = next(
        line for line in build_ass(cues, settings, 640, 360).splitlines() if line.startswith("Dial")
    )
    fills = [int(x) for x in re.findall(r"\\kf(\d+)", event)]
    assert fills == [50, 50, 60]
    style = next(
        line
        for line in build_ass(cues, settings, 640, 360).splitlines()
        if line.startswith("Style")
    )
    parts = style.split(",")
    # Unsung words are the text colour (secondary) and fill with the highlight colour (primary).
    assert parts[3] == "&H000000FF" and parts[4] == "&H00FFFFFF"


# --- fonts ------------------------------------------------------------------------------


def test_every_font_that_can_be_chosen_ships_with_the_processor() -> None:
    assert missing_fonts() == []
    for files in FONT_FILES.values():
        for name in files:
            assert (DEFAULT_FONT_DIRECTORY / name).stat().st_size > 10_000


def test_a_missing_font_directory_is_reported_file_by_file(tmp_path: Path) -> None:
    assert set(missing_fonts(tmp_path)) == {n for files in FONT_FILES.values() for n in files}
