"""A dependency the API cannot serve without."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True)
class ProbeResult:
    healthy: bool
    details: dict[str, Any] = field(default_factory=dict)


class HealthProbe(ABC):
    name: str

    @abstractmethod
    async def probe(self) -> ProbeResult: ...
