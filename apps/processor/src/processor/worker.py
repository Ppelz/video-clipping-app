"""BullMQ consumer, restarted if it ever stops unexpectedly."""

import asyncio
import contextlib
import logging
import time
from typing import Any

from bullmq.custom_errors.unrecoverable_error import UnrecoverableError
from bullmq.worker import Worker

from .config import Settings
from .contracts import EXPORT_JOB, QUEUE_NAME, RENDER_JOB
from .storage import S3Storage
from .tasks.handlers import Context, JobResult, UnprocessableJobError, dispatch

logger = logging.getLogger(__name__)

RESTART_DELAY_SECONDS = 5
HEAVY_JOBS = frozenset({RENDER_JOB, EXPORT_JOB})


class WorkerSupervisor:
    def __init__(self, settings: Settings, queue_name: str = QUEUE_NAME) -> None:
        self._settings = settings
        self._context = Context(settings=settings, storage=S3Storage(settings))
        self._queue_name = queue_name
        self._worker: Any = None
        self._task: asyncio.Task[None] | None = None
        self._stopping = False
        self._active: dict[str, str] = {}
        # Renders and exports are CPU heavy: optionally fewer of them run at once than other jobs.
        self._heavy = (
            asyncio.Semaphore(settings.heavy_job_concurrency)
            if settings.heavy_job_concurrency
            else None
        )

    @property
    def active(self) -> int:
        return len(self._active)

    @property
    def running(self) -> bool:
        return self._worker is not None and bool(self._worker.running)

    def start(self) -> None:
        self._task = asyncio.create_task(self._supervise())

    async def _supervise(self) -> None:
        while not self._stopping:
            try:
                self._worker = Worker(
                    self._queue_name,
                    self._process,  # type: ignore[arg-type]  # bullmq's hint says Future
                    {
                        "connection": self._settings.redis_url.get_secret_value(),
                        "concurrency": self._settings.worker_concurrency,
                        "autorun": False,
                    },
                )
                self._worker.on("error", lambda error, *_: logger.error("Worker error: %s", error))
                await self._worker.run()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Worker stopped with an error")
            if not self._stopping:
                logger.warning("Restarting worker in %ss", RESTART_DELAY_SECONDS)
                await self._close_worker(force=True)
                await asyncio.sleep(RESTART_DELAY_SECONDS)

    async def _process(self, job: Any, _token: str) -> JobResult:
        extra = {"job_id": str(job.id), "job_name": job.name, "attempt": job.attemptsMade + 1}
        limit = self._heavy if self._heavy and job.name in HEAVY_JOBS else None
        started = time.monotonic()
        self._active[str(job.id)] = job.name
        try:
            if limit:
                async with limit:
                    return await self._run_job(job, extra)
            return await self._run_job(job, extra)
        finally:
            self._active.pop(str(job.id), None)
            logger.info("Job %s finished in %.1fs", job.id, time.monotonic() - started, extra=extra)

    async def _run_job(self, job: Any, extra: dict[str, object]) -> JobResult:
        logger.info("Job %s (%s) started", job.id, job.name, extra=extra)
        try:
            return await dispatch(job.name, job.data, self._context, job.updateProgress)
        except UnprocessableJobError as error:
            logger.warning("Job %s failed permanently: %s", job.id, error, extra=extra)
            raise UnrecoverableError(str(error)) from error
        except asyncio.CancelledError:
            logger.warning("Job %s cancelled by shutdown; it will be retried", job.id, extra=extra)
            raise
        except Exception:
            logger.exception("Job %s failed; BullMQ applies its retry policy", job.id, extra=extra)
            raise

    async def _close_worker(self, *, force: bool = False) -> None:
        """Waits for running jobs up to the grace period, then cancels them.

        BullMQ's own close() cannot be bounded with a timeout (it keeps waiting after the
        cancellation), so the graceful close runs as a task that is abandoned and followed by
        a forced close when the grace period ends. Cancelled jobs lose their lock and the
        queue hands them to a worker again.
        """
        worker, self._worker = self._worker, None
        if worker is None:
            return
        try:
            if force:
                await worker.close(force=True)
            else:
                graceful = asyncio.ensure_future(worker.close())
                done, _ = await asyncio.wait(
                    {graceful}, timeout=self._settings.shutdown_grace_seconds
                )
                if not done:
                    logger.warning(
                        "Shutdown grace period of %ss ended with %s job(s) running; cancelling "
                        "them so the queue can retry them",
                        self._settings.shutdown_grace_seconds,
                        len(self._active),
                        extra={"active_jobs": sorted(self._active)},
                    )
                    await worker.close(force=True)
                    await asyncio.gather(graceful, return_exceptions=True)
                else:
                    graceful.result()
        except Exception:
            logger.exception("Worker did not close cleanly; unfinished jobs will be redelivered")

    async def stop(self) -> None:
        self._stopping = True
        await self._close_worker()
        if self._task:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task
