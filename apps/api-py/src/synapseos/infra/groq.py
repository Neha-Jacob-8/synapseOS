"""A thin client for Groq's OpenAI-compatible API.

Like the official SDK the TypeScript implementation used, it retries 429s and
5xx responses twice with a short backoff before giving up; callers map what
still fails (`GroqApiError.status`) onto retryable or permanent failures.
The key never appears in an error message.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any, Final

import httpx

BASE_URL: Final = "https://api.groq.com/openai/v1"
MAX_RETRIES: Final = 2
_RETRY_STATUSES: Final = frozenset({408, 409, 429, 500, 502, 503, 504})


class GroqApiError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(f"Groq returned {status}: {message}")
        self.status = status


class GroqClient:
    def __init__(
        self, api_key: str, *, http: httpx.AsyncClient | None = None, base_url: str = BASE_URL
    ) -> None:
        self._key = api_key
        self._base = base_url
        self._http = http or httpx.AsyncClient(timeout=httpx.Timeout(300.0, connect=10.0))

    async def _post(self, path: str, **kwargs: Any) -> dict[str, Any]:
        for attempt in range(MAX_RETRIES + 1):
            try:
                response = await self._http.post(
                    f"{self._base}{path}", headers={"Authorization": f"Bearer {self._key}"}, **kwargs
                )
            except httpx.TransportError:
                if attempt == MAX_RETRIES:
                    raise
            else:
                if response.status_code < 400:
                    body: Any = response.json()
                    return body if isinstance(body, dict) else {}
                if response.status_code not in _RETRY_STATUSES or attempt == MAX_RETRIES:
                    raise GroqApiError(response.status_code, response.text[:300])
            await asyncio.sleep(0.5 * 2**attempt)
        raise AssertionError("unreachable")

    async def chat(self, body: dict[str, Any]) -> dict[str, Any]:
        return await self._post("/chat/completions", json=body)

    async def transcribe(self, file: Path, *, model: str, language: str | None) -> dict[str, Any]:
        data: dict[str, Any] = {
            "model": model,
            # verbose_json carries segment timestamps.
            "response_format": "verbose_json",
            "timestamp_granularities[]": "segment",
            "temperature": "0",
        }
        if language is not None:
            data["language"] = language
        content = await asyncio.to_thread(file.read_bytes)
        return await self._post(
            "/audio/transcriptions", data=data, files={"file": (file.name, content, "audio/flac")}
        )

    async def aclose(self) -> None:
        await self._http.aclose()


def message_content(response: dict[str, Any]) -> str | None:
    choices = response.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        return None
    message = choices[0].get("message")
    content = message.get("content") if isinstance(message, dict) else None
    return content if isinstance(content, str) else None
