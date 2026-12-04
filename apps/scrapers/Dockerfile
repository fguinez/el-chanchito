# syntax=docker/dockerfile:1
# The uv cache mounts below need BuildKit (the default since Docker 23).
FROM python:3.12-slim

# uv installs the locked dependencies; pinned so image builds match uv.lock.
COPY --from=ghcr.io/astral-sh/uv:0.13.13 /uv /uvx /bin/

# Compile bytecode at install (faster cold start), copy out of the cache mount
# instead of hardlinking, and use the base image's Python rather than download one.
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never \
    PATH="/repo/.venv/bin:$PATH"

# The build context is the repo root; the workspace lives at /repo so the lockfile,
# the member manifests and /repo/.venv keep the repo's relative layout.
WORKDIR /repo

# `--with-deps` (below) pulls the apt libraries Chromium needs on the slim base;
# without it the BanChile scraper (one Playwright session for movements and
# balances) can't launch a browser and both legs no-op.
# Playwright's bundled node links libatomic on arm64 (since 1.65), and the
# slim base lacks it, so `playwright install` itself dies before `--with-deps`.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libatomic1 \
 && rm -rf /var/lib/apt/lists/*

# Third-party runtime deps first, from the manifests and lockfile only, so this
# layer and the Chromium download stay cached until uv.lock changes.
COPY pyproject.toml uv.lock .python-version ./
COPY apps/scrapers/pyproject.toml apps/scrapers/
COPY packages/product-model/pyproject.toml packages/product-model/
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --package chanchito-scrapers --no-install-workspace \
 && python -m playwright install --with-deps chromium

# Then the shared product-model package (installed editable from its source).
COPY packages/product-model/ packages/product-model/
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --package chanchito-scrapers

COPY apps/scrapers/ apps/scrapers/
WORKDIR /repo/apps/scrapers

CMD ["python", "main.py"]
