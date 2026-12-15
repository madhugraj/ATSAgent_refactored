# ATSAgent matching-ml service (Phase 9b shadow of the TS deterministic scoring).
# The build context is this directory, so the lockfile and app travel together:
#   docker build -f services/matching-ml/Dockerfile services/matching-ml
# Production builds it in-cluster with Kaniko from the deployed commit
# (scripts/deploy-helm.sh) and the chart runs it pinned by digest.
# Base images are pinned by digest (tag kept for readability).
FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim@sha256:e5b65587bce7de595f299855d7385fe7fca39b8a74baa261ba1b7147afa78e58 AS build

ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy

WORKDIR /srv/app
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-install-project --no-dev
COPY app ./app
RUN uv sync --locked --no-dev
# The pod's root filesystem is read-only, so nothing can be compiled at run
# time: compile the app's own modules here (the venv is compiled by uv above).
RUN python -m compileall -q --invalidation-mode checked-hash app

FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS run

# Non-root (uid 10001, the chart's runAsUser); nothing in the image needs root.
RUN useradd --system --create-home --uid 10001 service
WORKDIR /srv/app
COPY --from=build /srv/app/.venv /srv/app/.venv
COPY --from=build /srv/app/app ./app

USER service
ENV PATH="/srv/app/.venv/bin:$PATH"
ENV PORT=8080
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD python -c "import os,urllib.request; urllib.request.urlopen(f'http://127.0.0.1:{os.environ.get(\"PORT\", 8080)}/healthz', timeout=2)"

# exec: uvicorn runs as PID 1 and gets SIGTERM itself, so a pod stops cleanly.
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8080}"]
