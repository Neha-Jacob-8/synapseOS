from __future__ import annotations

import pytest

from synapseos.infra.config import ConfigurationError
from tests.conftest import make_settings


def test_defaults_match_the_typescript_schema() -> None:
    settings = make_settings()
    assert settings.PORT == 3000
    assert settings.ACCESS_TOKEN_TTL_SECONDS == 600
    assert settings.SEARCH_MIN_SIMILARITY == 0.2
    assert settings.GROQ_MODEL == "openai/gpt-oss-120b"
    assert settings.ASSISTANT_HARNESS_ENABLED is False
    assert settings.RATE_LIMIT_ENABLED is True


def test_a_blank_optional_key_is_unset_not_empty() -> None:
    assert make_settings(GROQ_API_KEY="   ").GROQ_API_KEY is None


def test_comma_separated_origins_and_strict_booleans() -> None:
    settings = make_settings(
        CORS_ALLOWED_ORIGINS=" https://a.example , https://b.example ,", RATE_LIMIT_ENABLED="0"
    )
    assert settings.CORS_ALLOWED_ORIGINS == ["https://a.example", "https://b.example"]
    assert settings.RATE_LIMIT_ENABLED is False
    with pytest.raises(ConfigurationError, match="RATE_LIMIT_ENABLED"):
        make_settings(RATE_LIMIT_ENABLED="yes")


def test_prisma_style_database_url_becomes_an_asyncpg_url() -> None:
    settings = make_settings(DATABASE_URL="postgresql://u:p@db:5432/app?schema=public&sslmode=require")
    assert settings.sqlalchemy_url == "postgresql+asyncpg://u:p@db:5432/app?sslmode=require"


def test_production_rules_report_every_problem_at_once() -> None:
    with pytest.raises(ConfigurationError) as raised:
        make_settings(
            NODE_ENV="production",
            ASSISTANT_HARNESS_ENABLED="true",
            JWT_SECRET="changeme-but-long-enough-to-pass-length-0123",
        )
    report = str(raised.value)
    assert report.startswith("Invalid environment configuration:")
    for variable in (
        "ASSISTANT_HARNESS_ENABLED",
        "CORS_ALLOWED_ORIGINS",
        "GROQ_API_KEY",
        "AUTH_COOKIE_SAMESITE",
        "JWT_SECRET",
    ):
        assert f"• {variable}:" in report


def test_a_short_jwt_secret_and_a_half_set_bootstrap_admin_are_refused() -> None:
    with pytest.raises(ConfigurationError, match="JWT_SECRET"):
        make_settings(JWT_SECRET="too-short")
    with pytest.raises(ConfigurationError, match="must be set together"):
        make_settings(BOOTSTRAP_ADMIN_EMAIL="admin@example.com")


def test_the_malware_scanner_is_optional_and_named_as_a_clamd_address() -> None:
    assert make_settings().MALWARE_SCAN_URL is None
    assert make_settings(MALWARE_SCAN_URL="").MALWARE_SCAN_URL is None
    assert make_settings(MALWARE_SCAN_URL="tcp://clamav:3310").MALWARE_SCAN_URL == "tcp://clamav:3310"
    with pytest.raises(ConfigurationError, match="MALWARE_SCAN_URL"):
        make_settings(MALWARE_SCAN_URL="http://clamav:3310")


def test_the_bootstrap_admin_email_is_checked_for_format_only() -> None:
    """`.env.example` ships `admin@synapseos.local`. A reserved domain must not
    stop the API from starting — the TypeScript schema accepted it."""
    for email in ("admin@synapseos.local", "admin@example.com", "founder@synapseos.test"):
        settings = make_settings(BOOTSTRAP_ADMIN_EMAIL=email, BOOTSTRAP_ADMIN_PASSWORD="x" * 12)
        assert email == settings.BOOTSTRAP_ADMIN_EMAIL
    with pytest.raises(ConfigurationError, match="BOOTSTRAP_ADMIN_EMAIL"):
        make_settings(BOOTSTRAP_ADMIN_EMAIL="not-an-email", BOOTSTRAP_ADMIN_PASSWORD="x" * 12)


def test_tracing_is_off_unless_an_otlp_endpoint_is_named() -> None:
    assert make_settings().OTEL_EXPORTER_OTLP_ENDPOINT is None
    assert make_settings(OTEL_EXPORTER_OTLP_ENDPOINT="").OTEL_EXPORTER_OTLP_ENDPOINT is None
    on = make_settings(OTEL_EXPORTER_OTLP_ENDPOINT="http://collector:4318")
    assert (on.OTEL_EXPORTER_OTLP_ENDPOINT, on.OTEL_SERVICE_NAME) == (
        "http://collector:4318",
        "synapseos-api",
    )
    with pytest.raises(ConfigurationError, match="OTEL_EXPORTER_OTLP_ENDPOINT"):
        make_settings(OTEL_EXPORTER_OTLP_ENDPOINT="collector:4318")
