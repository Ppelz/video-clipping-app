"""Production operations: logging, error reporting, heartbeat, graceful shutdown, limits."""

import asyncio
import io
import json
import logging
import os
import subprocess
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

import pytest
from bullmq.queue import Queue

from processor import worker as worker_module
from processor.config import Settings
from processor.contracts import EXPORT_JOB, HEARTBEAT_KEY_PREFIX, IMPORT_JOB, RENDER_JOB
from processor.error_reporting import (
    ErrorReporter,
    ReportingHandler,
    install_error_reporting,
    parse_dsn,
    redact,
)
from processor.heartbeat import Heartbeat
from processor.logging_setup import JsonFormatter, configure_logging
from processor.worker import WorkerSupervisor

REDIS_URL = os.environ.get("TEST_REDIS_URL")
needs_redis = pytest.mark.skipif(not REDIS_URL, reason="TEST_REDIS_URL is not set")


def settings_with(**values: object) -> Settings:
    base: dict[str, object] = {
        "redis_url": REDIS_URL or "redis://localhost",
        "s3_endpoint": "http://localhost:3900",
        "s3_bucket": "clipping",
        "s3_access_key_id": "key",
        "s3_secret_access_key": "secret",
    }
    return Settings(_env_file=None, **(base | values))  # type: ignore[arg-type]


# --- logging -----------------------------------------------------------------------------


def test_json_logs_carry_fields_extras_and_exceptions() -> None:
    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    handler.setFormatter(JsonFormatter())
    log = logging.getLogger("test.json")
    log.propagate = False
    log.addHandler(handler)
    try:
        try:
            raise ValueError("boom")
        except ValueError:
            log.error("Job %s failed", "7", extra={"job_id": "7", "attempt": 2}, exc_info=True)
    finally:
        log.removeHandler(handler)

    entry = json.loads(stream.getvalue())
    assert entry["level"] == "ERROR"
    assert entry["message"] == "Job 7 failed"
    assert entry["service"] == "processor"
    assert entry["job_id"] == "7"
    assert entry["attempt"] == 2
    assert "ValueError: boom" in entry["exception"]
    assert entry["time"].endswith("+00:00")


def test_configure_logging_replaces_only_its_own_handler() -> None:
    root = logging.getLogger()
    other = logging.NullHandler()
    root.addHandler(other)
    try:
        configure_logging("INFO", "json")
        configure_logging("WARNING", "text")
        ours = [h for h in root.handlers if getattr(h, "_clipping_handler", False)]
        assert len(ours) == 1
        assert not isinstance(ours[0].formatter, JsonFormatter)
        assert other in root.handlers
        assert root.level == logging.WARNING
    finally:
        root.removeHandler(other)
        for h in [h for h in root.handlers if getattr(h, "_clipping_handler", False)]:
            root.removeHandler(h)
        root.setLevel(logging.WARNING)


# --- error reporting -----------------------------------------------------------------------


class Collector:
    """A local server standing in for Sentry, GlitchTip or Bugsink."""

    def __init__(self, status: int = 200) -> None:
        self.requests: list[dict[str, Any]] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers["Content-Length"])
                outer.requests.append(
                    {
                        "path": self.path,
                        "auth": self.headers.get("X-Sentry-Auth"),
                        "type": self.headers.get("Content-Type"),
                        "body": self.rfile.read(length).decode(),
                    }
                )
                self.send_response(status)
                self.end_headers()

            def log_message(self, *_: object) -> None:
                pass

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def dsn(self) -> str:
        return f"http://publickey@127.0.0.1:{self.server.server_port}/42"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def test_redact_strips_secrets_from_text() -> None:
    text = (
        "GET https://bucket.example/key?X-Amz-Signature=abc&X-Amz-Credential=zzz failed; "
        "redis://user:hunter2@cache:6379 Authorization: Bearer abc.def-ghi"
    )
    cleaned = redact(text)
    assert "abc&" not in cleaned
    assert "hunter2" not in cleaned
    assert "abc.def-ghi" not in cleaned
    assert "X-Amz-Signature" not in cleaned
    assert "bucket.example/key" in cleaned


@pytest.mark.parametrize(
    "dsn", ["", "ftp://k@host/1", "https://host/1", "https://k@host", "not a url"]
)
def test_invalid_dsn_is_rejected(dsn: str) -> None:
    with pytest.raises(ValueError, match="DSN"):
        parse_dsn(dsn)


def test_dsn_with_path_prefix_and_port() -> None:
    parsed = parse_dsn("https://key@errors.example.com:8443/sentry/7")
    assert parsed.endpoint == "https://errors.example.com:8443/sentry/api/7/envelope/"
    assert parsed.public_key == "key"


def test_reporter_sends_an_envelope_with_a_redacted_exception() -> None:
    collector = Collector()
    try:
        reporter = ErrorReporter(collector.dsn, environment="staging", release="abc123")
        try:
            raise RuntimeError("download of https://s3.example/obj?X-Amz-Signature=SECRET failed")
        except RuntimeError as error:
            reporter.capture(
                "Job 9 failed",
                logger_name="processor.worker",
                exc=(type(error), error, error.__traceback__),
            )
        reporter.flush()
    finally:
        collector.close()

    (request,) = collector.requests
    assert request["path"] == "/api/42/envelope/"
    assert "sentry_key=publickey" in request["auth"]
    assert request["type"] == "application/x-sentry-envelope"
    header, item, event = (json.loads(line) for line in request["body"].split("\n"))
    assert item == {"type": "event"}
    assert header["event_id"] == event["event_id"]
    assert event["environment"] == "staging"
    assert event["release"] == "abc123"
    assert event["exception"]["values"][0]["type"] == "RuntimeError"
    assert event["exception"]["values"][0]["stacktrace"]["frames"]
    assert "SECRET" not in request["body"]


def test_reporter_sends_a_repeated_error_once() -> None:
    collector = Collector()
    try:
        reporter = ErrorReporter(collector.dsn, environment="test", release=None)
        for _ in range(5):
            reporter.capture("Same failure", logger_name="x")
        reporter.capture("A different failure", logger_name="x")
        reporter.flush()
    finally:
        collector.close()
    assert len(collector.requests) == 2


def test_unreachable_reporting_service_never_raises() -> None:
    reporter = ErrorReporter("http://k@127.0.0.1:1/1", environment="test", release=None)
    reporter.capture("nobody is listening", logger_name="x")
    reporter.flush()  # returns; the failure is only logged


def test_logged_errors_reach_the_reporter_and_warnings_do_not() -> None:
    collector = Collector()
    root = logging.getLogger()
    try:
        install_error_reporting(collector.dsn, environment="test", release=None)
        log = logging.getLogger("test.reporting")
        log.warning("only a warning")
        try:
            raise KeyError("missing")
        except KeyError:
            log.exception("handler failed")
        reporter = next(h for h in root.handlers if isinstance(h, ReportingHandler)).reporter
        reporter.flush()
    finally:
        install_error_reporting(None, environment="test", release=None)
        collector.close()
    assert len(collector.requests) == 1
    assert "KeyError" in collector.requests[0]["body"]
    assert not any(isinstance(h, ReportingHandler) for h in root.handlers)


# --- heartbeat -----------------------------------------------------------------------------


class FakeRedis:
    def __init__(self) -> None:
        self.values: dict[str, tuple[str, int | None]] = {}

    async def set(self, key: str, value: str, ex: int | None = None) -> None:
        self.values[key] = (value, ex)

    async def delete(self, key: str) -> None:
        self.values.pop(key, None)


class FakeSupervisor:
    running = True
    active = 2


async def test_heartbeat_is_written_with_an_expiry_and_removed_on_stop() -> None:
    redis = FakeRedis()
    settings = settings_with(worker_concurrency=3, app_release="r1")
    heartbeat = Heartbeat(redis, FakeSupervisor(), settings)  # type: ignore[arg-type]
    heartbeat.start()
    await asyncio.sleep(0.05)

    assert heartbeat.key.startswith(HEARTBEAT_KEY_PREFIX)
    value, ttl = redis.values[heartbeat.key]
    assert ttl == 30
    payload = json.loads(value)
    assert payload["workerRunning"] is True
    assert payload["concurrency"] == 3
    assert payload["active"] == 2
    assert payload["release"] == "r1"
    assert payload["capabilities"] == {"transcription": None, "llm": None, "vision": None}

    await heartbeat.stop()
    assert heartbeat.key not in redis.values


# --- graceful shutdown and concurrency limits (need a real Redis) ------------------------------


class Probe:
    def __init__(self) -> None:
        self.running = 0
        self.peak = 0
        self.started = asyncio.Event()
        self.cancelled: list[str] = []
        self.completed: list[str] = []


def install_dispatch(monkeypatch: pytest.MonkeyPatch, probe: Probe, seconds: float) -> None:
    async def fake(name: str, data: Any, context: object, report: object = None) -> dict[str, str]:
        probe.running += 1
        probe.peak = max(probe.peak, probe.running)
        probe.started.set()
        try:
            await asyncio.sleep(seconds)
            probe.completed.append(name)
            return {"ok": name}
        except asyncio.CancelledError:
            probe.cancelled.append(name)
            raise
        finally:
            probe.running -= 1

    monkeypatch.setattr(worker_module, "dispatch", fake)


async def completed(probe: Probe, count: int) -> None:
    deadline = time.monotonic() + 15
    while len(probe.completed) < count and time.monotonic() < deadline:  # noqa: ASYNC110
        await asyncio.sleep(0.1)


@pytest.fixture
async def queue() -> Any:
    name = f"test-{uuid.uuid4().hex[:8]}"
    created: Any = Queue(name, {"connection": REDIS_URL or ""})
    yield created
    await created.obliterate(force=True)
    await created.close()


@needs_redis
async def test_shutdown_waits_for_a_job_that_finishes_within_the_grace_period(
    monkeypatch: pytest.MonkeyPatch, queue: Any
) -> None:
    probe = Probe()
    install_dispatch(monkeypatch, probe, seconds=1)
    supervisor = WorkerSupervisor(settings_with(shutdown_grace_seconds=10), queue_name=queue.name)
    supervisor.start()
    await queue.add(IMPORT_JOB, {})
    await asyncio.wait_for(probe.started.wait(), 10)

    await supervisor.stop()

    assert probe.completed == [IMPORT_JOB]
    assert probe.cancelled == []
    assert (await queue.getJobCounts("completed"))["completed"] == 1


@needs_redis
async def test_shutdown_cancels_a_job_that_outlasts_the_grace_period(
    monkeypatch: pytest.MonkeyPatch, queue: Any, caplog: pytest.LogCaptureFixture
) -> None:
    probe = Probe()
    install_dispatch(monkeypatch, probe, seconds=60)
    supervisor = WorkerSupervisor(settings_with(shutdown_grace_seconds=1), queue_name=queue.name)
    supervisor.start()
    await queue.add(IMPORT_JOB, {})
    await asyncio.wait_for(probe.started.wait(), 10)
    assert supervisor.active == 1

    began = time.monotonic()
    with caplog.at_level(logging.WARNING):
        await supervisor.stop()
    elapsed = time.monotonic() - began

    assert elapsed < 8, f"stop() took {elapsed:.1f}s, so the grace period is not enforced"
    assert probe.cancelled == [IMPORT_JOB]
    assert supervisor.active == 0
    assert "Shutdown grace period" in caplog.text


@needs_redis
async def test_heavy_job_limit_applies_to_renders_and_exports_only(
    monkeypatch: pytest.MonkeyPatch, queue: Any
) -> None:
    probe = Probe()
    install_dispatch(monkeypatch, probe, seconds=0.4)
    heavy = settings_with(worker_concurrency=4, heavy_job_concurrency=1, shutdown_grace_seconds=5)
    supervisor = WorkerSupervisor(heavy, queue_name=queue.name)
    supervisor.start()
    for name in (RENDER_JOB, EXPORT_JOB, RENDER_JOB):
        await queue.add(name, {})
    await completed(probe, 3)
    await supervisor.stop()
    assert len(probe.completed) == 3
    assert probe.peak == 1

    # The same limit does not hold back other jobs.
    probe = Probe()
    install_dispatch(monkeypatch, probe, seconds=0.6)
    supervisor = WorkerSupervisor(heavy, queue_name=queue.name)
    supervisor.start()
    for _ in range(3):
        await queue.add(IMPORT_JOB, {})
    await completed(probe, 3)
    await supervisor.stop()
    assert probe.peak > 1


def test_new_settings_have_safe_defaults_and_validate() -> None:
    settings = settings_with()
    assert settings.log_format == "text"
    assert settings.shutdown_grace_seconds == 25
    assert settings.heavy_job_concurrency is None
    assert settings.error_reporting_dsn is None
    assert settings_with(heavy_job_concurrency="").heavy_job_concurrency is None
    for bad in ({"shutdown_grace_seconds": 0}, {"heavy_job_concurrency": 0}, {"log_format": "xml"}):
        with pytest.raises(ValueError, match="validation error"):
            settings_with(**bad)


# --- startup check -----------------------------------------------------------------------------


def run_check(**env: str) -> subprocess.CompletedProcess[str]:
    full = {
        "PATH": os.environ["PATH"],
        "REDIS_URL": "redis://localhost:6379",
        "S3_ENDPOINT": "https://storage.example.com",
        "S3_BUCKET": "media",
        "S3_ACCESS_KEY_ID": "key",
        "S3_SECRET_ACCESS_KEY": "secret",
    } | env
    return subprocess.run(
        [sys.executable, "-m", "processor", "--check"],
        env=full,
        capture_output=True,
        text=True,
        check=False,
        timeout=60,
    )


def test_check_flag_accepts_a_valid_environment_and_starts_nothing() -> None:
    result = run_check()
    assert result.returncode == 0, result.stderr
    assert "valid" in result.stdout


def test_check_flag_names_the_bad_variable_but_never_its_value() -> None:
    result = run_check(REDIS_URL="http://user:hunter2@bad", SHUTDOWN_GRACE_SECONDS="0")
    assert result.returncode != 0
    assert "REDIS_URL" in result.stderr
    assert "SHUTDOWN_GRACE_SECONDS" in result.stderr
    assert "hunter2" not in result.stderr + result.stdout


@needs_redis
async def test_a_job_cancelled_by_shutdown_is_run_again_by_the_next_worker(
    monkeypatch: pytest.MonkeyPatch, queue: Any
) -> None:
    """Slow (about a minute): BullMQ notices the lost lock only after its stalled-job interval."""
    attempts: list[float] = []

    async def fake(name: str, data: Any, context: object, report: object = None) -> dict[str, str]:
        attempts.append(time.monotonic())
        if len(attempts) == 1:
            await asyncio.sleep(120)  # the first attempt outlasts the grace period
        return {"ok": name}

    monkeypatch.setattr(worker_module, "dispatch", fake)
    settings = settings_with(shutdown_grace_seconds=1)
    job = await queue.add(IMPORT_JOB, {}, {"attempts": 3})
    first = WorkerSupervisor(settings, queue_name=queue.name)
    first.start()
    async with asyncio.timeout(20):
        while not attempts:  # noqa: ASYNC110
            await asyncio.sleep(0.1)
    await first.stop()

    second = WorkerSupervisor(settings, queue_name=queue.name)
    second.start()
    try:
        deadline = time.monotonic() + 150
        while await job.getState() != "completed" and time.monotonic() < deadline:  # noqa: ASYNC110
            await asyncio.sleep(1)
        assert await job.getState() == "completed"
        assert len(attempts) == 2
    finally:
        await second.stop()
