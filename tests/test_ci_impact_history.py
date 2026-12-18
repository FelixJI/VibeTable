"""Evidence contracts for historical PR shadow replay."""

import io
import json
import zipfile
from datetime import UTC, datetime, timedelta

import pytest

from qa import ci_impact_history as history
from qa.ci_impact import CODEQL_LANGUAGES, plan_for_paths
from qa.ci_impact_replay import replay_attempts
from qa.release_eligibility import LANE_STAGES, PRODUCT_E2E_STAGES

START = datetime(2026, 12, 1, tzinfo=UTC)


def job(name, start, end, conclusion="success"):
    return {
        "name": name,
        "started_at": (START + timedelta(seconds=start)).isoformat(),
        "completed_at": (START + timedelta(seconds=end)).isoformat(),
        "labels": ["windows-latest"],
        "conclusion": conclusion,
    }


def sample(**fields):
    return {
        "pr": 12,
        "repository": "example/repo",
        "run_id": 1,
        "attempt": 1,
        "base_ref": "main",
        "base_sha": "a" * 40,
        "head_sha": "b" * 40,
        "merge_sha": "c" * 40,
        "files_complete": True,
        "files": ["README.md"],
        "release_pr": False,
        "jobs": [
            job("plan", 0, 10),
            job("quick", 10, 25),
            job("prepare", 10, 60),
            *(job(f"CodeQL ({lang})", 0, 40) for lang in CODEQL_LANGUAGES),
            *(job(f"shard ({lane})", 65, 155 if lane == "race-b" else 100) for lane in LANE_STAGES),
            job("required", 156, 180),
        ],
        "conclusion": "success",
        **fields,
    }


def test_history_separates_runner_time_elapsed_and_daily_simulation():
    rows = [sample(), sample(run_id=2, pr=13), sample(run_id=3, release_pr=True)]
    report = replay_attempts(rows)
    perf = history.performance(report)
    assert perf["seconds"]["required"] == {"n": 3, "median": 180}
    assert perf["seconds"]["quick"]["median"] == 25
    assert perf["seconds"]["with_quick.slowest_race"] == {"n": 3, "median": 90}
    assert "before_quick.runner" not in perf["seconds"]
    assert perf["seconds"]["shard_wait"]["median"] == 5
    # race-b finishes at 155, every other shard at 100. Only 50 seconds can overlap.
    assert perf["seconds"]["ideal_race_savings"]["median"] == 50
    assert perf["last_before_required"] == {"shard (race-b)": 3}
    assert perf["batch"]["attempts"] == 2
    assert (
        perf["batch"]["estimated_savings_seconds"]
        == report["attempts"][0]["windows"]["baseline_seconds"] - 30
    )
    assert perf["fallback_attempts_by_reason"] == {"发布 PR": 1}
    assert (
        next(j for j in report["attempts"][0]["windows"]["jobs"] if j["job"] == "quick")[
            "treatment"
        ]
        == "retained"
    )


def test_partial_attempts_preserve_failures_cancellations_and_paths():
    rows = [
        sample(
            conclusion="failure",
            jobs=[job("quick", 0, 11, "failure"), job("required", 15, 18, "failure")],
            failures=[{"job": "quick", "stage": "quick"}],
            files=["qa/next.py", "qa/ci_impact.py"],
        ),
        sample(attempt=2, jobs=[job("quick", 0, 12)]),
        sample(run_id=3, conclusion="cancelled", jobs=[job("plan", 0, 5)]),
    ]
    report = replay_attempts(rows)
    perf = history.performance(report)
    assert perf["seconds"]["first_failure"] == {"n": 1, "median": 11}
    assert "required" not in perf["seconds"]
    assert perf["batch"]["estimated_savings_seconds"] is None
    assert perf["required_in_cancelled_runs"] == {"cancelled": 1}
    assert perf["completed_in_cancelled_runs"] == {"plan": 1}
    assert perf["passed_on_rerun"] == [{"run_id": 1, "attempt": 2, "job": "quick"}]
    assert list(perf["fallback_attempts_by_reason"].values()) == [1]
    assert perf["fallback_attempts_by_path"]["qa/next.py"] == 1
    assert report["totals"]["failures"]["full_equivalent"] == 1


def test_historical_artifact_cannot_redirect_refresh_or_supply_jobs():
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as archive:
        archive.writestr("attempts.json", json.dumps([sample()]))
    run = {"id": 1, "head_sha": "b" * 40}
    assert "jobs" not in history.read_sample(data.getvalue(), "example/repo", run, 1)
    for repo, attempt in [("other/repo", 1), ("example/repo", 2)]:
        with pytest.raises(ValueError, match="does not match"):
            history.read_sample(data.getvalue(), repo, run, attempt)


def test_missing_observation_and_skipped_workflow_are_distinct(monkeypatch):
    def pages(endpoint, key):
        if key == "artifacts":
            return []
        return [
            {"id": 1, "run_attempt": 2, "conclusion": "success"},
            {"id": 2, "run_attempt": 1, "conclusion": "skipped"},
        ]

    monkeypatch.setattr(history, "_pages", pages)
    records, gaps = history.collect_window("example/repo", START)
    assert records == []
    assert [(g["run_id"], g["attempt"]) for g in gaps] == [(1, 1), (1, 2)]


def test_import_matching_keeps_all_go_and_product_consumers():
    paths = ["sidecar/internal/importvalue/service.go", "sidecar/internal/query/match_counts.go"]
    plan = plan_for_paths(paths)
    assert plan.mode == "scoped"
    assert {
        "go-test",
        "go-race",
        "go-coverage",
        "contracts",
        "web-test",
        "python",
        "dotnet",
        *PRODUCT_E2E_STAGES,
    } <= set(plan.stages)
    assert plan_for_paths([*paths, "sidecar/internal/importvalue/unknown.go"]).mode == "full"
