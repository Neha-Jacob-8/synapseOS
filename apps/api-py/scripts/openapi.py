"""Write `openapi.json` at the repository root from the application itself.

    uv run python scripts/openapi.py           # regenerate
    uv run python scripts/openapi.py --check   # exit 1 if the committed file is stale (CI)

The web client is built against that file, so a stale copy describes an API
that no longer exists. Generation needs no database or Redis: nothing
connects until the first request.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

from synapseos.app import create_app
from synapseos.infra.config import load_settings

CONTRACT = Path(__file__).resolve().parents[3] / "openapi.json"


def generate() -> dict[str, Any]:
    settings = load_settings(
        env_file=None,
        DATABASE_URL="postgresql://openapi@localhost/openapi",
        REDIS_URL="redis://localhost:6379",
        STORAGE_ENDPOINT="http://localhost:9000",
        STORAGE_ACCESS_KEY_ID="x",
        STORAGE_SECRET_ACCESS_KEY="x",
        JWT_SECRET="openapi-only-0123456789abcdefghijklmnopqrstuvwxyz",
        LOG_LEVEL="error",
    )
    return create_app(settings).openapi()


def render(spec: dict[str, Any]) -> str:
    return json.dumps(spec, indent=2, ensure_ascii=False) + "\n"


def main() -> int:
    rendered = render(generate())
    if "--check" in sys.argv[1:]:
        if not CONTRACT.exists() or CONTRACT.read_text() != rendered:
            print(
                "openapi.json is stale. Regenerate it with `uv run python scripts/openapi.py` and commit it.",
                file=sys.stderr,
            )
            return 1
        print("openapi.json is current.")
        return 0
    CONTRACT.write_text(rendered)
    print(f"Wrote {CONTRACT}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
