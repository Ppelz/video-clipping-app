import http.client
import json
import socket
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest
from pydantic import SecretStr

from processor.config import Settings
from processor.ingest import network
from processor.ingest.errors import IngestError
from processor.ingest.providers import Dropbox, GoogleDrive, name_from
from processor.tasks.handlers import Context, UnprocessableJobError, dispatch

from .conftest import FolderStorage, make_video

# --- Address rules ----------------------------------------------------------


@pytest.mark.parametrize(
    "address",
    [
        "127.0.0.1",
        "10.0.0.5",
        "172.16.1.1",
        "192.168.1.1",
        "169.254.169.254",  # cloud metadata
        "100.64.0.1",
        "0.0.0.0",  # noqa: S104
        "224.0.0.1",
        "::1",
        "fe80::1%eth0",
        "fd00::1",
        "::ffff:127.0.0.1",
        "64:ff9b::7f00:1",
        "2002:7f00:1::",
    ],
)
def test_private_addresses_are_refused(address: str) -> None:
    assert not network.is_public_address(address)


@pytest.mark.parametrize("address", ["93.184.215.14", "2606:4700:4700::1111"])
def test_public_addresses_are_allowed(address: str) -> None:
    assert network.is_public_address(address)


def test_a_name_with_any_private_answer_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    answers = [(2, 1, 6, "", ("93.184.215.14", 443)), (2, 1, 6, "", ("127.0.0.1", 443))]
    monkeypatch.setattr(socket, "getaddrinfo", lambda *a, **k: answers)
    with pytest.raises(IngestError, match="public server"):
        network.resolve_public("rebind.example", 443)


# --- Downloads, against a local server --------------------------------------


class Site(BaseHTTPRequestHandler):
    routes: dict[str, tuple[int, dict[str, str], bytes]]
    requested: list[str]

    def do_GET(self) -> None:
        self.requested.append(self.path)
        status, headers, body = self.routes.get(self.path.split("?")[0], (404, {}, b""))
        self.send_response(status)
        for name, value in {"Content-Length": str(len(body)), **headers}.items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: Any) -> None:
        pass


@pytest.fixture(scope="module")
def video_bytes(tmp_path_factory: pytest.TempPathFactory) -> bytes:
    path = tmp_path_factory.mktemp("video") / "talk.mp4"
    make_video(path)
    return path.read_bytes()


@pytest.fixture
def site(video_bytes: bytes) -> Iterator[type[Site]]:
    video = {"Content-Type": "video/mp4"}

    class Handler(Site):
        requested: list[str] = []  # noqa: RUF012
        routes = {  # noqa: RUF012
            "/talk.mp4": (200, video, video_bytes),
            "/named": (
                200,
                {**video, "Content-Disposition": 'attachment; filename="../My Talk.mp4"'},
                video_bytes,
            ),
            "/moved": (302, {"Location": "https://cdn.example.com/talk.mp4"}, b""),
            "/to-http": (302, {"Location": "http://cdn.example.com/talk.mp4"}, b""),
            "/to-port": (302, {"Location": "https://cdn.example.com:22/x"}, b""),
            "/loop": (302, {"Location": "/loop"}, b""),
            "/page": (200, {"Content-Type": "text/html"}, b"<html>sign in</html>"),
            "/liar": (200, video, b"<html>not really</html>"),
            "/empty": (200, video, b""),
            "/short": (200, {**video, "Content-Length": "999999"}, b"abc"),
            "/private": (403, {}, b"Forbidden"),
            "/login": (401, {}, b""),
            "/gone": (410, {}, b""),
            "/stale": (403, {}, b"<Error><Message>Request has expired</Message></Error>"),
            "/region": (451, {}, b""),
            "/busy": (429, {}, b""),
            "/broken": (503, {}, b""),
        }

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    Handler.port = server.server_address[1]  # type: ignore[attr-defined]
    yield Handler
    server.shutdown()
    server.server_close()


@pytest.fixture
def online(context: Context, site: type[Site]) -> Context:
    """Sends every host to the local test server. Address rules are tested above."""

    def connector(host: str, port: int, timeout: float) -> http.client.HTTPConnection:
        return http.client.HTTPConnection("127.0.0.1", site.port, timeout=timeout)  # type: ignore[attr-defined]

    return Context(settings=context.settings, storage=context.storage, connector=connector)


def request(path: str, **extra: object) -> dict[str, object]:
    return {
        "provider": "direct",
        "url": f"https://videos.example.com{path}",
        "keyPrefix": "uploads/u/p",
        "maxBytes": 10_000_000,
        **extra,
    }


@pytest.mark.parametrize("path", ["/talk.mp4", "/moved"])
async def test_imports_a_video(
    online: Context, storage: FolderStorage, video_bytes: bytes, path: str
) -> None:
    result = await dispatch("video.import", request(path), online)

    assert result["key"].startswith("uploads/u/p/")
    assert result["key"].endswith(".mp4")
    assert result["sizeBytes"] == len(video_bytes)
    assert result["contentType"] == "video/mp4"
    assert (storage.root / result["key"]).read_bytes() == video_bytes


async def test_file_name_from_headers_cannot_contain_a_path(online: Context) -> None:
    result = await dispatch("video.import", request("/named"), online)
    assert result["fileName"] == "My Talk.mp4"


@pytest.mark.parametrize(
    ("path", "code"),
    [
        ("/to-http", "invalid_url"),
        ("/to-port", "invalid_url"),
        ("/loop", "download_failed"),
        ("/page", "not_a_video"),
        ("/liar", "not_a_video"),
        ("/empty", "not_a_video"),
        ("/private", "private_video"),
        ("/login", "auth_required"),
        ("/gone", "deleted"),
        ("/missing", "deleted"),
        ("/stale", "expired_link"),
        ("/region", "region_restricted"),
    ],
)
async def test_permanent_failures_are_not_retried(
    online: Context, storage: FolderStorage, path: str, code: str
) -> None:
    with pytest.raises(UnprocessableJobError, match=f"^{code}: "):
        await dispatch("video.import", request(path), online)
    assert not list(storage.root.rglob("*.mp4"))


@pytest.mark.parametrize(
    ("path", "code"),
    [("/busy", "rate_limited"), ("/broken", "download_failed"), ("/short", "download_failed")],
)
async def test_temporary_failures_are_retried(online: Context, path: str, code: str) -> None:
    with pytest.raises(IngestError) as caught:
        await dispatch("video.import", request(path), online)
    assert (caught.value.code, caught.value.retryable) == (code, True)


async def test_size_limit(online: Context) -> None:
    with pytest.raises(UnprocessableJobError, match=r"^too_large: "):
        await dispatch("video.import", request("/talk.mp4", maxBytes=100), online)


async def test_a_private_network_link_never_connects(context: Context) -> None:
    data = request("/x") | {"url": "https://127.0.0.1/x"}
    with pytest.raises(UnprocessableJobError, match=r"^invalid_url: "):
        await dispatch("video.import", data, context)


async def test_scratch_is_empty_after_a_failure(online: Context) -> None:
    with pytest.raises(UnprocessableJobError):
        await dispatch("video.import", request("/liar"), online)
    assert online.settings.scratch_dir
    assert list(online.settings.scratch_dir.iterdir()) == []


# --- Providers ---------------------------------------------------------------


def never(host: str, port: int, timeout: float) -> http.client.HTTPConnection:
    raise AssertionError("no connection expected")


def test_dropbox_asks_for_the_download(settings: Settings) -> None:
    download = Dropbox().resolve(
        "https://www.dropbox.com/scl/fi/abc/a.mp4?rlkey=k&dl=0", settings, never, 1
    )
    assert download.url == "https://www.dropbox.com/scl/fi/abc/a.mp4?rlkey=k&dl=1"
    with pytest.raises(IngestError, match="not a Dropbox link"):
        Dropbox().resolve("https://evil.example/a", settings, never, 1)


def test_drive_needs_a_key(settings: Settings) -> None:
    with pytest.raises(IngestError, match=r"^not_configured: "):
        GoogleDrive().resolve("https://drive.google.com/open?id=1AbCdEfGhIjK", settings, never, 1)


@pytest.mark.parametrize(
    ("status", "info", "expected"),
    [
        (200, {"mimeType": "video/mp4", "size": "5", "capabilities": {"canDownload": True}}, None),
        (200, {"mimeType": "video/mp4", "capabilities": {"canDownload": False}}, "private_video"),
        (200, {"mimeType": "text/plain", "capabilities": {"canDownload": True}}, "not_a_video"),
        (404, {}, "private_video"),
    ],
)
def test_drive_checks_the_file_first(
    settings: Settings, site: type[Site], status: int, info: dict[str, object], expected: str | None
) -> None:
    configured = settings.model_copy(update={"google_drive_api_key": SecretStr("k&y")})
    site.routes["/drive/v3/files/1AbCdEfGhIjK"] = (status, {}, json.dumps(info).encode())

    def connector(host: str, port: int, timeout: float) -> http.client.HTTPConnection:
        assert host == "www.googleapis.com"
        return http.client.HTTPConnection("127.0.0.1", site.port, timeout=timeout)  # type: ignore[attr-defined]

    def resolve() -> str:
        url = "https://drive.google.com/file/d/1AbCdEfGhIjK/view"
        return GoogleDrive().resolve(url, configured, connector, 100).url

    if expected:
        with pytest.raises(IngestError) as caught:
            resolve()
        assert caught.value.code == expected
        assert "k%26y" not in str(caught.value)
    else:
        assert resolve().endswith("&key=k%26y&alt=media")


def test_name_falls_back_to_the_path() -> None:
    assert name_from(None, "https://x.example/a%20b.mp4?sig=1") == "a b.mp4"
    assert name_from("attachment; filename*=UTF-8''caf%C3%A9.mp4", "https://x/") == "café.mp4"
    assert name_from(None, "https://x.example/") == "video"
