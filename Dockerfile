FROM python:3.13-slim-bookworm

COPY --from=ghcr.io/astral-sh/uv:0.14.0 /uv /uvx /bin/

ENV TZ=Asia/Tokyo \
    DATA_DIR=/data \
    PYTHONUNBUFFERED=1 \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never \
    PATH="/app/.venv/bin:$PATH"

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 appuser \
    && useradd --uid 1000 --gid 1000 --home-dir /app --shell /usr/sbin/nologin appuser

COPY pyproject.toml uv.lock .python-version ./
RUN uv sync --frozen --no-dev --no-install-project

COPY backend ./backend
COPY frontend ./frontend

# Build time shown next to the release version (`v0.2.0 (2026-12-26 10:15)`); the release
# version itself lives in backend/__init__.py.
ARG APP_BUILD_TIME=""
RUN if [ -n "$APP_BUILD_TIME" ]; then printf '%s\n' "$APP_BUILD_TIME" > /app/.build_version; \
    else date '+%Y-%m-%d %H:%M' > /app/.build_version; fi \
    && mkdir -p /data && chown -R appuser:appuser /app /data
VOLUME ["/data"]

USER appuser

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=3)" || exit 1

CMD ["uvicorn", "backend.main:app", "--host", "0.0.0.0", "--port", "8000"]
