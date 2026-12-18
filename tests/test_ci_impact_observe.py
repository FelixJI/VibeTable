"""Contracts for GitHub evidence used by the non-gating shadow job."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest
import yaml

from qa import ci_impact_observe as observe


def test_diff_binds_event_parents_and_includes_both_sides_of_rename(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)

    def git(*args: str) -> str:
        return subprocess.check_output(
            ["git", "-c", "user.name=CI", "-c", "user.email=ci@example.invalid", *args], text=True
        ).strip()

    git("init", "--initial-branch=main")
    old = Path("old name.md")
    old.write_text("contents\n", encoding="utf-8")
    git("add", ".")
    git("commit", "-m", "base")
    base = git("rev-parse", "HEAD")
    git("switch", "-c", "topic")
    old.rename("新名字.md")
    git("add", "--all")
    git("commit", "-m", "rename")
    head = git("rev-parse", "HEAD")
    git("switch", "main")
    git("merge", "--no-ff", "-m", "preview", "topic")
    merge = git("rev-parse", "HEAD")
    assert set(observe.changed_paths(base, head, merge)) == {"old name.md", "新名字.md"}
    with pytest.raises(ValueError, match="parents differ"):
        observe.changed_paths(head, base, merge)


def test_failure_requires_lane_stage_and_direct_product_evidence(monkeypatch):
    job = {
        "id": 42,
        "name": "shard (data-io, true, true, true, true)",
        "steps": [{"name": "Verify immutable candidate lane", "conclusion": "failure"}],
    }
    logs = "\n".join(
        [
            "2026-12-01T00:00:57Z CI_LANE_STAGE_BEGIN fault-injection",
            "2026-12-01T00:00:58Z [product-e2e] scenario 01-offline-first-start failed wallClockMs=9",
            "2026-12-01T00:00:59Z CI_LANE_STAGE_BEGIN product-e2e-data-io",
            "2026-12-01T00:01:00Z [product-e2e] scenario 35-data-io-interoperability passed wallClockMs=1",
            "2026-12-01T00:01:01Z [product-e2e] scenario 02-all-field-schema failed wallClockMs=2",
            "2026-12-01T00:01:01Z   - 02-all-field-schema: E2E_INFRASTRUCTURE_FAILED timed out",
            "2026-12-01T00:01:02Z CI_LANE_STAGE_FAILED product-e2e-data-io",
        ]
    )
    monkeypatch.setattr(
        subprocess, "run", lambda *a, **kw: subprocess.CompletedProcess([], 0, logs.encode())
    )
    evidence = observe.failure_details(job, "FelixJI/VibeTable")
    assert [(f["stage"], f["scenario"]) for f in evidence] == [
        ("product-e2e-data-io", "02-all-field-schema")
    ]
    assert evidence[0]["kind"] == "infrastructure"
    monkeypatch.setattr(subprocess, "run", lambda *a, **kw: subprocess.CompletedProcess([], 1, b""))
    assert "stage" not in observe.failure_details(job, "FelixJI/VibeTable")[0]


def test_prepare_failure_binds_real_smoke_command_and_scenario(monkeypatch):
    job = {
        "id": 43,
        "name": "prepare",
        "steps": [
            {"name": "Build immutable candidate after pre-release gates", "conclusion": "failure"}
        ],
    }
    lines = (
        "time [product-e2e] scenario 08-stale-conflict failed wallClockMs=52931\n"
        "time   - 08-stale-conflict: SCENARIO_FAILED Timeout\n"
        "time [FAIL] Command ('qa/product_acceptance.py', '--capability', 'release.smoke') returned 1"
    )
    monkeypatch.setattr(
        subprocess, "run", lambda *a, **kw: subprocess.CompletedProcess([], 0, lines.encode())
    )
    (failure,) = observe.failure_details(job, "FelixJI/VibeTable")
    assert failure["stage"] == "release.smoke"
    assert failure["scenario"] == "08-stale-conflict"


def test_collect_rejects_jobs_from_another_attempt(monkeypatch):
    event = {
        "pull_request": {
            "number": 1,
            "head": {"sha": "1" * 40, "ref": "topic"},
            "base": {"sha": "2" * 40, "ref": "main"},
        }
    }
    monkeypatch.setattr(observe, "changed_paths", lambda *args: ["README.md"])
    page = [{"total_count": 1, "jobs": [{"run_id": 3, "run_attempt": 1}]}]
    metadata = {"id": 3, "run_attempt": 2, "head_sha": "1" * 40, "event": "pull_request"}
    responses = iter([metadata, page])
    monkeypatch.setattr(
        subprocess, "check_output", lambda *a, **kw: json.dumps(next(responses)).encode()
    )
    with pytest.raises(ValueError, match="different run or attempt"):
        observe.collect(event, repo="FelixJI/VibeTable", run_id=3, attempt=2, merge="3" * 40)


def test_shadow_is_read_only_and_outside_existing_required_dependencies():
    path = Path(__file__).resolve().parents[1] / ".github/workflows/ci.yml"
    jobs = yaml.safe_load(path.read_text(encoding="utf-8"))["jobs"]
    assert jobs["quick"]["needs"] == jobs["prepare"]["needs"] == "plan"
    assert set(jobs["shard"]["needs"]) == {"plan", "prepare"}
    history = jobs["impact-history"]
    assert history["permissions"] == {"contents": "read", "actions": "read"}
    assert history["if"] == "github.event_name == 'schedule'"
    assert all("impact-history" not in job.get("needs", []) for job in jobs.values())
    watcher = jobs["impact-shadow"]
    assert watcher["permissions"] == {"contents": "read", "actions": "read"}
    assert watcher["needs"] == "required"
    assert set(jobs["required"]["needs"]) == {"plan", "quick", "prepare", "shard", "codeql"}
    assert "pull_request" in watcher["if"]
    assert "closed" in watcher["if"]
    assert all("impact-shadow" not in job.get("needs", []) for job in jobs.values())
