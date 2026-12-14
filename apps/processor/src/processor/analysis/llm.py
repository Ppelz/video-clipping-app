"""Language and vision models behind one interface that returns validated JSON."""

import base64
import json
import logging
from dataclasses import dataclass
from typing import Any, Protocol

import httpx2
from pydantic import BaseModel, ValidationError

from ..config import Settings
from .errors import AiError
from .http import post

logger = logging.getLogger(__name__)

ANTHROPIC_URL = "https://api.anthropic.com/v1"
ANTHROPIC_VERSION = "2026-10-21"
OPENAI_URL = "https://api.openai.com/v1"
MAX_OUTPUT_TOKENS = 16_000


@dataclass(frozen=True)
class Image:
    jpeg: bytes


Part = str | Image


@dataclass(frozen=True)
class Tokens:
    input: int = 0
    output: int = 0

    def __add__(self, other: "Tokens") -> "Tokens":
        return Tokens(self.input + other.input, self.output + other.output)


@dataclass(frozen=True)
class Reply:
    text: str
    tokens: Tokens


class LanguageModel(Protocol):
    provider: str
    model: str

    async def generate(self, system: str, parts: list[Part], schema: dict[str, Any]) -> Reply: ...


def _data(image: Image) -> str:
    return base64.b64encode(image.jpeg).decode("ascii")


class AnthropicModel:
    provider = "anthropic"

    def __init__(self, client: httpx2.AsyncClient, base_url: str, key: str, model: str) -> None:
        self._client, self._url, self._key, self.model = client, base_url.rstrip("/"), key, model

    async def generate(self, system: str, parts: list[Part], schema: dict[str, Any]) -> Reply:
        content = [
            {"type": "text", "text": part}
            if isinstance(part, str)
            else {
                "type": "image",
                "source": {"type": "base64", "media_type": "image/jpeg", "data": _data(part)},
            }
            for part in parts
        ]
        body = await post(
            self._client,
            f"{self._url}/messages",
            service="language model",
            headers={"x-api-key": self._key, "anthropic-version": ANTHROPIC_VERSION},
            json={
                "model": self.model,
                "max_tokens": MAX_OUTPUT_TOKENS,
                "system": system,
                "messages": [{"role": "user", "content": content}],
                "output_config": {"format": {"type": "json_schema", "schema": schema}},
            },
        )
        usage = body.get("usage") or {}
        tokens = Tokens(int(usage.get("input_tokens", 0)), int(usage.get("output_tokens", 0)))
        if body.get("stop_reason") == "refusal":
            raise AiError("ai_request_rejected", "The model declined to analyze this video.")
        text = "".join(
            block.get("text", "")
            for block in body.get("content", [])
            if block.get("type") == "text"
        )
        return Reply(text, tokens)


class OpenAIModel:
    """OpenAI's chat completions format, which many other services and local servers speak."""

    provider = "openai-compatible"

    def __init__(
        self, client: httpx2.AsyncClient, base_url: str, key: str | None, model: str
    ) -> None:
        self._client, self._url, self._key, self.model = client, base_url.rstrip("/"), key, model

    async def generate(self, system: str, parts: list[Part], schema: dict[str, Any]) -> Reply:
        content = [
            {"type": "text", "text": part}
            if isinstance(part, str)
            else {
                "type": "image_url",
                "image_url": {"url": f"data:image/jpeg;base64,{_data(part)}"},
            }
            for part in parts
        ]
        body = await post(
            self._client,
            f"{self._url}/chat/completions",
            service="language model",
            headers={"Authorization": f"Bearer {self._key}"} if self._key else {},
            json={
                "model": self.model,
                "messages": [
                    {"role": "system", "content": system},
                    {"role": "user", "content": content},
                ],
                "response_format": {
                    "type": "json_schema",
                    "json_schema": {"name": "answer", "strict": True, "schema": schema},
                },
            },
        )
        usage = body.get("usage") or {}
        tokens = Tokens(int(usage.get("prompt_tokens", 0)), int(usage.get("completion_tokens", 0)))
        choices = body.get("choices") or [{}]
        message = choices[0].get("message") or {}
        if message.get("refusal"):
            raise AiError("ai_request_rejected", "The model declined to analyze this video.")
        return Reply(message.get("content") or "", tokens)


async def generate_valid[T: BaseModel](
    model: LanguageModel, system: str, parts: list[Part], answer: type[T]
) -> tuple[T, Tokens]:
    """Ask, validate the reply against `answer`, and ask once more if it does not fit."""
    schema = strict_schema(answer)
    spent = Tokens()
    for attempt in (1, 2):
        reply = await model.generate(system, parts, schema)
        spent = spent + reply.tokens
        try:
            return answer.model_validate(json.loads(_strip_fence(reply.text))), spent
        except (ValueError, ValidationError) as error:
            logger.warning("Model reply %s did not match the schema: %s", attempt, str(error)[:500])
    raise AiError("ai_invalid_response", "The model's answer was not in the expected form.")


def _strip_fence(text: str) -> str:
    text = text.strip()
    if text.startswith("```"):
        text = text.split("\n", 1)[-1].rsplit("```", 1)[0]
    return text


# Keywords providers' strict modes reject. Pydantic still enforces them on the reply.
_UNSUPPORTED = {
    "title",
    "default",
    "minimum",
    "maximum",
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
}


def strict_schema(model: type[BaseModel]) -> dict[str, Any]:
    def clean(node: Any, *, names: bool = False) -> Any:
        if isinstance(node, list):
            return [clean(item) for item in node]
        if not isinstance(node, dict):
            return node
        if names:  # keys here are field names, not schema keywords
            return {key: clean(value) for key, value in node.items()}
        out = {
            key: clean(value, names=key in ("properties", "$defs"))
            for key, value in node.items()
            if key not in _UNSUPPORTED
        }
        if out.get("type") == "object":
            out["additionalProperties"] = False
            out["required"] = list(out.get("properties", {}))
        return out

    result: dict[str, Any] = clean(model.model_json_schema())
    return result


def language_model(
    settings: Settings, client: httpx2.AsyncClient, model: str | None = None
) -> LanguageModel:
    name = model or settings.llm_model
    if not settings.llm_configured or not name:
        raise AiError("ai_not_configured", "No language model is configured.")
    key = settings.llm_api_key.get_secret_value() if settings.llm_api_key else None
    if settings.llm_provider == "anthropic":
        assert key is not None  # noqa: S101  # guaranteed by llm_configured
        return AnthropicModel(client, settings.llm_base_url or ANTHROPIC_URL, key, name)
    return OpenAIModel(client, settings.llm_base_url or OPENAI_URL, key, name)
