"""Compare PR impact predictions with observed CI jobs, failures and Windows runner time.

The input's conclusion describes the workflow, including any shadow job. A live collector
may also supply baseline_conclusion from the same attempt's completed required job. The
latter is checked against the job list so a still-running observer can report the baseline.
"""

from __future__ import annotations

import argparse
import json
import re
from collections import Counter
from dataclasses import asdict, dataclass, replace
from datetime import datetime
from pathlib import Path

from qa.ci_impact import CODEQL_LANGUAGES, ImpactPlan, plan_for_paths
from qa.product_scenario_manifest import load_scenarios
from qa.release_eligibility import LANE_STAGES, PRODUCT_E2E_STAGES, product_e2e_partition

SHADOW_JOB = "CI impact shadow"
FAILED = {"failure", "timed_out", "startup_failure", "action_required", "stale"}
TIME_FIELDS = ("baseline_seconds", "removable_seconds", "shadow_seconds")
RESULTS = (
    "captured",
    "full_equivalent",
    "potential_miss",
    "unknown",
    "infrastructure",
    "upstream",
    "cancelled",
)


def _rows(value: object, field: str) -> list[dict]:
    if not isinstance(value, list) or not all(isinstance(row, dict) for row in value):
        raise ValueError(f"{field} must be an array of objects")
    return value


def _distinct(rows: list[dict], *keys: str) -> list[dict]:
    unique: dict[tuple, dict] = {}
    for row in rows:
        key = tuple(row.get(k) for k in keys)
        if any(v is None or v == "" for v in key):
            raise ValueError(f"missing identity {keys} in {key}")
        if key in unique and row != unique[key]:
            raise ValueError(f"conflicting observations of {keys}={key}")
        unique[key] = row
    return list(unique.values())


@dataclass(frozen=True)
class Check:
    role: str
    name: str = ""


def _check(job: str) -> Check:
    if job == SHADOW_JOB:
        return Check("shadow")
    if job in {"plan", "quick", "prepare", "required", "impact-history"}:
        return Check(job)
    codeql = re.fullmatch(r"CodeQL \(([^,()]+)\)", job)
    if codeql and codeql[1] in CODEQL_LANGUAGES:
        return Check("codeql", codeql[1])
    shard = re.fullmatch(r"shard \(([^()]*)\)", job)
    if shard:
        # GitHub may print the include matrix's tool flags alongside its lane name.
        names = [v.strip() for v in shard[1].split(",") if v.strip() not in {"true", "false"}]
        if len(names) == 1 and names[0] in LANE_STAGES:
            return Check("lane", names[0])
    return Check("unknown")


EXPECTED_JOBS = (
    {Check(role) for role in ("plan", "prepare", "required")}
    | {Check("codeql", language) for language in CODEQL_LANGUAGES}
    | {Check("lane", lane) for lane in LANE_STAGES}
)


def _stage_selected(plan: ImpactPlan, stage: str, partitions: dict[str, set[str]]) -> bool:
    if stage in partitions:
        return stage in plan.stages and bool(partitions[stage].intersection(plan.scenarios))
    return stage in plan.stages


def _keep(check: Check, plan: ImpactPlan, partitions: dict[str, set[str]]) -> bool | None:
    if check.role == "unknown":
        return None
    if plan.mode == "full":
        return True
    if check.role == "codeql":
        return check.name in plan.codeql
    if check.role == "lane":
        if check.name == "release":
            return plan.candidate  # The PR's source-only package checks run without an archive.
        return any(_stage_selected(plan, stage, partitions) for stage in LANE_STAGES[check.name])
    # Keep plan, required and the whole mixed prepare job. Existing retained shards consume
    # its immutable handoff. There is no stage-level timing for a prospective source-only job.
    return True


def _failure_result(
    failure: dict,
    jobs: dict[str, dict],
    plan: ImpactPlan | None,
    partitions: dict[str, set[str]],
) -> str:
    name = failure.get("job")
    if name not in jobs:
        return "unknown"
    job = jobs[name]
    if failure.get("job_id") is not None and failure["job_id"] != job.get("id"):
        return "unknown"
    if job.get("conclusion") == "cancelled":
        return "cancelled"
    if job.get("conclusion") not in FAILED:
        return "unknown"
    check = _check(name)
    if failure.get("kind") == "infrastructure":
        return "infrastructure"
    if failure.get("kind") == "upstream" and check.role == "required":
        return "upstream"
    if plan is None or check.role in {"unknown", "shadow"}:
        return "unknown"
    stage, scenario = failure.get("stage"), failure.get("scenario")
    full = plan.mode == "full"
    if check.role == "lane":
        stages = LANE_STAGES[check.name]
        if stage is not None and stage not in stages:
            return "unknown"
        if scenario is not None:
            if stage is None:
                stage = next((s for s in stages if scenario in partitions.get(s, set())), None)
            if stage not in partitions or scenario not in partitions[stage]:
                return "unknown"
            selected = full or (stage in plan.stages and scenario in plan.scenarios)
        elif stage in partitions:
            # No proof which product journey failed; a full plan runs every journey.
            return "full_equivalent" if full else "unknown"
        elif stage:
            selected = plan.candidate if check.name == "release" else stage in plan.stages
        else:
            return "unknown"  # A lane also runs shared setup, handoff and upload steps.
    elif check.role == "codeql" and not scenario and stage in {"codeql", check.name}:
        selected = full or check.name in plan.codeql
    elif check.role == "quick" and stage == "quick":
        selected = True
    elif check.role == "prepare" and scenario:
        # Release smoke has its own journeys, independent of the sharded product selection.
        if scenario not in plan_for_paths((), release_pr=True).prepare_scenarios:
            return "unknown"
        if stage not in {None, "release.smoke", "release_build"}:
            return "unknown"
        selected = full or scenario in plan.prepare_scenarios
    elif check.role == "prepare" and stage == "release_build":
        selected = full or plan.candidate
    else:
        return "unknown"
    if full:
        return "full_equivalent"
    return "captured" if selected else "potential_miss"


def _duration(job: dict, rerun_start: str | None = None) -> tuple[float | None, str]:
    if job.get("conclusion") == "skipped":
        return None, "skipped"
    labels = job.get("labels")
    if not isinstance(labels, list) or not all(isinstance(label, str) for label in labels):
        return None, "unknown_runner"
    platforms = {
        platform
        for label in labels
        for platform in ("windows", "ubuntu", "linux", "macos")
        if label.lower() == platform or label.lower().startswith(platform + "-")
    }
    if "windows" not in platforms:
        return None, "other_runner" if platforms else "unknown_runner"
    if len(platforms) > 1:
        return None, "unknown_runner"
    if job.get("status", "completed") != "completed" or job.get("conclusion") not in FAILED | {
        "success",
        "cancelled",
        "neutral",
    }:
        return None, "incomplete_time"
    if job.get("conclusion") == "cancelled" and not (
        job.get("runner_id") or job.get("runner_name")
    ):
        return None, "unknown_assignment"
    try:
        start = datetime.fromisoformat(job["started_at"])
        end = datetime.fromisoformat(job["completed_at"])
        if start.tzinfo is None or end.tzinfo is None or start.year < 2008 or end < start:
            return None, "invalid_time"
        # GitHub reissues successful jobs with new IDs and attempt numbers, but
        # retains their original timestamps. Keep gate evidence without charging twice.
        if rerun_start is not None:
            boundary = datetime.fromisoformat(rerun_start)
            if start < boundary:
                return None, "carried_forward" if end <= boundary else "invalid_time"
        return (end - start).total_seconds(), "measured"
    except KeyError, ValueError, TypeError:
        return None, "incomplete_time"


def _timing(
    jobs: list[dict],
    plan: ImpactPlan | None,
    partitions: dict[str, set[str]],
    rerun_start: str | None,
) -> dict:
    totals = dict.fromkeys(TIME_FIELDS, 0.0)
    rows = []
    for job in jobs:
        check = _check(job["name"])
        seconds, timing = _duration(job, rerun_start)
        keep = _keep(check, plan, partitions) if plan is not None else None
        treatment = "unknown" if keep is None else "retained" if keep else "removable"
        if check.role == "shadow":
            treatment = "shadow"
        if seconds is not None:
            if treatment == "shadow":
                totals["shadow_seconds"] += seconds
            else:
                totals["baseline_seconds"] += seconds
                if treatment == "removable":
                    totals["removable_seconds"] += seconds
        rows.append(
            {
                **{
                    k: job[k]
                    for k in (
                        "id",
                        "started_at",
                        "completed_at",
                        "conclusion",
                        "labels",
                        "html_url",
                    )
                    if k in job
                },
                "job": job["name"],
                "seconds": seconds,
                "timing": timing,
                "treatment": treatment,
            }
        )
    return {**totals, "jobs": rows}


def _valid_sha(value: object) -> bool:
    return (
        isinstance(value, str)
        and bool(re.fullmatch(r"[a-fA-F0-9]{40}", value))
        and value != "0" * 40
    )


def _baseline_evidence(record: dict, jobs: dict[str, dict], gaps: list[str]) -> dict:
    gate = jobs.get("required", {})
    claim = record.get("baseline_conclusion")
    if claim is not None:
        if (
            gate.get("conclusion") == claim
            and gate.get("status", "completed") == "completed"
            and claim in FAILED | {"success", "cancelled"}
        ):
            return {
                "source": "required_job",
                "conclusion": claim,
                "required_job_id": gate.get("id"),
            }
        gaps.append("unverified_required_conclusion")
    elif SHADOW_JOB not in jobs:
        # Historical runs predate the observer; their workflow conclusion covers the old gates.
        run = record.get("conclusion")
        if run in FAILED | {"success", "cancelled"}:
            return {"source": "workflow_run", "conclusion": run}
    return {"source": None, "conclusion": None}


def _replay(record: dict, partitions: dict[str, set[str]]) -> dict:
    gaps = []
    files = record.get("files")
    plan = None
    policy = record.get("baseline_policy", "normal")
    identity_ok = (
        record.get("event", "pull_request") == "pull_request"
        and all(_valid_sha(record.get(k)) for k in ("head_sha", "base_sha"))
        and (record.get("merge_sha") is None or _valid_sha(record["merge_sha"]))
    )
    if (
        not identity_ok
        or (record.get("incomplete") and record.get("files_complete") is not True)
        or record.get("files_complete") is False
        or not isinstance(files, list)
        or (not files and record.get("files_complete") is not True)
        or not all(isinstance(path, str) and path for path in files)
    ):
        gaps.append("unbound_or_incomplete_paths")
    elif not isinstance(record.get("release_pr", False), bool):
        gaps.append("unknown_release_pr")
    elif policy == "normal":
        plan = plan_for_paths(files, release_pr=record.get("release_pr", False))
    if policy == "legacy_full" and identity_ok:
        plan = replace(
            plan_for_paths((), release_pr=True),
            reasons=("基线版本尚无影响分析规则，沿用现行全量 CI。",),
        )
    elif policy not in {"normal", "legacy_full"}:
        gaps.append("unknown_baseline_policy")
    if record.get("incomplete"):
        gaps.append("collection_incomplete")
    if record["attempt"] > 1:
        gaps.append("rerun_attempt")
    if record.get("base_ref") not in {None, "main", "refs/heads/main"}:
        gaps.append("non_main_base")
    raw_jobs = _rows(record.get("jobs", []), "jobs")
    # Some API exports mix carried-forward jobs into reruns. Cost belongs to the
    # attempt the job actually ran in. Preserve mismatches as visible gaps.
    bound_jobs = [
        job
        for job in raw_jobs
        if job.get("run_attempt", record["attempt"]) == record["attempt"]
        and job.get("run_id", record["run_id"]) == record["run_id"]
    ]
    if len(bound_jobs) != len(raw_jobs):
        gaps.append("jobs_from_another_attempt")
    if not bound_jobs:
        gaps.append("no_jobs")
    job_rows = _distinct(bound_jobs, "name")
    _distinct([job for job in job_rows if job.get("id") is not None], "id")
    checks = {_check(job["name"]): job for job in job_rows}
    missing = sorted(check.name or check.role for check in EXPECTED_JOBS.difference(checks))
    if missing:
        gaps.append("missing_baseline_jobs")
    unverified = [
        job["name"]
        for check, job in checks.items()
        if (check in EXPECTED_JOBS or check.role == "quick")
        and (
            job.get("status", "completed") != "completed"
            or job.get("conclusion") not in FAILED | {"cancelled", "success"}
        )
    ]
    if unverified:
        gaps.append("unverified_baseline_jobs")
    jobs = {job["name"]: job for job in job_rows}
    failures = _rows(record.get("failures", []), "failures").copy()
    detailed = {failure.get("job") for failure in failures}
    for name, job in jobs.items():
        if job.get("conclusion") in FAILED | {"cancelled"} and name not in detailed:
            failures.append({"job": name, "detail": "job conclusion only"})
    shadow = jobs.get(SHADOW_JOB)
    shadow_failures = [f for f in failures if f.get("job") == SHADOW_JOB]
    observations: list[dict] = []
    for failure in failures:
        if failure.get("job") == SHADOW_JOB:
            continue
        result = _failure_result(failure, jobs, plan, partitions)
        row = {**failure, "result": result}
        if row not in observations:
            observations.append(row)
    run = record.get("conclusion")
    baseline = _baseline_evidence(record, jobs, gaps)
    conclusion = baseline["conclusion"]
    if conclusion == "cancelled":
        outcome = "cancelled"
    elif conclusion == "success" and not observations and not gaps:
        outcome = "success_no_failure_evidence"
    elif observations:
        outcome = "observed_failures"
        if conclusion == "success":
            gaps.append("baseline_job_conclusion_conflict")
    else:
        outcome = "incomplete"
    if not run:
        gaps.append("no_final_run_conclusion")
    elif run not in FAILED | {"success", "cancelled", "neutral", "skipped"}:
        gaps.append("unknown_run_conclusion")
    elif baseline["source"] == "required_job" and conclusion != run:
        # A non-gating observer can have a different outcome from the baseline.
        gaps.append("run_required_conclusion_mismatch")
    if conclusion in FAILED and not observations:
        gaps.append("no_failure_detail")
    return {
        **{k: v for k, v in record.items() if k not in {"jobs", "failures"}},
        "outcome": outcome,
        "baseline_evidence": baseline,
        "shadow": (
            {
                "conclusion": shadow.get("conclusion") if shadow else None,
                "failures": shadow_failures,
            }
            if shadow or shadow_failures
            else None
        ),
        "gaps": gaps,
        "missing_checks": missing,
        "unverified_jobs": unverified,
        "plan": asdict(plan) if plan is not None else None,
        "failures": observations,
        "windows": _timing(
            job_rows,
            plan,
            partitions,
            record.get("run_started_at") if record["attempt"] > 1 else None,
        ),
    }


def replay_attempts(records: list[dict]) -> dict:
    """Return JSON-ready predictions and costs. One CI run attempt identifies one observation."""
    scenarios = load_scenarios()
    partitions = {s: set(product_e2e_partition(scenarios, s)) for s in PRODUCT_E2E_STAGES}
    records = _rows(records, "attempts")
    for row in records:
        for field in ("pr", "run_id", "attempt"):
            value = row.get(field)
            if type(value) is not int or value < 1:
                raise ValueError(f"{field} must be a positive integer")
    attempts = [_replay(r, partitions) for r in _distinct(records, "run_id", "attempt")]
    results = Counter(f["result"] for a in attempts for f in a["failures"])
    return {
        "attempts": attempts,
        "totals": {
            "prs": len({a["pr"] for a in attempts}),
            "attempts": len(attempts),
            "gaps": dict(Counter(gap for a in attempts for gap in a["gaps"])),
            "modes": dict(Counter(a["plan"]["mode"] if a["plan"] else "unknown" for a in attempts)),
            "duplicate_records": len(records) - len(attempts),
            "outcomes": dict(Counter(a["outcome"] for a in attempts)),
            "failures": {key: results[key] for key in RESULTS},
            **{key: sum(a["windows"][key] for a in attempts) for key in TIME_FIELDS},
            "timing": dict(Counter(j["timing"] for a in attempts for j in a["windows"]["jobs"])),
            "measured_shadow_jobs": sum(
                j["treatment"] == "shadow" and j["timing"] == "measured"
                for a in attempts
                for j in a["windows"]["jobs"]
            ),
            "unknown_job_treatment": sum(
                j["treatment"] == "unknown" for a in attempts for j in a["windows"]["jobs"]
            ),
        },
    }


def _plan_summary(attempt: dict) -> list[str]:
    lines = ["### 本次 PR 的预测", ""]
    plan = attempt["plan"]
    if plan is None:
        lines.append("变更范围缺少完整证据，无法生成预测。")
    else:
        mode = "专项预测" if plan["mode"] == "scoped" else "全量回退"
        candidate = "包含候选构建" if plan["candidate"] else "执行源码包契约检查"
        lines.extend((f"{mode}，{candidate}。", ""))
        # Render only planner-owned identifiers. Raw paths and job logs remain in JSON.
        for field, label in (
            ("stages", "CI 阶段"),
            ("codeql", "CodeQL 语言"),
            ("scenarios", "产品 E2E 场景"),
            ("prepare_scenarios", "prepare 冒烟场景"),
        ):
            values = plan[field]
            count = f"{len(values)} 项"
            if values and plan["mode"] == "scoped":
                count += " · " + "、".join(f"`{value}`" for value in values)
            lines.append(f"- {label}（{count}）")
    if attempt.get("baseline_policy") == "legacy_full":
        lines.extend(("", "基线版本尚无影响分析规则，本次采用原有全量计划。"))
    evidence = attempt["baseline_evidence"]
    if evidence["source"] == "required_job":
        lines.extend(("", f"现行门禁 `required` 的实际结论为 `{evidence['conclusion']}`。"))
    if "no_final_run_conclusion" in attempt["gaps"]:
        lines.extend(("", "采集时整个 workflow 尚无最终结论。分钟小计覆盖已完成且可计量的 job。"))
    elif "run_required_conclusion_mismatch" in attempt["gaps"]:
        lines.extend(("", f"整个 workflow 的最终结论为 `{attempt['conclusion']}`。"))
    if attempt["shadow"] and attempt["shadow"]["conclusion"] is None:
        lines.extend(("", "影子 job 自身的结论和耗时待运行结束后刷新。"))
    return [*lines, ""]


def markdown_summary(report: dict) -> str:
    totals = report["totals"]
    failures = totals["failures"]
    timings = totals["timing"]
    missing = sum(
        timings.get(key, 0)
        for key in ("unknown_runner", "incomplete_time", "invalid_time", "unknown_assignment")
    )
    overhead = (
        f"已测得影子 job 另耗 {totals['shadow_seconds'] / 60:.2f} 分钟。"
        if totals["measured_shadow_jobs"]
        else "影子 job 的额外开销尚无可计量样本。"
    )
    return "\n".join(
        (
            "## PR 影响分析影子回放",
            "",
            *(_plan_summary(report["attempts"][0]) if len(report["attempts"]) == 1 else []),
            f"共 {totals['prs']} 个 PR、{totals['attempts']} 次 CI 尝试。"
            f"其中专项预测 {totals['modes'].get('scoped', 0)} 次，全量回退 {totals['modes'].get('full', 0)} 次。"
            f"完整成功且无失败证据 {totals['outcomes'].get('success_no_failure_evidence', 0)} 次。"
            "成功样本只能用于成本估算。",
            "",
            "| 专项命中 | 全量等价覆盖 | 潜在漏检 | 归因不明 | 基础设施 | 上游派生 | 取消的 job |",
            "| ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
            "| " + " | ".join(str(failures[key]) for key in RESULTS) + " |",
            "",
            f"可计量 Windows 基线小计 {totals['baseline_seconds'] / 60:.2f} runner 分钟，"
            f"其中预计可省 {totals['removable_seconds'] / 60:.2f} 分钟。"
            f"{overhead}",
            f"重跑沿用的 {timings.get('carried_forward', 0)} 个 job 不重复累计。"
            f"{missing} 个 job 的平台、分配或起止时间无法计量，"
            f"{totals['gaps'].get('missing_baseline_jobs', 0)} 次尝试缺少基线 job，"
            f"{totals['unknown_job_treatment']} 个 job 无法预测是否保留。"
            "仅累计已结束的整 job 执行时间，混合分片按全额保留。",
            "",
        )
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--json-report", type=Path, required=True)
    parser.add_argument("--github-summary", type=Path)
    args = parser.parse_args(argv)
    payload = json.loads(args.input.read_text(encoding="utf-8-sig"))
    records = payload["attempts"] if isinstance(payload, dict) else payload
    report = replay_attempts(records)
    if isinstance(payload, dict):
        report["collection"] = {key: value for key, value in payload.items() if key != "attempts"}
    args.json_report.parent.mkdir(parents=True, exist_ok=True)
    args.json_report.write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    if args.github_summary:
        args.github_summary.parent.mkdir(parents=True, exist_ok=True)
        with args.github_summary.open("a", encoding="utf-8") as stream:
            stream.write(markdown_summary(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
