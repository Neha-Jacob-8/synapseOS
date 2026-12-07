"""Request-body building blocks shared by every module's interface layer.

Bodies reject unknown fields, as Nest's `forbidNonWhitelisted` did. Pydantic's
lax mode never turns a number into a string; booleans use `StrictBool` where
"yes" or 1 must not count as true.
"""

from __future__ import annotations

import re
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
