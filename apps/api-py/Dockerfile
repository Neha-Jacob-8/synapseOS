# syntax=docker/dockerfile:1
#
# SynapseOS API — production image.
#
#   docker build -t synapseos-api apps/api-py
#
# Release order, enforced by the pipeline rather than by the container:
#   1. docker run --rm <env> synapseos-api alembic upgrade head
#   2. (first deployment only) docker run --rm <env> synapseos-api python -m synapseos.seed
#   3. start / roll the API containers
# Migrations never run on container start: with several replicas, every one
# would race to migrate, and a failed migration would crash-loop the fleet
# instead of stopping one release job.

FROM python:3.12.12-slim-bookworm AS build
COPY --from=ghcr.io/astral-sh/uv:0.9.5 /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never
WORKDIR /app

# Dependencies first, so this layer is cached until the lockfile changes.
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
# Then the project itself, installed (not editable) into the same venv.
COPY src/ src/
RUN uv sync --frozen --no-dev --no-editable

FROM python:3.12.12-slim-bookworm AS runtime
# ffmpeg normalises and chunks meeting audio; tini forwards SIGTERM so
# in-flight jobs drain on shutdown.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg tini ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --home-dir /app --shell /usr/sbin/nologin synapseos

ENV PATH=/app/.venv/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    NODE_ENV=production \
    PORT=3000 \
    FFMPEG_PATH=/usr/bin/ffmpeg
WORKDIR /app
COPY --from=build --chown=synapseos:synapseos /app/.venv /app/.venv
COPY --chown=synapseos:synapseos alembic.ini ./
COPY --chown=synapseos:synapseos migrations/ migrations/
USER synapseos

EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD ["python", "-c", "import os, urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ[\"PORT\"]}/health', timeout=2)"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["python", "-m", "synapseos.main"]
