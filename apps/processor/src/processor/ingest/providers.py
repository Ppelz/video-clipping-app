"""
One provider per supported kind of link. Each uses a mechanism the source offers for
downloading; none works around sign-in, DRM or download restrictions.
"""

import json
import re
from dataclasses import dataclass
from typing import Protocol
from urllib.parse import parse_qs, parse_qsl, quote, unquote, urlencode, urlsplit, urlunsplit

from ..config import Settings
from .errors import IngestError
from .fetch import open_url
from .network import Connector


@dataclass(frozen=True)
class Download:
    url: str
    suggested_name: str | None = None


class Provider(Protocol):
    def resolve(
        self, url: str, settings: Settings, connector: Connector, max_bytes: int
    ) -> Download: ...


class DirectFile:
    """A link that is itself the video file."""

    def resolve(
        self, url: str, settings: Settings, connector: Connector, max_bytes: int
    ) -> Download:
        return Download(url)


class Dropbox:
    """Dropbox documents `dl=1` as the way to download a shared file."""

    def resolve(
        self, url: str, settings: Settings, connector: Connector, max_bytes: int
    ) -> Download:
        parts = urlsplit(url)
        host = parts.hostname or ""
        if host != "dropbox.com" and not host.endswith(".dropbox.com"):
            raise IngestError("invalid_url", "That is not a Dropbox link.")
        query = [(k, v) for k, v in parse_qsl(parts.query) if k not in ("dl", "raw")]
        query.append(("dl", "1"))
        return Download(urlunsplit(parts._replace(query=urlencode(query))))


class GoogleDrive:
    """Publicly shared files, through the official Drive API."""

    API = "https://www.googleapis.com/drive/v3/files"

    def resolve(
        self, url: str, settings: Settings, connector: Connector, max_bytes: int
    ) -> Download:
        if settings.google_drive_api_key is None:
            raise IngestError("not_configured", "Google Drive import isn't set up on this server.")
        parts = urlsplit(url)
        if parts.hostname not in ("drive.google.com", "docs.google.com"):
            raise IngestError("invalid_url", "That is not a Google Drive link.")
        match = re.search(r"/file/d/([\w-]{10,200})", parts.path)
        file_id = match.group(1) if match else (parse_qs(parts.query).get("id") or [""])[0]
        if not re.fullmatch(r"[\w-]{10,200}", file_id):
            raise IngestError("invalid_url", "Use a Google Drive link to a single file.")

        key = quote(settings.google_drive_api_key.get_secret_value(), safe="")
        base = f"{self.API}/{file_id}?supportsAllDrives=true&key={key}"
        not_shared = IngestError(
            "private_video",
            "That Drive file doesn't exist or isn't shared with anyone who has the link.",
        )
        try:
            with open_url(
                f"{base}&fields=name,mimeType,size,capabilities(canDownload)", connector
            ) as (response, _):
                info = json.loads(response.read(64 * 1024))
        except IngestError as error:
            if error.code in ("deleted", "private_video", "auth_required"):
                raise not_shared from error
            raise

        if not info.get("capabilities", {}).get("canDownload", False):
            raise IngestError("private_video", "The owner has turned off downloading for it.")
        if not str(info.get("mimeType", "")).startswith("video/"):
            raise IngestError("not_a_video", "That Drive file isn't a video.")
        if int(info.get("size", 0)) > max_bytes:
            raise IngestError(
                "too_large", f"The video is larger than the {max_bytes // 1024 // 1024} MB limit."
            )
        return Download(f"{base}&alt=media", info.get("name"))


PROVIDERS: dict[str, Provider] = {
    "direct": DirectFile(),
    "dropbox": Dropbox(),
    "google-drive": GoogleDrive(),
}


def name_from(disposition: str | None, url: str) -> str:
    """A display name from the response headers or the URL. Never used as a path."""
    name = ""
    if disposition:
        encoded = re.search(r"filename\*\s*=\s*[\w-]+''([^;]+)", disposition, re.IGNORECASE)
        plain = re.search(r'filename\s*=\s*"?([^";]+)', disposition, re.IGNORECASE)
        if encoded:
            name = unquote(encoded.group(1))
        elif plain:
            name = plain.group(1)
    name = name or unquote(urlsplit(url).path.rsplit("/", 1)[-1])
    name = re.sub(r"[\x00-\x1f\x7f/\\]", "", name).strip(". ")
    return name[-200:] or "video"
