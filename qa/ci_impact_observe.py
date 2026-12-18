"""Collect read-only evidence for the shadow plan of one pull-request run attempt."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

from qa.ci_impact_replay import SHADOW_JOB, markdown_summary, replay_attempts
from qa.release_eligibility import LANE_STAGES, PRODUCT_E2E_STAGES

OUTPUT = Path("build/ci-impact-shadow")
STAGE_FAILURE = re.compile(r"^CI_LANE_STAGE_FAILED ([a-z0-9-]+)$")
SCENARIO_FAILURE = re.compile(r"^\[product-e2e\] scenario ([\w-]+) failed(?:\s|$)")


def changed_paths(base: str, head: str, merge: str) -> list[str]:
    if not all(re.fullmatch("[0-9a-f]{40}", sha) for sha in (base, head, merge)):
        raise ValueError("invalid event commit")
    parents = subprocess.check_output(["git", "show", "-s", "--format=%P", merge], text=True)
    if parents.split() != [base, head]:
        raise ValueError("merge preview parents differ from the pull request event")
    # Disabling rename detection returns both sides; NUL separators preserve filenames.
    paths: set[str] = set()
    for revision in (f"{base}...{head}", f"{base}..{merge}"):
        diff = subprocess.check_output(
            ["git", "diff", "--name-only", "--no-renames", "-z", revision, "--"]
        )
        paths.update(path.decode("utf-8") for path in diff.split(b"\0") if path)
    return sorted(paths)


def failure_details(job: dict, repo: str) -> list[dict[str, str]]:
    name = job["name"]
    failed_steps = [s["name"] for s in job["steps"] if s.get("conclusion") == "failure"]
    detail = {"job": name, "detail": ", ".join(failed_steps) or "job failed without step details"}
    if name == "required" and failed_steps == ["Fail closed on orchestration errors"]:
        return [{**detail, "kind": "upstream"}]
    if name == "quick" and failed_steps == ["Check source contracts and static analysis"]:
        return [{**detail, "stage": "quick"}]
    if name.startswith("CodeQL (") and failed_steps == ["Analyze"]:
        return [{**detail, "stage": "codeql"}]
    shard = re.fullmatch(r"shard \(([\w-]+)(?:, [^)]*)?\)", name)
    prepare_step = "Build immutable candidate after pre-release gates"
    target_step = prepare_step if name == "prepare" else "Verify immutable candidate lane"
    if (not shard and name != "prepare") or target_step not in failed_steps:
        return [detail]
    result = subprocess.run(
        ["gh", "api", f"repos/{repo}/actions/jobs/{int(job['id'])}/logs"],
        capture_output=True,
        check=False,
    )
    if result.returncode:
        return [{**detail, "detail": f"{detail['detail']}; job log unavailable"}]
    messages = [
        line.partition(" ")[2]
        for line in result.stdout.decode("utf-8", errors="replace").splitlines()
    ]
    if name == "prepare":
        # Bind the failed child command, since building the package can also fail in this step.
        if not any(
            m.startswith("[FAIL]")
            and "qa/product_acceptance.py" in m
            and "'--capability', 'release.smoke'" in m
            for m in messages
        ):
            return [detail]
        stage = "release.smoke"
    else:
        allowed = LANE_STAGES.get(shard[1], ()) if shard else ()
        failed = {
            m[1] for line in messages if (m := STAGE_FAILURE.fullmatch(line)) and m[1] in allowed
        }
        if len(failed) != 1:
            return [detail]
        stage = failed.pop()
    evidence = [{**detail, "stage": stage}]
    if stage in (*PRODUCT_E2E_STAGES, "release.smoke"):
        # Match a failed scenario and its own diagnostic. A previously completed stage may
        # contain nested product runs, and infrastructure failures can share a product shard.
        if stage != "release.smoke":
            start = f"CI_LANE_STAGE_BEGIN {stage}"
            messages = messages[messages.index(start) + 1 :] if start in messages else []
        failed_ids = {m[1] for line in messages if (m := SCENARIO_FAILURE.match(line))}
        codes = {}
        for line in messages:
            match = re.match(r"^\s*- ([\w-]+): ([A-Z][A-Z0-9_]+)\b", line)
            if match and match[1] in failed_ids:
                codes[match[1]] = match[2]
        if failed_ids:
            evidence = []
            for scenario in sorted(failed_ids):
                code = codes.get(scenario)
                item = {**detail, "stage": stage}
                if code:
                    item.update(scenario=scenario, detail=f"{target_step}: {code}")
                    if code == "E2E_INFRASTRUCTURE_FAILED":
                        item["kind"] = "infrastructure"
                else:
                    item["detail"] = f"{target_step}: {scenario} 缺少失败诊断"
                evidence.append(item)
    # More than one failing step can represent independent problems.
    if len(failed_steps) > 1:
        evidence.append(
            {
                "job": name,
                "detail": ", ".join(s for s in failed_steps if s != target_step),
            }
        )
    return evidence


def refresh_attempt(record: dict) -> dict:
    repo, run_id, attempt = record["repository"], record["run_id"], record["attempt"]
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo) or min(run_id, attempt) < 1:
        raise ValueError("invalid Actions run identity")
    endpoint = f"repos/{repo}/actions/runs/{int(run_id)}/attempts/{int(attempt)}"
    metadata = json.loads(subprocess.check_output(["gh", "api", endpoint]))
    if (metadata["id"], metadata["run_attempt"], metadata["head_sha"], metadata["event"]) != (
        run_id,
        attempt,
        record["head_sha"],
        "pull_request",
    ):
        raise ValueError("GitHub attempt does not match the recorded PR head")
    pages = json.loads(
        subprocess.check_output(
            ["gh", "api", "--paginate", "--slurp", endpoint + "/jobs?per_page=100"]
        )
    )
    jobs = [job for page in pages for job in page["jobs"]]
    if not pages or len(jobs) != pages[0]["total_count"]:
        raise ValueError("incomplete GitHub jobs response")
    failures = []
    for job in jobs:
        if job["run_id"] != run_id or job["run_attempt"] != attempt:
            raise ValueError("job belongs to a different run or attempt")
        if job["conclusion"] == "failure" and job["name"] != SHADOW_JOB:
            failures.extend(failure_details(job, repo))
    fields = (
        "id",
        "name",
        "started_at",
        "completed_at",
        "status",
        "conclusion",
        "labels",
        "runner_id",
        "runner_name",
        "html_url",
    )
    gate = [job for job in jobs if job["name"] == "required" and job.get("status") == "completed"]
    return {
        **record,
        "conclusion": metadata["conclusion"],
        "run_started_at": metadata.get("run_started_at"),
        "baseline_conclusion": gate[0]["conclusion"] if len(gate) == 1 else None,
        "jobs": [{key: job.get(key) for key in fields} for job in jobs],
        "failures": failures,
    }


def collect(event: dict, *, repo: str, run_id: int, attempt: int, merge: str) -> dict:
    pr = event["pull_request"]
    base, head = pr["base"]["sha"], pr["head"]["sha"]
    return refresh_attempt(
        {
            "repository": repo,
            "pr": pr["number"],
            "run_id": run_id,
            "attempt": attempt,
            "base_sha": base,
            "head_sha": head,
            "merge_sha": merge,
            "base_ref": pr["base"]["ref"],
            "release_pr": pr["head"]["ref"] == "automation/release",
            "files": changed_paths(base, head, merge),
            "files_complete": True,
            "url": f"https://github.com/{repo}/actions/runs/{run_id}/attempts/{attempt}",
        }
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--legacy-full",
        action="store_true",
        help="base predates the shadow policy; compare the full gate",
    )
    parser.add_argument(
        "--refresh", type=Path, help="refresh final GitHub job times for a saved attempts.json"
    )
    parser.add_argument("--output-dir", type=Path, default=OUTPUT)
    args = parser.parse_args()
    if args.refresh and args.legacy_full:
        parser.error("a saved attempt retains its original policy")
    if args.refresh:
        records = [
            refresh_attempt(row) for row in json.loads(args.refresh.read_text(encoding="utf-8"))
        ]
    else:
        records = [
            collect(
                json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8")),
                repo=os.environ["GITHUB_REPOSITORY"],
                run_id=int(os.environ["GITHUB_RUN_ID"]),
                attempt=int(os.environ["GITHUB_RUN_ATTEMPT"]),
                merge=os.environ["GITHUB_SHA"],
            )
        ]
    if args.legacy_full:
        records[0]["baseline_policy"] = "legacy_full"
    report = replay_attempts(records)
    args.output_dir.mkdir(parents=True, exist_ok=True)
    (args.output_dir / "attempts.json").write_text(
        json.dumps(records, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (args.output_dir / "comparison.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    summary = markdown_summary(report)
    print(summary)
    if summary_path := os.environ.get("GITHUB_STEP_SUMMARY"):
        with Path(summary_path).open("a", encoding="utf-8") as stream:
            stream.write(summary + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
