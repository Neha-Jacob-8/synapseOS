"""Document summarisation on Groq's OpenAI-compatible chat API."""

from __future__ import annotations

import json
from typing import Any, Final

import httpx
import structlog

from synapseos.modules.documents.application.ports import DocumentSummariser, DocumentSummary

GROQ_CHAT_URL: Final = "https://api.groq.com/openai/v1/chat/completions"

# ~4 characters per token: ~30k tokens of input. Truncation is declared in the
# prompt so the model does not confidently summarise what it only partly saw.
MAX_INPUT_CHARACTERS: Final = 120_000

_SYSTEM: Final = (
    "You summarise internal workplace documents. Be factual and concise. "
    "Never invent details that are not in the text. If the document is unclear "
    "or fragmentary, say so rather than guessing. Reply with JSON only."
)

logger = structlog.get_logger("documents")


class GroqDocumentSummariser(DocumentSummariser):
    def __init__(self, api_key: str | None, model: str, *, client: httpx.AsyncClient | None = None) -> None:
        # No key is a supported state: everything else works without it.
        self._api_key = api_key
        self._model = model
        self._client = client or httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=10.0))
        if api_key is None:
            logger.warning("summariser_disabled", reason="GROQ_API_KEY is not set")

    @property
    def is_available(self) -> bool:
        return self._api_key is not None

    async def summarise(self, *, filename: str, text: str) -> DocumentSummary:
        if self._api_key is None:
            raise RuntimeError("Summarisation is not configured")
        truncated = len(text) > MAX_INPUT_CHARACTERS
        prompt = (
            f'Summarise this document titled "{filename}".'
            + ("\n\nNOTE: only the first part of the document is included below." if truncated else "")
            + "\n\nReturn JSON exactly matching:\n"
            + '{"summary": "2-4 sentence overview", "keyPoints": ["point", "..."]}\n'
            + "Between 3 and 7 key points.\n\n"
            + f"---\n{text[:MAX_INPUT_CHARACTERS]}"
        )
        response = await self._client.post(
            GROQ_CHAT_URL,
            headers={"Authorization": f"Bearer {self._api_key}"},
            json={
                "model": self._model,
                "temperature": 0.2,
                "max_tokens": 2_000,
                # Guarantees valid JSON, not the shape — `parse_summary` checks that.
                "response_format": {"type": "json_object"},
                "messages": [{"role": "system", "content": _SYSTEM}, {"role": "user", "content": prompt}],
            },
        )
        if response.status_code >= 400:
            raise RuntimeError(f"Groq returned {response.status_code}: {response.text[:300]}")
        choices = response.json().get("choices") or []
        content = choices[0].get("message", {}).get("content") if choices else None
        if not isinstance(content, str) or not content.strip():
            raise RuntimeError("Summariser returned no content")
        return parse_summary(content)

    async def aclose(self) -> None:
        await self._client.aclose()


def parse_summary(raw: str) -> DocumentSummary:
    """Validated, not trusted. A malformed response raises — the stage retries
    and eventually shows FAILED_SUMMARY — rather than storing a blank summary."""
    start, end = raw.find("{"), raw.rfind("}")
    if start == -1 or end <= start:
        raise ValueError("Summariser did not return JSON")
    parsed: Any = json.loads(raw[start : end + 1])
    summary = parsed.get("summary") if isinstance(parsed, dict) else None
    if not isinstance(summary, str) or not summary.strip():
        raise ValueError("Summariser returned no summary")
    points = parsed.get("keyPoints")
    key_points = [point for point in points if isinstance(point, str)] if isinstance(points, list) else []
    return DocumentSummary(summary=summary.strip(), key_points=key_points)
