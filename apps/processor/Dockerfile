# Build context: apps/processor (docker build apps/processor). Everything this image needs lives
# in that folder, so Vercel (a daemon with root apps/processor) and Docker build it the same way.
# The video processor: a BullMQ worker plus a small health server, with FFmpeg installed.
FROM python:3.13-slim AS builder
RUN pip install --no-cache-dir uv==0.11.32
WORKDIR /app
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev --no-install-project
COPY src ./src
RUN uv sync --locked --no-dev --no-editable

FROM python:3.13-slim AS runtime
# tini forwards SIGTERM to the processor and cleans up FFmpeg child processes.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg tini \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --uid 1000 --create-home --shell /usr/sbin/nologin app \
  && mkdir -p /scratch && chown app:app /scratch
WORKDIR /app
COPY --from=builder --chown=app:app /app/.venv /app/.venv
# Caption fonts ship with the service so output never depends on what the image has installed.
COPY --chown=app:app fonts ./fonts
ARG APP_RELEASE=""
ENV PYTHONUNBUFFERED=1 PATH="/app/.venv/bin:$PATH" \
    CAPTION_FONT_DIRECTORY=/app/fonts SCRATCH_DIR=/scratch \
    PROCESSOR_HOST=0.0.0.0 PROCESSOR_PORT=8000 LOG_FORMAT=json APP_RELEASE=${APP_RELEASE}
USER app
# Videos are downloaded and rendered here: give it real disk (see docs/worker-setup.md).
VOLUME ["/scratch"]
EXPOSE 8000
# Liveness only. /health/ready also checks Redis and storage; use it for deployment gates, not
# for restarts, because restarting does not repair a Redis or storage outage.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=4 \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=4)"]
# SIGTERM makes the worker stop taking jobs and finish or hand back the running ones, for up to
# SHUTDOWN_GRACE_SECONDS. Give the container a longer stop timeout than that.
STOPSIGNAL SIGTERM
ENTRYPOINT ["tini", "--"]
CMD ["python", "-m", "processor"]
