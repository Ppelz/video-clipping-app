import shutil
import subprocess
from pathlib import Path

import pytest

from processor.config import Settings
from processor.media.errors import PermanentMediaError
from processor.tasks.handlers import Context


class FolderStorage:
    """Stands in for object storage in unit tests. The real S3 client is covered end to end."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.content_types: dict[str, str] = {}

    def download(self, key: str, target: Path) -> None:
        source = self.root / key
        if not source.is_file():
            raise PermanentMediaError("The stored video is missing")
        shutil.copyfile(source, target)

    def upload(self, source: Path, key: str, content_type: str) -> None:
        target = self.root / key
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        self.content_types[key] = content_type

    def read(self, key: str) -> bytes | None:
        source = self.root / key
        return source.read_bytes() if source.is_file() else None

    def write(self, key: str, data: bytes, content_type: str) -> None:
        target = self.root / key
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        self.content_types[key] = content_type

    def size(self, key: str) -> int | None:
        target = self.root / key
        return target.stat().st_size if target.is_file() else None

    def delete(self, key: str) -> None:
        (self.root / key).unlink(missing_ok=True)

    def check(self) -> None:
        if not self.root.is_dir():
            raise OSError("no storage")


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    return Settings(
        _env_file=None,
        redis_url="redis://localhost:6379",
        s3_endpoint="http://127.0.0.1:1",
        s3_bucket="test-bucket",
        s3_access_key_id="key",
        s3_secret_access_key="secret",  # noqa: S106
        scratch_dir=tmp_path / "scratch",
    )


@pytest.fixture
def storage(tmp_path: Path) -> FolderStorage:
    root = tmp_path / "bucket"
    root.mkdir()
    return FolderStorage(root)


@pytest.fixture
def context(settings: Settings, storage: FolderStorage) -> Context:
    return Context(settings=settings, storage=storage)


def ffmpeg(*args: str) -> None:
    # FFmpeg is a hard requirement of this service: missing tools should fail the tests.
    assert shutil.which("ffmpeg"), "ffmpeg must be installed to run the processor tests"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", *args], check=True)


def make_video(target: Path, *extra: str) -> None:
    """A real 2 second, 320x240 H.264/AAC file."""
    target.parent.mkdir(parents=True, exist_ok=True)
    ffmpeg(
        "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
        "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
        *extra, str(target),
    )  # fmt: skip


@pytest.fixture
def sample_key(storage: FolderStorage) -> str:
    make_video(storage.root / "uploads/u/p/sample.mp4")
    return "uploads/u/p/sample.mp4"
