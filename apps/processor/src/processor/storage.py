"""Object storage (Cloudflare R2 or any S3-compatible service)."""

from pathlib import Path
from typing import Protocol

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from .config import Settings
from .media.errors import PermanentMediaError


class ObjectStorage(Protocol):
    def download(self, key: str, target: Path) -> None: ...
    def upload(self, source: Path, key: str, content_type: str) -> None: ...
    def read(self, key: str) -> bytes | None: ...
    def write(self, key: str, data: bytes, content_type: str) -> None: ...
    def size(self, key: str) -> int | None: ...
    def delete(self, key: str) -> None: ...
    def check(self) -> None: ...


class S3Storage:
    """Blocking calls: run them with asyncio.to_thread."""

    def __init__(self, settings: Settings) -> None:
        self._bucket = settings.s3_bucket
        self._client = boto3.client(
            "s3",
            endpoint_url=settings.s3_endpoint,
            region_name=settings.s3_region,
            aws_access_key_id=settings.s3_access_key_id.get_secret_value(),
            aws_secret_access_key=settings.s3_secret_access_key.get_secret_value(),
            config=Config(
                signature_version="s3v4",
                s3={"addressing_style": "path" if settings.s3_force_path_style else "virtual"},
                connect_timeout=10,
                retries={"max_attempts": 3, "mode": "standard"},
                # Not every S3-compatible service implements the newer checksum headers.
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )

    def download(self, key: str, target: Path) -> None:
        try:
            self._client.download_file(self._bucket, key, str(target))
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") in ("404", "NoSuchKey"):
                raise PermanentMediaError("The stored video is missing") from error
            raise

    def upload(self, source: Path, key: str, content_type: str) -> None:
        self._client.upload_file(
            str(source), self._bucket, key, ExtraArgs={"ContentType": content_type}
        )

    def read(self, key: str) -> bytes | None:
        """The object's bytes, or None if there is no such object."""
        try:
            response = self._client.get_object(Bucket=self._bucket, Key=key)
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") in ("404", "NoSuchKey"):
                return None
            raise
        return bytes(response["Body"].read())

    def write(self, key: str, data: bytes, content_type: str) -> None:
        self._client.put_object(Bucket=self._bucket, Key=key, Body=data, ContentType=content_type)

    def size(self, key: str) -> int | None:
        """The stored object's size in bytes, or None if there is no such object."""
        try:
            head = self._client.head_object(Bucket=self._bucket, Key=key)
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") in ("404", "NoSuchKey", "NotFound"):
                return None
            raise
        return int(head["ContentLength"])

    def delete(self, key: str) -> None:
        self._client.delete_object(Bucket=self._bucket, Key=key)

    def check(self) -> None:
        self._client.head_bucket(Bucket=self._bucket)
