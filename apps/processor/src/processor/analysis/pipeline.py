"""Runs the stages for one video, reporting progress. Safe to run again after a failure."""

import asyncio
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import httpx2
from pydantic import BaseModel

from ..config import Settings
from ..contracts import (
    AnalysisModels,
    AnalysisNotice,
    AnalysisResult,
    AnalyzeJobPayload,
    ClipSuggestion,
    Rejected,
    Sentence,
    Transcript,
    UsageEntry,
    VisualObservation,
)
from ..media.errors import MediaError
from ..media.ffprobe import probe
from ..storage import ObjectStorage
from . import moments, prompts, scoring, transcription, visual
from .audio import prepare_chunks
from .cache import Cache, digest
from .errors import AiError
from .llm import LanguageModel, Tokens, language_model

logger = logging.getLogger(__name__)

Stage = Literal["preparing", "transcribing", "visual", "moments", "saving"]
Report = Callable[[dict[str, object]], Awaitable[None]]


@dataclass(frozen=True)
class Models:
    transcriber: transcription.Transcriber
    llm: LanguageModel
    vision: LanguageModel | None


def models_from(settings: Settings, client: httpx2.AsyncClient) -> Models:
    """Raises AiError before any work if something needed is not configured."""
    return Models(
        transcriber=transcription.transcriber(settings, client),
        llm=language_model(settings, client),
        vision=language_model(settings, client, settings.vision_model)
        if settings.vision_enabled
        else None,
    )


class _Moments(BaseModel):
    clips: list[moments.Candidate]


class _Visual(BaseModel):
    observations: list[VisualObservation]


def _llm_usage(
    settings: Settings,
    operation: Literal["vision", "moments"],
    name: str,
    model: LanguageModel,
    tokens: Tokens,
) -> UsageEntry:
    # Configured prices describe the main model; another model's price is unknown.
    prices = (
        (settings.llm_input_cost_per_mtok, settings.llm_output_cost_per_mtok)
        if model.model == settings.llm_model
        else (None, None)
    )
    cost = (
        None
        if prices[0] is None or prices[1] is None
        else round((tokens.input * prices[0] + tokens.output * prices[1]) / 1_000_000, 6)
    )
    return UsageEntry(
        id=name,
        operation=operation,
        provider=model.provider,
        model=model.model,
        audio_seconds=None,
        input_tokens=tokens.input,
        output_tokens=tokens.output,
        cost_usd=cost,
    )


class Run:
    def __init__(
        self,
        payload: AnalyzeJobPayload,
        settings: Settings,
        storage: ObjectStorage,
        models: Models,
        folder: Path,
        report: Report,
    ) -> None:
        self.payload, self.settings, self.storage = payload, settings, storage
        self.models, self.folder, self.report = models, folder, report
        self.cache = Cache(storage, payload.analysis_prefix)

    async def progress(self, stage: Stage, percent: float) -> None:
        # Usage travels with progress so money already spent is recorded even on failure.
        await self.report(
            {
                "stage": stage,
                "percent": round(percent),
                "usage": [u.model_dump(mode="json") for u in self.cache.usage],
            }
        )

    async def run(self) -> AnalysisResult:
        await self.progress("preparing", 2)
        source = self.folder / f"source{Path(self.payload.source_key).suffix}"
        await asyncio.to_thread(self.storage.download, self.payload.source_key, source)
        metadata = await probe(source, timeout=self.settings.ffprobe_timeout_seconds)
        duration = metadata.duration_seconds
        if metadata.audio is None:
            return self.result("no_audio")

        transcript = await self.transcribe(source, duration)
        if transcript is None or not transcript.sentences:
            return self.result("no_speech")
        key = f"{self.payload.analysis_prefix}/transcript.json"
        await asyncio.to_thread(
            self.storage.write, key, transcript.model_dump_json().encode(), "application/json"
        )

        observations, vision_failed = await self.look(source, duration)
        clips, rejected = await self.choose(transcript, observations)
        await self.progress("saving", 98)
        return self.result(
            None if clips else "no_clips",
            transcript_key=key,
            language=transcript.language,
            clips=clips,
            rejected=rejected,
            observations=observations,
            vision_failed=vision_failed,
        )

    async def transcribe(self, source: Path, duration: float) -> Transcript | None:
        await self.progress("transcribing", 8)
        model = self.models.transcriber
        chunks = await prepare_chunks(
            source,
            self.folder,
            duration=duration,
            chunk_seconds=self.settings.transcription_chunk_seconds,
            timeout=self.settings.ffmpeg_timeout_seconds,
        )
        parts = []
        for index, chunk in enumerate(chunks):
            length = chunk.end - chunk.start
            name = "chunk-" + digest(
                self.settings.transcription_base_url,
                model.model,
                round(chunk.start, 2),
                round(chunk.end, 2),
            )

            async def create(
                name: str, path: Path = chunk.path, seconds: float = length
            ) -> tuple[transcription.ChunkTranscript, UsageEntry]:
                data = await model.transcribe(path)
                price = self.settings.transcription_cost_per_hour
                return data, UsageEntry(
                    id=name,
                    operation="transcription",
                    provider=model.provider,
                    model=model.model,
                    audio_seconds=round(seconds, 3),
                    input_tokens=None,
                    output_tokens=None,
                    cost_usd=None if price is None else round(seconds / 3600 * price, 6),
                )

            data = await self.cache.get_or_create(name, transcription.ChunkTranscript, create)
            parts.append(transcription.Offset(data, chunk.start, chunk.end))
            await self.progress("transcribing", 8 + 52 * (index + 1) / len(chunks))
        if not parts:
            return None
        merged = transcription.merge(parts)
        return Transcript(
            language=merged.language,
            duration=duration,
            sentences=[
                s.model_copy(update={"end": min(s.end, duration)})
                for s in transcription.sentences(merged)
                if s.start < duration
            ],
        )

    async def look(self, source: Path, duration: float) -> tuple[list[VisualObservation], bool]:
        """Frame analysis improves suggestions but is not required for them."""
        model = self.models.vision
        if model is None:
            return [], False
        await self.progress("visual", 62)
        try:
            scenes = await visual.detect_scenes(
                source, duration=duration, timeout=self.settings.ffmpeg_timeout_seconds
            )
            times = visual.sample_times(duration, scenes, self.settings.vision_max_frames)
            frames = await visual.extract_frames(
                source, self.folder, times, timeout=self.settings.ffmpeg_timeout_seconds
            )
            observations: list[VisualObservation] = []
            for first in range(0, len(frames), visual.BATCH_SIZE):
                batch = frames[first : first + visual.BATCH_SIZE]
                name = "visual-" + digest(
                    self.settings.llm_base_url,
                    model.model,
                    prompts.VERSIONS["visual"],
                    [f.time for f in batch],
                    self.payload.fresh_id,
                )

                async def create(
                    name: str, batch: list[visual.Frame] = batch
                ) -> tuple[_Visual, UsageEntry]:
                    notes, tokens = await visual.describe(model, batch)
                    usage = _llm_usage(self.settings, "vision", name, model, tokens)
                    return _Visual(observations=notes), usage

                result = await self.cache.get_or_create(name, _Visual, create)
                observations += result.observations
                await self.progress("visual", 62 + 14 * (first + len(batch)) / len(frames))
            return observations, False
        except AiError as error:
            if error.retryable:
                raise
            # For example a model without image input. Say so rather than fail it all.
            logger.warning("Frame analysis skipped: %s", error)
            return [], True
        except MediaError:
            logger.warning("Frame analysis skipped", exc_info=True)
            return [], True

    async def choose(
        self, transcript: Transcript, observations: list[VisualObservation]
    ) -> tuple[list[ClipSuggestion], Rejected]:
        await self.progress("moments", 78)
        model = self.models.llm
        sentences: list[Sentence] = transcript.sentences
        lines = moments.transcript_lines(sentences, observations)
        spans = moments.windows(lines)
        candidates: list[moments.Candidate] = []
        for index, window in enumerate(spans):
            name = "moments-" + digest(
                self.settings.llm_base_url,
                model.model,
                prompts.VERSIONS["moments"],
                self.payload.options.model_dump(),
                window.start,
                [lines[i] for i in window],
                self.payload.fresh_id,
            )

            async def create(name: str, window: range = window) -> tuple[_Moments, UsageEntry]:
                found, tokens = await moments.find_candidates(
                    model, lines, window, self.payload.options, transcript.language
                )
                return _Moments(clips=found), _llm_usage(
                    self.settings, "moments", name, model, tokens
                )

            result = await self.cache.get_or_create(name, _Moments, create)
            candidates += result.clips
            await self.progress("moments", 78 + 18 * (index + 1) / len(spans))
        return moments.validate_and_rank(
            candidates,
            sentences,
            transcript.duration,
            self.payload.options,
            has_visual=bool(observations),
        )

    def result(
        self,
        notice: AnalysisNotice | None,
        *,
        transcript_key: str | None = None,
        language: str | None = None,
        clips: list[ClipSuggestion] | None = None,
        rejected: Rejected | None = None,
        observations: list[VisualObservation] | None = None,
        vision_failed: bool = False,
    ) -> AnalysisResult:
        return AnalysisResult(
            notice=notice,
            transcript_key=transcript_key,
            language=language,
            clips=clips or [],
            rejected=rejected or Rejected(),
            visual=observations or [],
            vision_failed=vision_failed,
            models=AnalysisModels(
                transcription=self.models.transcriber.model,
                llm=self.models.llm.model,
                vision=self.models.vision.model if self.models.vision else None,
            ),
            prompt_versions=dict(prompts.VERSIONS),
            scoring_version=scoring.VERSION,
            usage=self.cache.usage,
        )
