"""Environment configuration, validated at startup."""

from pathlib import Path
from typing import Literal

from pydantic import Field, RedisDsn, SecretStr, TypeAdapter, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from .captions.fonts import DEFAULT_FONT_DIRECTORY


def find_repo_root() -> Path:
    """The monorepo root in development; the working directory in a container."""
    for parent in Path(__file__).resolve().parents:
        if (parent / "pnpm-workspace.yaml").is_file():
            return parent
    return Path.cwd()


REPO_ROOT = find_repo_root()


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=REPO_ROOT / ".env",
        env_file_encoding="utf-8",
        extra="ignore",
        hide_input_in_errors=True,
    )

    redis_url: SecretStr
    s3_endpoint: str = Field(pattern=r"^https?://")
    s3_region: str = "auto"
    s3_bucket: str = Field(min_length=3)
    s3_access_key_id: SecretStr = Field(min_length=1)
    s3_secret_access_key: SecretStr = Field(min_length=1)
    s3_force_path_style: bool = True
    # Where videos are held while being worked on. Defaults to the system temp directory.
    scratch_dir: Path | None = None
    # Enables imports from publicly shared Google Drive files.
    google_drive_api_key: SecretStr | None = None
    import_timeout_seconds: float = Field(default=3600, gt=0)
    preview_frames: int = Field(default=6, ge=0, le=12)
    # Speech to text: any server with an OpenAI-compatible /audio/transcriptions endpoint
    # that returns timestamps.
    transcription_base_url: str | None = Field(default=None, pattern=r"^https?://")
    transcription_api_key: SecretStr | None = None
    transcription_model: str | None = None
    transcription_chunk_seconds: float = Field(default=600, ge=30, le=1200)
    transcription_cost_per_hour: float | None = Field(default=None, ge=0)
    # Language model: Anthropic's API or an OpenAI-compatible one.
    llm_provider: Literal["anthropic", "openai"] = "anthropic"
    llm_base_url: str | None = Field(default=None, pattern=r"^https?://")
    llm_api_key: SecretStr | None = None
    llm_model: str | None = None
    llm_input_cost_per_mtok: float | None = Field(default=None, ge=0)
    llm_output_cost_per_mtok: float | None = Field(default=None, ge=0)
    # Frame analysis. Uses the language model unless another is named.
    vision_enabled: bool = True
    vision_model: str | None = None
    vision_max_frames: int = Field(default=24, ge=1, le=64)
    ai_timeout_seconds: float = Field(default=600, gt=0)
    processor_host: str = "127.0.0.1"
    processor_port: int = Field(default=8000, ge=1, le=65535)
    worker_concurrency: int = Field(default=2, ge=1, le=32)
    ffprobe_timeout_seconds: float = Field(default=60, gt=0)
    ffmpeg_timeout_seconds: float = Field(default=300, gt=0)
    # Rendering a clip: the time allowed is the base plus this many seconds per second of clip.
    render_base_timeout_seconds: float = Field(default=120, gt=0)
    render_timeout_per_clip_second: float = Field(default=10, gt=0)
    render_x264_preset: Literal[
        "ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow"
    ] = "veryfast"
    render_crf: int = Field(default=20, ge=14, le=30)
    # 4K output needs a lot of CPU, memory and time, so it is off unless the operator allows it.
    export_allow_4k: bool = False
    # Where caption fonts are loaded from. Defaults to the fonts that ship with the processor.
    caption_font_directory: Path = DEFAULT_FONT_DIRECTORY
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"
    # "json" writes one JSON object per line, which log platforms can index.
    log_format: Literal["text", "json"] = "text"
    # How long a stopping worker lets running jobs finish before cancelling them. Cancelled jobs
    # are retried by the queue. Keep it below the host's stop timeout (see docs/worker-setup.md).
    shutdown_grace_seconds: float = Field(default=25, ge=1, le=3600)
    # Caps how many CPU-heavy jobs (clip renders and exports) run at once on this machine.
    # Empty means no cap beyond WORKER_CONCURRENCY.
    heavy_job_concurrency: int | None = Field(default=None, ge=1, le=32)
    # Sentry-compatible DSN (Sentry, GlitchTip, Bugsink). Empty turns error reporting off.
    error_reporting_dsn: SecretStr | None = None
    error_reporting_environment: str = "production"
    # Shown with reported errors, e.g. a git commit.
    app_release: str | None = None

    @field_validator("redis_url")
    @classmethod
    def _valid_redis_url(cls, value: SecretStr) -> SecretStr:
        TypeAdapter(RedisDsn).validate_python(value.get_secret_value())
        return value

    @property
    def capabilities(self) -> dict[str, str | None]:
        """Which AI services are configured, by model name. Never keys or addresses."""
        llm = self.llm_model if self.llm_configured else None
        return {
            "transcription": self.transcription_model if self.transcription_configured else None,
            "llm": llm,
            "vision": (self.vision_model or llm) if llm and self.vision_enabled else None,
        }

    @property
    def transcription_configured(self) -> bool:
        return bool(self.transcription_base_url and self.transcription_model)

    @property
    def llm_configured(self) -> bool:
        # A local OpenAI-compatible server may need no key.
        local = self.llm_provider == "openai" and bool(self.llm_base_url)
        return bool(self.llm_model and (self.llm_api_key or local))

    @field_validator(
        "scratch_dir",
        "google_drive_api_key",
        "transcription_base_url",
        "transcription_api_key",
        "transcription_model",
        "transcription_cost_per_hour",
        "llm_base_url",
        "llm_api_key",
        "llm_model",
        "llm_input_cost_per_mtok",
        "llm_output_cost_per_mtok",
        "vision_model",
        "heavy_job_concurrency",
        "error_reporting_dsn",
        "app_release",
        mode="before",
    )
    @classmethod
    def _empty_means_unset(cls, value: object) -> object:
        return None if isinstance(value, str) and not value.strip() else value

    @field_validator("scratch_dir")
    @classmethod
    def _absolute_scratch_dir(cls, value: Path | None) -> Path | None:
        if value is None or value.is_absolute():
            return value
        return REPO_ROOT / value
