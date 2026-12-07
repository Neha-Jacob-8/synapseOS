"""Password strength, length-first and composition-light (NIST SP 800-63B)."""

from __future__ import annotations

from typing import ClassVar

from synapseos.kernel import ValidationError


class PasswordPolicy:
    MIN_LENGTH: ClassVar[int] = 12
    MAX_LENGTH: ClassVar[int] = 128

    # Not a breached-password corpus — just the obvious choices people make
    # when annoyed by the length requirement.
    _OBVIOUS: ClassVar[tuple[str, ...]] = (
        "password",
        "passphrase",
        "qwerty",
        "letmein",
        "welcome",
        "changeme",
        "synapseos",
        "123456",
    )

    @classmethod
    def validate(cls, plaintext: str) -> None:
        if len(plaintext) < cls.MIN_LENGTH:
            raise ValidationError(
                f"Password must be at least {cls.MIN_LENGTH} characters", "identity.password_too_short"
            )
        if len(plaintext) > cls.MAX_LENGTH:
            raise ValidationError(
                f"Password must be at most {cls.MAX_LENGTH} characters", "identity.password_too_long"
            )
        folded = plaintext.lower()
        if any(entry in folded for entry in cls._OBVIOUS):
            raise ValidationError("Password contains a commonly guessed word", "identity.password_too_common")
        # One repeated character passes the length check with almost no entropy.
        if len(set(plaintext)) < 5:
            raise ValidationError(
                "Password does not contain enough distinct characters", "identity.password_too_uniform"
            )
