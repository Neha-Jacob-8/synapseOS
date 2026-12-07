"""Jina embeddings over HTTP."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any, Final, Literal

import httpx
import structlog

from synapseos.kernel import EmbeddingProvider

ENDPOINT: Final = "https://api.jina.ai/v1/embeddings"
BATCH_SIZE: Final = 64
# Roughly the model's 8k-token window; longer input is truncated by the caller
# rather than rejected by the provider.
MAX_CHARACTERS: Final = 32_000

logger = structlog.get_logger("embedding")


class JinaEmbeddingProvider(EmbeddingProvider):
    def __init__(
        self, api_key: str | None, model: str, dimensions: int, *, client: httpx.AsyncClient | None = None
    ) -> None:
        self._api_key = api_key
        self._model = model
        self._dimensions = dimensions
        self._client = client or httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=10.0))
        if api_key is None:
            logger.warning(
                "embeddings_disabled",
                reason="JINA_API_KEY is not set; search will return keyword results only",
            )

    @property
    def is_available(self) -> bool:
        return self._api_key is not None

    @property
    def dimensions(self) -> int:
        return self._dimensions

    async def embed_passages(self, texts: Sequence[str]) -> list[list[float]]:
        results: list[list[float]] = []
        for start in range(0, len(texts), BATCH_SIZE):
            results.extend(await self._request(texts[start : start + BATCH_SIZE], "retrieval.passage"))
        return results

    async def embed_query(self, text: str) -> list[float]:
        vectors = await self._request([text], "retrieval.query")
        if not vectors:
            raise RuntimeError("Embedding provider returned no vector for the query")
        return vectors[0]

    async def _request(
        self, texts: Sequence[str], task: Literal["retrieval.passage", "retrieval.query"]
    ) -> list[list[float]]:
        if self._api_key is None:
            raise RuntimeError("Embeddings are not configured")
        response = await self._client.post(
            ENDPOINT,
            headers={"Authorization": f"Bearer {self._api_key}"},
            json={
                "model": self._model,
                "task": task,
                # Matryoshka truncation, requested explicitly so vectors always
                # match the pgvector column.
                "dimensions": self._dimensions,
                "input": [text[:MAX_CHARACTERS] for text in texts],
            },
        )
        if response.status_code >= 400:
            # The key never reaches a log line; the status and message do.
            raise RuntimeError(f"Embedding request failed ({response.status_code}): {response.text[:300]}")
        payload: Any = response.json()
        data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(data, list):
            detail = payload.get("detail", "unknown error") if isinstance(payload, dict) else "unknown error"
            raise RuntimeError(f"Embedding response had no data: {detail}")
        ordered = sorted(data, key=lambda item: item["index"])
        if len(ordered) != len(texts):
            raise RuntimeError(f"Expected {len(texts)} embeddings, received {len(ordered)}")
        vectors = [[float(value) for value in item["embedding"]] for item in ordered]
        for vector in vectors:
            if len(vector) != self._dimensions:
                raise RuntimeError(
                    f"Provider returned {len(vector)}-dimension vectors, expected {self._dimensions}"
                )
        return vectors

    async def aclose(self) -> None:
        await self._client.aclose()
