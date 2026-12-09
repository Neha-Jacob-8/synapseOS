"""Validated configuration.

The variables, defaults and production rules are those the TypeScript
implementation defined, so existing deployment configuration carries over
unchanged. A bad value stops the process at start-up with a message naming
the variable — never a crash on first use.
"""

from __future__ import annotations

import os
from functools import cached_property
from typing import Annotated, Any, Literal
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from pydantic import Field, ValidationError, field_validator, model_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

from synapseos.infra.http.validation import EmailField

_BOOLEAN_STRINGS = {"true": True, "1": True, "false": False, "0": False}

_OPTIONAL_STRINGS = (
    "AUTH_COOKIE_DOMAIN",
    "BOOTSTRAP_ADMIN_EMAIL",
    "BOOTSTRAP_ADMIN_PASSWORD",
    "GROQ_API_KEY",
    "JINA_API_KEY",
    "MALWARE_SCAN_URL",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
)
_BOOLEANS = (
    "STORAGE_FORCE_PATH_STYLE",
    "OUTBOX_RELAY_ENABLED",
    "ASSISTANT_ENABLED",
    "ASSISTANT_HARNESS_ENABLED",
    "RATE_LIMIT_ENABLED",
)


class Settings(BaseSettings):
    """Every variable the API reads. Names match the TypeScript implementation exactly."""

    model_config = SettingsConfigDict(extra="ignore", case_sensitive=True, frozen=True)

    NODE_ENV: Literal["development", "test", "production"] = "development"
    PORT: int = Field(default=3000, ge=1, le=65535)
    LOG_LEVEL: Literal["fatal", "error", "warn", "info", "debug", "trace"] = "info"

    DATABASE_URL: str
    REDIS_URL: str

    STORAGE_ENDPOINT: str
    STORAGE_REGION: str = "us-east-1"
    STORAGE_ACCESS_KEY_ID: str = Field(min_length=1)
    STORAGE_SECRET_ACCESS_KEY: str = Field(min_length=1)
    STORAGE_BUCKET_DOCUMENTS: str = Field(default="synapseos-documents", min_length=1)
    STORAGE_BUCKET_AUDIO: str = Field(default="synapseos-audio", min_length=1)
    STORAGE_FORCE_PATH_STYLE: bool = True

    CORS_ALLOWED_ORIGINS: Annotated[list[str], NoDecode] = Field(
        default_factory=lambda: ["http://localhost:5173"]
    )
    OUTBOX_RELAY_ENABLED: bool = True

    JWT_SECRET: str = Field(min_length=32)
    ACCESS_TOKEN_TTL_SECONDS: int = Field(default=600, ge=60, le=3600)
    REFRESH_TOKEN_TTL_DAYS: int = Field(default=14, ge=1, le=90)
    TEMPORARY_PASSWORD_TTL_HOURS: int = Field(default=72, ge=1, le=168)
    AUTH_COOKIE_SAMESITE: Literal["lax", "strict", "none"] = "lax"
    AUTH_COOKIE_DOMAIN: str | None = None

    # Format only, as the TypeScript schema checked it: a reserved domain such
    # as the `.local` in .env.example is a perfectly good intranet address.
    BOOTSTRAP_ADMIN_EMAIL: EmailField | None = None
    BOOTSTRAP_ADMIN_PASSWORD: str | None = Field(default=None, min_length=12)

    GROQ_API_KEY: str | None = None
    JINA_API_KEY: str | None = None
    JINA_EMBEDDING_MODEL: str = Field(default="jina-embeddings-v3", min_length=1)
    JINA_EMBEDDING_DIMENSIONS: int = Field(default=1024, ge=64, le=2000)
    SEARCH_MIN_SIMILARITY: float = Field(default=0.2, ge=-1, le=1)
    GROQ_MODEL: str = Field(default="openai/gpt-oss-120b", min_length=1)
    GROQ_TRANSCRIPTION_MODEL: str = Field(default="whisper-large-v3-turbo", min_length=1)
    FFMPEG_PATH: str = Field(default="ffmpeg", min_length=1)
    # clamd, as tcp://host:3310. Unset: uploaded documents are not scanned.
    MALWARE_SCAN_URL: str | None = Field(default=None, pattern=r"^tcp://[^/:]+(:\d+)?/?$")

    ASSISTANT_MODEL: str = Field(default="openai/gpt-oss-120b", min_length=1)
    ASSISTANT_ENABLED: bool = True
    ASSISTANT_DAILY_TOKEN_LIMIT: int = Field(default=500_000, ge=1_000)
    ASSISTANT_HARNESS_ENABLED: bool = False
    RATE_LIMIT_ENABLED: bool = True

    # Tracing (OTLP over HTTP), e.g. http://otel-collector:4318. Unset: off.
    OTEL_EXPORTER_OTLP_ENDPOINT: str | None = Field(default=None, pattern=r"^https?://")
    OTEL_SERVICE_NAME: str = Field(default="synapseos-api", min_length=1)

    # ── Parsing that matches the TypeScript schema ─────────────────────────
    @field_validator(*_OPTIONAL_STRINGS, mode="before")
    @classmethod
    def _blank_is_unset(cls, value: Any) -> Any:
        """`GROQ_API_KEY=` in a .env file means "not set", not "set to empty"."""
        return None if isinstance(value, str) and value.strip() == "" else value

    @field_validator(*_BOOLEANS, mode="before")
    @classmethod
    def _strict_boolean(cls, value: Any) -> Any:
        if isinstance(value, str):
            if value not in _BOOLEAN_STRINGS:
                raise ValueError("must be one of true, false, 1, 0")
            return _BOOLEAN_STRINGS[value]
        return value

    @field_validator("CORS_ALLOWED_ORIGINS", mode="before")
    @classmethod
    def _csv(cls, value: Any) -> Any:
        if isinstance(value, str):
            return [entry.strip() for entry in value.split(",") if entry.strip()]
        return value

    @field_validator("DATABASE_URL", "REDIS_URL", "STORAGE_ENDPOINT")
    @classmethod
    def _url(cls, value: str) -> str:
        parts = urlsplit(value)
        if not parts.scheme or not parts.netloc:
            raise ValueError("must be a URL")
        return value

    @model_validator(mode="after")
    def _cross_field_rules(self) -> Settings:
        problems: list[str] = []
        if self.NODE_ENV == "production":
            if self.ASSISTANT_HARNESS_ENABLED:
                problems.append(
                    "ASSISTANT_HARNESS_ENABLED: The single-agent harness is a development tool and must be off in production"
                )
            if any(origin.startswith("http://") for origin in self.CORS_ALLOWED_ORIGINS):
                problems.append(
                    "CORS_ALLOWED_ORIGINS: Plaintext http:// origins are not allowed in production. The cross-site "
                    "auth cookie requires SameSite=None; Secure, which browsers only send over HTTPS (§2.5)."
                )
            if not self.GROQ_API_KEY:
                problems.append("GROQ_API_KEY: GROQ_API_KEY is required in production.")
            if self.AUTH_COOKIE_SAMESITE != "none":
                problems.append(
                    'AUTH_COOKIE_SAMESITE: Must be "none" in production. The frontend is a separate origin (§2.5), '
                    "and a lax/strict cookie is simply not sent on cross-site requests."
                )
            if self.JWT_SECRET.lower().startswith(
                ("changeme", "change-me", "change_me", "secret", "dev", "test", "placeholder")
            ):
                problems.append(
                    "JWT_SECRET: JWT_SECRET looks like a placeholder. Generate one: openssl rand -base64 48"
                )
        if (self.BOOTSTRAP_ADMIN_EMAIL is None) != (self.BOOTSTRAP_ADMIN_PASSWORD is None):
            problems.append(
                "BOOTSTRAP_ADMIN_PASSWORD: BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD must be set together."
            )
        if problems:
            raise ValueError("\n".join(problems))
        return self

    # ── Derived values ────────────────────────────────────────────────────
    @property
    def is_production(self) -> bool:
        return self.NODE_ENV == "production"

    @property
    def is_test(self) -> bool:
        return self.NODE_ENV == "test"

    @cached_property
    def sqlalchemy_url(self) -> str:
        """`DATABASE_URL` is in Prisma's form (`postgresql://…?schema=public`). The
        async driver needs `postgresql+asyncpg://` and rejects Prisma's `schema`
        parameter, which is dropped here (the schema is `public`)."""
        parts = urlsplit(self.DATABASE_URL)
        query = [(key, value) for key, value in parse_qsl(parts.query) if key != "schema"]
        return urlunsplit(("postgresql+asyncpg", parts.netloc, parts.path, urlencode(query), parts.fragment))


class ConfigurationError(RuntimeError):
    pass


def env_file_path() -> str | None:
    """The development `.env`: `SYNAPSEOS_ENV_FILE`, else `.env` in the working
    directory. None when there is no such file — in a container, configuration
    comes from the environment alone."""
    path = os.environ.get("SYNAPSEOS_ENV_FILE", ".env")
    return path if os.path.isfile(path) else None


def load_settings(env_file: str | None = None, **overrides: Any) -> Settings:
    """Build settings from the environment (and optionally a .env file), or stop
    with one readable report of everything wrong — the TypeScript format."""
    try:
        return Settings(_env_file=env_file, **overrides)
    except ValidationError as error:
        lines: list[str] = []
        for issue in error.errors():
            location = ".".join(str(part) for part in issue["loc"]) or "(root)"
            message = str(issue["msg"]).removeprefix("Value error, ")
            if location == "(root)" or not issue["loc"]:
                lines.extend(f"  • {line}" for line in message.split("\n"))
            else:
                lines.append(f"  • {location}: {message}")
        raise ConfigurationError("Invalid environment configuration:\n" + "\n".join(lines) + "\n") from None
