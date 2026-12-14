"""Python mirror of packages/shared/src. tests/test_contracts.py keeps them in step."""

from typing import Annotated, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)
from pydantic.alias_generators import to_camel

QUEUE_NAME = "media-processing"
HEARTBEAT_KEY_PREFIX = "clipping:processor:heartbeat:"
HEARTBEAT_TTL_SECONDS = 30
IMPORT_JOB = "video.import"
PROCESS_JOB = "video.process"
ANALYZE_JOB = "video.analyze"
RENDER_JOB = "video.render"
EXPORT_JOB = "video.export"

Category = Literal[
    "Hook",
    "Surprising",
    "Opinion",
    "Story",
    "Educational",
    "Revelation",
    "Funny",
    "Conclusion",
    "Question",
    "Memorable",
]
AnalysisNotice = Literal["no_audio", "no_speech", "no_clips"]

ImportProvider = Literal["direct", "dropbox", "google-drive"]


class Contract(BaseModel):
    model_config = ConfigDict(
        alias_generator=to_camel,
        validate_by_name=True,
        validate_by_alias=True,
        serialize_by_alias=True,
        extra="forbid",
        allow_inf_nan=False,
    )


def _storage_key(value: str) -> str:
    if value.startswith("/") or "\\" in value or "\0" in value:
        raise ValueError("must be a relative POSIX path")
    if ".." in value.split("/"):
        raise ValueError("must not contain '..'")
    return value


class ImportJobPayload(Contract):
    provider: ImportProvider
    url: str = Field(min_length=9, max_length=2048, pattern=r"^https://")
    key_prefix: str = Field(min_length=1, max_length=1024)
    max_bytes: int = Field(gt=0, strict=True)

    _check_prefix = field_validator("key_prefix")(_storage_key)


class ImportResult(Contract):
    key: str
    file_name: str = Field(min_length=1, max_length=255)
    size_bytes: int = Field(gt=0)
    content_type: str


class ProcessJobPayload(Contract):
    source_key: str = Field(min_length=1, max_length=1024)
    derived_prefix: str = Field(min_length=1, max_length=1024)

    _check_keys = field_validator("source_key", "derived_prefix")(_storage_key)


class VideoStream(Contract):
    codec: str
    width: int = Field(gt=0)
    height: int = Field(gt=0)
    frame_rate: float | None
    rotation: int


class AudioStream(Contract):
    codec: str
    sample_rate: int | None
    channels: int | None
    bit_rate: int | None


class VideoMetadata(Contract):
    container: str
    duration_seconds: float = Field(ge=0)
    size_bytes: int = Field(ge=0)
    bit_rate: int | None
    aspect_ratio: str
    video: VideoStream
    audio: AudioStream | None
    audio_stream_count: int = Field(ge=0)


class ProcessResult(Contract):
    metadata: VideoMetadata
    thumbnail_key: str
    preview_keys: list[str] = Field(max_length=12)


class AnalysisOptions(Contract):
    min_clip_seconds: float = Field(ge=5, le=600)
    max_clip_seconds: float = Field(ge=10, le=900)
    max_clips: int = Field(ge=1, le=30)


class AnalyzeJobPayload(Contract):
    source_key: str = Field(min_length=1, max_length=1024)
    analysis_prefix: str = Field(min_length=1, max_length=1024)
    options: AnalysisOptions
    # Set to ignore cached model answers (transcripts are still reused).
    fresh_id: str | None = Field(default=None, pattern=r"^[A-Za-z0-9-]{1,64}$")

    _check_keys = field_validator("source_key", "analysis_prefix")(_storage_key)


class Word(Contract):
    start: float = Field(ge=0)
    end: float = Field(ge=0)
    text: str
    confidence: float | None = None


class Sentence(Contract):
    start: float = Field(ge=0)
    end: float = Field(ge=0)
    text: str
    speaker: str | None = None
    confidence: float | None = None
    words: list[Word] = []


class Transcript(Contract):
    language: str | None
    duration: float = Field(ge=0)
    sentences: list[Sentence]


class Scores(Contract):
    """Each rated 0 to 10 by the model. `visual` is None when frames were not analyzed."""

    hook: int = Field(ge=0, le=10)
    emotion: int = Field(ge=0, le=10)
    information: int = Field(ge=0, le=10)
    story: int = Field(ge=0, le=10)
    standalone: int = Field(ge=0, le=10)
    retention: int = Field(ge=0, le=10)
    visual: int | None = Field(ge=0, le=10)


class ClipSuggestion(Contract):
    rank: int = Field(ge=1)
    title: str
    hook: str
    start_time: float = Field(ge=0)
    end_time: float = Field(gt=0)
    duration: float = Field(gt=0)
    transcript: str
    category: Category
    engagement_score: int = Field(ge=0, le=100)
    reason: str
    opening_text: str
    scores: Scores
    context_note: str | None
    overlaps_rank: int | None


class VisualObservation(Contract):
    time: float = Field(ge=0)
    description: str
    on_screen_text: str
    interest: int = Field(ge=0, le=10)
    scene_change: bool
    speaker_change: bool


class UsageEntry(Contract):
    id: str
    operation: Literal["transcription", "vision", "moments"]
    provider: str
    model: str
    audio_seconds: float | None
    input_tokens: int | None
    output_tokens: int | None
    cost_usd: float | None


class Rejected(Contract):
    too_short: int = 0
    too_long: int = 0
    duplicate: int = 0
    invalid: int = 0


class AnalysisModels(Contract):
    transcription: str | None
    llm: str | None
    vision: str | None


class AnalysisResult(Contract):
    notice: AnalysisNotice | None
    transcript_key: str | None
    language: str | None
    clips: list[ClipSuggestion]
    rejected: Rejected
    visual: list[VisualObservation]
    vision_failed: bool
    models: AnalysisModels
    prompt_versions: dict[str, str]
    scoring_version: str
    usage: list[UsageEntry]


RenderResolution = Literal["source", "2160p", "1080p", "720p", "480p"]
ExportResolution = Literal["720p", "1080p", "2160p"]
FormatAspect = Literal["original", "9:16", "16:9", "1:1", "4:5"]
ReframeMode = Literal["smart", "center", "manual", "blur"]
CaptionMode = Literal["words", "sentence", "highlight", "karaoke"]
CaptionPresetId = Literal[
    "minimal", "modern", "bold-creator", "podcast", "highlighted-words", "karaoke", "professional"
]
CaptionFont = Literal["Inter", "Anton", "Archivo Black", "DejaVu Sans", "DejaVu Serif"]
CaptionPosition = Literal["top", "middle", "bottom"]
RenderFraming = Literal["original", "center", "manual", "tracked", "blur"]
HexColor = Annotated[str, StringConstraints(pattern=r"^#[0-9a-fA-F]{6}$")]
Keyword = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=40)]
RenderStage = Literal["preparing", "trimming", "checking", "storing"]
ExportStage = Literal["preparing", "rendering", "joining", "checking", "storing"]
LogLevel = Literal["info", "warning", "error"]
# Mirrors MIN_RENDER_MS and MAX_RENDER_MS in packages/shared/src/render.ts.
MIN_RENDER_MS = 500
MAX_RENDER_MS = 15 * 60 * 1000


class CaptionSettings(Contract):
    """Mirrors captionSettingsSchema in packages/shared/src/format.ts. All sizes are relative."""

    preset: CaptionPresetId
    mode: CaptionMode
    font: CaptionFont
    bold: bool
    uppercase: bool
    size_pct: float = Field(ge=2, le=10)
    color: HexColor
    highlight_color: HexColor
    background_color: HexColor
    background_opacity: float = Field(ge=0, le=1)
    outline_color: HexColor
    outline_width: float = Field(ge=0, le=20)
    shadow_depth: float = Field(ge=0, le=20)
    position: CaptionPosition
    offset_pct: float = Field(ge=-30, le=30)
    words_per_caption: int = Field(ge=1, le=8, strict=True)
    max_chars_per_line: int = Field(ge=10, le=48, strict=True)
    timing_offset_ms: int = Field(ge=-2000, le=2000, strict=True)
    keywords: list[Keyword] = Field(max_length=30)
    auto_keywords: bool
    punctuation: bool


class RenderFormat(Contract):
    aspect: FormatAspect
    reframe: ReframeMode
    focus_x: float = Field(ge=0, le=1)
    focus_y: float = Field(ge=0, le=1)
    captions: CaptionSettings | None


class TranscriptWord(Contract):
    start_ms: int = Field(ge=0, strict=True)
    end_ms: int = Field(ge=0, strict=True)
    text: str = Field(min_length=1, max_length=80)


class TranscriptSentence(Contract):
    start_ms: int = Field(ge=0, strict=True)
    end_ms: int = Field(ge=0, strict=True)
    text: str = Field(max_length=4000)
    words: list[TranscriptWord] = Field(max_length=1000)


class RenderJobPayload(Contract):
    source_key: str = Field(min_length=1, max_length=1024)
    output_prefix: str = Field(min_length=1, max_length=1024)
    start_ms: int = Field(ge=0, strict=True)
    end_ms: int = Field(ge=1, strict=True)
    resolution: RenderResolution
    normalize_audio: bool
    format: RenderFormat
    transcript: list[TranscriptSentence] = Field(max_length=3000)

    _check_keys = field_validator("source_key", "output_prefix")(_storage_key)


class RenderLogEntry(Contract):
    at: str = Field(max_length=40)
    level: LogLevel
    message: str = Field(max_length=500)


class RenderProgress(Contract):
    stage: RenderStage
    percent: int = Field(ge=0, le=100)
    log: list[RenderLogEntry] = Field(max_length=200)


class RenderResult(Contract):
    video_key: str = Field(min_length=1, max_length=1024)
    thumbnail_key: str = Field(min_length=1, max_length=1024)
    size_bytes: int = Field(gt=0)
    thumbnail_bytes: int = Field(gt=0)
    duration_ms: int = Field(gt=0)
    width: int = Field(gt=0)
    height: int = Field(gt=0)
    video_codec: str = Field(min_length=1)
    audio_codec: str | None
    start_ms: int = Field(ge=0)
    end_ms: int = Field(ge=1)
    audio_normalized: bool
    caption_cues: int = Field(ge=0, strict=True)
    framing: RenderFraming
    log: list[RenderLogEntry] = Field(max_length=200)

    @model_validator(mode="after")
    def _ordered(self) -> "RenderResult":
        if self.end_ms <= self.start_ms:
            raise ValueError("end must be after start")
        return self


# Mirrors MAX_EXPORT_CLIPS in packages/shared/src/export.ts.
MAX_EXPORT_CLIPS = 100


class ExportSegment(Contract):
    title: str = Field(min_length=1, max_length=200)
    start_ms: int = Field(ge=0, strict=True)
    end_ms: int = Field(ge=1, strict=True)
    format: RenderFormat
    transcript: list[TranscriptSentence] = Field(max_length=3000)


class ExportJobPayload(Contract):
    source_key: str = Field(min_length=1, max_length=1024)
    output_prefix: str = Field(min_length=1, max_length=1024)
    resolution: ExportResolution
    normalize_audio: bool
    segments: list[ExportSegment] = Field(min_length=1, max_length=MAX_EXPORT_CLIPS)

    _check_keys = field_validator("source_key", "output_prefix")(_storage_key)


class ExportProgress(Contract):
    stage: ExportStage
    percent: int = Field(ge=0, le=100)
    segment: int = Field(ge=0)
    segments: int = Field(ge=1)
    log: list[RenderLogEntry] = Field(max_length=200)


class ExportSegmentResult(Contract):
    start_ms: int = Field(ge=0)
    end_ms: int = Field(ge=1)
    duration_ms: int = Field(gt=0)
    caption_cues: int = Field(ge=0, strict=True)
    framing: RenderFraming


class ExportResult(Contract):
    video_key: str = Field(min_length=1, max_length=1024)
    thumbnail_key: str = Field(min_length=1, max_length=1024)
    size_bytes: int = Field(gt=0)
    thumbnail_bytes: int = Field(gt=0)
    duration_ms: int = Field(gt=0)
    width: int = Field(gt=0)
    height: int = Field(gt=0)
    video_codec: str = Field(min_length=1)
    audio_codec: str | None
    audio_normalized: bool
    segments: list[ExportSegmentResult] = Field(min_length=1)
    log: list[RenderLogEntry] = Field(max_length=200)

    @model_validator(mode="after")
    def _ordered(self) -> "ExportResult":
        if any(s.end_ms <= s.start_ms for s in self.segments):
            raise ValueError("end must be after start")
        return self
