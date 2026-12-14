import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Response
from redis.asyncio import Redis

from .config import Settings
from .error_reporting import install_error_reporting
from .health import CHECK_TIMEOUT_SECONDS, HealthReport, readiness
from .heartbeat import Heartbeat
from .logging_setup import configure_logging
from .media.scratch import remove_abandoned
from .storage import S3Storage
from .worker import WorkerSupervisor


def create_app(settings: Settings | None = None) -> FastAPI:
    config = settings or Settings()  # values come from the environment
    configure_logging(config.log_level, config.log_format)
    reporter = install_error_reporting(
        config.error_reporting_dsn.get_secret_value() if config.error_reporting_dsn else None,
        environment=config.error_reporting_environment,
        release=config.app_release,
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        removed = remove_abandoned(
            config.scratch_dir, older_than_seconds=2 * config.import_timeout_seconds
        )
        if removed:
            logging.getLogger(__name__).info("Removed %s abandoned job folder(s)", removed)
        storage = S3Storage(config)
        redis = Redis.from_url(
            config.redis_url.get_secret_value(),
            socket_connect_timeout=CHECK_TIMEOUT_SECONDS,
            socket_timeout=CHECK_TIMEOUT_SECONDS,
        )
        supervisor = WorkerSupervisor(config)
        supervisor.start()
        heartbeat = Heartbeat(redis, supervisor, config)
        heartbeat.start()
        app.state.redis = redis
        app.state.storage = storage
        app.state.supervisor = supervisor
        try:
            yield
        finally:
            await heartbeat.stop()
            await supervisor.stop()
            await redis.aclose()
            if reporter:
                await asyncio.to_thread(reporter.flush)

    # Health endpoints only: work arrives through the queue, so there are no docs to expose.
    app = FastAPI(
        title="Clipping processor",
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )

    @app.get("/health")
    async def live() -> HealthReport:
        return HealthReport(status="ok", checks={})

    @app.get("/capabilities")
    async def capabilities() -> dict[str, str | None]:
        return config.capabilities

    @app.get("/health/ready")
    async def ready(response: Response) -> HealthReport:
        report = await readiness(
            app.state.storage, app.state.redis, worker_running=app.state.supervisor.running
        )
        if report.status != "ok":
            response.status_code = 503
        return report

    return app
