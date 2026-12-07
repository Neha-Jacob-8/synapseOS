"""Request-body building blocks shared by every module's interface layer.

Bodies reject unknown fields, as Nest's `forbidNonWhitelisted` did. Pydantic's
lax mode never turns a number into a string; booleans use `StrictBool` where
"yes" or 1 must not count as true.
"""

from __future__ import annotations

import re
from datetime import UTC, datetime
from typing import Annotated

from pydantic import AfterValidator, BaseModel, ConfigDict, StringConstraints

# class-validator's `IsEmail` in spirit: permissive on the local part, needs a
# dotted domain. `pydantic.EmailStr` is unusable here — it refuses reserved
# TLDs such as `.test`, which the whole test-suite and many intranets use.
_EMAIL = re.compile(r"^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$")


def _email(value: str) -> str:
    if not _EMAIL.fullmatch(value.strip()):
        raise ValueError("must be an email")
    return value


EmailField = Annotated[str, StringConstraints(max_length=320), AfterValidator(_email)]


class RequestBody(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ResponseBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True)


def parse_timestamp(value: str) -> datetime:
    """An ISO 8601 timestamp; a bare date or local time is read as UTC, as
    JavaScript's `new Date()` did."""
    parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00").replace("z", "+00:00"))
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)


def _iso8601(value: str) -> str:
    try:
        parse_timestamp(value)
    except ValueError:
        raise ValueError("must be a valid ISO 8601 date string") from None
    return value


IsoTimestamp = Annotated[str, AfterValidator(_iso8601)]
