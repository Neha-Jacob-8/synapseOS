"""Email address, normalised.

Normalised here rather than at the database so "Priya@Example.com" and
"priya@example.com" are the same value everywhere. Only case is folded:
stripping dots or `+tags` is a Gmail convention and would merge genuinely
different addresses elsewhere.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from synapseos.kernel import ValidationError

# Deliberately permissive — full RFC 5322 rejects addresses that work.
_SHAPE = re.compile(r"^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$")


@dataclass(frozen=True, slots=True)
class Email:
    value: str

    @classmethod
    def create(cls, raw: str) -> Email:
        normalised = raw.strip().lower()
        if not normalised:
            raise ValidationError("Email is required", "identity.email_required")
        # 64-octet local part + '@' + 255-octet domain.
        if len(normalised) > 320:
            raise ValidationError("Email is too long", "identity.email_invalid")
        if not _SHAPE.fullmatch(normalised):
            raise ValidationError("Email is not a valid address", "identity.email_invalid")
        return cls(normalised)

    def __str__(self) -> str:
        return self.value
