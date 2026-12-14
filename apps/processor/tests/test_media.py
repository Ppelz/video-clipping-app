import os
from pathlib import Path

import pytest

from processor.media.errors import TransientMediaError
from processor.media.ffprobe import aspect_ratio, parse_probe_output
from processor.media.process import run_tool
from processor.media.scratch import remove_abandoned
from processor.media.sniff import extension_for, sniff
from processor.tasks.handlers import Context, UnprocessableJobError, dispatch

from .conftest import FolderStorage, ffmpeg, make_video


def payload(key: str) -> dict[str, str]:
    return {"sourceKey": key, "derivedPrefix": "uploads/u/p/derived"}


async def test_processing_extracts_metadata_and_makes_images(
    context: Context, storage: FolderStorage, sample_key: str
) -> None:
    result = await dispatch("video.process", payload(sample_key), context)

    metadata = result["metadata"]
    assert metadata["video"] == {
        "codec": "h264",
        "width": 320,
        "height": 240,
        "frameRate": 25.0,
        "rotation": 0,
    }
    assert metadata["audio"]["codec"] == "aac"
    assert metadata["audio"]["sampleRate"] == 48000
    assert metadata["audio"]["channels"] == 1
    assert metadata["audio"]["bitRate"] > 0
    assert metadata["audioStreamCount"] == 1
    assert metadata["aspectRatio"] == "4:3"
    assert metadata["durationSeconds"] == pytest.approx(2, abs=0.1)
    assert metadata["sizeBytes"] == (storage.root / sample_key).stat().st_size

    keys = [result["thumbnailKey"], *result["previewKeys"]]
    assert len(result["previewKeys"]) == 2  # one per second for very short videos
    for key in keys:
        assert (storage.root / key).read_bytes().startswith(b"\xff\xd8\xff")
        assert storage.content_types[key] == "image/jpeg"

    # Running it again gives the same keys and leaves nothing behind.
    assert await dispatch("video.process", payload(sample_key), context) == result
    assert context.settings.scratch_dir
    assert list(context.settings.scratch_dir.iterdir()) == []


async def test_processes_matroska(context: Context, storage: FolderStorage) -> None:
    make_video(storage.root / "uploads/u/p/a.mkv")
    result = await dispatch("video.process", payload("uploads/u/p/a.mkv"), context)
    assert "matroska" in result["metadata"]["container"]


@pytest.mark.parametrize(
    ("name", "data", "message"),
    [
        ("video.unknown", {}, "Unknown job name"),
        ("video.process", {}, "Invalid job payload"),
        ("video.process", None, "Invalid job payload"),
        ("video.process", payload("../etc/passwd"), "Invalid job payload"),
        ("video.process", payload("/etc/passwd"), "Invalid job payload"),
        ("video.process", {**payload("a.mp4"), "extra": 1}, "Invalid job payload"),
        ("video.process", payload("missing.mp4"), "invalid_video: .*missing"),
    ],
)
async def test_bad_jobs_are_not_retried(
    context: Context, name: str, data: object, message: str
) -> None:
    with pytest.raises(UnprocessableJobError, match=message):
        await dispatch(name, data, context)


async def test_rejects_files_that_are_not_video(context: Context, storage: FolderStorage) -> None:
    (storage.root / "fake.mp4").write_text("not a video")
    with pytest.raises(UnprocessableJobError) as caught:
        await dispatch("video.process", payload("fake.mp4"), context)
    assert str(caught.value).startswith("invalid_video: ")
    assert str(context.settings.scratch_dir) not in str(caught.value)


async def test_rejects_a_video_that_is_cut_off_but_still_announces_its_full_length(
    context: Context, storage: FolderStorage
) -> None:
    whole = storage.root / "whole.mp4"
    ffmpeg(
        *["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25", "-t", "8"],
        *["-c:v", "libx264", "-preset", "ultrafast", "-movflags", "+faststart", str(whole)],
    )
    data = whole.read_bytes()
    (storage.root / "cut.mp4").write_bytes(data[: int(len(data) * 0.4)])

    # The whole file is fine; the cut one reads as 8 seconds long but has no picture near the end.
    assert (await dispatch("video.process", payload("whole.mp4"), context))["metadata"][
        "durationSeconds"
    ] == pytest.approx(8, abs=0.2)
    with pytest.raises(UnprocessableJobError, match=r"invalid_video: .*cut off or damaged"):
        await dispatch("video.process", payload("cut.mp4"), context)
    assert context.settings.scratch_dir
    assert list(context.settings.scratch_dir.iterdir()) == []


async def test_rejects_audio_only_files(context: Context, storage: FolderStorage) -> None:
    ffmpeg("-f", "lavfi", "-i", "sine", "-t", "1", str(storage.root / "tone.m4a"))
    with pytest.raises(UnprocessableJobError, match="no video stream"):
        await dispatch("video.process", payload("tone.m4a"), context)


@pytest.mark.parametrize(
    "playlist",
    [
        "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nfile://{target}\n#EXT-X-ENDLIST\n",
        "ffconcat version 1.0\nfile '{target}'\n",
    ],
)
async def test_playlists_cannot_pull_in_other_files(
    context: Context, storage: FolderStorage, tmp_path: Path, playlist: str
) -> None:
    outside = tmp_path / "outside.ts"
    ffmpeg("-f", "lavfi", "-i", "testsrc=size=64x64", "-t", "2", str(outside))
    (storage.root / "evil.mp4").write_text(playlist.format(target=outside))

    with pytest.raises(UnprocessableJobError):
        await dispatch("video.process", payload("evil.mp4"), context)


async def test_tool_timeout_is_transient() -> None:
    with pytest.raises(TransientMediaError, match="timed out"):
        await run_tool("sleep", ["5"], timeout=0.1)


async def test_missing_tool_is_transient() -> None:
    with pytest.raises(TransientMediaError, match="Could not start"):
        await run_tool("definitely-not-a-real-tool", [], timeout=1)


def test_parser_skips_cover_art_and_applies_rotation() -> None:
    metadata = parse_probe_output(
        {
            "format": {"format_name": "mov", "duration": "3.5", "size": "10", "bit_rate": "N/A"},
            "streams": [
                {
                    "codec_type": "video",
                    "width": 9,
                    "height": 9,
                    "disposition": {"attached_pic": 1},
                },
                {
                    "codec_type": "video",
                    "codec_name": "hevc",
                    "width": 1920,
                    "height": 1080,
                    "avg_frame_rate": "0/0",
                    "side_data_list": [{"rotation": -90}],
                },
            ],
        }
    )
    assert (metadata.video.codec, metadata.video.rotation) == ("hevc", -90)
    assert metadata.video.frame_rate is None
    assert metadata.bit_rate is None
    assert metadata.audio is None
    assert metadata.audio_stream_count == 0
    assert metadata.aspect_ratio == "9:16"


@pytest.mark.parametrize(
    ("size", "expected"),
    [((1920, 1080), "16:9"), ((1366, 768), "16:9"), ((640, 480), "4:3"), ((1000, 300), "10:3")],
)
def test_aspect_ratio(size: tuple[int, int], expected: str) -> None:
    assert aspect_ratio(*size) == expected


def test_container_sniffing() -> None:
    assert sniff(b"\x00\x00\x00\x18ftypmp42") == "iso"
    assert sniff(b"\x1a\x45\xdf\xa3rest") == "matroska"
    assert sniff(b"<html><body>") is None
    assert extension_for("iso", b"\x00\x00\x00\x14ftypqt  ", "download") == "mov"
    assert extension_for("matroska", b"\x1a\x45\xdf\xa3 webm", "x.mp4") == "webm"
    assert extension_for("matroska", b"\x1a\x45\xdf\xa3", "x") == "mkv"


def test_only_old_job_folders_are_removed(tmp_path: Path) -> None:
    old, fresh, other = (tmp_path / n for n in ("clipping-job-old", "clipping-job-new", "keep"))
    for path in (old, fresh, other):
        path.mkdir()
    os.utime(old, (0, 0))
    os.utime(other, (0, 0))

    assert remove_abandoned(tmp_path, older_than_seconds=60) == 1
    assert sorted(p.name for p in tmp_path.iterdir()) == ["clipping-job-new", "keep"]
