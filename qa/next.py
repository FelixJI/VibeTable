#!/usr/bin/env python3
"""Cross-stack CI gate with real PocketBase sidecar verification."""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from threading import Event

try:
    from qa import handoff as handoff_gate
    from qa import release_candidate
    from qa.release_eligibility import (
        LANE_STAGES,
        RACE_LANES,
        REQUIRED_STAGES,
        product_e2e_partition,
    )
except ModuleNotFoundError:  # pragma: no cover - direct ``python qa/next.py``
    import handoff as handoff_gate  # type: ignore[no-redef]
    import release_candidate  # type: ignore[no-redef]
    from release_eligibility import (  # type: ignore[no-redef]
        LANE_STAGES,
        RACE_LANES,
        REQUIRED_STAGES,
        product_e2e_partition,
    )

from qa.go_test_schedule import (
    is_windows_tempdir_cleanup_flake as _is_windows_tempdir_cleanup_flake,
)
from qa.product_scenario_manifest import load_scenarios
from scripts import automation_project
from scripts.build_next import resolve_go

REPO_ROOT = Path(__file__).resolve().parents[1]
SIDECAR_DIR = REPO_ROOT / "sidecar"
WEB_GRID_DIR = REPO_ROOT / "desktop" / "web-grid"
DESKTOP_SLN = REPO_ROOT / "desktop" / "VibeTable.Desktop.sln"
PROJECT_CONFIG = REPO_ROOT / ".ci" / "project.json"
DEV_LAUNCHER = REPO_ROOT / "scripts" / "dev.py"
SIDECAR_MATRIX = REPO_ROOT / "tests" / "integration" / "packaged_sidecar_matrix.py"
FAULT_INJECTION = REPO_ROOT / "qa" / "fault_injection.py"
GO_FORMAT_CHECK = REPO_ROOT / "qa" / "go_format_check.py"
E2E_SMOKE = REPO_ROOT / "tests" / "e2e" / "test_next_readonly_smoke.py"
UPGRADE_SMOKE = REPO_ROOT / "tests" / "integration" / "test_upgrade_activation_smoke.py"

STAGES = REQUIRED_STAGES
# Fixed single-letter evidence roots keep the deepest product scenario paths
# below the legacy Windows MAX_PATH boundary; one letter per product E2E lane.
PRODUCT_E2E_EVIDENCE_DIRS = {
    "product-e2e": "p",
    "product-e2e-data-io": "d",
    "product-e2e-file-io": "f",
}
DEFAULT_STAGE_TIMEOUT_SECONDS = 15 * 60
STAGE_TIMEOUT_SECONDS = {
    "fault-injection": 30 * 60,
    "product-e2e": 30 * 60,
    "product-e2e-data-io": 30 * 60,
    "product-e2e-file-io": 30 * 60,
    "runtime-baseline": 10 * 60,
}
RACE_COMMAND_TIMEOUT_SECONDS = 7 * 60
RACE_LONG_COMMAND_TIMEOUT_SECONDS = 16 * 60
RACE_LONG_TEST_TIMEOUT = "15m"
RACE_BINARY_DIR = REPO_ROOT / "build" / "qa" / "race-tests"
# Formula wall-clock budgets must not compete with unrelated race processes.
# Race lanes remain parallel on separate runners; each lane retains every test.
RACE_PACKAGE_WORKERS = 1
# Candidate-bound timings from PR runs 31102199882 and 40245371188. They only
# guide scheduling; undiscovered ordinary packages fall back to weight one.
RACE_PACKAGE_SECONDS = {
    "github.com/vibetable/vibetable/sidecar/cmd/vibetable-pb": 50.641,
    "github.com/vibetable/vibetable/sidecar/internal/app": 3124.301,
    "github.com/vibetable/vibetable/sidecar/internal/attachments": 9.610,
    "github.com/vibetable/vibetable/sidecar/internal/audit": 9.687,
    "github.com/vibetable/vibetable/sidecar/internal/auditledger": 11.735,
    "github.com/vibetable/vibetable/sidecar/internal/auth": 4.828,
    "github.com/vibetable/vibetable/sidecar/internal/autodateobs": 0.641,
    "github.com/vibetable/vibetable/sidecar/internal/backupreceipt": 7.219,
    "github.com/vibetable/vibetable/sidecar/internal/buildinfo": 6.407,
    "github.com/vibetable/vibetable/sidecar/internal/computed": 0.812,
    "github.com/vibetable/vibetable/sidecar/internal/config": 11.234,
    "github.com/vibetable/vibetable/sidecar/internal/conflict": 21.250,
    "github.com/vibetable/vibetable/sidecar/internal/contracts": 11.141,
    "github.com/vibetable/vibetable/sidecar/internal/contracts/v2": 9.640,
    "github.com/vibetable/vibetable/sidecar/internal/fieldchange": 185.797,
    "github.com/vibetable/vibetable/sidecar/internal/fieldprojection": 7.000,
    "github.com/vibetable/vibetable/sidecar/internal/fieldresource": 0.875,
    "github.com/vibetable/vibetable/sidecar/internal/fieldvalue": 12.797,
    "github.com/vibetable/vibetable/sidecar/internal/filehistory": 236.110,
    "github.com/vibetable/vibetable/sidecar/internal/formula": 28.422,
    "github.com/vibetable/vibetable/sidecar/internal/health": 5.172,
    "github.com/vibetable/vibetable/sidecar/internal/importvalue": 7.797,
    "github.com/vibetable/vibetable/sidecar/internal/jobs": 13.812,
    "github.com/vibetable/vibetable/sidecar/internal/launch": 8.094,
    "github.com/vibetable/vibetable/sidecar/internal/lookup": 15.891,
    "github.com/vibetable/vibetable/sidecar/internal/metadata": 10.906,
    "github.com/vibetable/vibetable/sidecar/internal/mutation": 28.031,
    "github.com/vibetable/vibetable/sidecar/internal/objectrepo": 122.390,
    "github.com/vibetable/vibetable/sidecar/internal/productrow": 5.469,
    "github.com/vibetable/vibetable/sidecar/internal/protocolv2": 8.203,
    "github.com/vibetable/vibetable/sidecar/internal/query": 25.313,
    "github.com/vibetable/vibetable/sidecar/internal/queryschema": 10.406,
    "github.com/vibetable/vibetable/sidecar/internal/realtime": 9.844,
    "github.com/vibetable/vibetable/sidecar/internal/relation": 9.235,
    "github.com/vibetable/vibetable/sidecar/internal/replica": 35.516,
    "github.com/vibetable/vibetable/sidecar/internal/restore": 8.547,
    "github.com/vibetable/vibetable/sidecar/internal/retention": 20.906,
    "github.com/vibetable/vibetable/sidecar/internal/schema": 29.812,
    "github.com/vibetable/vibetable/sidecar/internal/schema/v2": 25.312,
    "github.com/vibetable/vibetable/sidecar/internal/schemaapi": 9.422,
    "github.com/vibetable/vibetable/sidecar/internal/snapshot": 22.078,
    "github.com/vibetable/vibetable/sidecar/internal/snapshotpkg": 33.968,
    "github.com/vibetable/vibetable/sidecar/internal/startup": 9.032,
    "github.com/vibetable/vibetable/sidecar/internal/workspacedb": 11.765,
    "github.com/vibetable/vibetable/sidecar/internal/workspacev2": 800.191,
    "github.com/vibetable/vibetable/sidecar/internal/writecoordinator": 17.344,
    "github.com/vibetable/vibetable/sidecar/migrations": 99.656,
    "github.com/vibetable/vibetable/sidecar/tests/integration": 1566.266,
}
RACE_SPLIT_PACKAGES = frozenset(
    {
        "github.com/vibetable/vibetable/sidecar/internal/app",
        "github.com/vibetable/vibetable/sidecar/internal/workspacev2",
        "github.com/vibetable/vibetable/sidecar/tests/integration",
    }
)
RACE_LONG_TEST_WEIGHT = 10.0
RACE_LONG_TESTS = frozenset(
    {
        # Seven independent PocketBase schema fixtures exceed 5m under race instrumentation.
        "TestDeliveryGuardNativePlanIdentityAndScope",
        "TestFormulaBackfillScaleCancelsResumesWithoutDuplicateAudit",
        "TestMutationKernelOneThousandOperationsCommitOrFullyRollback",
        "TestQueryPortPagesFiltersAndSortsTwentyFiveThousandRows",
        # Ten isolated reversal fixtures also exceed 5m on Windows race runners.
        "TestReversalNativeSnapshotsDraftsAndSameTransaction",
    }
)
TIMEOUT_RETURNCODE = 124
WINDOWS_TEMPDIR_CLEANUP_MAX_ATTEMPTS = 3
QA_TEMP_PARENT_ENV = "VIBETABLE_QA_TEMP_PARENT"
QA_RUN_TEMP_DIR: Path | None = None
PRODUCT_E2E_EVIDENCE_FILES = (
    "host-stderr.log",
    "host-stdout.log",
    "launch.json",
    "process-network-observations.json",
    "runner-stderr.log",
    "runner-stdout.log",
)
# Closed-set S35 audit-drain projection; anything else fails closed.
AUDIT_DRAIN_EVENT = "snapshot.freeze.audit.drain.returned"
AUDIT_DRAIN_SOURCES = frozenset({"business", "file"})
AUDIT_DRAIN_PHASES = frozenset({"pending", "append", "ack", "between_records", "completed"})
AUDIT_DRAIN_NON_NEGATIVE_INT_FIELDS = frozenset(
    {
        "appended",
        "duplicates",
        "acknowledged",
        "pendingCalls",
        "appendCalls",
        "ackCalls",
        "pbReadWaitCount",
        "pbWriteWaitCount",
    }
)
AUDIT_DRAIN_SIGNED_INT_FIELDS = frozenset({"pbReadInUseDelta", "pbWriteInUseDelta"})
AUDIT_DRAIN_NON_NEGATIVE_NUMBER_FIELDS = frozenset(
    {
        "pendingMs",
        "appendMs",
        "appendMaxMs",
        "ackMs",
        "pbReadWaitMs",
        "pbWriteWaitMs",
    }
)
AUDIT_DRAIN_MAXIMUM_ENTRIES = 64
AUDIT_DRAIN_MAXIMUM_TEXT_LENGTH = 160
# Mirror the C# validator's int64 range so archived integers stay in contract.
AUDIT_DRAIN_INT64_MINIMUM = -(2**63)
AUDIT_DRAIN_INT64_MAXIMUM = 2**63 - 1
REPLICA_E2E_PHASES = ("seed", "fork", "resolve", "reopen")
REPLICA_E2E_HOSTS = ("left", "right")
REPLICA_E2E_HOST_EVIDENCE_FILES = ("stage-result.json", "lifecycle.json", "readiness.json")


def _qa_temp_dir() -> Path:
    """Return this invocation's secure, short-lived QA workspace."""

    global QA_RUN_TEMP_DIR
    if QA_RUN_TEMP_DIR is None:
        # Several real tests add pytest, backup, timestamp and previous-install
        # segments below this root. A short system location avoids legacy
        # Windows MAX_PATH failures; mkdtemp also creates it exclusively. An
        # outer QA process exports its original parent so nested gate tests
        # create a sibling instead of recursively nesting under TMP.
        parent = Path(os.environ.get(QA_TEMP_PARENT_ENV, tempfile.gettempdir())).resolve()
        if not parent.is_dir():
            raise RuntimeError(f"QA temporary parent does not exist: {parent}")
        QA_RUN_TEMP_DIR = Path(tempfile.mkdtemp(prefix="vtqa-", dir=parent))
    return QA_RUN_TEMP_DIR


def _cleanup_qa_temp_dir() -> None:
    global QA_RUN_TEMP_DIR
    if QA_RUN_TEMP_DIR is None:
        return
    shutil.rmtree(QA_RUN_TEMP_DIR)
    QA_RUN_TEMP_DIR = None


@dataclass
class StageResult:
    stage: str
    command: list[str]
    returncode: int
    elapsed: float
    stdout: str
    stderr: str
    cwd: str
    webview2_evidence: str | None = None

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass(frozen=True)
class RacePackagePlan:
    package: str
    commands: list[tuple[list[str], int, str]]
    compile_command: list[str] | None
    binary: Path | None


def _select_race_package_plans(
    plans: list[RacePackagePlan],
    shard_index: int,
    shard_count: int,
    weights: dict[str, float],
) -> list[RacePackagePlan]:
    if shard_count < 1 or shard_index not in range(shard_count):
        raise ValueError("invalid race shard coordinates")
    work_items: list[tuple[float, str, int | None, RacePackagePlan]] = []
    for plan in plans:
        package_weight = weights.get(plan.package, float(max(1, len(plan.commands))))
        if plan.package not in RACE_SPLIT_PACKAGES or len(plan.commands) < 2:
            work_items.append((package_weight, plan.package, None, plan))
            continue
        command_weights = []
        for command, _timeout, _cwd in plan.commands:
            test_name = next(
                (
                    argument.removeprefix("-test.run=^").removesuffix("$")
                    for argument in command
                    if argument.startswith("-test.run=^")
                ),
                "",
            )
            command_weights.append(RACE_LONG_TEST_WEIGHT if test_name in RACE_LONG_TESTS else 1.0)
        weight_total = sum(command_weights)
        for command_index, command_weight in enumerate(command_weights):
            work_items.append(
                (
                    package_weight * command_weight / weight_total,
                    plan.package,
                    command_index,
                    plan,
                )
            )

    assignments: list[list[tuple[float, str, int | None, RacePackagePlan]]] = [
        [] for _index in range(shard_count)
    ]
    totals = [0.0] * shard_count
    ordered = sorted(
        work_items,
        key=lambda item: (-item[0], item[1], -1 if item[2] is None else item[2]),
    )
    for item in ordered:
        target = min(range(shard_count), key=lambda index: (totals[index], index))
        assignments[target].append(item)
        totals[target] += item[0]

    grouped: dict[str, tuple[RacePackagePlan, list[int] | None]] = {}
    for _weight, package, command_index, plan in assignments[shard_index]:
        if command_index is None:
            grouped[package] = (plan, None)
            continue
        current = grouped.get(package)
        indexes = [] if current is None or current[1] is None else current[1]
        indexes.append(command_index)
        grouped[package] = (plan, indexes)

    selected: list[RacePackagePlan] = []
    for package in sorted(grouped):
        plan, indexes = grouped[package]
        commands = (
            plan.commands
            if indexes is None
            else [plan.commands[index] for index in sorted(indexes)]
        )
        selected.append(
            RacePackagePlan(
                package=plan.package,
                commands=commands,
                compile_command=plan.compile_command,
                binary=plan.binary,
            )
        )
    return selected


def _resolve(name: str) -> str:
    tool_roots = [REPO_ROOT]
    git_marker = REPO_ROOT / ".git"
    if git_marker.is_file():
        try:
            marker = git_marker.read_text(encoding="utf-8").strip()
            if marker.startswith("gitdir:"):
                common_root = Path(marker.removeprefix("gitdir:").strip()).resolve().parents[2]
                tool_roots.append(common_root)
        except OSError, IndexError:
            pass
    if name == "go":
        return resolve_go(REPO_ROOT)

    if name == "gcc" and os.name == "nt":
        for tool_root in tool_roots:
            for candidate in (
                tool_root / ".tools" / "w64devkit" / "bin" / "gcc.exe",
                tool_root / ".tools" / "w64devkit" / "w64devkit" / "bin" / "gcc.exe",
            ):
                if candidate.is_file():
                    return str(candidate)
    if name == "dotnet":
        for tool_root in tool_roots:
            bundled = tool_root / ".tools" / "dotnet" / "dotnet.exe"
            if bundled.is_file():
                return str(bundled)
        system = Path(r"C:\Program Files\dotnet\dotnet.exe")
        if system.is_file():
            return str(system)
    return shutil.which(name) or name


def stage_command(
    stage: str,
    package_root: Path | None = None,
    package_archive: Path | None = None,
) -> tuple[list[str], str]:
    if stage == "version":
        return [sys.executable, "qa/version_check.py"], str(REPO_ROOT)
    if stage == "package":
        command = [sys.executable, "qa/package_check.py"]
        if package_root is not None:
            command.append(str(package_root))
        if package_archive is not None:
            command.extend(["--package-archive", str(package_archive)])
        return command, str(REPO_ROOT)
    if stage == "go-fmt":
        return [sys.executable, str(GO_FORMAT_CHECK)], str(REPO_ROOT)
    if stage == "go-vet":
        return [_resolve("go"), "vet", "./..."], str(SIDECAR_DIR)
    if stage == "go-test":
        return [
            sys.executable,
            str(REPO_ROOT / "qa" / "go_test_schedule.py"),
            "--go",
            _resolve("go"),
        ], str(SIDECAR_DIR)
    if stage == "go-coverage":
        return [
            sys.executable,
            str(REPO_ROOT / "qa" / "go_coverage.py"),
            "--go",
            _resolve("go"),
        ], str(REPO_ROOT)
    if stage == "go-race":
        return [
            _resolve("go"),
            "test",
            "-race",
            "all non-integration packages, then integration tests in isolated batches",
        ], str(SIDECAR_DIR)
    if stage == "go-build":
        output = (
            REPO_ROOT / "build" / "qa" / ("vibetable-pb.exe" if os.name == "nt" else "vibetable-pb")
        )
        return [
            _resolve("go"),
            "build",
            "-trimpath",
            "-buildvcs=true",
            "-o",
            str(output),
            "./cmd/vibetable-pb",
        ], str(SIDECAR_DIR)
    if stage == "sidecar-smoke":
        command = [
            sys.executable,
            str(SIDECAR_MATRIX),
            "--json-report",
            str(REPO_ROOT / "build" / "qa" / "packaged-sidecar-matrix.json"),
        ]
        if package_root is not None:
            command.extend(["--skip-build", "--package-root", str(package_root)])
        return command, str(REPO_ROOT)
    if stage == "upgrade-smoke":
        return [
            sys.executable,
            "-m",
            "pytest",
            str(UPGRADE_SMOKE),
            "-q",
            "--basetemp",
            str(_qa_temp_dir() / "u"),
            "-o",
            "addopts=",
            "-p",
            "no:cacheprovider",
        ], str(REPO_ROOT)
    if stage == "dev-build":
        return [sys.executable, str(DEV_LAUNCHER), "--build-only"], str(REPO_ROOT)
    if stage == "python":
        return [
            sys.executable,
            str(REPO_ROOT / "scripts" / "automation_project.py"),
            "python-quality",
        ], str(REPO_ROOT)
    if stage == "contracts":
        return [
            sys.executable,
            "-m",
            "pytest",
            "tests/contract",
            "-q",
            "-o",
            "addopts=",
            "-p",
            "no:cacheprovider",
        ], str(REPO_ROOT)
    if stage == "tooling":
        return [
            sys.executable,
            "-m",
            "pytest",
            "tests/test_release_tooling.py",
            "tests/test_architecture.py",
            "tests/test_dev.py",
            "tests/test_handoff_artifacts.py",
            "tests/test_next_gate.py",
            "tests/test_automation_adapter.py",
            "-q",
            "-o",
            "addopts=",
            "-p",
            "no:cacheprovider",
        ], str(REPO_ROOT)
    if stage == "dotnet":
        return [
            sys.executable,
            "-m",
            "qa.dotnet_coverage",
            "--dotnet",
            _resolve("dotnet"),
        ], str(REPO_ROOT)
    if stage == "web-test":
        return [
            sys.executable,
            str(REPO_ROOT / "scripts" / "automation_project.py"),
            "node-tests",
        ], str(REPO_ROOT)
    if stage == "web-build":
        return [_resolve("npm"), "run", "build"], str(WEB_GRID_DIR)
    if stage == "fault-injection":
        command = [sys.executable, str(FAULT_INJECTION)]
        if package_root is not None:
            command.extend(["--package-root", str(package_root)])
        return command, str(REPO_ROOT)
    if stage in PRODUCT_E2E_EVIDENCE_DIRS:
        command = [
            sys.executable,
            "qa/product_acceptance.py",
            "--evidence-root",
            # Product acceptance creates timestamp, scenario, runtime,
            # workspace and content-addressed package-cache descendants. Keep
            # this segment minimal so the deepest real Windows path remains
            # below the legacy MAX_PATH boundary.
            str(_qa_temp_dir() / PRODUCT_E2E_EVIDENCE_DIRS[stage]),
        ]
        if package_root is not None:
            command.extend(["--package-root", str(package_root)])
        for scenario_id in product_e2e_partition(load_scenarios(), stage):
            command.extend(["--scenario", scenario_id])
        return command, str(REPO_ROOT)
    if stage == "runtime-baseline":
        if package_root is None or package_archive is None:
            raise ValueError("runtime-baseline requires --package-root and --package-archive")
        run_root = _qa_temp_dir() / "r"
        return [
            sys.executable,
            "-m",
            "tests.e2e.packaged_runtime_baseline",
            "--package-root",
            str(package_root),
            "--package-archive",
            str(package_archive),
            "--workspace-root",
            str(run_root / "workspace"),
            "--evidence-root",
            str(run_root / "runtime"),
            "--build-identity",
            str(REPO_ROOT / "build" / "automation" / "artifacts" / "build-identity.json"),
            "--source-sha",
            handoff_gate.git_head_sha(),
            "--json-report",
            str(run_root / "packaged-runtime-baseline.json"),
        ], str(REPO_ROOT)
    if stage == "workbench-qualification":
        return [
            _resolve("go"),
            "run",
            "./cmd/workbench-qualification",
            "--profile",
            "release",
            "--records",
            "100000",
            "--files",
            "10000",
            "--logical-bytes",
            str(20 << 30),
            "--report",
            str(REPO_ROOT / "build" / "qa" / "workbench-qualification.json"),
            "--work-root",
            str(REPO_ROOT / "build" / "qa" / "workbench-qualification-runs"),
        ], str(SIDECAR_DIR)
    if stage == "smoke":
        return [
            sys.executable,
            "-m",
            "pytest",
            str(E2E_SMOKE),
            "-q",
            "-s",
            "-o",
            "addopts=",
            "-p",
            "no:cacheprovider",
        ], str(REPO_ROOT)
    raise ValueError(f"unknown stage: {stage}")


def _stage_environment(
    stage: str,
    command: list[str],
    package_root: Path | None = None,
) -> dict[str, str]:
    # Keep every gate invocation isolated. Reusing the parent directory lets
    # pytest discover a stale ``pytest-of-<user>`` folder whose ACL may belong
    # to a previous Windows sandbox account, failing before any test executes.
    qa_tmp = _qa_temp_dir()
    qa_tmp.mkdir(parents=True, exist_ok=True)
    environment = os.environ.copy()
    environment["TMP"] = str(qa_tmp)
    environment["TEMP"] = str(qa_tmp)
    environment[QA_TEMP_PARENT_ENV] = str(qa_tmp.parent)
    if stage == "fault-injection":
        environment["VIBETABLE_FAULT_EVIDENCE_ROOT"] = str(qa_tmp / "fault-injection")
    if stage.startswith("go-"):
        go_tmp = REPO_ROOT / "build" / "qa" / "go-tmp"
        go_tmp.mkdir(parents=True, exist_ok=True)
        environment["GOTMPDIR"] = str(go_tmp)
    if stage in {"go-test", "go-race"} and package_root is not None:
        layout_path = package_root / "resources" / "publish-layout.json"
        try:
            layout = json.loads(layout_path.read_text(encoding="utf-8"))
            recovery_tools = layout["assets"]["recoveryTools"]
            tool_paths = {
                "VIBETABLE_KOPIA_CLI": package_root / recovery_tools["kopia"],
                "VIBETABLE_AGE_CLI": package_root / recovery_tools["age"],
            }
            resolved_root = package_root.resolve()
            resolved_tools = {
                name: path.resolve() for name, path in tool_paths.items() if path.is_file()
            }
            if len(resolved_tools) == len(tool_paths) and all(
                path.is_relative_to(resolved_root) for path in resolved_tools.values()
            ):
                environment.update({name: str(path) for name, path in resolved_tools.items()})
        except KeyError, OSError, json.JSONDecodeError, TypeError:
            pass
    if stage == "go-race" and os.name == "nt":
        # Go's Windows race runtime requires cgo plus a MinGW-w64 runtime that
        # provides libsynchronization.a. Prefer the repository-local,
        # hash-verified w64devkit toolchain while still allowing a system gcc.
        compiler = _resolve("gcc")
        environment["CGO_ENABLED"] = "1"
        environment["CC"] = compiler
        compiler_dir = str(Path(compiler).parent)
        # w64devkit's collect2 resolves ld through COMPILER_PATH when invoked
        # indirectly by the Go linker. PATH alone is not reliable in a clean
        # Windows process environment.
        environment["COMPILER_PATH"] = compiler_dir
        environment["PATH"] = compiler_dir + os.pathsep + environment.get("PATH", "")
    if stage == "go-build":
        Path(command[command.index("-o") + 1]).parent.mkdir(parents=True, exist_ok=True)
    if stage == "smoke" and package_root is not None:
        environment["VIBETABLE_E2E_HOST"] = str(package_root / "VibeTable.Next.exe")
    return environment


def _release_stage_environment(
    stage: str,
    environment: dict[str, str],
    package_archive: Path | None,
) -> dict[str, str]:
    """Apply requirements that only hold for immutable-candidate smoke runs."""
    release_environment = environment.copy()
    if stage == "smoke" and package_archive is not None:
        release_environment["VIBETABLE_REQUIRE_WEBVIEW2"] = "1"
    return release_environment


def webview2_evidence(
    stage: str,
    environment: dict[str, str],
    returncode: int,
    stdout: str,
    stderr: str,
) -> str | None:
    if stage != "smoke":
        return None
    if environment.get("VIBETABLE_REQUIRE_WEBVIEW2") != "1":
        return "not-required"
    if returncode != 0:
        return "required-failed"
    if re.search(r"\bskipped\b", stdout + stderr, flags=re.IGNORECASE):
        return "required-skipped"
    if "VIBETABLE_WEBVIEW2_EVIDENCE=passed" in stdout:
        return "required-passed"
    return "required-missing"


def _terminate_process_tree(process: subprocess.Popen[str]) -> None:
    if process.poll() is not None:
        return
    if os.name == "nt":
        with suppress(OSError, subprocess.TimeoutExpired):
            subprocess.run(
                ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                check=False,
                capture_output=True,
                timeout=30,
            )
    else:
        with suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGKILL)
    try:
        process.wait(timeout=30)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=30)


def _timeout_text(value: str | bytes | None) -> str:
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return value or ""


def _race_build_process_snapshot(pid: int) -> dict[str, object]:
    """Bounded Windows snapshot of this build tree; never collect command lines."""
    if os.name != "nt":
        return {"status": "unsupported_platform", "processes": []}
    result = subprocess.run(
        [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-File",
            str(REPO_ROOT / "qa" / "race_build_process_snapshot.ps1"),
            "-RootProcessId",
            str(pid),
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=5,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    if result.returncode:
        return {"status": "collector_failed", "returncode": result.returncode}
    snapshot = json.loads(result.stdout)
    if not isinstance(snapshot, dict):
        return {"status": "invalid_collector_result"}
    return snapshot


def _persist_race_build_timeout(pid: int, events: list[str]) -> dict[str, object]:
    """Save structured build observations locally before kill/drain; no raw output."""
    try:
        directory = RACE_BINARY_DIR / "timeouts"
        directory.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=directory,
            prefix=f"build-{pid}-",
            suffix=".json",
            delete=False,
        ) as output:
            json.dump({"pid": pid, "events": events}, output, ensure_ascii=True)
            return {"status": "saved", "path": output.name}
    except OSError as error:
        return {"status": "save_failed", "errorType": type(error).__name__}


def _run_command(
    command: list[str],
    *,
    cwd: str,
    environment: dict[str, str],
    timeout: int,
    race_build: bool = False,
) -> tuple[int, str, str]:
    events: list[str] = []
    started = time.monotonic()

    def record(phase: str, **fields: object) -> None:
        events.append(
            "RACE_BUILD "
            + json.dumps(
                {
                    "phase": phase,
                    "atUtc": datetime.now(UTC).isoformat(),
                    "elapsedSeconds": round(time.monotonic() - started, 3),
                    **fields,
                },
                sort_keys=True,
            )
        )

    try:
        process = subprocess.Popen(
            command,
            cwd=cwd,
            env=environment,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0,
            start_new_session=os.name != "nt",
        )
    except OSError as exc:
        if race_build:
            record("start_failed", returncode=127, errorType=type(exc).__name__)
        return 127, "\n".join(events), str(exc)
    if race_build:
        record("started", pid=process.pid)
    try:
        stdout, stderr = process.communicate(timeout=timeout)
        code = process.returncode
    except subprocess.TimeoutExpired as exc:
        if race_build:
            timed_out_at = datetime.now(UTC).isoformat()
            snapshot_started = time.monotonic()
            try:
                snapshot = (
                    {"status": "root_exited", "processes": []}
                    if process.poll() is not None
                    else _race_build_process_snapshot(process.pid)
                )
            except (OSError, subprocess.SubprocessError, ValueError) as snapshot_error:
                snapshot = {
                    "status": "collection_failed",
                    "errorType": type(snapshot_error).__name__,
                }
            record(
                "timeout",
                pid=process.pid,
                snapshot=snapshot,
                atUtc=timed_out_at,
                elapsedSeconds=round(snapshot_started - started, 3),
                snapshotSeconds=round(time.monotonic() - snapshot_started, 3),
            )
            evidence = _persist_race_build_timeout(process.pid, events)
            record("evidence", pid=process.pid, **evidence)
        _terminate_process_tree(process)
        try:
            final_stdout, final_stderr = process.communicate(timeout=5)
        except subprocess.TimeoutExpired as drain_error:
            # A descendant may retain a pipe after the root exits. Do not chase
            # historical PIDs or close a stream locked by a reader thread.
            # Windows communicate() may expose no output before EOF.
            if race_build:
                record("drain_timeout", pid=process.pid, timeoutSeconds=5)
            final_stdout = _timeout_text(drain_error.output)
            final_stderr = _timeout_text(drain_error.stderr) or _timeout_text(exc.stderr)
            final_stderr += "\noutput may be incomplete: pipe drain timed out after 5s\n"
        stdout = final_stdout or _timeout_text(exc.output)
        stderr = final_stderr or _timeout_text(exc.stderr)
        stderr += f"\nprocess tree timed out after {timeout}s and was terminated\n"
        code = TIMEOUT_RETURNCODE
    if race_build:
        # go -x is diagnostic only: retain a bounded tail, including the failing step.
        record(
            "finished",
            pid=process.pid,
            returncode=code,
            stdoutCharacters=len(stdout or ""),
            stderrCharacters=len(stderr or ""),
            retainedTailCharacters=16384,
        )
        stdout = "\n".join(events) + "\n" + (stdout or "")[-16384:]
        stderr = (stderr or "")[-16384:]
    return code, stdout or "", stderr or ""


def _run_race_package(
    commands: list[tuple[list[str], int, str]],
    *,
    environment: dict[str, str],
    stop_event: Event,
    package_name: str = "unknown",
    compile_command: list[str] | None = None,
    compile_cwd: str | None = None,
    binary: Path | None = None,
    package_cwd: str | None = None,
    shard: tuple[int, int] | None = None,
    discovered_counts: dict[str, int] | None = None,
) -> tuple[int, list[str], list[str]]:
    output: list[str] = []
    errors: list[str] = []
    started = time.monotonic()
    try:
        if stop_event.is_set():
            output.append("race package stopped after another package failed")
            return 0, output, errors
        if compile_command is not None:
            if compile_cwd is None:
                raise ValueError("race package compile command requires compile cwd")
            if binary is not None:
                binary.unlink(missing_ok=True)
            output.append("$ " + subprocess.list2cmdline(compile_command))
            compile_code, compile_stdout, compile_stderr = _run_command(
                compile_command,
                cwd=compile_cwd,
                environment=environment,
                timeout=RACE_COMMAND_TIMEOUT_SECONDS,
                race_build=True,
            )
            output.append(compile_stdout)
            errors.append(compile_stderr)
            if compile_code:
                stop_event.set()
                return compile_code, output, errors
            if binary is None or package_cwd is None:
                raise ValueError("race package discovery requires binary and package cwd")
            if not binary.is_file():
                if "[no test files]" in compile_stdout:
                    return 0, output, errors
                stop_event.set()
                errors.append(f"race compile produced no test binary for {package_name}")
                return 1, output, errors
            list_command = [str(binary), "-test.list=^(Test|Example|Fuzz)"]
            output.append("$ " + subprocess.list2cmdline(list_command))
            list_code, list_stdout, list_stderr = _run_command(
                list_command,
                cwd=package_cwd,
                environment=environment,
                timeout=RACE_COMMAND_TIMEOUT_SECONDS,
            )
            output.append(list_stdout)
            errors.append(list_stderr)
            if list_code:
                stop_event.set()
                return list_code, output, errors
            names = sorted(
                {
                    line.strip()
                    for line in list_stdout.splitlines()
                    if re.fullmatch(r"(?:Test|Example|Fuzz)\w*", line.strip())
                }
            )
            if discovered_counts is not None:
                discovered_counts[package_name] = len(names)
            commands = []
            # An empty named list can still contain TestMain, which must execute.
            for name in sorted(names, key=lambda name: (name in RACE_LONG_TESTS, name)) or [""]:
                is_long = name in RACE_LONG_TESTS
                go_timeout = RACE_LONG_TEST_TIMEOUT if is_long else "5m"
                commands.append(
                    (
                        [
                            str(binary),
                            "-test.count=1",
                            "-test.parallel=1",
                            f"-test.timeout={go_timeout}",
                            f"-test.run=^{re.escape(name)}$",
                        ],
                        RACE_LONG_COMMAND_TIMEOUT_SECONDS
                        if is_long
                        else RACE_COMMAND_TIMEOUT_SECONDS,
                        package_cwd,
                    )
                )
            if shard is not None and package_name in RACE_SPLIT_PACKAGES:
                selected = _select_race_package_plans(
                    [RacePackagePlan(package_name, commands, None, binary)],
                    *shard,
                    RACE_PACKAGE_SECONDS,
                )
                commands = selected[0].commands if selected else []

        for command, timeout, command_cwd in commands:
            if stop_event.is_set():
                output.append("race package stopped after another package failed")
                return 0, output, errors
            output.append("$ " + subprocess.list2cmdline(command))
            code, stdout, stderr = _run_command(
                command,
                cwd=command_cwd,
                environment=environment,
                timeout=timeout,
            )
            output.append(stdout)
            errors.append(stderr)
            combined = stdout + "\n" + stderr
            attempt = 1
            while (
                code
                and attempt < WINDOWS_TEMPDIR_CLEANUP_MAX_ATTEMPTS
                and _is_windows_tempdir_cleanup_flake(combined)
            ):
                attempt += 1
                output.append(
                    "known Windows TempDir watcher cleanup flake; "
                    "retrying this exact race command in a fresh process "
                    f"(attempt {attempt}/{WINDOWS_TEMPDIR_CLEANUP_MAX_ATTEMPTS})"
                )
                code, stdout, stderr = _run_command(
                    command,
                    cwd=command_cwd,
                    environment=environment,
                    timeout=timeout,
                )
                output.append(stdout)
                errors.append(stderr)
                combined = stdout + "\n" + stderr
            if code:
                stop_event.set()
                return code, output, errors
        return 0, output, errors
    except BaseException:
        stop_event.set()
        raise
    finally:
        output.append(
            "RACE_PACKAGE_TIMING "
            + json.dumps(
                {
                    "elapsedSeconds": round(time.monotonic() - started, 3),
                    "package": package_name,
                    "testCount": len(commands),
                },
                ensure_ascii=False,
                separators=(",", ":"),
                sort_keys=True,
            )
        )
        if binary is not None:
            try:
                binary.unlink(missing_ok=True)
            except OSError as exc:
                errors.append(f"race binary cleanup failed for {binary}: {exc}")


def _race_preflight() -> int:
    """Exercise a source-only concurrent mutation and prime the Go race build cache."""
    test = "TestWorkspaceMutationReplaySerializesConcurrentSameKey"
    command = [
        _resolve("go"),
        "test",
        "-race",
        "-count=1",
        "-v",
        "-run",
        f"^{test}$",
        "./internal/app",
    ]
    code, stdout, stderr = _run_command(
        command,
        cwd=str(SIDECAR_DIR),
        environment=_stage_environment("go-race", command),
        timeout=RACE_COMMAND_TIMEOUT_SECONDS,
    )
    _write_console_text(sys.stdout, stdout)
    _write_console_text(sys.stderr, stderr)
    if code:
        return code
    if not any(line.startswith(f"--- PASS: {test} (") for line in stdout.splitlines()):
        print(f"race preflight did not pass {test}", file=sys.stderr)
        return 1
    return 0


def _run_go_race(
    *,
    cwd: str,
    environment: dict[str, str],
    shard: tuple[int, int] | None = None,
) -> tuple[int, str, str]:
    """Compile race tests once per package, then isolate every named test process."""

    go = _resolve("go")
    package_command = [
        go,
        "list",
        "-race",
        "-f",
        "{{.ImportPath}}\t{{.Dir}}",
        "./...",
    ]
    package_code, package_stdout, package_stderr = _run_command(
        package_command,
        cwd=cwd,
        environment=environment,
        timeout=RACE_COMMAND_TIMEOUT_SECONDS,
    )
    output = ["$ " + subprocess.list2cmdline(package_command), package_stdout]
    errors = [package_stderr]
    if package_code:
        return package_code, "\n".join(output), "\n".join(errors)
    packages: list[tuple[str, str]] = []
    for line in package_stdout.splitlines():
        if not line.strip():
            continue
        package, separator, package_dir = line.partition("\t")
        if not separator or not package.strip() or not package_dir.strip():
            return (
                1,
                "\n".join(output),
                f"invalid race package discovery row: {line!r}",
            )
        packages.append((package.strip(), package_dir.strip()))
    if not packages:
        return 1, "\n".join(output), "race package discovery found zero packages"

    RACE_BINARY_DIR.mkdir(parents=True, exist_ok=True)
    package_plans: list[RacePackagePlan] = []
    package_dirs = dict(packages)
    for package_index, (package, _package_dir) in enumerate(packages):
        binary_suffix = ".exe" if os.name == "nt" else ".test"
        binary = (RACE_BINARY_DIR / f"package-{package_index:03d}{binary_suffix}").resolve()
        compile_command = [
            go,
            "test",
            "-c",
            "-race",
            "-x",
            "-o",
            str(binary),
            package,
        ]

        package_plans.append(
            RacePackagePlan(
                package=package,
                commands=[],
                compile_command=compile_command,
                binary=binary,
            )
        )
    if shard is not None:
        shard_index, shard_count = shard
        ordinary_plans = _select_race_package_plans(
            [plan for plan in package_plans if plan.package not in RACE_SPLIT_PACKAGES],
            shard_index,
            shard_count,
            RACE_PACKAGE_SECONDS,
        )
        package_plans = ordinary_plans + [
            plan for plan in package_plans if plan.package in RACE_SPLIT_PACKAGES
        ]
        if not package_plans:
            return 1, "\n".join(output), "race shard selected zero packages"
        output.append(
            "RACE_SHARD_ASSIGNMENT "
            + json.dumps(
                {
                    "index": shard_index,
                    "packages": [plan.package for plan in package_plans],
                    "total": shard_count,
                },
                ensure_ascii=False,
                separators=(",", ":"),
                sort_keys=True,
            )
        )
    package_plans.sort(
        key=lambda plan: (-RACE_PACKAGE_SECONDS.get(plan.package, 1.0), plan.package)
    )
    discovered_counts: dict[str, int] = {}
    stop_event = Event()
    worker_count = min(RACE_PACKAGE_WORKERS, len(package_plans))
    with ThreadPoolExecutor(
        max_workers=worker_count,
        thread_name_prefix="vibetable-go-race",
    ) as executor:
        futures = [
            executor.submit(
                _run_race_package,
                plan.commands,
                environment=environment,
                stop_event=stop_event,
                package_name=plan.package,
                compile_command=plan.compile_command,
                compile_cwd=cwd,
                binary=plan.binary,
                package_cwd=package_dirs[plan.package],
                shard=shard,
                discovered_counts=discovered_counts,
            )
            for plan in package_plans
        ]
        package_results = [future.result() for future in futures]
    returncode = 0
    for code, package_output, package_errors in package_results:
        output.extend(package_output)
        errors.extend(package_errors)
        if code and not returncode:
            returncode = code
    if not returncode and not sum(discovered_counts.values()):
        returncode = 1
        errors.append("race discovery found zero named Go tests")
    return returncode, "\n".join(output), "\n".join(errors)


def run_stage(
    stage: str,
    package_root: Path | None = None,
    package_archive: Path | None = None,
    *,
    race_shard: tuple[int, int] | None = None,
) -> StageResult:
    command, cwd = (
        stage_command(stage, package_root)
        if package_archive is None
        else stage_command(stage, package_root, package_archive)
    )
    environment = _release_stage_environment(
        stage,
        _stage_environment(stage, command, package_root),
        package_archive,
    )
    started = time.monotonic()
    if stage == "go-race":
        if race_shard is None:
            returncode, stdout, stderr = _run_go_race(
                cwd=cwd,
                environment=environment,
            )
        else:
            returncode, stdout, stderr = _run_go_race(
                cwd=cwd,
                environment=environment,
                shard=race_shard,
            )
    else:
        returncode, stdout, stderr = _run_command(
            command,
            cwd=cwd,
            environment=environment,
            timeout=STAGE_TIMEOUT_SECONDS.get(
                stage,
                DEFAULT_STAGE_TIMEOUT_SECONDS,
            ),
        )
    return StageResult(
        stage=stage,
        command=command,
        returncode=returncode,
        elapsed=time.monotonic() - started,
        stdout=stdout,
        stderr=stderr,
        cwd=cwd,
        webview2_evidence=webview2_evidence(stage, environment, returncode, stdout, stderr),
    )


def _write_console_text(stream: object, value: str) -> None:
    """Write captured UTF-8 output without crashing on a legacy Windows code page."""

    if not value:
        return
    # A captured command can omit its final newline. Keep the next CI stage marker separate.
    if not value.endswith("\n"):
        value += "\n"
    try:
        stream.write(value)  # type: ignore[attr-defined]
    except UnicodeEncodeError:
        encoding = getattr(stream, "encoding", None) or "utf-8"
        safe_value = value.encode(encoding, errors="backslashreplace").decode(encoding)
        stream.write(safe_value)  # type: ignore[attr-defined]
    stream.flush()  # type: ignore[attr-defined]


def run_ci(
    package_root: Path | None = None,
    package_archive: Path | None = None,
) -> tuple[int, list[StageResult]]:
    results: list[StageResult] = []
    for stage in STAGES:
        result = run_stage(stage, package_root, package_archive)
        results.append(result)
        _write_console_text(sys.stdout, result.stdout)
        _write_console_text(sys.stderr, result.stderr)
        if result.returncode:
            return result.returncode, results
    return 0, results


def run_lane(
    lane: str,
    package_root: Path,
    package_archive: Path,
) -> tuple[int, list[StageResult]]:
    results: list[StageResult] = []
    for stage in LANE_STAGES[lane]:
        print(f"CI_LANE_STAGE_BEGIN {stage}", flush=True)
        if stage == "go-race":
            result = run_stage(
                stage,
                package_root,
                package_archive,
                race_shard=(RACE_LANES.index(lane), len(RACE_LANES)),
            )
        else:
            result = run_stage(stage, package_root, package_archive)
        results.append(result)
        _write_console_text(sys.stdout, result.stdout)
        _write_console_text(sys.stderr, result.stderr)
        if result.returncode:
            print(f"CI_LANE_STAGE_FAILED {stage}", flush=True)
            return result.returncode, results
    return 0, results


def has_required_webview2_evidence(results: list[StageResult]) -> bool:
    smoke_results = [result for result in results if result.stage == "smoke"]
    return len(smoke_results) == 1 and smoke_results[0].webview2_evidence == "required-passed"


def _copy_if_file(source: Path, destination: Path) -> bool:
    if not source.is_file():
        return False
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, destination)
    return True


def _project_audit_drain_entry(line: str) -> tuple[dict[str, object], bool] | None:
    """Project one closed-set audit-drain line, or reject it fail closed.

    The returned bool marks a no-error completed drain: phase completed, a
    non-empty operationId, and an explicitly null/empty errorCode. errorCode
    text is never kept in the archived projection.
    """
    try:
        record = json.loads(line)
    except json.JSONDecodeError:
        return None
    if not isinstance(record, dict) or record.get("event") != AUDIT_DRAIN_EVENT:
        return None
    detail = record.get("auditDrain")
    if not isinstance(detail, dict) or not set(detail) <= (
        AUDIT_DRAIN_NON_NEGATIVE_INT_FIELDS
        | AUDIT_DRAIN_SIGNED_INT_FIELDS
        | AUDIT_DRAIN_NON_NEGATIVE_NUMBER_FIELDS
        | {"source", "phase"}
    ):
        return None
    source = detail.get("source")
    phase = detail.get("phase")
    if (
        not isinstance(source, str)
        or source not in AUDIT_DRAIN_SOURCES
        or not isinstance(phase, str)
        or phase not in AUDIT_DRAIN_PHASES
    ):
        return None
    timestamp = record.get("timestamp")
    operation_id = record.get("operationId")
    if (
        not isinstance(timestamp, str)
        or not 0 < len(timestamp) <= AUDIT_DRAIN_MAXIMUM_TEXT_LENGTH
        or (
            operation_id is not None
            and (
                not isinstance(operation_id, str)
                or not 0 < len(operation_id) <= AUDIT_DRAIN_MAXIMUM_TEXT_LENGTH
            )
        )
    ):
        return None
    entry: dict[str, object] = {
        "timestamp": timestamp,
        "operationId": operation_id,
        "source": source,
        "phase": phase,
    }
    error_code = record.get("errorCode")
    completed_without_error = (
        phase == "completed"
        and operation_id is not None
        and "errorCode" in record
        and (error_code is None or error_code == "")
    )
    for name in sorted(AUDIT_DRAIN_NON_NEGATIVE_INT_FIELDS):
        value = detail.get(name)
        if value is None:
            continue
        if (
            isinstance(value, bool)
            or not isinstance(value, int)
            or not 0 <= value <= AUDIT_DRAIN_INT64_MAXIMUM
        ):
            return None
        entry[name] = value
    for name in sorted(AUDIT_DRAIN_SIGNED_INT_FIELDS):
        value = detail.get(name)
        if value is None:
            continue
        if (
            isinstance(value, bool)
            or not isinstance(value, int)
            or not AUDIT_DRAIN_INT64_MINIMUM <= value <= AUDIT_DRAIN_INT64_MAXIMUM
        ):
            return None
        entry[name] = value
    for name in sorted(AUDIT_DRAIN_NON_NEGATIVE_NUMBER_FIELDS):
        value = detail.get(name)
        if value is None:
            continue
        if isinstance(value, int) and not isinstance(value, bool):
            if not 0 <= value <= AUDIT_DRAIN_INT64_MAXIMUM:
                return None
        elif isinstance(value, float):
            if not math.isfinite(value) or value < 0:
                return None
        else:
            return None
        entry[name] = value
    return entry, completed_without_error


def _is_confined_to_run_root(path: Path, run_source: Path) -> bool:
    """Reject any linked ancestor between path and the run root."""
    ancestor = path.parent
    while ancestor != run_source:
        if ancestor.is_symlink() or ancestor.is_junction() or ancestor == ancestor.parent:
            return False
        ancestor = ancestor.parent
    return not (run_source.is_symlink() or run_source.is_junction())


def _persist_s11_rejection(source: Path, destination: Path, run_source: Path) -> None:
    """Only keep the synthetic receipt, even if a failed observer left extra diagnostics."""
    if (
        source.is_symlink()
        or not _is_confined_to_run_root(source, run_source)
        or not source.is_file()
    ):
        return
    if source.stat().st_size > 4096:
        return
    try:
        receipt = json.loads(source.read_text(encoding="utf-8"))
    except ValueError, RecursionError:
        return
    if not isinstance(receipt, dict):
        return
    request_id = receipt.get("requestId")
    if not isinstance(request_id, str) or not re.fullmatch(
        r"native-plugin-[0-9]{13}-[a-f0-9]{1,16}", request_id
    ):
        return
    # A seed rejects twice. When the second receipt times out, the first
    # response can still be in the shared slot. Bind any late evidence to the
    # request named by the caller, without archiving extra request files.
    caller = destination.with_name("11-plugin-mutation-result.json")
    if caller.is_file():
        try:
            report = json.loads(caller.read_text(encoding="utf-8"))
        except OSError, ValueError, RecursionError:
            return
        if not isinstance(report, dict):
            return
        error = report.get("error")
        if (
            isinstance(error, dict)
            and error.get("code") == "S11_NATIVE_RECEIPT_TIMEOUT"
            and error.get("requestId") != request_id
        ):
            return
    result = {"requestId": request_id}
    status = receipt.get("status")
    reason = receipt.get("error")
    if status == "completed" and receipt.get("input") == "SendInput":
        result.update(status="completed", input="SendInput")
    elif (
        status == "failed"
        and isinstance(reason, str)
        and reason
        in {
            "unauthorized",
            "pickup-expired",
            "foreground-expired",
            "foreground-failed",
            "observation-expired",
            "target-changed",
            "uia-timeout",
            "uia-failed",
            "input-expired",
            "input-failed",
        }
    ):
        result.update(status="failed", error=reason)
        stage = receipt.get("uiaStage")
        if (
            reason in {"uia-timeout", "uia-failed"}
            and isinstance(stage, str)
            and re.fullmatch(r"plugin-(?:root|tree|capture|serialize) (?:begin|end)", stage)
        ):
            result["uiaStage"] = stage
    else:
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")


def _persist_s35_audit_drain_measurements(run_source: Path, destination: Path) -> frozenset[str]:
    """Archive bounded S35 audit-drain measurements from the log whitelist.

    A missing capture stays an explicit empty status, never a measurement
    pass, and only logs whose ancestors up to the run root are real
    directories are read. Returns the operationIds whose business and file
    drains both completed without error in the full scan, unaffected by the
    entry cap.
    """
    logs_directory = run_source / "_runtime" / "35" / "host" / "local-data" / "logs"
    entries: list[dict[str, object]] = []
    completed_sources: dict[str, set[str]] = {}
    matched = 0
    logs_read = 0
    # Sidecar logs share the unified data-root logs directory; workspace ids
    # are carried by the closed-schema lines, not by per-workspace files.
    for log_path in sorted(logs_directory.glob("pocketbase*.log")):
        if (
            log_path.is_symlink()
            or log_path.is_junction()
            or not log_path.is_file()
            or re.fullmatch(r"pocketbase(?:-[0-9]{8}-[0-9]{9})?\.log", log_path.name) is None
            or not _is_confined_to_run_root(log_path, run_source)
        ):
            continue
        logs_read += 1
        for line in log_path.read_text(encoding="utf-8", errors="replace").splitlines():
            projected = _project_audit_drain_entry(line)
            if projected is None:
                continue
            entry, completed = projected
            matched += 1
            entry_source = entry["source"]
            entry_operation = entry["operationId"]
            if completed and isinstance(entry_source, str) and isinstance(entry_operation, str):
                completed_sources.setdefault(entry_operation, set()).add(entry_source)
            if len(entries) < AUDIT_DRAIN_MAXIMUM_ENTRIES:
                entries.append(entry)
    payload = {
        "event": AUDIT_DRAIN_EVENT,
        "status": "measured" if entries else "empty",
        "logsRead": logs_read,
        "entriesTotal": matched,
        "truncated": matched > len(entries),
        "maximumEntries": AUDIT_DRAIN_MAXIMUM_ENTRIES,
        "entries": entries,
    }
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return frozenset(
        operation
        for operation, operation_sources in completed_sources.items()
        if operation_sources == AUDIT_DRAIN_SOURCES
    )


def persist_product_e2e_evidence(
    source_root: Path,
    destination_root: Path,
    *,
    require_passing_report: bool = False,
    expected_scenarios: tuple[str, ...] | None = None,
) -> Path | None:
    """Persist reports, bounded failure diagnostics, and S42 preview phase diagnostics."""

    reports = sorted(
        (
            *source_root.glob("*/product-e2e-report.json"),
            *source_root.glob("*/real-product/*/product-e2e-report.json"),
        ),
        reverse=True,
    )
    if not reports:
        return None
    report_path = reports[0]
    report = json.loads(report_path.read_text(encoding="utf-8"))
    if not isinstance(report, dict):
        raise ValueError(f"product E2E report must be an object: {report_path}")
    report_status = report.get("status")
    if report_status not in {"passed", "failed"}:
        raise ValueError(f"product E2E report has invalid status: {report_path}")
    scenarios = report.get("scenarios")
    if not isinstance(scenarios, list) or not scenarios:
        raise ValueError(f"product E2E report has invalid scenarios: {report_path}")
    for item in scenarios:
        if (
            not isinstance(item, dict)
            or not isinstance(item.get("scenario"), str)
            or not item["scenario"]
            or item.get("status") not in {"passed", "failed"}
        ):
            raise ValueError(f"product E2E report has invalid scenario entries: {report_path}")
    failed_scenarios = [item for item in scenarios if item["status"] != "passed"]
    if report_status == "passed" and failed_scenarios:
        raise ValueError(f"product E2E report passed with failed scenarios: {report_path}")
    if require_passing_report and report_status != "passed":
        raise ValueError(f"product E2E stage did not produce a passing report: {report_path}")
    run_source = report_path.parent
    run_destination = destination_root / run_source.name
    if not _copy_if_file(report_path, run_destination / report_path.name):
        raise OSError(f"could not copy product E2E report: {report_path}")
    if report_status == "passed" and expected_scenarios is not None:
        actual_scenarios = tuple(item["scenario"] for item in scenarios)
        if actual_scenarios != expected_scenarios:
            raise ValueError(
                f"product E2E scenario coverage mismatch: expected {expected_scenarios}, "
                f"found {actual_scenarios} in {report_path}"
            )

    def copy_runtime_diagnostics(
        runtime_source: Path,
        runtime_destination: Path,
        *,
        preview_host: bool = False,
        preview_logs_only: bool = False,
    ) -> None:
        if preview_host:
            ancestor = runtime_source
            while ancestor != run_source.parent:
                if ancestor.is_symlink() or ancestor.is_junction():
                    return
                ancestor = ancestor.parent
        # Fixed readiness-root diagnostics only; the shared user desktop.log is never read.
        if not preview_logs_only:
            _copy_if_file(
                runtime_source / "vibetable-trace.log",
                runtime_destination / "vibetable-trace.log",
            )
        # Preview hosts keep their scenario-isolated desktop-logs directory;
        # the main host's desktop/sidecar/backend logs share the unified
        # local-data/logs directory. Missing or linked entries are skipped.
        if preview_host:
            log_directory = runtime_source / "desktop-logs"
            patterns: tuple[str, ...] = (r"preview-[1-9]\d*(?:-\d{8}-\d{9})?\.log",)
        else:
            log_directory = runtime_source / "local-data" / "logs"
            patterns = (
                r"desktop(?:-\d{8}-\d{9})?\.log",
                r"pocketbase(?:-[0-9]{8}-[0-9]{9})?\.log",
                r"backend(?:-\d{8}-\d{9})?\.log",
            )
        if log_directory.is_dir() and not (
            log_directory.is_symlink() or log_directory.is_junction()
        ):
            for log_path in sorted(log_directory.iterdir()):
                if (
                    log_path.is_symlink()
                    or log_path.is_junction()
                    or not any(re.fullmatch(pattern, log_path.name) for pattern in patterns)
                    or not log_path.is_file()
                ):
                    continue
                _copy_if_file(log_path, runtime_destination / log_path.name)
        if preview_logs_only:
            return

    for item in scenarios:
        if item["scenario"] != "40-file-history-capacity":
            continue
        persistent = run_source / item["scenario"] / "persistent"
        retained = run_destination / item["scenario"] / "persistent"
        for filename in (
            "producer-stdout.log",
            "producer-stderr.log",
            "fixtures/near-limit-9980x9990.json",
            "fixtures/depth-4096.json",
        ):
            copied = _copy_if_file(persistent / filename, retained / filename)
            if not copied and item["status"] == "passed":
                raise ValueError(f"passing capacity report lacks raw evidence: {filename}")

    for item in scenarios:
        scenario_id = item["scenario"]
        scenario_evidence = {
            "07-attachment-history": ("07-named-comparison.png", "07-named-revisions.png"),
            "19-gallery-lifecycle": ("19-gallery-lifecycle.png",),
            "32-shared-work-calendar": ("32-shared-work-calendar.png",),
            "02-all-field-schema": (
                "02-edit-undo-redo.png",
                "02-number-display-fixed.png",
                "02-number-display-currency.png",
                "02-number-display-percent.png",
                "02-computed-display-grid.png",
                "02-computed-display-cards.png",
                "02-computed-display-percent-cards.png",
                "02-computed-display-reopened.png",
                "02-auto-number-readonly.png",
            ),
            "12-backup-consistency": (
                "12-dark-table.png",
                "12-dark-modal.png",
                "12-dark-popover.png",
            ),
            "17-interface-lifecycle": (
                "53-record-manager.json",
                "53-record-manager-overview.png",
                "53-record-manager-list.png",
                "53-record-manager-reopened.png",
                "53-create.png",
                "53-update.png",
                "53-normalize.png",
                "53-confirm-delete-rejected.png",
                "53-confirm-delete-approved.png",
                "52-picker-export-select.png",
                "17-interface-lifecycle-trace.zip",
            ),
            "28-relation-delta-preview": (
                "28-contract-grid.png",
                "28-contract-picker-refresh.png",
                "28-contract-cards.png",
                "28-contract-offline-reopened.png",
            ),
            "45-common-field-display": (
                "45-common-field-display.png",
                "45-common-field-display-reopened.png",
                "45-common-field-display-restored.png",
                "45-common-field-display-cards.png",
                "45-common-field-display-lookup-cards.png",
                "45-common-field-display-lookup-kanban.png",
            ),
            # The retired dashboard export UI was replaced by the shared
            # application print flow, so 46 archives that producer's real
            # artifacts. The conditional navigation screenshot
            # (48-plugin-print-preview-navigation.png) is legitimately absent
            # when navigation closes the preview and is therefore not required.
            "46-dashboard-native-output": (
                "48-plugin-print-scope.png",
                "48-plugin-print-dialog-opened.png",
                "48-plugin-print-preview-second.png",
                "48-plugin-print-preview.json",
                "46-dashboard-native-output-trace.zip",
            ),
            "49-plugin-application-security": (
                "49-application-dark.png",
                "49-application-light.png",
                "49-application-scaled.png",
                "49-application-contrast.png",
                "49-application-contrast-restored.png",
                "49-loop-recovered.png",
                "49-crash-recovered.png",
                "plugin-contrast-original.json",
                "plugin-contrast-restoration.json",
                "49-security-observations.json",
                "49-plugin-application-security-trace.zip",
            ),
            "53-record-manager": (
                "53-record-manager.json",
                "53-record-manager-overview.png",
                "53-record-manager-list.png",
                "53-record-manager-reopened.png",
                "53-record-manager-trace.zip",
                "53-create.png",
                "53-update.png",
                "53-normalize.png",
                "53-confirm-delete-rejected.png",
                "53-confirm-delete-approved.png",
                "52-picker-export-select.png",
            ),
            "56-plugin-transactions": (
                "56-transactions.json",
                "56-transactions.png",
                "56-rules.png",
                "56-commit.png",
                "56-balance-rejected.png",
                "56-plugin-transactions-trace.zip",
            ),
            "57-plugin-datasets": (
                "57-datasets.json",
                "57-datasets.png",
                "57-picker-dataset-cancel.png",
                "57-picker-dataset-select.png",
                "57-plugin-datasets-trace.zip",
            ),
            "58-plugin-integration-evidence": (
                "58-integration.json",
                "58-integration.png",
                "58-rules.png",
                "58-seed-commit.png",
                "58-concurrent-receipts.json",
                "58-concurrent-settled.png",
                "58-archive-confirmation.png",
                "58-picker-t01-cancel.png",
                "58-picker-t01-select.png",
                "58-picker-t01-reprint-select.png",
                "58-picker-t01-changed-select.png",
                "58-plugin-integration-evidence-trace.zip",
            ),
            "55-plugin-surface-outputs": (
                "55-output-conformance.png",
                "55-plugin-surface-outputs-trace.zip",
                "55-archive-confirmation.png",
                "55-picker-output-small-cancel.png",
                "55-picker-output-small-select.png",
                "55-picker-output-large-select.png",
                "55-picker-output-reprint-select.png",
                "55-picker-output-next-select.png",
            ),
            "52-plugin-capability-services": (
                "52-capability-services.json",
                "52-capability-services.png",
                "52-ui-context.png",
                "52-plugin-capability-services-trace.zip",
                "52-picker-read-cancel.png",
                "52-picker-read-select.png",
                "52-picker-write-select.png",
                "52-picker-import-select.png",
                "52-picker-export-select.png",
                "52-confirm-delete-rejected.png",
                "52-confirm-delete-approved.png",
                "52-attachment-saved.png",
                "52-import-applied.png",
            ),
            "51-plugin-application-commit-unknown": (
                "51-commit-recovered.png",
                "51-unknown-commit.json",
                "51-plugin-application-commit-unknown-trace.zip",
            ),
            "50-plugin-headless-budget": (
                "50-headless-recovered.png",
                "50-plugin-headless-budget-trace.zip",
            ),
            "47-plugin-surface-api": (
                "47-surface-read.png",
                "47-surface-saved.png",
                "47-plugin-surface-api-trace.zip",
            ),
            "35-data-io-interoperability": (
                "35-sheet-cancel.png",
                "35-sheet-csv.png",
                "35-sheet-csv-edit.png",
                "35-sheet-xlsx.png",
                "35-sheet-xlsx-edit.png",
                "35-sheet-conflict.png",
                "35-file-preview-progress.png",
                "35-file-preview-cancel.json",
                "35-picker-import-unicode-csv-select.png",
                "35-picker-import-unicode-xlsx-select.png",
                "35-native-import-picker.json",
                "35-import-management-history.png",
                "35-import-management-reopened.png",
                "35-source-import-history.png",
                "35-source-import-targets.png",
                "35-source-import-reopened.png",
                "35-source-import-negative.png",
                "35-source-import-attachment-download.png",
                "35-base-import-cancel.png",
                "35-base-import-cancel.json",
                "35-base-import-window.png",
                "35-base-import-preview.png",
                "35-base-import.json",
                "35-base-import-history.png",
                "35-base-import-reopened.png",
            ),
            "36-backend-import-exit": (
                "36-import-aborted-after-backend-exit.png",
                "36-import-management-worker-exit.png",
            ),
        }.get(scenario_id, ())
        for filename in scenario_evidence:
            copied = _copy_if_file(
                run_source / scenario_id / filename, run_destination / scenario_id / filename
            )
            if not copied and item["status"] == "passed":
                raise ValueError(
                    f"passing {scenario_id} report lacks screenshot evidence: {filename}"
                )
        if scenario_id == "55-plugin-surface-outputs":
            for filename in (
                "small.xlsx",
                "large.xlsx",
                "reprint.xlsx",
                "new-template.xlsx",
                "output-proof.json",
            ):
                relative = Path("_runtime") / "55" / "controls" / filename
                if (
                    not _copy_if_file(run_source / relative, run_destination / relative)
                    and item["status"] == "passed"
                ):
                    raise ValueError(f"passing {scenario_id} lacks saved output: {filename}")
        if scenario_id == "57-plugin-datasets":
            for filename in ("57-dataset.csv", "57-dataset-proof.json"):
                relative = Path("_runtime") / "57" / "controls" / filename
                if (
                    not _copy_if_file(run_source / relative, run_destination / relative)
                    and item["status"] == "passed"
                ):
                    raise ValueError(f"passing {scenario_id} lacks saved dataset: {filename}")
        if scenario_id == "58-plugin-integration-evidence":
            for filename in (
                "58-t01.xlsx",
                "58-t01-reprint.xlsx",
                "58-t01-reprint-changed.xlsx",
                "58-t01-proof.json",
            ):
                relative = Path("_runtime") / "58" / "controls" / filename
                if (
                    not _copy_if_file(run_source / relative, run_destination / relative)
                    and item["status"] == "passed"
                ):
                    raise ValueError(f"passing {scenario_id} lacks saved T01 artifact: {filename}")
        if scenario_id == "35-data-io-interoperability":
            # Bounded measurements for every outcome; the full runtime tree
            # stays failure-only. A passed S35 needs one operationId whose
            # business and file drains both completed without error; failed
            # reports keep empty/partial forensics.
            completed_operations = _persist_s35_audit_drain_measurements(
                run_source,
                run_destination / scenario_id / "35-audit-drain.json",
            )
            if item["status"] == "passed" and not completed_operations:
                raise ValueError(
                    f"passing {scenario_id} report lacks a completed audit-drain pair: "
                    "expected business and file phase completed without error "
                    "under one operationId"
                )
        if scenario_id == "42-file-document-native-operations":
            if item["status"] == "passed":
                copy_runtime_diagnostics(
                    run_source / "_runtime" / "42" / "controls" / "preview-host",
                    run_destination / "_runtime" / "42" / "controls" / "preview-host",
                    preview_host=True,
                    preview_logs_only=True,
                )
            for filename in (
                "415-native-file-document.png",
                "42-file-document-native-operations-trace.zip",
            ):
                copied = _copy_if_file(
                    run_source / scenario_id / filename, run_destination / scenario_id / filename
                )
                if not copied and item["status"] == "passed":
                    raise ValueError(f"passing S42 report lacks native evidence: {filename}")
        phase_evidence = {
            "15-workspace-snapshot-package": {
                "seed": (
                    "15-snapshot-package-seed.json",
                    "54-model-native-create.png",
                    "15-workspace-snapshot-package-trace.zip",
                ),
                "resume": (
                    "15-snapshot-package-reopened.json",
                    "15-imported-plugin-catalog.png",
                    "15-source-workspace-preserved.png",
                    "15-workspace-snapshot-package-trace.zip",
                ),
            },
            "54-plugin-models": {
                "seed": (
                    "54-models.json",
                    "54-model-native-create.png",
                    "54-model-native-map.png",
                    "54-model-native-upgrade.png",
                    "54-plugin-models-trace.zip",
                ),
                "resume": ("54-models-reopened.json", "54-plugin-models-trace.zip"),
            },
            "48-plugin-applications": {
                "seed": ("48-application-sidebar.png", "48-plugin-applications-trace.zip"),
                "resume": (
                    "48-application-sidebar.png",
                    "48-native-approved.png",
                    "48-native-rejected.png",
                    "48-plugin-print-scope.png",
                    "48-plugin-print-dialog-opened.png",
                    "48-plugin-print-preview-second.png",
                    "48-plugin-print-preview.json",
                    "48-plugin-applications-trace.zip",
                ),
            },
            "39-file-workflow-combination": {
                "seed": (
                    "39-record-file-entry.png",
                    "39-restored-revision-tree.png",
                    "39-restored-search.png",
                ),
                "resume": ("39-resumed.png",),
            },
            "44-file-restore-crash": {
                "seed": (
                    "44-file-restore-crash-before-kill.png",
                    "44-file-restore-crash-before-kill-trace.zip",
                ),
                "resume": ("44-file-restore-crash.png", "44-file-restore-crash-trace.zip"),
            },
            "16-dashboard-lifecycle": {
                # Preservation is proven by two independent restart phases; both
                # the resume and the reopened run must keep their reconciliation
                # evidence, screenshots and the real per-phase trace.
                "resume": (
                    "16-legacy-layout-warning.png",
                    "16-replacement-business-page.png",
                    "16-legacy-reconciliation.json",
                    "16-dashboard-lifecycle-trace.zip",
                ),
                "reopened": (
                    "16-legacy-layout-warning.png",
                    "16-replacement-business-page.png",
                    "16-legacy-reconciliation.json",
                    "16-dashboard-lifecycle-trace.zip",
                ),
            },
        }.get(scenario_id)
        if phase_evidence is None:
            continue
        for phase, filenames in phase_evidence.items():
            phase_root = run_source / scenario_id / phase
            phase_runs = []
            if phase_root.is_dir():
                for phase_run in phase_root.iterdir():
                    if (
                        not phase_run.is_dir()
                        or re.fullmatch(r"\d{8}T\d{6}Z", phase_run.name) is None
                    ):
                        continue
                    try:
                        datetime.strptime(phase_run.name, "%Y%m%dT%H%M%SZ")
                    except ValueError:
                        continue
                    phase_runs.append(phase_run)
            latest = max(phase_runs, key=lambda path: path.name, default=None)
            for filename in filenames:
                copied = latest is not None and _copy_if_file(
                    latest / filename,
                    run_destination / scenario_id / phase / latest.name / filename,
                )
                if not copied and item["status"] == "passed":
                    raise ValueError(
                        f"passing {scenario_id} report lacks image/trace evidence: {filename}"
                    )
    for item in failed_scenarios:
        scenario_id = item.get("scenario")
        if (
            not isinstance(scenario_id, str)
            or re.fullmatch(r"\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*", scenario_id) is None
        ):
            continue
        scenario_source = run_source / scenario_id
        scenario_destination = run_destination / scenario_id
        for filename in PRODUCT_E2E_EVIDENCE_FILES:
            _copy_if_file(scenario_source / filename, scenario_destination / filename)
        for filename in (
            f"{scenario_id}-result.json",
            f"{scenario_id}-trace.zip",
            f"{scenario_id}.png",
            "fault-result.json",
            "storage-proof-result.json",
        ):
            _copy_if_file(scenario_source / filename, scenario_destination / filename)

        scenario_number = scenario_id.partition("-")[0]
        runtime_root = run_source / "_runtime" / scenario_number
        if scenario_id == "53-record-manager":
            for filename in (
                "53-record-manager.json",
                "53-record-manager-overview.png",
                "53-record-manager-list.png",
                "53-record-manager-reopened.png",
                "53-create.png",
                "53-update.png",
                "53-normalize.png",
                "53-confirm-delete-rejected.png",
                "53-confirm-delete-approved.png",
                "52-picker-export-select.png",
                "plugin-file-dialog-result.json",
                "plugin-file-dialog-observation.json",
                "plugin-native-result.json",
                "plugin-native-observation.json",
            ):
                _copy_if_file(scenario_source / filename, scenario_destination / filename)
        if scenario_id == "52-plugin-capability-services":
            for filename in (
                "52-capability-services.json",
                "52-capability-services.png",
                "52-ui-context.png",
                "52-picker-read-cancel.png",
                "52-picker-read-select.png",
                "52-picker-write-select.png",
                "52-picker-import-select.png",
                "52-picker-export-select.png",
                "52-confirm-delete-rejected.png",
                "52-confirm-delete-approved.png",
                "52-attachment-saved.png",
                "52-import-applied.png",
                "plugin-file-dialog-result.json",
                "plugin-file-dialog-observation.json",
                "plugin-native-result.json",
                "plugin-native-observation.json",
            ):
                _copy_if_file(scenario_source / filename, scenario_destination / filename)
        if scenario_id == "49-plugin-application-security":
            for filename in (
                "plugin-contrast-original.json",
                "plugin-contrast-restoration.json",
                "plugin-contrast-cleanup.json",
                "plugin-native-result.json",
                "plugin-native-observation.json",
            ):
                _copy_if_file(scenario_source / filename, scenario_destination / filename)
        if scenario_id == "42-file-document-native-operations":
            for filename in (
                "file-document-native-request.json",
                "file-document-native-result.json",
            ):
                _copy_if_file(scenario_source / filename, scenario_destination / filename)
            for filename in (
                "document-native-arm.json",
                "document-native-target.json",
                "document-native-drag-started.json",
                "document-native-drag-completed.json",
                "document-native-drop-result.json",
                "document-native-preview-result.json",
                "document-native-open-baseline.json",
            ):
                _copy_if_file(
                    runtime_root / "controls" / filename,
                    run_destination / "_runtime" / scenario_number / "controls" / filename,
                )

        copy_runtime_diagnostics(
            runtime_root / "host",
            run_destination / "_runtime" / scenario_number / "host",
        )
        copy_runtime_diagnostics(
            runtime_root / "controls" / "preview-host",
            run_destination / "_runtime" / scenario_number / "controls" / "preview-host",
            preview_host=True,
        )
        if scenario_id in {
            "11-plugin-mutation",
            "33-host-grid-presentation",
            "39-file-workflow-combination",
            "44-file-restore-crash",
            "48-plugin-applications",
            "54-plugin-models",
            "15-workspace-snapshot-package",
        }:
            for phase in ("seed", "resume"):
                phase_root = scenario_source / phase
                if not phase_root.is_dir():
                    continue
                for phase_run in sorted(phase_root.iterdir()):
                    if (
                        not phase_run.is_dir()
                        or re.fullmatch(r"\d{8}T\d{6}Z", phase_run.name) is None
                    ):
                        continue
                    retained = scenario_destination / phase / phase_run.name
                    for filename in (
                        *PRODUCT_E2E_EVIDENCE_FILES,
                        f"{scenario_id}-result.json",
                        f"{scenario_id}-trace.zip",
                        f"{scenario_id}.png",
                    ):
                        _copy_if_file(phase_run / filename, retained / filename)
                    if scenario_id == "11-plugin-mutation" and phase == "seed":
                        _persist_s11_rejection(
                            phase_run / "plugin-native-result.json",
                            retained / "plugin-native-result.json",
                            run_source,
                        )
                    if scenario_id == "54-plugin-models":
                        for filename in (
                            "model-native-combos.json",
                            "plugin-native-result.json",
                            "plugin-native-observation.json",
                        ):
                            _copy_if_file(phase_run / filename, retained / filename)
                    if scenario_id == "48-plugin-applications":
                        for filename in (
                            "48-plugin-print-preview.json",
                            "48-plugin-print-preview-unobservable.json",
                            "48-plugin-print-preview-failed.png",
                            "48-plugin-print-dialog-opened.png",
                            "48-plugin-print-preview-second.png",
                            "48-plugin-print-preview-navigation.png",
                        ):
                            _copy_if_file(phase_run / filename, retained / filename)
                    if scenario_id == "15-workspace-snapshot-package":
                        for filename in (
                            "15-snapshot-package-seed.json",
                            "15-snapshot-package-reopened.json",
                            "15-imported-plugin-catalog.png",
                            "15-source-workspace-preserved.png",
                        ):
                            _copy_if_file(phase_run / filename, retained / filename)
                    if scenario_id == "44-file-restore-crash":
                        for filename in (
                            "fault-request.json",
                            "fault-result.json",
                            "44-restore-crash-checkpoint.json",
                            "44-file-restore-crash-before-kill.png",
                            "44-file-restore-crash-before-kill-trace.zip",
                        ):
                            _copy_if_file(phase_run / filename, retained / filename)
            copy_runtime_diagnostics(
                scenario_source / "persistent" / "host",
                scenario_destination / "persistent" / "host",
            )
        if scenario_id == "40-file-history-capacity":
            for scale in ("near-limit-9980x9990", "depth-4096"):
                scale_root = scenario_source / "scales" / scale
                if scale_root.is_dir():
                    for scale_run in sorted(scale_root.iterdir()):
                        if (
                            not scale_run.is_dir()
                            or re.fullmatch(r"\d{8}T\d{6}Z", scale_run.name) is None
                        ):
                            continue
                        retained = scenario_destination / "scales" / scale / scale_run.name
                        for filename in (
                            *PRODUCT_E2E_EVIDENCE_FILES,
                            f"{scenario_id}-result.json",
                            f"{scenario_id}-trace.zip",
                            f"{scenario_id}.png",
                        ):
                            _copy_if_file(scale_run / filename, retained / filename)
                copy_runtime_diagnostics(
                    scenario_source / "persistent" / "host" / scale,
                    scenario_destination / "persistent" / "host" / scale,
                )
        if scenario_id == "24-directory-replica-conflict":
            for phase in REPLICA_E2E_PHASES:
                for host in REPLICA_E2E_HOSTS:
                    host_source = scenario_source / phase / "hosts" / host
                    host_destination = scenario_destination / phase / "hosts" / host
                    for filename in (
                        *PRODUCT_E2E_EVIDENCE_FILES,
                        *REPLICA_E2E_HOST_EVIDENCE_FILES,
                        f"{scenario_id}-result.json",
                        f"{scenario_id}-trace.zip",
                        f"{scenario_id}.png",
                    ):
                        _copy_if_file(host_source / filename, host_destination / filename)
                    copy_runtime_diagnostics(
                        runtime_root / host / "host",
                        run_destination / "_runtime" / scenario_number / host / "host",
                    )
    return run_destination


def persist_runtime_baseline_evidence(
    source_report: Path,
    destination_root: Path,
    *,
    expected_candidate: dict[str, object] | None,
    require_passing_report: bool = False,
) -> Path | None:
    """Persist one closed runtime-baseline report before the QA temp root is removed."""

    if not source_report.is_file():
        return None
    report = json.loads(source_report.read_text(encoding="utf-8"))
    expected_fields = {
        "contractVersion",
        "evidenceKind",
        "status",
        "coverage",
        "identity",
        "releaseCandidate",
        "sampling",
        "workspace",
        "firstTable",
        "rpcLatency",
        "measurements",
        "lifecycle",
        "errors",
    }
    if (
        not isinstance(report, dict)
        or set(report) != expected_fields
        or report.get("contractVersion") != "1.0"
        or report.get("evidenceKind") != "packaged-runtime-baseline"
        or report.get("status") not in {"passed", "failed"}
        or not isinstance(report.get("errors"), list)
    ):
        raise ValueError(f"runtime baseline report has an invalid contract: {source_report}")
    if report["status"] == "passed" and report["errors"]:
        raise ValueError(f"passing runtime baseline report contains errors: {source_report}")
    if report["status"] == "passed" and (
        expected_candidate is None or report["releaseCandidate"] != expected_candidate
    ):
        raise ValueError(
            f"runtime baseline report does not match the verified candidate: {source_report}"
        )
    if require_passing_report and report["status"] != "passed":
        raise ValueError(
            f"runtime baseline stage did not produce a passing report: {source_report}"
        )
    destination = destination_root / source_report.name
    if not _copy_if_file(source_report, destination):
        raise OSError(f"could not copy runtime baseline report: {source_report}")
    copied = json.loads(destination.read_text(encoding="utf-8"))
    if copied != report:
        raise OSError(f"persisted runtime baseline report changed during copy: {destination}")
    return destination


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--list", action="store_true")
    mode.add_argument("--ci", action="store_true")
    mode.add_argument("--quick", action="store_true")
    mode.add_argument("--stage", choices=STAGES)
    mode.add_argument("--lane", choices=tuple(LANE_STAGES))
    parser.add_argument("--json-report", type=Path)
    parser.add_argument("--package-root", type=Path)
    parser.add_argument("--package-archive", type=Path)
    return parser


def _main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    if args.quick:
        if args.package_root or args.package_archive or args.json_report:
            _parser().error("quick checks cannot produce or consume candidate evidence")
        try:
            automation_project.quick_checks()
        except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as exc:
            print(f"quick checks failed: {exc}", file=sys.stderr)
            return 1
        return _race_preflight()
    if args.list:
        print("\n".join(STAGES))
        return 0
    try:
        starting_commit = handoff_gate.git_head_sha()
        dependencies = handoff_gate.load_dependencies()
        starting_hashes = handoff_gate.artifact_hashes(dependencies)
        starting_source_hash = handoff_gate.release_source_hash(dependencies)
    except (OSError, RuntimeError, ValueError) as exc:
        print(f"failed to capture gate identity: {exc}", file=sys.stderr)
        return 2
    starting_candidate: dict[str, object] | None = None
    if args.ci or args.lane:
        if args.package_root is None or args.package_archive is None:
            print(
                "--ci/--lane requires --package-root and --package-archive "
                "for immutable candidate binding",
                file=sys.stderr,
            )
            return 2
        try:
            starting_candidate = release_candidate.candidate_evidence(
                args.package_root,
                args.package_archive,
            )
        except release_candidate.CandidateError as exc:
            print(f"failed to capture release candidate: {exc}", file=sys.stderr)
            return 2
    if args.stage:
        result = (
            run_stage(args.stage, args.package_root)
            if args.package_archive is None
            else run_stage(args.stage, args.package_root, args.package_archive)
        )
        results = [result]
        _write_console_text(sys.stdout, result.stdout)
        _write_console_text(sys.stderr, result.stderr)
        code = result.returncode
    elif args.lane:
        code, results = run_lane(args.lane, args.package_root, args.package_archive)
    elif args.ci:
        code, results = run_ci(args.package_root, args.package_archive)
    else:
        _parser().error("choose --list, --stage, --lane, or --ci")
    ending_commit = handoff_gate.git_head_sha()
    ending_dependencies = handoff_gate.load_dependencies()
    ending_hashes = handoff_gate.artifact_hashes(ending_dependencies)
    ending_source_hash = handoff_gate.release_source_hash(ending_dependencies)
    identity_stable = (
        starting_commit == ending_commit
        and starting_hashes == ending_hashes
        and starting_source_hash == ending_source_hash
    )
    if not identity_stable:
        print(
            "release identity changed while the gate was running",
            file=sys.stderr,
        )
        code = code or 1
    if args.ci and not has_required_webview2_evidence(results):
        print("required WebView2 evidence is missing, skipped, or failed", file=sys.stderr)
        code = code or 1
    if args.ci and code == 0 and tuple(result.stage for result in results) != STAGES:
        print("complete QA stage coverage is missing or out of order", file=sys.stderr)
        code = 1
    ending_candidate: dict[str, object] | None = None
    candidate_stable = not (args.ci or args.lane)
    if (
        (args.ci or args.lane)
        and args.package_root is not None
        and args.package_archive is not None
    ):
        try:
            ending_candidate = release_candidate.candidate_evidence(
                args.package_root,
                args.package_archive,
            )
            candidate_stable = starting_candidate == ending_candidate
        except release_candidate.CandidateError as exc:
            print(f"release candidate verification failed: {exc}", file=sys.stderr)
            candidate_stable = False
        if not candidate_stable:
            print("release candidate changed while the gate was running", file=sys.stderr)
            code = code or 1
    if args.ci or args.lane:
        evidence_sources: list[tuple[Path, bool, tuple[str, ...] | None]] = []
        for stage, directory in PRODUCT_E2E_EVIDENCE_DIRS.items():
            product_e2e_result = next(
                (result for result in results if result.stage == stage),
                None,
            )
            if product_e2e_result is not None:
                evidence_sources.append(
                    (
                        _qa_temp_dir() / directory,
                        product_e2e_result.returncode == 0,
                        product_e2e_partition(load_scenarios(), stage),
                    )
                )
        if args.lane and any(
            result.stage == "fault-injection" and result.returncode != 0 for result in results
        ):
            evidence_sources.append((_qa_temp_dir() / "fault-injection", False, None))

        for source_root, required, expected_scenarios in evidence_sources:
            try:
                destination_root = (
                    REPO_ROOT / "build" / "automation" / "lane-evidence" / args.lane
                    if args.lane
                    else _qa_temp_dir() / "checked-product-e2e" / source_root.name
                )
                evidence_path = persist_product_e2e_evidence(
                    source_root,
                    destination_root,
                    require_passing_report=required,
                    expected_scenarios=expected_scenarios,
                )
                if evidence_path is None:
                    print(
                        f"no product E2E report found under {source_root}",
                        file=sys.stderr,
                    )
                    if required:
                        code = code or 1
                else:
                    print(
                        f"product E2E evidence persisted at {evidence_path}",
                        file=sys.stderr,
                    )
            except (OSError, ValueError, json.JSONDecodeError) as exc:
                print(f"could not persist product E2E evidence: {exc}", file=sys.stderr)
                if required:
                    code = code or 1
    if args.lane:
        if any(result.stage == "go-coverage" and result.returncode == 0 for result in results):
            filename = "capacity-qualification.json"
            source = REPO_ROOT / "build" / "qa" / "415-capacity" / filename
            destination = (
                REPO_ROOT
                / "build"
                / "automation"
                / "lane-evidence"
                / args.lane
                / "415-capacity"
                / filename
            )
            try:
                if not _copy_if_file(source, destination):
                    raise ValueError(f"passing Go coverage lacks capacity evidence: {filename}")
            except (OSError, ValueError) as exc:
                print(f"could not persist capacity evidence: {exc}", file=sys.stderr)
                code = code or 1
        runtime_baseline_result = next(
            (result for result in results if result.stage == "runtime-baseline"),
            None,
        )
        if runtime_baseline_result is not None:
            source_report = _qa_temp_dir() / "r" / "packaged-runtime-baseline.json"
            required = runtime_baseline_result.returncode == 0
            try:
                evidence_path = persist_runtime_baseline_evidence(
                    source_report,
                    REPO_ROOT / "build" / "automation" / "lane-evidence" / args.lane,
                    expected_candidate=ending_candidate,
                    require_passing_report=required,
                )
                if evidence_path is None:
                    print(
                        f"no runtime baseline report found at {source_report}",
                        file=sys.stderr,
                    )
                    code = code or 1
                else:
                    print(
                        f"runtime baseline evidence persisted at {evidence_path}",
                        file=sys.stderr,
                    )
            except (OSError, ValueError, json.JSONDecodeError) as exc:
                print(f"could not persist runtime baseline evidence: {exc}", file=sys.stderr)
                code = code or 1
    release_eligible = bool(
        args.ci
        and code == 0
        and identity_stable
        and candidate_stable
        and ending_candidate is not None
        and has_required_webview2_evidence(results)
    )
    if args.json_report:
        args.json_report.parent.mkdir(parents=True, exist_ok=True)
        args.json_report.write_text(
            json.dumps(
                {
                    "schemaVersion": 2,
                    "reportKind": "lane" if args.lane else ("complete" if args.ci else "stage"),
                    "lane": args.lane,
                    "ok": code == 0,
                    "releaseEligible": release_eligible,
                    "generatedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
                    "commit": ending_commit,
                    "artifactHashes": ending_hashes,
                    "sourceHash": ending_source_hash,
                    "releaseCandidate": ending_candidate,
                    "results": [item.to_dict() for item in results],
                },
                ensure_ascii=False,
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
    return code


def main(argv: list[str] | None = None) -> int:
    code: int | None = None
    try:
        code = _main(argv)
        return code
    finally:
        if QA_RUN_TEMP_DIR is not None:
            if code == 0:
                try:
                    _cleanup_qa_temp_dir()
                except OSError as exc:
                    print(
                        f"could not clean QA temporary evidence at {QA_RUN_TEMP_DIR}: {exc}",
                        file=sys.stderr,
                    )
            else:
                print(f"QA failure evidence retained at {QA_RUN_TEMP_DIR}", file=sys.stderr)


if __name__ == "__main__":
    raise SystemExit(main())
