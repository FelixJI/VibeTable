"""Re-evaluate PR shadow artifacts under the current policy without executing PR code."""

from __future__ import annotations

import argparse
import io
import json
import os
import subprocess
import zipfile
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from statistics import median

from qa.ci_impact import fallback_paths
from qa.ci_impact_observe import refresh_attempt
from qa.ci_impact_replay import markdown_summary, replay_attempts


def _pages(endpoint: str, key: str) -> list[dict]:
    pages = json.loads(subprocess.check_output(["gh", "api", "--paginate", "--slurp", endpoint]))
    rows = [item for page in pages for item in page[key]]
    if not pages or pages[0]["total_count"] != len(rows):
        raise ValueError(f"incomplete GitHub response for {key}")
    return rows


def read_sample(data: bytes, repo: str, run: dict, attempt: int) -> dict:
    # Artifacts are untrusted. Never extract files or let them select an API endpoint.
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        files = [item for item in archive.infolist() if item.filename == "attempts.json"]
        if len(files) != 1 or files[0].file_size > 2_000_000:
            raise ValueError("missing, ambiguous or oversized attempts.json")
        rows = json.loads(archive.read(files[0]))
    if not isinstance(rows, list) or len(rows) != 1 or not isinstance(rows[0], dict):
        raise ValueError("expected one recorded attempt")
    row = rows[0]
    expected = {
        "repository": repo,
        "run_id": run["id"],
        "attempt": attempt,
        "head_sha": run["head_sha"],
    }
    if any(row.get(k) != v for k, v in expected.items()) or row.get("files_complete") is not True:
        raise ValueError("artifact does not match workflow run")
    # Validate the path and identity schema before using this sample in a larger batch.
    sample = {
        **expected,
        **{k: row[k] for k in ("pr", "base_sha", "merge_sha", "base_ref", "files", "release_pr")},
    }
    if (
        type(sample["pr"]) is not int
        or sample["pr"] < 1
        or not isinstance(sample["base_ref"], str)
        or not isinstance(sample["files"], list)
        or not all(isinstance(path, str) and path for path in sample["files"])
        or not isinstance(sample["release_pr"], bool)
    ):
        raise ValueError("invalid PR evidence")
    sample["files_complete"] = True
    if row.get("baseline_policy") == "legacy_full":
        sample["baseline_policy"] = "legacy_full"
    return sample


def collect_window(repo: str, since: datetime) -> tuple[list[dict], list[dict]]:
    root = f"repos/{repo}/actions"
    runs = _pages(
        f"{root}/workflows/ci.yml/runs?event=pull_request&status=completed"
        f"&created=%3E%3D{since.strftime('%Y-%m-%dT%H:%M:%SZ')}&per_page=100",
        "workflow_runs",
    )
    runs = [r for r in runs if r["conclusion"] != "skipped"]
    records, gaps = [], []
    requests = []
    for attempt in range(1, max((r["run_attempt"] for r in runs), default=0) + 1):
        name = f"ci-impact-shadow-{attempt}"
        artifacts = _pages(f"{root}/artifacts?name={name}&per_page=100", "artifacts")
        by_run = {a["workflow_run"]["id"]: a for a in artifacts if a["name"] == name}
        for run in runs:
            if run["run_attempt"] < attempt:
                continue
            requests.append((run, attempt, by_run.get(run["id"])))

    def fetch(request: tuple[dict, int, dict | None]) -> tuple[dict | None, dict | None]:
        run, attempt, item = request
        try:
            if not item or item["expired"] or item["size_in_bytes"] > 2_000_000:
                raise ValueError("missing, expired or oversized artifact")
            # Transport errors may contain signed redirect URLs. Keep only the exit status.
            data = subprocess.check_output(
                ["gh", "api", f"{root}/artifacts/{int(item['id'])}/zip"],
                stderr=subprocess.PIPE,
                timeout=90,
            )
            sample = read_sample(data, repo, run, attempt)
            return refresh_attempt(sample), None
        except (
            ValueError,
            KeyError,
            TypeError,
            zipfile.BadZipFile,
            subprocess.SubprocessError,
        ) as exc:
            return None, {"run_id": run["id"], "attempt": attempt, "error": str(exc)}

    with ThreadPoolExecutor(max_workers=3) as pool:
        for record, gap in pool.map(fetch, requests):
            if record:
                records.append(record)
            if gap:
                gaps.append(gap)
    return records, gaps


def performance(report: dict) -> dict:
    """Keep runner cost, elapsed time and estimates on distinct denominators."""
    reasons, paths, last, cancelled = Counter(), Counter(), Counter(), Counter()
    timings = defaultdict(list)
    latest_by_pr = {}
    failures = set()
    cancelled_gates = Counter()
    recovered = []
    for row in sorted(report["attempts"], key=lambda a: (a["run_id"], a["attempt"])):
        plan = row["plan"]
        if plan and plan["mode"] == "full":
            if row.get("release_pr"):
                reasons["发布 PR"] += 1
            elif row.get("baseline_policy") == "legacy_full":
                reasons["旧策略"] += 1
            elif not row["files"]:
                reasons["无路径"] += 1
            else:
                fallback = fallback_paths(row["files"])
                reasons.update(set(fallback.values()))
                paths.update(fallback.keys())
        jobs = [
            j
            for j in row["windows"]["jobs"]
            if j["timing"] == "measured" and j["treatment"] != "shadow"
        ]
        if not jobs:
            continue
        by_name = {j["job"]: j for j in jobs}
        start = min(datetime.fromisoformat(j["started_at"]) for j in jobs)
        if row.get("run_started_at"):
            started = datetime.fromisoformat(row["run_started_at"])
            if started.tzinfo and started <= start:
                start = started
        done = {j["job"]: datetime.fromisoformat(j["completed_at"]) for j in jobs}
        cancelled_run = row.get("conclusion") == "cancelled"
        if cancelled_run:
            cancelled_gates[row["baseline_evidence"]["conclusion"] or "unknown"] += 1
        for job in jobs:
            name = job["job"]
            key = (row["run_id"], name)
            if job["conclusion"] == "failure":
                failures.add(key)
            elif job["conclusion"] == "success" and key in failures:
                recovered.append({"run_id": row["run_id"], "attempt": row["attempt"], "job": name})
                failures.remove(key)
            if cancelled_run and job["conclusion"] in {"success", "failure"}:
                cancelled[name] += 1
        if row["attempt"] != 1:
            continue
        quick = by_name.get("quick")
        if quick and quick["conclusion"] in {"success", "failure"}:
            timings["quick"].append((done["quick"] - start).total_seconds())
        failed = [
            done[j["job"]] for j in jobs if j["conclusion"] == "failure" and j["job"] != "required"
        ]
        if failed:
            timings["first_failure"].append((min(failed) - start).total_seconds())
        if (
            row["outcome"] != "success_no_failure_evidence"
            or row["gaps"]
            or "required" not in done
            or any(
                j["timing"] not in {"measured", "skipped"} and j["treatment"] != "shadow"
                for j in row["windows"]["jobs"]
            )
        ):
            continue
        elapsed = (done["required"] - start).total_seconds()
        timings["required"].append(elapsed)
        cohort = "with_quick" if quick else "before_quick"
        timings[f"{cohort}.required"].append(elapsed)
        timings[f"{cohort}.runner"].append(row["windows"]["baseline_seconds"])
        race_seconds = [j["seconds"] for j in jobs if j["job"].startswith("shard (race-")]
        if race_seconds:
            timings[f"{cohort}.slowest_race"].append(max(race_seconds))
        upstream = {name: end for name, end in done.items() if name != "required"}
        if upstream:
            last[max(upstream, key=upstream.__getitem__)] += 1
        # Counterfactual only. Even if every race shard moved earlier by the whole
        # prepare duration, other shards and CodeQL would still gate required.
        if "prepare" in by_name:
            shift = timedelta(seconds=by_name["prepare"]["seconds"])
            earliest = max(
                end - shift if name.startswith("shard (race-") else end
                for name, end in upstream.items()
            )
            timings["ideal_race_savings"].append(
                (max(upstream.values()) - earliest).total_seconds()
            )
        for name, job in by_name.items():
            if name.startswith("shard (") and "prepare" in done:
                wait = (datetime.fromisoformat(job["started_at"]) - done["prepare"]).total_seconds()
                if wait >= 0:
                    timings["shard_wait"].append(wait)
            if name.startswith("shard (race-") or name == "prepare":
                timings[name].append(job["seconds"])
        if not row.get("release_pr") and quick:
            latest_by_pr[row["pr"]] = (start, row["windows"]["baseline_seconds"], quick["seconds"])
    # Keep one measured quick check per PR plus one representative full gate per active day.
    batches = defaultdict(list)
    for start, full_cost, quick_seconds in latest_by_pr.values():
        batches[start.astimezone(UTC).date()].append((full_cost, quick_seconds))
    estimate = 0.0
    for rows in batches.values():
        full, quick_cost = zip(*rows, strict=True)
        estimate += sum(full) - sum(quick_cost) - sum(full) / len(full)
    return {
        "fallback_attempts_by_reason": dict(reasons.most_common()),
        "fallback_attempts_by_path": dict(paths.most_common()),
        "last_before_required": dict(last.most_common()),
        "completed_in_cancelled_runs": dict(cancelled.most_common()),
        "required_in_cancelled_runs": dict(cancelled_gates),
        "passed_on_rerun": recovered,
        "seconds": {k: {"n": len(v), "median": median(v)} for k, v in timings.items()},
        "batch": {
            "days": len(batches),
            "attempts": sum(map(len, batches.values())),
            "estimated_savings_seconds": estimate if batches else None,
        },
    }


def summary(report: dict) -> str:
    p = report["performance"]
    lines = [
        f"## CI 性能与门禁评估（缺少 {len(report['unavailable'])} 次采集）",
        "",
        markdown_summary(report),
        "首轮可计量样本用于快速反馈和首次失败。完整成功样本用于 required、分片等待和上游耗时。",
        "before_quick 和 with_quick 按有无快速层分组。runner 为整轮累计，slowest_race 为最慢分片。",
        "ideal_race_savings 仅模拟 race 无需候选、整体提前一个 prepare 时长时的墙钟上限。",
        "",
        "| 指标 | 样本数 | 中位分钟 |",
        "|---|---:|---:|",
    ]
    for name, metric in sorted(p["seconds"].items()):
        lines.append(f"| {name} | {metric['n']} | {metric['median'] / 60:.2f} |")
    gates = p["required_in_cancelled_runs"]
    lines.extend(
        [
            "",
            f"取消运行中 required 成功 {gates.get('success', 0)} 次，失败 {gates.get('failure', 0)} 次。",
            "",
            "全量回退原因按尝试去重，同一尝试可能有多个原因。",
        ]
    )
    for reason, count in p["fallback_attempts_by_reason"].items():
        lines.append(f"- {reason} {count} 次")
    lines.append(
        f"- 同轮失败后重跑通过的 job 共 {len(p['passed_on_rerun'])} 个，不能据此断定测试不稳定。"
    )
    batch = p["batch"]
    if batch["days"]:
        lines.append(
            f"- 按 UTC 日合批模拟覆盖 {batch['days']} 天、{batch['attempts']} 次普通 PR，预计节省 {batch['estimated_savings_seconds'] / 60:.1f} runner 分钟。"
        )
    else:
        lines.append("- 缺少快速检查实测成本，暂不预测合批净收益。")
    return "\n".join(lines) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path)
    parser.add_argument("--output-dir", type=Path, default=Path("build/ci-impact-history"))
    args = parser.parse_args()
    args.output_dir.mkdir(parents=True, exist_ok=True)
    if args.input:
        data = json.loads(args.input.read_text(encoding="utf-8-sig"))
        if isinstance(data, list):
            data = {"attempts": data}
    else:
        since = datetime.now(UTC) - timedelta(days=30)
        records, gaps = collect_window(os.environ["GITHUB_REPOSITORY"], since)
        data = {"attempts": records, "unavailable": gaps, "since": since.isoformat()}
        (args.output_dir / "history.json").write_text(
            json.dumps(data, ensure_ascii=False), encoding="utf-8"
        )
    report = replay_attempts(data["attempts"])
    report["unavailable"] = data.get("unavailable", [])
    report["performance"] = performance(report)
    (args.output_dir / "report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    result = summary(report)
    (args.output_dir / "summary.md").write_text(result, encoding="utf-8")
    print(result)
    if output := os.environ.get("GITHUB_STEP_SUMMARY"):
        with Path(output).open("a", encoding="utf-8") as stream:
            stream.write(result)
    return int(not data["attempts"] and bool(report["unavailable"]))


if __name__ == "__main__":
    raise SystemExit(main())
