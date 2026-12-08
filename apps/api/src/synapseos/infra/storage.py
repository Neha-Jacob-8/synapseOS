"""S3-compatible object storage (RustFS locally, S3 in production).

boto3 is synchronous; network calls run on a worker thread so they never block
the event loop. Presigning is local computation and is called directly.
"""

from __future__ import annotations

import asyncio
from datetime import timedelta
from typing import TYPE_CHECKING, Final

import boto3
from botocore.client import Config
from botocore.exceptions import ClientError

from synapseos.infra.config import Settings
from synapseos.kernel import AudioStorage, FileStorage, PresignedUrl, StoredObject, utc_now

if TYPE_CHECKING:
    from mypy_boto3_s3 import S3Client

# Fifteen minutes: long enough for a slow upload, short enough that a URL
# leaked into a log is useless by the time anyone finds it.
DEFAULT_EXPIRY_SECONDS: Final = 15 * 60


def create_s3_client(settings: Settings) -> S3Client:
    return boto3.client(
        "s3",
        endpoint_url=settings.STORAGE_ENDPOINT,
        region_name=settings.STORAGE_REGION,
        aws_access_key_id=settings.STORAGE_ACCESS_KEY_ID,
        aws_secret_access_key=settings.STORAGE_SECRET_ACCESS_KEY,
        config=Config(
            signature_version="s3v4",
            # Local servers serve buckets as a path, real S3 as a subdomain.
            s3={"addressing_style": "path" if settings.STORAGE_FORCE_PATH_STYLE else "virtual"},
        ),
    )


class S3BucketStorage(FileStorage):
    """Bound to one bucket at construction, so no caller ever chooses one."""

    def __init__(self, client: S3Client, bucket: str) -> None:
        self._client = client
        self._bucket = bucket

    async def presign_upload(
        self, *, key: str, content_type: str, content_length: int, expires_in_seconds: int | None = None
    ) -> PresignedUrl:
        expires_in = expires_in_seconds or DEFAULT_EXPIRY_SECONDS
        url = self._client.generate_presigned_url(
            "put_object",
            Params={
                "Bucket": self._bucket,
                "Key": key,
                "ContentType": content_type,
                # Signed in, so the size cap is enforced by storage rather than advisory.
                "ContentLength": content_length,
            },
            ExpiresIn=expires_in,
        )
        return PresignedUrl(url, utc_now() + timedelta(seconds=expires_in))

    async def presign_download(
        self, *, key: str, filename: str, expires_in_seconds: int | None = None
    ) -> PresignedUrl:
        expires_in = expires_in_seconds or DEFAULT_EXPIRY_SECONDS
        url = self._client.generate_presigned_url(
            "get_object",
            Params={
                "Bucket": self._bucket,
                "Key": key,
                # `attachment`, never inline: stored HTML or SVG rendered on the
                # storage origin would be a stored XSS.
                "ResponseContentDisposition": f'attachment; filename="{filename.replace(chr(34), "")}"',
            },
            ExpiresIn=expires_in,
        )
        return PresignedUrl(url, utc_now() + timedelta(seconds=expires_in))

    async def download(self, key: str) -> bytes:
        def fetch() -> bytes:
            return self._client.get_object(Bucket=self._bucket, Key=key)["Body"].read()

        return await asyncio.to_thread(fetch)

    async def download_to_file(self, key: str, destination_path: str) -> None:
        # Streamed in chunks, never buffered whole.
        await asyncio.to_thread(self._client.download_file, self._bucket, key, destination_path)

    async def head(self, key: str) -> StoredObject:
        try:
            response = await asyncio.to_thread(self._client.head_object, Bucket=self._bucket, Key=key)
        except ClientError as error:
            # Missing is the normal answer while an upload is outstanding.
            status = error.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
            if status == 404:
                return StoredObject(exists=False, size_bytes=0)
            raise
        return StoredObject(
            exists=True, size_bytes=response.get("ContentLength", 0), content_type=response.get("ContentType")
        )

    async def delete(self, key: str) -> None:
        await asyncio.to_thread(self._client.delete_object, Bucket=self._bucket, Key=key)


class S3AudioStorage(S3BucketStorage, AudioStorage):
    pass
