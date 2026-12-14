import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr, ValidationError

from processor.app import create_app
from processor.config import REPO_ROOT, Settings


def test_liveness_without_redis_or_storage_but_not_ready(settings: Settings) -> None:
    # Port 1 is never a Redis server.
    unreachable = settings.model_copy(
        update={"redis_url": type(settings.redis_url)("redis://127.0.0.1:1")}
    )
    with TestClient(create_app(unreachable)) as client:
        assert client.get("/health").json() == {
            "service": "processor",
            "status": "ok",
            "checks": {},
        }
        response = client.get("/health/ready")

    assert response.status_code == 503
    checks = response.json()["checks"]
    assert checks["redis"] == "down"
    assert checks["worker"] == "down"
    assert checks["ffmpeg"] == checks["ffprobe"] == "up"
    assert checks["storage"] == "down"


BASE: dict[str, object] = {
    "redis_url": "redis://localhost",
    "s3_endpoint": "http://localhost:3900",
    "s3_bucket": "clipping",
    "s3_access_key_id": "key",
    "s3_secret_access_key": "secret",
}


def make(**values: object) -> Settings:
    return Settings(_env_file=None, **(BASE | values))  # type: ignore[arg-type]


def test_relative_scratch_dir_and_empty_optionals() -> None:
    settings = make(scratch_dir=".data/scratch", google_drive_api_key="")
    assert settings.scratch_dir == REPO_ROOT / ".data/scratch"
    assert settings.google_drive_api_key is None


@pytest.mark.parametrize(
    "overrides",
    [
        {"redis_url": "http://x"},
        {"s3_endpoint": "localhost:3900"},
        {"s3_access_key_id": ""},
        {"worker_concurrency": 0},
    ],
)
def test_invalid_configuration_is_rejected(overrides: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        make(**overrides)


def test_validation_errors_do_not_echo_secrets() -> None:
    with pytest.raises(ValidationError) as caught:
        make(redis_url="http://:hunter2@x")
    assert "hunter2" not in str(caught.value)


def test_capabilities_names_models_and_nothing_secret(settings: Settings) -> None:
    def ask(**update: object) -> tuple[dict[str, object], str]:
        configured = settings.model_copy(
            update={"redis_url": type(settings.redis_url)("redis://127.0.0.1:1"), **update}
        )
        with TestClient(create_app(configured)) as client:
            response = client.get("/capabilities")
        return response.json(), response.text

    assert ask()[0] == {"transcription": None, "llm": None, "vision": None}
    body, text = ask(
        llm_model="m",
        llm_api_key=SecretStr("sk-very-secret"),
        transcription_model="w",
        transcription_base_url="http://private-host/v1",
    )
    assert body == {"transcription": "w", "llm": "m", "vision": "m"}
    assert "secret" not in text and "private-host" not in text
