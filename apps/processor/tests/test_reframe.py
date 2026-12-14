"""Sizes, crops, the camera path and subject choice. Pure logic; real renders are in
test_format_render.py."""

import itertools

import pytest

from processor.reframe.geometry import (
    crop_size,
    fit_inside,
    fixed_crop,
    plan_blur,
    plan_crop,
)
from processor.reframe.graph import blur_graph, crop_graph, piecewise, plain_graph
from processor.reframe.tracking import (
    Face,
    camera_path,
    main_subject,
    simplify,
)

# --- output sizes -----------------------------------------------------------------------


@pytest.mark.parametrize(
    ("source", "aspect", "resolution", "expected"),
    [
        ((1920, 1080), "9:16", "source", (608, 1080)),  # not enlarged: the crop is 608 wide
        ((1920, 1080), "1:1", "source", (1080, 1080)),
        ((1920, 1080), "4:5", "source", (864, 1080)),
        ((1920, 1080), "16:9", "source", (1920, 1080)),
        ((1920, 1080), "9:16", "480p", (480, 854)),
        ((3840, 2160), "9:16", "source", (1080, 1920)),
        ((3840, 2160), "9:16", "720p", (720, 1280)),
        ((3840, 2160), "16:9", "1080p", (1920, 1080)),
        ((1080, 1920), "9:16", "source", (1080, 1920)),
        ((1080, 1920), "16:9", "source", (1080, 608)),  # portrait to landscape keeps a slice
        ((1280, 720), "4:5", "720p", (576, 720)),
    ],
)
def test_output_sizes_follow_the_short_edge_and_never_enlarge(
    source: tuple[int, int], aspect: str, resolution: str, expected: tuple[int, int]
) -> None:
    plan = plan_crop(*source, aspect, resolution)
    assert (plan.out_width, plan.out_height) == expected


@pytest.mark.parametrize("aspect", ["9:16", "16:9", "1:1", "4:5"])
@pytest.mark.parametrize("source", [(1920, 1080), (1080, 1920), (1000, 1000), (3840, 2160)])
@pytest.mark.parametrize("resolution", ["source", "1080p", "720p", "480p"])
def test_every_output_has_even_sides_and_the_requested_shape(
    aspect: str, source: tuple[int, int], resolution: str
) -> None:
    ratios = {"9:16": 9 / 16, "16:9": 16 / 9, "1:1": 1, "4:5": 0.8}
    for plan in (plan_crop(*source, aspect, resolution), plan_blur(*source, aspect, resolution)):
        assert plan.out_width % 2 == 0 and plan.out_height % 2 == 0
        assert plan.out_width / plan.out_height == pytest.approx(ratios[aspect], rel=0.01)
        assert min(plan.out_width, plan.out_height) <= 1080


def test_a_crop_keeps_as_much_of_the_picture_as_the_shape_allows() -> None:
    assert crop_size(1920, 1080, 9 / 16) == (608, 1080)  # full height
    assert crop_size(1080, 1920, 16 / 9) == (1080, 608)  # full width
    assert crop_size(1920, 1080, 1.0) == (1080, 1080)


def test_a_video_that_already_has_the_shape_is_not_cropped() -> None:
    plan = plan_crop(1920, 1080, "16:9", "source")
    assert plan.same_shape and (plan.crop.width, plan.crop.height) == (1920, 1080)
    assert plan_crop(1080, 1920, "9:16", "source").same_shape
    assert not plan_crop(1920, 1080, "9:16", "source").same_shape


# --- where the crop sits ----------------------------------------------------------------


def test_focus_points_place_the_crop_and_are_kept_inside_the_picture() -> None:
    assert fixed_crop(1280, 720, 405, 720, 0.5, 0.5).x == 438
    assert fixed_crop(1280, 720, 405, 720, 0.0, 0.5).x == 0
    assert fixed_crop(1280, 720, 405, 720, 1.0, 0.5).x == 1280 - 405
    assert fixed_crop(1280, 720, 405, 720, 0.1, 0.5).x == 0  # the face would hang out: clamped
    # Only the axis with room moves.
    assert fixed_crop(1280, 720, 405, 720, 0.5, 0.0).y == 0


def test_blurred_fill_fits_the_whole_picture_inside_the_canvas() -> None:
    plan = plan_blur(1920, 1080, "9:16", "source")
    assert (plan.out_width, plan.out_height) == (1080, 1920)
    assert fit_inside(1920, 1080, plan.out_width, plan.out_height) == (1080, 608)
    assert fit_inside(1080, 1920, 1080, 1080) == (608, 1080)


def test_blurred_fill_does_not_enlarge_a_small_source() -> None:
    plan = plan_blur(640, 360, "9:16", "source")
    fg = fit_inside(640, 360, plan.out_width, plan.out_height)
    assert fg[0] <= 640 and fg[1] <= 360


# --- filter graphs ----------------------------------------------------------------------


def test_a_fixed_crop_graph_crops_then_scales_then_captions() -> None:
    plan = plan_crop(1920, 1080, "9:16", "source")
    rect = fixed_crop(1920, 1080, plan.crop.width, plan.crop.height, 0.5, 0.5)
    graph = crop_graph(plan, rect=rect, path=None, axis="x", framing="center", captions=True)
    assert graph.text == (
        "crop=w=608:h=1080:x=656:y=0,scale=608:1080:flags=lanczos,setsar=1,"
        "ass=captions.ass:fontsdir=fonts"
    )
    assert not graph.complex and graph.framing == "center"


def test_a_source_with_the_right_shape_gets_no_crop_filter() -> None:
    plan = plan_crop(1920, 1080, "16:9", "source")
    graph = crop_graph(plan, rect=plan.crop, path=None, axis="x", framing="center", captions=False)
    assert "crop=" not in graph.text and graph.framing == "original"


def test_the_moving_crop_is_an_expression_in_time_and_quoted_for_the_filter_parser() -> None:
    plan = plan_crop(1280, 720, "9:16", "source")
    rect = fixed_crop(1280, 720, plan.crop.width, plan.crop.height, 0.5, 0.5)
    graph = crop_graph(
        plan, rect=rect, path=[(0, 0), (2, 400), (4, 400)], axis="x", framing="tracked",
        captions=False,
    )  # fmt: skip
    assert "x='if(lt(t,2.000)," in graph.text and graph.framing == "tracked"


def test_piecewise_is_a_plain_number_when_nothing_moves() -> None:
    assert piecewise([(0, 100.2), (3, 100.4)]) == "100"
    expression = piecewise([(0, 0), (1, 100), (3, 100)])
    assert expression.startswith("if(lt(t,1.000),0.00+(100.0000)*(t-0.000)/1.000,")


def test_blurred_fill_graph_has_a_background_a_sharp_picture_and_captions_on_top() -> None:
    plan = plan_blur(1920, 1080, "9:16", "source")
    graph = blur_graph(plan, 1920, 1080, focus_y=0.5, captions=True)
    assert graph.complex and graph.framing == "blur"
    assert "gblur" in graph.text and "overlay=x=0:y=656" in graph.text
    assert graph.text.rstrip().endswith("ass=captions.ass:fontsdir=fonts[vout]")
    assert "y=0" in blur_graph(plan, 1920, 1080, focus_y=0.0, captions=False).text
    assert "y=1312" in blur_graph(plan, 1920, 1080, focus_y=1.0, captions=False).text


def test_the_plain_graph_is_the_old_scaling_plus_optional_captions() -> None:
    assert plain_graph("scale=-2:'x'", captions=False).text == "scale=-2:'x'"
    assert plain_graph("scale=-2:'x'", captions=True).text.endswith(
        "ass=captions.ass:fontsdir=fonts"
    )


# --- choosing and following the subject -------------------------------------------------


def face(cx: float, cy: float = 0.4, size: float = 0.15) -> Face:
    return Face(cx, cy, size, size)


def samples_of(*columns: list[Face]) -> list[tuple[float, list[Face]]]:
    return [(i * 0.5, faces) for i, faces in enumerate(columns)]


def test_the_largest_persistent_face_is_the_subject() -> None:
    detections = samples_of(
        [face(0.3, size=0.2), face(0.8, size=0.08)],
        [face(0.31, size=0.2), face(0.8, size=0.08)],
        [face(0.32, size=0.2)],
        [face(0.32, size=0.2), face(0.79, size=0.08)],
    )
    subject = main_subject(detections)
    assert subject is not None
    assert all(0.29 < x < 0.33 for x in subject.cx)
    assert subject.coverage == 1.0


def test_a_passing_large_face_does_not_beat_a_person_who_stays() -> None:
    stays = [[face(0.7, size=0.14)] for _ in range(8)]
    detections = samples_of(*stays[:3], [face(0.2, size=0.3)], *stays[3:])
    subject = main_subject(detections)
    assert subject is not None and all(x > 0.6 for x in subject.cx)


def test_a_person_who_walks_across_the_picture_is_followed_as_one_subject() -> None:
    walk = [[face(0.1 + 0.08 * i)] for i in range(10)]
    subject = main_subject(samples_of(*walk))
    assert subject is not None and len(subject.cx) == 10


def test_no_faces_or_a_stray_detection_means_no_subject() -> None:
    assert main_subject(samples_of(*[[] for _ in range(10)])) is None
    mostly_empty = samples_of([face(0.5)], *[[] for _ in range(20)])
    assert main_subject(mostly_empty) is None


def test_the_camera_holds_still_for_a_subject_that_barely_moves() -> None:
    times = [i * 0.5 for i in range(9)]
    positions = [640.0 + (5 if i % 2 else -5) for i in range(9)]
    path = camera_path(times, positions, length=4, crop=405, source=1280)
    assert len(path) == 2 and abs(path[0][1] - path[1][1]) < 1


def test_the_camera_follows_a_subject_who_walks_off_and_never_leaves_the_picture() -> None:
    times = [i * 0.5 for i in range(9)]
    positions = [200.0 + 100 * i for i in range(9)]
    path = camera_path(times, positions, length=4, crop=405, source=1280)
    origins = [origin for _, origin in path]
    assert origins[-1] > origins[0] + 200
    assert all(0 <= o <= 1280 - 405 for o in origins)
    assert path[0][0] == 0 and path[-1][0] == pytest.approx(4)


def test_the_camera_cannot_move_faster_than_the_speed_limit() -> None:
    path = camera_path([0, 0.25, 0.5], [200.0, 1000.0, 1000.0], length=2, crop=405, source=1280)
    for (t0, a), (t1, b) in itertools.pairwise(path):
        assert abs(b - a) <= 0.6 * 405 * (t1 - t0) + 5


def test_the_path_is_simplified_to_a_few_keyframes() -> None:
    times = [i * 0.25 for i in range(400)]
    positions = [640.0 + 300 * ((i // 100) % 2) for i in range(400)]
    assert len(camera_path(times, positions, length=99.75, crop=405, source=1280)) <= 40


def test_simplify_keeps_the_corners_and_drops_the_straight_runs() -> None:
    line = [(float(t), float(min(t, 5))) for t in range(11)]
    assert simplify(line, 0.1) == [(0.0, 0.0), (5.0, 5.0), (10.0, 5.0)]
