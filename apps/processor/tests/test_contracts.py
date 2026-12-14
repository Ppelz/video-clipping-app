import json
from typing import Any

import pytest

from processor import contracts
from processor.config import REPO_ROOT
from processor.tasks.handlers import HANDLERS

FIXTURES = REPO_ROOT / "packages" / "shared" / "contracts"


def load(name: str) -> Any:
    return json.loads((FIXTURES / name).read_text())


def test_queue_and_job_names_match_the_web_app() -> None:
    shared = load("queue.json")
    assert shared["queueName"] == contracts.QUEUE_NAME
    assert shared["heartbeatKeyPrefix"] == contracts.HEARTBEAT_KEY_PREFIX
    assert shared["jobNames"] == {
        "import": contracts.IMPORT_JOB,
        "process": contracts.PROCESS_JOB,
        "analyze": contracts.ANALYZE_JOB,
        "render": contracts.RENDER_JOB,
        "export": contracts.EXPORT_JOB,
    }
    assert set(HANDLERS) == set(shared["jobNames"].values())


@pytest.mark.parametrize(
    ("fixture", "model"),
    [
        ("import-payload.json", contracts.ImportJobPayload),
        ("import-result.json", contracts.ImportResult),
        ("process-payload.json", contracts.ProcessJobPayload),
        ("process-result.json", contracts.ProcessResult),
        ("video-metadata.json", contracts.VideoMetadata),
        ("analyze-payload.json", contracts.AnalyzeJobPayload),
        ("analyze-result.json", contracts.AnalysisResult),
        ("render-payload.json", contracts.RenderJobPayload),
        ("render-result.json", contracts.RenderResult),
        ("export-payload.json", contracts.ExportJobPayload),
        ("export-result.json", contracts.ExportResult),
    ],
)
def test_models_round_trip_the_shared_fixtures(
    fixture: str, model: type[contracts.Contract]
) -> None:
    data = load(fixture)
    assert model.model_validate(data).model_dump(mode="json") == data


def test_crop_arithmetic_matches_the_one_the_editor_uses() -> None:
    """packages/shared/contracts/crop-cases.json is also checked from TypeScript (framing.ts)."""
    from processor.reframe.geometry import fixed_crop, plan_crop

    cases = json.loads((FIXTURES / "crop-cases.json").read_text())
    assert len(cases) == 112
    for case in cases:
        width, height = case["source"]
        plan = plan_crop(width, height, case["aspect"], "source")
        crop = (
            plan.crop
            if plan.same_shape
            else fixed_crop(width, height, plan.crop.width, plan.crop.height, *case["focus"])
        )
        assert {"x": crop.x, "y": crop.y, "width": crop.width, "height": crop.height} == case[
            "crop"
        ]
