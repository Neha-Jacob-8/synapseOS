"""How much of the API contract the Python implementation serves.

Compares every operation (method + path) in the repository's openapi.json —
the contract the web client is built against, produced by the TypeScript
implementation — with the operations the FastAPI app exposes.

    uv run python scripts/parity.py            # report
    uv run python scripts/parity.py --strict   # exit 1 unless everything is served
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

from synapseos.app import create_app
from synapseos.infra.config import load_settings

CONTRACT = Path(__file__).resolve().parents[3] / "openapi.json"
METHODS = {"get", "post", "put", "patch", "delete"}


def operations(spec: dict[str, object]) -> set[tuple[str, str]]:
    found: set[tuple[str, str]] = set()
    for path, item in spec["paths"].items():  # type: ignore[attr-defined]
        normalised = re.sub(r"\{[^}]+\}", "{}", path)
        found.update((method.upper(), normalised) for method in item if method in METHODS)
    return found


def main() -> int:
    contract = operations(json.loads(CONTRACT.read_text()))
    settings = load_settings(
        env_file=None,
        DATABASE_URL="postgresql://parity@localhost/parity",
        REDIS_URL="redis://localhost:6379",
        STORAGE_ENDPOINT="http://localhost:9000",
        STORAGE_ACCESS_KEY_ID="x",
        STORAGE_SECRET_ACCESS_KEY="x",
        JWT_SECRET="parity-only-0123456789abcdefghijklmnopqrstuvwxyz",
    )
    served = operations(create_app(settings).openapi())

    done = sorted(contract & served)
    missing = sorted(contract - served)
    extra = sorted(served - contract)
    print(
        f"Contract operations served by the Python API: {len(done)}/{len(contract)} "
        f"({100 * len(done) / len(contract):.0f}%)"
    )
    if missing:
        print("\nNot yet served:")
        for method, path in missing:
            print(f"  {method:6} {path}")
    if extra:
        print("\nServed but not in the contract (must be added to openapi.json or removed):")
        for method, path in extra:
            print(f"  {method:6} {path}")
    return 1 if "--strict" in sys.argv and (missing or extra) else 0


if __name__ == "__main__":
    raise SystemExit(main())
