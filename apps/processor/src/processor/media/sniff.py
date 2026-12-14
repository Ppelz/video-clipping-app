"""Recognises a container from its first bytes, before FFprobe verifies the whole file."""

from typing import Literal

Family = Literal["iso", "matroska"]


def sniff(head: bytes) -> Family | None:
    # MP4 and QuickTime: a box type at offset 4.
    if head[4:8] in (b"ftyp", b"moov", b"mdat", b"wide", b"free", b"skip"):
        return "iso"
    # Matroska and WebM: the EBML header.
    if head.startswith(b"\x1a\x45\xdf\xa3"):
        return "matroska"
    return None


def extension_for(family: Family, head: bytes, name: str) -> str:
    current = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if family == "iso":
        if current in ("mp4", "mov", "m4v"):
            return current
        return "mov" if head[8:10] == b"qt" else "mp4"
    if current in ("webm", "mkv"):
        return current
    return "webm" if b"webm" in head[:64] else "mkv"


CONTENT_TYPES = {
    "mp4": "video/mp4",
    "m4v": "video/mp4",
    "mov": "video/quicktime",
    "webm": "video/webm",
    "mkv": "video/x-matroska",
}
