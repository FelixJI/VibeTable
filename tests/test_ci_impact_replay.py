from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta

import pytest

from qa.ci_impact import CODEQL_LANGUAGES
from qa.ci_impact_replay import SHADOW_JOB, main, markdown_summary, replay_attempts
from qa.release_eligibility import LANE_STAGES

START = datetime(2026, 7, 1, tzinfo=UTC)


def job(name: str, seconds: int = 60, **fields) -> dict:
    return {
        "name": name,
        "started_at": START.isoformat(),
        "completed_at": (START + timedelta(seconds=seconds)).isoformat(),
        "labels": ["windows-2025"],
        "conclusion": "success",
        **fields,
    }


def attempt(jobs: list[dict], **fields) -> dict:
    return {
        "pr": 2,
        "run_id": 123,
        "attempt": 1,
        "base_sha": "a" * 40,
        "head_sha": "b" * 40,
        "merge_sha": None,
        "files": ["README.md"],
        "jobs": jobs,
        "failures": [],
        "conclusion": "success",
        **fields,
    }


def test_rerun_keeps_reissued_job_evidence_without_counting_its_time_twice():
    first = attempt([job("shard (race-a)", 90, id=1)])
    second = attempt(
        [
            job("shard (race-a)", 90, id=2, run_attempt=2),
            job("required", 160, started_at=(START + timedelta(seconds=120)).isoformat()),
        ],
        attempt=2,
        run_started_at=(START + timedelta(seconds=120)).isoformat(),
    )
    report = replay_attempts([first, second])
    assert report["totals"]["baseline_seconds"] == 130
    assert report["totals"]["removable_seconds"] == 90
    assert report["totals"]["timing"] == {"measured": 2, "carried_forward": 1}
    assert "race-a" not in report["attempts"][1]["missing_checks"]


def test_sums_concurrent_windows_jobs_and_keeps_mixed_lane_cost():
    sample = attempt(
        [
            job("prepare", 240),
            job("shard (core, true, true, true, true)", 180),
            job("shard (release)", 40),
            job("CodeQL (go)", 95),
            job("shard (race-h, true)", 35),
            job("unrecognized", 50),
            job("shard (race-b, true)", 9000, conclusion="skipped"),
            job("CodeQL (python)", 12, labels=["ubuntu-24.04"]),
            job("CodeQL (actions)", 15, labels=[]),
            job("required", completed_at=None, conclusion=None),
            job("CodeQL (csharp)", started_at="0001-01-01T00:00:00Z"),
            job(SHADOW_JOB, 4),
        ]
    )
    report = replay_attempts([sample])
    totals = report["totals"]
    assert totals["baseline_seconds"] == 240 + 180 + 40 + 95 + 35 + 50
    assert totals["removable_seconds"] == 40 + 95 + 35
    assert totals["shadow_seconds"] == 4
    assert totals["unknown_job_treatment"] == 1
    assert totals["timing"] == {
        "measured": 7,
        "other_runner": 1,
        "unknown_runner": 1,
        "incomplete_time": 1,
        "invalid_time": 1,
        "skipped": 1,
    }
    plan = report["attempts"][0]["plan"]
    assert "package" in plan["stages"]
    assert plan["candidate"] is False


def test_partitions_real_product_failures_and_separates_root_causes():
    lane = "shard (data-io, true, true, true)"
    core = "shard (core, true, true, true, true)"
    race = "shard (race-a, true)"
    names = [lane, core, race, "required", "prepare", "CodeQL (go)", "CodeQL (python)"]
    rows = [
        {"job": lane, "stage": "product-e2e-data-io", "scenario": "35-data-io-interoperability"},
        {"job": lane, "scenario": "23-directory-replica-recovery"},
        {"job": lane, "stage": "product-e2e-data-io"},
        {"job": lane, "stage": "product-e2e", "scenario": "35-data-io-interoperability"},
        {"job": lane, "scenario": "99-obsolete-scenario"},
        {"job": core, "stage": "go-test"},
        {"job": core, "stage": "version"},
        {"job": core, "stage": "python"},
        {"job": core},
        {"job": race, "kind": "infrastructure", "detail": "candidate download unavailable"},
        {"job": "required", "kind": "upstream", "detail": "Fail closed on orchestration errors"},
        {"job": "prepare", "stage": "release_build"},
        {"job": "CodeQL (go)", "stage": "codeql"},
        {"job": "CodeQL (python)", "stage": "python"},
    ]
    sample = attempt(
        [job(name, conclusion="failure") for name in names] + [job("plan", conclusion="cancelled")],
        conclusion="failure",
        failures=rows,
        files=["tests/e2e/data_io_workbook.py"],
    )
    report = replay_attempts([sample])
    assert [f["result"] for f in report["attempts"][0]["failures"]] == [
        "captured",
        "potential_miss",
        "unknown",
        "unknown",
        "unknown",
        "potential_miss",
        "captured",
        "unknown",
        "unknown",
        "infrastructure",
        "upstream",
        "captured",
        "potential_miss",
        "captured",
        "cancelled",
    ]
    times = report["attempts"][0]["windows"]["jobs"]
    assert next(item for item in times if item["job"] == lane)["treatment"] == "retained"


def test_full_retains_all_gates_and_never_calls_green_sample_a_catch():
    lane = "shard (quality, true, true, true, true)"
    names = [
        "plan",
        "prepare",
        "required",
        *(f"CodeQL ({lang})" for lang in CODEQL_LANGUAGES),
        *(f"shard ({lane_name})" for lane_name in LANE_STAGES),
    ]
    sample = attempt([job(name) for name in names], release_pr=True)
    second = {
        **sample,
        "attempt": 2,
        "jobs": [
            job(lane, conclusion="failure"),
            job("CodeQL (go)", conclusion="failure"),
            job("shard (release)", run_attempt=1),
        ],
        "failures": [{"job": lane, "stage": "tooling"}],
        "base_ref": "feature",
        "conclusion": "failure",
    }
    totals = replay_attempts([sample, sample, second])["totals"]
    assert totals["attempts"] == 2
    assert totals["duplicate_records"] == 1
    assert totals["outcomes"] == {"success_no_failure_evidence": 1, "observed_failures": 1}
    assert totals["failures"]["full_equivalent"] == 1
    assert totals["failures"]["captured"] == 0
    assert totals["failures"]["unknown"] == 1
    for gap in (
        "rerun_attempt",
        "non_main_base",
        "missing_baseline_jobs",
        "jobs_from_another_attempt",
    ):
        assert totals["gaps"][gap] == 1
    assert totals["removable_seconds"] == 0
    assert totals["baseline_seconds"] == 60 * (len(names) + 2)
    with pytest.raises(ValueError, match="conflicting observations"):
        replay_attempts([sample, {**sample, "head_sha": "c" * 40}])


@pytest.mark.parametrize(
    "unbound",
    [
        {"files_complete": False},
        {"base_sha": "bad"},
        {"head_sha": "0" * 40},
        {"merge_sha": "abc"},
        {"incomplete": True},
    ],
)
def test_unbound_files_never_create_savings_or_classify_a_failure(unbound):
    lane = "shard (release)"
    sample = attempt(
        [job(lane, conclusion="failure")],
        **unbound,
        conclusion="failure",
        failures=[{"job": lane, "stage": "package"}],
    )
    report = replay_attempts([sample])
    item = report["attempts"][0]
    assert item["plan"] is None
    assert "unbound_or_incomplete_paths" in item["gaps"]
    assert item["windows"]["removable_seconds"] == 0
    assert item["failures"][0]["result"] == "unknown"


def test_unfinished_live_job_has_no_measured_cost():
    sample = attempt(
        [
            job("CodeQL (go)", 95),
            job(SHADOW_JOB, completed_at=None, conclusion=None),
            job("required", completed_at=None, conclusion=None),
        ],
        conclusion=None,
    )
    report = replay_attempts([sample])
    item = report["attempts"][0]
    assert item["outcome"] == "incomplete"
    assert set(item["gaps"]) == {
        "no_final_run_conclusion",
        "missing_baseline_jobs",
        "unverified_baseline_jobs",
    }
    assert item["unverified_jobs"] == ["required"]
    assert item["windows"]["shadow_seconds"] == 0
    assert item["windows"]["removable_seconds"] == 95
    assert report["totals"]["timing"]["incomplete_time"] == 2
    summary = markdown_summary(report)
    assert "2 个 job" in summary
    assert "尚无最终结论" in summary
    assert "`version`、`package`" in summary
    assert "产品 E2E 场景（0 项）" in summary


def test_cancelled_jobs_require_runner_assignment_and_explicit_identity_for_evidence():
    sample = attempt(
        [
            job("plan", 600, conclusion="cancelled"),
            job("required", 20, id=5, runner_id=25, conclusion="cancelled"),
            job("CodeQL (go)", 120, id=6, conclusion="failure"),
        ],
        conclusion="cancelled",
        failures=[{"job": "CodeQL (go)", "job_id": 7, "stage": "codeql"}],
    )
    report = replay_attempts([sample])
    assert report["totals"]["timing"]["unknown_assignment"] == 1
    assert report["totals"]["baseline_seconds"] == 140
    assert report["totals"]["outcomes"]["cancelled"] == 1
    assert report["totals"]["failures"]["unknown"] == 1


def test_summary_only_renders_planner_identifiers_and_counts_full_coverage():
    sample = attempt([job("plan")], files=["untrusted-<markup>.md"])
    summary = markdown_summary(replay_attempts([sample]))
    assert "全量回退，包含候选构建" in summary
    assert "CI 阶段（24 项）" in summary
    assert "untrusted" not in summary
    assert "01-" not in summary
    sample["files"] = ["tests/e2e/data_io_workbook.py"]
    report = replay_attempts([sample])
    summary = markdown_summary(report)
    plan = report["attempts"][0]["plan"]
    for value in (*plan["scenarios"], *plan["codeql"], *plan["prepare_scenarios"]):
        assert f"`{value}`" in summary


def test_cli_preserves_collection_period_and_appends_summary(tmp_path):
    input_file = tmp_path / "data.json"
    output_file = tmp_path / "reports" / "replay.json"
    summary = tmp_path / "summary.md"
    summary.write_text("first\n", encoding="utf-8")
    input_file.write_text(json.dumps({"period": "2026-07", "attempts": [attempt([job("plan")])]}))
    assert (
        main(
            [
                "--input",
                str(input_file),
                "--json-report",
                str(output_file),
                "--github-summary",
                str(summary),
            ]
        )
        == 0
    )
    report = json.loads(output_file.read_text(encoding="utf-8"))
    assert report["collection"] == {"period": "2026-07"}
    assert report["attempts"][0]["run_id"] == 123
    assert summary.read_text(encoding="utf-8").startswith("first\n## ")


def test_live_baseline_has_independent_provenance_and_shadow_diagnostics():
    jobs = [
        job("plan"),
        job("prepare"),
        job("required", id=120),
        *(job(f"CodeQL ({lang})") for lang in CODEQL_LANGUAGES),
        *(job(f"shard ({lane_name})") for lane_name in LANE_STAGES),
    ]
    shadow = job(SHADOW_JOB, completed_at=None, conclusion=None)
    sample = attempt([*jobs, shadow], conclusion=None, baseline_conclusion="success")
    report = replay_attempts([sample])
    item = report["attempts"][0]
    assert item["outcome"] == "success_no_failure_evidence"
    assert item["conclusion"] is None
    assert item["baseline_evidence"] == {
        "source": "required_job",
        "conclusion": "success",
        "required_job_id": 120,
    }
    assert item["gaps"] == ["no_final_run_conclusion"]
    summary = markdown_summary(report)
    assert "`required` 的实际结论为 `success`" in summary
    assert "整个 workflow 尚无最终结论" in summary
    assert "待运行结束后刷新" in summary

    sample.update(
        jobs=[*jobs, job(SHADOW_JOB, 18, conclusion="failure")],
        conclusion="failure",
        failures=[{"job": SHADOW_JOB, "detail": "observer failed"}],
    )
    refreshed = replay_attempts([sample])["attempts"][0]
    assert refreshed["conclusion"] == "failure"
    assert refreshed["outcome"] == "success_no_failure_evidence"
    assert refreshed["gaps"] == ["run_required_conclusion_mismatch"]
    assert refreshed["failures"] == []
    assert refreshed["shadow"]["failures"] == sample["failures"]
    assert refreshed["windows"]["shadow_seconds"] == 18


def test_baseline_checks_job_consistency_before_claiming_success():
    jobs = [job("plan", conclusion="failure"), job("required", id=120)]
    sample = attempt(jobs, conclusion=None, baseline_conclusion="success")
    observed = replay_attempts([sample])["attempts"][0]
    assert observed["outcome"] == "observed_failures"
    assert "baseline_job_conclusion_conflict" in observed["gaps"]
    jobs[1]["conclusion"] = "failure"
    sample["baseline_conclusion"] = "failure"
    verified = replay_attempts([sample])["attempts"][0]
    assert verified["baseline_evidence"]["conclusion"] == "failure"
    assert "baseline_job_conclusion_conflict" not in verified["gaps"]
    jobs[1]["status"] = "in_progress"
    mismatch = replay_attempts([sample])["attempts"][0]
    assert mismatch["baseline_evidence"]["source"] is None
    assert "unverified_required_conclusion" in mismatch["gaps"]


def test_first_observer_pr_retains_legacy_gates_and_rejects_unknown_policy():
    sample = attempt([job("CodeQL (go)")], files=["README.md"], baseline_policy="legacy_full")
    report = replay_attempts([sample])
    assert report["attempts"][0]["plan"]["mode"] == "full"
    assert report["attempts"][0]["plan"]["candidate"] is True
    assert report["totals"]["removable_seconds"] == 0
    assert "基线版本尚无影响分析规则" in markdown_summary(report)
    sample["baseline_policy"] = "unknown"
    invalid = replay_attempts([sample])["attempts"][0]
    assert invalid["plan"] is None
    assert "unknown_baseline_policy" in invalid["gaps"]


def test_verified_empty_diff_falls_back_to_full_gate():
    sample = attempt([job("CodeQL (go)")], files=[], files_complete=True)
    report = replay_attempts([sample])
    assert report["attempts"][0]["plan"]["mode"] == "full"
    assert report["totals"]["removable_seconds"] == 0
