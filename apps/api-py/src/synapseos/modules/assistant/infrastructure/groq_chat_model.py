"""The assistant's model, on Groq.

`gpt-oss-120b` by default: dependable tool calling, and a per-request
`reasoning_effort`, which is what the per-agent effort tiers in §3.4 map onto.
The model id is configuration (ASSISTANT_MODEL): Groq retires models, and that
must not need a deploy.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

import structlog

from synapseos.infra.groq import GroqApiError, GroqClient
from synapseos.modules.assistant.application.ports import (
    ChatCompletion,
    ChatMessage,
    ChatModel,
    ChatModelError,
    Effort,
    FinishReason,
    TokenUsage,
    ToolCall,
    ToolSpec,
)

logger = structlog.get_logger("assistant")

_FINISH: dict[str, FinishReason] = {
    "stop": "stop",
    "tool_calls": "tool_calls",
    "length": "length",
    "content_filter": "refused",
}


def to_groq_message(message: ChatMessage) -> dict[str, Any]:
    if message.role == "tool":
        return {"role": "tool", "tool_call_id": message.tool_call_id, "content": message.content}
    if message.role == "assistant" and message.tool_calls:
        return {
            "role": "assistant",
            "content": message.content,
            "tool_calls": [
                {
                    "id": call.id,
                    "type": "function",
                    "function": {"name": call.name, "arguments": call.arguments},
                }
                for call in message.tool_calls
            ],
        }
    return {"role": message.role, "content": message.content}


def to_chat_model_error(error: GroqApiError) -> ChatModelError:
    if error.status == 429:
        return ChatModelError("rate limited, try again shortly", "rate_limited")
    if error.status in (401, 403, 404):
        return ChatModelError("the model rejected the request configuration", "rejected")
    return ChatModelError("the model service is unavailable", "unavailable")


def _int(value: object) -> int:
    return value if isinstance(value, int) else 0


def parse_completion(response: dict[str, Any]) -> ChatCompletion:
    choices = response.get("choices")
    choice = choices[0] if isinstance(choices, list) and choices and isinstance(choices[0], dict) else {}
    message = choice.get("message") if isinstance(choice.get("message"), dict) else {}
    assert isinstance(message, dict)
    content = message.get("content")
    calls = message.get("tool_calls") if isinstance(message.get("tool_calls"), list) else []
    assert isinstance(calls, list)
    tool_calls = tuple(
        ToolCall(
            str(call.get("id", "")),
            str(call["function"].get("name", "")),
            str(call["function"].get("arguments", "")),
        )
        for call in calls
        if isinstance(call, dict) and isinstance(call.get("function"), dict)
    )
    usage = response.get("usage") if isinstance(response.get("usage"), dict) else {}
    assert isinstance(usage, dict)
    details = usage.get("prompt_tokens_details")
    cached = details.get("cached_tokens") if isinstance(details, dict) else 0
    return ChatCompletion(
        content=content if isinstance(content, str) else None,
        tool_calls=tool_calls,
        finish_reason=_FINISH.get(str(choice.get("finish_reason")), "other"),
        usage=TokenUsage(
            _int(usage.get("prompt_tokens")), _int(usage.get("completion_tokens")), _int(cached)
        ),
    )


class GroqChatModel(ChatModel):
    def __init__(self, client: GroqClient | None, model: str) -> None:
        self._client = client
        self._model = model
        if client is None:
            logger.warning("assistant_disabled", reason="GROQ_API_KEY is not set")

    @property
    def is_available(self) -> bool:
        return self._client is not None

    async def complete(
        self,
        *,
        messages: Sequence[ChatMessage],
        tools: Sequence[ToolSpec],
        effort: Effort,
        max_tokens: int | None = None,
    ) -> ChatCompletion:
        client = self._client
        if client is None:
            raise ChatModelError("The assistant is not configured", "unavailable")

        request: dict[str, Any] = {
            "model": self._model,
            "messages": [to_groq_message(message) for message in messages],
            "reasoning_effort": effort,
            # Reasoning tokens count against this, so it is generous (§3.1).
            "max_completion_tokens": max_tokens or 8_000,
            "temperature": 0.2,
        }
        if tools:
            request["tools"] = [
                {
                    "type": "function",
                    "function": {
                        "name": tool.name,
                        "description": tool.description,
                        "parameters": tool.parameters,
                    },
                }
                for tool in tools
            ]
            request["tool_choice"] = "auto"
            request["parallel_tool_calls"] = True

        try:
            response = await client.chat(request)
        except GroqApiError as error:
            # A malformed tool call is rejected with 400 `tool_use_failed`. It
            # is the model's mistake rather than the request's, and usually not
            # repeated — one retry, then it is a failure like any other.
            if error.status != 400 or "tool_use_failed" not in str(error):
                raise to_chat_model_error(error) from error
            try:
                response = await client.chat(request)
            except GroqApiError as retry_error:
                raise to_chat_model_error(retry_error) from retry_error
        return parse_completion(response)
