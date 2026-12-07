"""Object storage port.

In the kernel because application layers of several modules (documents,
meetings) depend on it and may not import infrastructure. The S3 adapter lives
in `synapseos.infra.storage`.

The API never proxies file bytes: uploads go browser → storage on a presigned
URL, and downloads come back the same way.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True, slots=True)
class PresignedUrl:
    url: str
    expires_at: datetime


@dataclass(frozen=True, slots=True)
class StoredObject:
    exists: bool
    size_bytes: int
    content_type: str | None = None


class FileStorage(ABC):
    @abstractmethod
    async def presign_upload(
        self, *, key: str, content_type: str, content_length: int, expires_in_seconds: int | None = None
    ) -> PresignedUrl:
        """Content type and length are signed in, so a client cannot upload
        something other than what it declared."""

    @abstractmethod
    async def presign_download(
        self, *, key: str, filename: str, expires_in_seconds: int | None = None
    ) -> PresignedUrl: ...

    @abstractmethod
    async def download(self, key: str) -> bytes:
        """The whole object in memory — only within the configured size cap."""

    @abstractmethod
    async def download_to_file(self, key: str, destination_path: str) -> None:
        """Streamed to disk, for objects too large to hold in memory."""

    @abstractmethod
    async def head(self, key: str) -> StoredObject: ...

    @abstractmethod
    async def delete(self, key: str) -> None: ...


class AudioStorage(FileStorage, ABC):
    """The same port, bound to the meeting-audio bucket. A separate type rather
    than a bucket argument: a use case that can name a bucket can name the
    wrong one."""
