"""Text embeddings port. In the kernel because search's application layer
depends on it and the assistant will too; the Jina adapter is infrastructure.

Passages and queries are embedded with different task hints: asymmetric
retrieval models place a short question and the long passage that answers it
closer together when each is encoded for its role.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Sequence


class EmbeddingProvider(ABC):
    @property
    @abstractmethod
    def is_available(self) -> bool:
        """False when no provider is configured — search degrades to keyword-only."""

    @property
    @abstractmethod
    def dimensions(self) -> int: ...

    @abstractmethod
    async def embed_passages(self, texts: Sequence[str]) -> list[list[float]]: ...

    @abstractmethod
    async def embed_query(self, text: str) -> list[float]: ...
