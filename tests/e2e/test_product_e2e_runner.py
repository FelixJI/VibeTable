from __future__ import annotations

import ast
import base64
import hashlib
import inspect
import io
import json
import sqlite3
import subprocess
from collections.abc import Mapping, Sequence
from contextlib import closing, contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import IO, Any

import pytest

from scripts.node_toolchain import ensure_node
from scripts.qa.windows_process_scope import (
    ProcessScopeLaunchError,
    ProcessScopeMember,
    ProcessScopeQueryError,
    ProcessScopeSnapshot,
    ProcessWorkingSetMember,
    ProcessWorkingSetSnapshot,
)
from tests.e2e import product_e2e_runner as runner
from tests.e2e.windows_tcp_listener_owner import (
    OwnerLeaseCleanupReport,
    PortReleaseReport,
    TcpListenerRow,
    WindowsTcpListenerOwnerLease,
    _capture_with_adapter,
)


def _restore_crash_fixture(tmp_path: Path) -> tuple[dict[str, str], Path, Path]:
    request = {
        "requestId": "restore",
        "action": "kill-restore-sidecar",
        "workspaceId": "11111111-1111-4111-8111-111111111111",
        "operationId": "22222222-2222-4222-8222-222222222222",
    }
    local_data = tmp_path / "host" / "local-data"
    root = local_data / "shell" / "workspaces" / request["workspaceId"]
    metadata = root / ".vibetable"
    registry = local_data / "shell"
    registry.mkdir(parents=True)
    (registry / "workspace-registry-v2.json").write_text(
        json.dumps(
            {"workspaces": [{"workspaceId": request["workspaceId"], "selectedRoot": str(root)}]}
        ),
        encoding="utf-8",
    )
    for folder in ("topology", "coordination"):
        (metadata / folder).mkdir(parents=True)
    (metadata / "workspace.json").write_text(
        json.dumps({"workspaceId": request["workspaceId"]}), encoding="utf-8"
    )
    head = {"mutationRevision": 3, "sessionEpoch": 7, "fenceEpoch": 2, "claimId": "claim"}
    result = {"revisionId": "restore", "revisionOrdinal": 3, "formalVersion": 3}
    with closing(sqlite3.connect(metadata / "topology" / "filehistory-head.db")) as db, db:
        db.executescript(
            "CREATE TABLE filehistory_heads(workspace_id, mutation_revision, session_epoch, fence_epoch, claim_id);"
            "CREATE TABLE filehistory_operation_receipts(workspace_id, operation_id, method, scope, request_hash, result_json);"
        )
        db.execute(
            "INSERT INTO filehistory_heads VALUES(?,?,?,?,?)",
            (request["workspaceId"], *head.values()),
        )
        db.execute(
            "INSERT INTO filehistory_operation_receipts VALUES(?,?,?,?,?,?)",
            (
                request["workspaceId"],
                request["operationId"],
                "fileHistory.restore",
                "workspace",
                "existing-contract",
                json.dumps(result),
            ),
        )
    with closing(sqlite3.connect(metadata / "coordination" / "write-coordinator.db")) as db, db:
        db.executescript(
            "CREATE TABLE mutation_intents(workspace_id, mutation_revision, session_epoch, fence_epoch, claim_id, state);"
            "CREATE TABLE coordination_state(singleton, workspace_id, mutation_revision);"
        )
        db.execute(
            "INSERT INTO mutation_intents VALUES(?,?,?,?,?,?)",
            (request["workspaceId"], *head.values(), "prepared"),
        )
        db.execute("INSERT INTO coordination_state VALUES(1,?,2)", (request["workspaceId"],))
    with closing(sqlite3.connect(metadata / "coordination" / "workspace-v2.db")) as db, db:
        db.execute(
            "CREATE TABLE rpc_operation_receipts(workspace_id, operation_id, method, result_json)"
        )
    journal_dir = metadata / "coordination" / "file-materializer"
    journal_dir.mkdir()
    (journal_dir / "journal.json").write_text(
        json.dumps({**head, "workspaceId": request["workspaceId"], "state": "applied"}),
        encoding="utf-8",
    )
    (root / "files").mkdir()
    (root / "files" / "restore-crash-44.txt").write_text("historical", encoding="utf-8")
    controls = tmp_path / "evidence" / "_runtime" / "controls"
    controls.mkdir(parents=True)
    (controls / "file-restore-barrier.ready.json").write_text(
        json.dumps(
            {
                **head,
                "pid": 43,
                "point": "before-finish-committed-mutation",
                "workspaceId": request["workspaceId"],
                "operationId": request["operationId"],
                "result": result,
            }
        ),
        encoding="utf-8",
    )
    evidence = controls.parent.parent
    for name in ("seed.png", "seed-trace.zip"):
        (evidence / name).write_bytes(b"fixture")
    (evidence / "44-restore-crash-checkpoint.json").write_text(
        json.dumps(
            {
                "workspaceId": request["workspaceId"],
                "restoreCrash": {
                    "request": {
                        "type": "workspace.v2.request",
                        "requestId": "actual-ui-restore",
                        "payload": {
                            "method": "fileHistory.restore",
                            "wire": {"operationId": request["operationId"]},
                        },
                    },
                    "checkpoint": {
                        "bridgeDiagnostics": {
                            "failures": [],
                            "pending": [
                                {
                                    "requestId": "actual-ui-restore",
                                    "requestType": "fileHistory.restore",
                                }
                            ],
                        },
                        "rendererDiagnosticsClean": True,
                        "screenshot": str(evidence / "seed.png"),
                        "trace": str(evidence / "seed-trace.zip"),
                    },
                },
            }
        ),
        encoding="utf-8",
    )
    return request, local_data, controls


@pytest.mark.parametrize(
    "case",
    [
        "exact",
        "wrong-pid",
        "unverified",
        "ambiguous",
        "unapplied",
        "finished",
        "unexpected-field",
        "no-checkpoint",
        "not-44-seed",
        "first-host-recovered",
        "scope-not-empty",
    ],
)
def test_restore_crash_kill_requires_independent_publication_and_exact_job_pid(
    tmp_path: Path, case: str
) -> None:
    request, local_data, controls = _restore_crash_fixture(tmp_path)
    members = [
        ProcessScopeMember(42, "VibeTable.Next.exe", True),
        ProcessScopeMember(
            43 if case != "wrong-pid" else 44, "vibetable-pb.exe", case != "unverified"
        ),
    ]
    if case == "ambiguous":
        members.append(ProcessScopeMember(44, "vibetable-pb.exe", True))
    metadata = local_data / "shell" / "workspaces" / request["workspaceId"] / ".vibetable"
    if case == "unapplied":
        journal_path = metadata / "coordination" / "file-materializer" / "journal.json"
        journal = json.loads(journal_path.read_text(encoding="utf-8"))
        journal["state"] = "prepared"
        journal_path.write_text(json.dumps(journal), encoding="utf-8")
    if case == "finished":
        with closing(sqlite3.connect(metadata / "coordination" / "write-coordinator.db")) as db, db:
            db.execute("UPDATE mutation_intents SET state = 'committed'")
    if case == "unexpected-field":
        request["pid"] = "43"
    if case == "no-checkpoint":
        (controls.parent.parent / "44-restore-crash-checkpoint.json").unlink()
    terminated: list[str] = []

    class Scope:
        root = _FakeRoot()

        @staticmethod
        def snapshot() -> ProcessScopeSnapshot:
            return ProcessScopeSnapshot(members=tuple(members))

        @staticmethod
        def terminate_unique(executable_name: str) -> runner.TargetTerminationResult:
            terminated.append(executable_name)
            return runner.TargetTerminationResult(
                "terminated", terminated_pid=43, matched_pids=(43,)
            )

        @staticmethod
        def terminate_all() -> runner.ScopeTerminationResult:
            terminated.append("owned-host-scope")
            if case == "first-host-recovered":
                with (
                    closing(
                        sqlite3.connect(metadata / "coordination" / "write-coordinator.db")
                    ) as db,
                    db,
                ):
                    db.execute("UPDATE mutation_intents SET state = 'committed'")
            return runner.ScopeTerminationResult(True, remaining_pids=())

        @staticmethod
        def wait_empty(*, timeout: float = 5.0) -> runner.ScopeWaitResult:
            assert timeout == 5.0
            return runner.ScopeWaitResult((42,) if case == "scope-not-empty" else ())

        @staticmethod
        def working_set_snapshot() -> ProcessWorkingSetSnapshot:
            return ProcessWorkingSetSnapshot(())

    result = runner._handle_restore_crash_request(
        request,
        host_scope=Scope(),
        local_data=local_data,
        controls=controls,
        allow_owned_host_crash=case != "not-44-seed",
    )
    assert result["status"] == ("completed" if case == "exact" else "failed")
    assert terminated == (
        ["vibetable-pb.exe", "owned-host-scope"]
        if case in {"exact", "first-host-recovered", "scope-not-empty"}
        else []
    )


def test_restore_storage_proof_is_bound_to_the_registered_uuid(tmp_path: Path) -> None:
    request, local_data, _ = _restore_crash_fixture(tmp_path)
    proof = runner._file_restore_storage_proof(request, local_data)
    assert proof["receipt"]["method"] == "fileHistory.restore"
    assert proof["intent"]["state"] == "prepared"
    assert proof["bytes"] == "historical"
    request["workspaceId"] = "33333333-3333-4333-8333-333333333333"
    with pytest.raises(ValueError, match="registered synthetic root"):
        runner._file_restore_storage_proof(request, local_data)


@pytest.mark.parametrize(
    "case",
    [
        "later-head",
        "seed-still-prepared",
        "wrong-mutation",
        "wrong-session",
        "wrong-fence",
        "wrong-claim",
        "unknown-binding-field",
        "zero",
        "negative",
        "boolean",
        "overflow",
        "invalid-claim",
        "missing-binding",
        "extra-request-field",
        "kill-with-binding",
    ],
)
def test_restore_observation_requires_the_exact_seed_intent_after_head_changes(
    tmp_path: Path,
    case: str,
) -> None:
    request, local_data, controls = _restore_crash_fixture(tmp_path)
    metadata = local_data / "shell" / "workspaces" / request["workspaceId"] / ".vibetable"
    binding: dict[str, object] = {
        "mutationRevision": 3,
        "sessionEpoch": 7,
        "fenceEpoch": 2,
        "claimId": "33333333-3333-4333-8333-333333333333",
    }
    later = {
        "mutationRevision": 4,
        "sessionEpoch": 8,
        "fenceEpoch": 3,
        "claimId": "44444444-4444-4444-8444-444444444444",
    }
    with closing(sqlite3.connect(metadata / "coordination" / "write-coordinator.db")) as db, db:
        db.execute(
            "UPDATE mutation_intents SET claim_id = ?, state = ? WHERE mutation_revision = 3",
            (binding["claimId"], "prepared" if case == "seed-still-prepared" else "committed"),
        )
        db.execute(
            "INSERT INTO mutation_intents VALUES(?,?,?,?,?,?)",
            (request["workspaceId"], *later.values(), "committed"),
        )
        db.execute("UPDATE coordination_state SET mutation_revision = 4")
    with closing(sqlite3.connect(metadata / "topology" / "filehistory-head.db")) as db, db:
        db.execute(
            "UPDATE filehistory_heads SET mutation_revision = ?, session_epoch = ?, "
            "fence_epoch = ?, claim_id = ?",
            tuple(later.values()),
        )
    (metadata / "coordination" / "file-materializer" / "journal.json").unlink()
    fields = {
        "wrong-mutation": "mutationRevision",
        "wrong-session": "sessionEpoch",
        "wrong-fence": "fenceEpoch",
    }
    if case in fields:
        field = fields[case]
        binding[field] = later[field]
    if case == "wrong-claim":
        binding["claimId"] = later["claimId"]
    if case == "unknown-binding-field":
        binding["unknown"] = 1
    invalid_counters = {"zero": 0, "negative": -1, "boolean": True, "overflow": 1 << 63}
    if case in invalid_counters:
        binding["mutationRevision"] = invalid_counters[case]
    if case == "invalid-claim":
        binding["claimId"] = "claim"
    observation: dict[str, object] = {
        **request,
        "action": "observe-restore-storage",
        "restoreIntent": binding,
    }
    if case == "missing-binding":
        del observation["restoreIntent"]
    if case == "extra-request-field":
        observation["unknown"] = 1
    if case == "kill-with-binding":
        observation["action"] = "kill-restore-sidecar"

    class ReadOnlyScope(_FakeScope):
        def snapshot(self) -> ProcessScopeSnapshot:
            raise AssertionError(
                "Restore storage observation must not query or terminate a process"
            )

        def terminate_unique(self, executable_name: str) -> runner.TargetTerminationResult:
            raise AssertionError(
                "Restore storage observation must not query or terminate a process"
            )

        def terminate_all(self) -> runner.ScopeTerminationResult:
            raise AssertionError(
                "Restore storage observation must not query or terminate a process"
            )

    response = runner._handle_restore_crash_request(
        observation,
        host_scope=ReadOnlyScope(),
        local_data=local_data,
        controls=controls,
    )
    if case == "later-head":
        assert response["status"] == "completed"
        assert response["proof"]["head"] == later
        assert response["proof"]["restoreIntent"] == binding | {"state": "committed"}
    else:
        assert response["status"] == "failed"
        assert response["code"] == "RESTORE_CRASH_PROOF_FAILED"
        if case == "seed-still-prepared":
            assert "seed Restore intent did not finish" in response["message"]


@pytest.mark.parametrize(
    "case", ["exact", "wrong-root", "remaining-child", "port-owned", "owner-close-failed"]
)
def test_restore_crash_lifecycle_is_a_separate_owned_scope_contract(case: str) -> None:
    scope = _FakeScope(exit_code=-9, members=(43,) if case == "remaining-child" else ())
    owner = _FakePortOwnerLease(
        released=case != "port-owned",
        close_error=OSError("closed") if case == "owner-close-failed" else None,
    )
    crash = {
        "ownedHost": {
            "rootPid": 43 if case == "wrong-root" else scope.root.pid,
            "termination": {
                "status": "passed",
                "terminationRequested": True,
                "remainingPids": [],
                "errors": [],
            },
            "remainingPids": [],
            "errors": [],
        }
    }
    report = runner._observe_restore_crash_exit(scope, crash, owner)
    assert report["status"] == ("passed" if case == "exact" else "failed")
    assert report["normalExitRequested"] is False
    assert report["mode"] == "intentional-restore-crash"
    assert owner.closed
    assert (
        runner._lifecycle_exit_report(
            normal_exit_requested=False,
            host_exit_code=-9,
            members_after_exit=[],
            ports_released=True,
        )["status"]
        == "failed"
    )


def test_restore_crash_exit_waits_on_the_stable_handle_after_async_termination() -> None:
    """TerminateJobObject is async: a zero-wait poll can miss the real exit.

    In the CI 37243530031 seed the root polled None at 34 ms while every Job
    fact (members, ports, cleanup) already held — settled Job state does not
    guarantee the root already signaled, so the observer must WAIT on the
    already-held stable handle for the real exit code instead of failing on
    the poll miss. The fixture's wait returns the real code 1.
    """

    class AsyncTerminatedRoot(_FakeRoot):
        def __init__(self) -> None:
            super().__init__(exit_code=None)
            self.wait_timeout: float | None = None

        def wait(self, timeout: float | None = None) -> int:
            self.wait_timeout = timeout
            self.exit_code = 1
            return 1

    root = AsyncTerminatedRoot()
    scope = _FakeScope(members=())
    scope.root = root
    owner = _FakePortOwnerLease(released=True)
    crash = {
        "ownedHost": {
            "rootPid": scope.root.pid,
            "termination": {
                "status": "passed",
                "terminationRequested": True,
                "remainingPids": [],
                "errors": [],
            },
            "remainingPids": [],
            "errors": [],
        }
    }

    report = runner._observe_restore_crash_exit(scope, crash, owner)

    assert report["status"] == "passed"
    assert report["hostExitCode"] == 1
    assert root.wait_timeout is not None
    assert root.wait_timeout > 0
    assert owner.closed


@pytest.mark.parametrize("failure", ["wait-timeout", "stable-handle-error"])
def test_restore_crash_exit_wait_failures_stay_failed_and_close_the_owner(
    failure: str,
) -> None:
    """A missed or failing stable-handle wait must not fabricate an exit."""

    class FailingRoot(_FakeRoot):
        def wait(self, timeout: float | None = None) -> int:
            if failure == "stable-handle-error":
                raise OSError("stable handle wait failed")
            raise subprocess.TimeoutExpired(["fake-host"], 0 if timeout is None else timeout)

    scope = _FakeScope(members=())
    scope.root = FailingRoot(exit_code=None)
    owner = _FakePortOwnerLease(released=True)
    crash = {
        "ownedHost": {
            "rootPid": scope.root.pid,
            "termination": {
                "status": "passed",
                "terminationRequested": True,
                "remainingPids": [],
                "errors": [],
            },
            "remainingPids": [],
            "errors": [],
        }
    }

    report = runner._observe_restore_crash_exit(scope, crash, owner)

    assert report["status"] == "failed"
    assert report["hostExitCode"] is None
    if failure == "stable-handle-error":
        assert "stable handle wait failed" in report["errors"]
    assert owner.closed


def test_restore_crash_exit_waits_share_one_absolute_budget(monkeypatch) -> None:
    """The crash observer shares the normal 35 s budget, never an added one."""

    class Clock:
        value = 100.0

        def monotonic(self) -> float:
            return self.value

        def advance(self, seconds: float) -> None:
            self.value += seconds

    clock = Clock()
    waits: list[tuple[str, float]] = []

    class BudgetRoot(_FakeRoot):
        def wait(self, timeout: float | None = None) -> int:
            assert timeout is not None
            waits.append(("host", timeout))
            clock.advance(timeout)
            raise subprocess.TimeoutExpired(["fake-host"], timeout)

    class BudgetScope(_FakeScope):
        def __init__(self) -> None:
            super().__init__(members=())
            self.root = BudgetRoot()

    class BudgetOwner(_FakePortOwnerLease):
        def observe_release(self, *, timeout: float) -> PortReleaseReport:
            waits.append(("owner", timeout))
            return PortReleaseReport(
                owner_pid=42,
                owner_name="msedgewebview2.exe",
                capture_rows=(),
                release_rows=(),
                decision="listener-released",
                released=True,
                owner_exited=True,
                errors=(),
            )

    monkeypatch.setattr(runner.time, "monotonic", clock.monotonic)
    monkeypatch.setattr(runner.time, "sleep", lambda _seconds: pytest.fail("no polling"))

    report = runner._observe_restore_crash_exit(BudgetScope(), {}, BudgetOwner())

    assert waits == [("host", 30.0), ("owner", 5.0)]
    assert sum(timeout for _name, timeout in waits) == runner.LIFECYCLE_EXIT_TIMEOUT_SECONDS
    assert report["hostExitCode"] is None
    assert report["status"] == "failed"


def _native_document_fixture(tmp_path: Path) -> tuple[dict[str, Any], Path, Path, Path]:
    request = {
        "requestId": "11111111-1111-4111-8111-111111111111",
        "operationId": "22222222-2222-4222-8222-222222222222",
        "workspaceId": "33333333-3333-4333-8333-333333333333",
        "relativePath": "document-native-44444444-4444-4444-8444-444444444444.txt",
        "action": "open-baseline",
    }
    data, controls = tmp_path / "local-data", tmp_path / "controls"
    workspace = data / "shell" / "workspaces" / request["workspaceId"]
    (workspace / ".vibetable").mkdir(parents=True)
    (workspace / "files").mkdir()
    controls.mkdir()
    (workspace / ".vibetable/workspace.json").write_text(
        json.dumps({"workspaceId": request["workspaceId"]}), encoding="utf-8"
    )
    source = workspace / "files" / request["relativePath"]
    source.write_bytes(
        f"VibeTable Task 415 native FileDocument\n{request['relativePath']}\n".encode()
    )
    return request, data, controls, source


@pytest.mark.parametrize(
    "case",
    [
        "exact",
        "copy",
        "cancel",
        "open-baseline",
        "open-observe",
        "uuid",
        "bytes",
        "script",
        "manifest",
    ],
)
def test_native_html_preview_source_has_a_closed_action_and_literal_bytes_boundary(
    tmp_path: Path, case: str
) -> None:
    request, data, controls, txt_source = _native_document_fixture(tmp_path)
    relative = "document-native-preview-44444444-4444-4444-8444-444444444444.html"
    if case == "uuid":
        relative = relative.replace(
            "44444444-4444-4444-8444-444444444444", "44444444444444444444444444444444444444"
        )
    request |= {"action": "preview-observe", "relativePath": relative}
    source = txt_source.parent / relative
    expected = (
        "<!doctype html><html><body><pre>VibeTable Task 415 native preview\n"
        f"{relative}\n</pre></body></html>\n"
    )
    source.write_bytes(expected.encode("utf-8"))
    if case in {"copy", "cancel", "open-baseline", "open-observe"}:
        request["action"] = case
        if case in {"copy", "cancel"}:
            request |= {"cssX": 1, "cssY": 1, "devicePixelRatio": 1}
    elif case == "bytes":
        source.write_bytes(expected.encode("utf-8") + b"changed")
    elif case == "script":
        source.write_bytes(expected.replace("</pre>", "</pre><script>1</script>").encode("utf-8"))
    elif case == "manifest":
        (source.parent.parent / ".vibetable/workspace.json").write_text(
            json.dumps({"workspaceId": "other"}), encoding="utf-8"
        )
    if case == "exact":
        assert runner._document_native_source(request, data, controls) == source.resolve()
    else:
        expected_error = {
            "uuid": "unique synthetic file",
            "manifest": "workspace manifest UUID changed",
            "bytes": "source is not the exact synthetic fixture",
            "script": "source is not the exact synthetic fixture",
        }.get(case, "unique synthetic file")
        with pytest.raises(ValueError, match=expected_error):
            runner._document_native_source(request, data, controls)


@pytest.mark.parametrize(
    "case", ["exact", "source", "outcome", "unverified", "missing-child", "root", "owner", "hidden"]
)
def test_native_preview_requires_real_success_from_a_verified_owned_visible_helper(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    clock = [0.0]
    monkeypatch.setattr(runner.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(
        runner.time, "sleep", lambda seconds: clock.__setitem__(0, clock[0] + seconds)
    )
    request, data, controls, source = _native_document_fixture(tmp_path)
    request["action"] = "preview-observe"
    pid = 42 if case == "root" else 43
    evidence = {
        "source": str(source.resolve()) if case != "source" else str(controls / "other.txt"),
        "outcome": "do-preview-returned" if case != "outcome" else "failed",
        "processId": pid,
        "hwnd": 100,
    }
    (controls / "document-native-preview-result.json").write_text(
        json.dumps(evidence), encoding="utf-8"
    )
    member = SimpleNamespace(
        pid=pid, identity_verified=case != "unverified", executable_name="VibeTable.Next.exe"
    )
    scope = SimpleNamespace(
        root=SimpleNamespace(pid=42),
        snapshot=lambda: SimpleNamespace(members=() if case == "missing-child" else (member,)),
    )
    native = SimpleNamespace(
        owner=lambda _hwnd: pid if case != "owner" else 99,
        user32=SimpleNamespace(IsWindowVisible=lambda _hwnd: case != "hidden"),
        close=lambda: None,
    )
    monkeypatch.setattr(runner, "_DocumentNativeWindows", lambda: native)
    result = runner._handle_document_native_request(
        request, host_scope=scope, local_data=data, controls=controls
    )
    assert result["status"] == ("observed" if case == "exact" else "unverified")
    if case == "exact":
        assert result["preview"] == evidence
        assert result["helperIdentityVerified"] is True


@pytest.mark.parametrize("outcome", ["late-success", "cold-start", "failed", "missing", "too-late"])
def test_preview_observation_uses_its_existing_correlated_budget_without_an_early_file_gate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, outcome: str
) -> None:
    request, data, controls, source = _native_document_fixture(tmp_path)
    request["action"] = "preview-observe"
    budget = runner.DOCUMENT_NATIVE_PREVIEW_OBSERVATION_SECONDS
    # A real cold helper can exceed the former 10s budget before DoPreview
    # even starts (CI 39247421333: 11.07s pre-DoPreview chain); success inside
    # the single correlated budget must pass.
    result_after = {"late-success": 6.0, "cold-start": 11.5}.get(outcome, float("inf"))
    clock = [0.0]
    original_read = runner._read_json
    evidence = {
        "source": str(source.resolve()),
        "outcome": "do-preview-returned",
        "processId": 43,
        "hwnd": 100,
    }

    def read(path: Path):
        if path.name != "document-native-preview-result.json":
            return original_read(path)
        if outcome == "failed":
            return {**evidence, "outcome": "failed"}
        if outcome == "too-late":
            clock[0] = budget + 1
            return evidence
        return evidence if clock[0] >= result_after else None

    monkeypatch.setattr(runner, "_read_json", read)
    monkeypatch.setattr(runner.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(
        runner.time, "sleep", lambda seconds: clock.__setitem__(0, clock[0] + seconds)
    )
    native = SimpleNamespace(
        owner=lambda _hwnd: 43,
        user32=SimpleNamespace(IsWindowVisible=lambda _hwnd: True),
        close=lambda: None,
    )
    monkeypatch.setattr(runner, "_DocumentNativeWindows", lambda: native)

    class PreviewScope:
        root = _FakeRoot()

        def snapshot(self) -> ProcessScopeSnapshot:
            return ProcessScopeSnapshot((ProcessScopeMember(43, "VibeTable.Next.exe", True),))

    scope = PreviewScope()
    result = runner._handle_document_native_request(
        request, host_scope=scope, local_data=data, controls=controls
    )
    assert result["requestId"] == request["requestId"]
    if outcome in {"late-success", "cold-start"}:
        assert result["status"] == "observed"
        assert result["preview"] == evidence
        assert result["helperIdentityVerified"] is True
        if outcome == "cold-start":
            assert budget > 11.5
            assert 11.5 <= clock[0] < 12
        else:
            assert 6 <= clock[0] < budget
    else:
        assert result["status"] == "unverified"
        if outcome == "failed":
            assert clock[0] == 0
        elif outcome == "too-late":
            # A record arriving after the single deadline cannot be rescued by
            # the visibility wait: the shared budget is already exhausted.
            assert clock[0] == budget + 1
            assert "did not become visible" in result["error"]
        else:
            assert budget <= clock[0] < budget + 0.1


@pytest.mark.parametrize(
    "outcome", ["visible", "cold-visible", "hidden", "owner-changed", "helper-retired", "late"]
)
def test_preview_visibility_wait_preserves_identity_and_original_observation_deadline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, outcome: str
) -> None:
    request, data, controls, source = _native_document_fixture(tmp_path)
    request["action"] = "preview-observe"
    budget = runner.DOCUMENT_NATIVE_PREVIEW_OBSERVATION_SECONDS
    clock = [0.0]
    original_read = runner._read_json
    evidence = {
        "source": str(source.resolve()),
        "outcome": "do-preview-returned",
        "processId": 43,
        "hwnd": 100,
    }

    def read(path: Path):
        if path.name != "document-native-preview-result.json":
            return original_read(path)
        if outcome == "late":
            clock[0] = budget - 0.05
        elif outcome == "cold-visible":
            # A cold helper returning after the former 10s budget must still
            # be observed when visibility follows inside the same budget.
            clock[0] = 11.5
        return evidence

    monkeypatch.setattr(runner, "_read_json", read)
    monkeypatch.setattr(runner.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(
        runner.time, "sleep", lambda seconds: clock.__setitem__(0, clock[0] + seconds)
    )
    native = SimpleNamespace(
        owner=lambda _hwnd: 99 if outcome == "owner-changed" and clock[0] >= 0.05 else 43,
        user32=SimpleNamespace(
            IsWindowVisible=lambda _hwnd: (
                outcome != "hidden"
                and clock[0]
                >= (
                    budget + 0.05
                    if outcome == "late"
                    else 11.7
                    if outcome == "cold-visible"
                    else 0.1
                )
            )
        ),
        close=lambda: None,
    )
    monkeypatch.setattr(runner, "_DocumentNativeWindows", lambda: native)
    scope = SimpleNamespace(
        root=SimpleNamespace(pid=42),
        snapshot=lambda: (
            ProcessScopeSnapshot(())
            if outcome == "helper-retired" and clock[0] >= 0.05
            else ProcessScopeSnapshot((ProcessScopeMember(43, "VibeTable.Next.exe", True),))
        ),
    )
    result = runner._handle_document_native_request(
        request, host_scope=scope, local_data=data, controls=controls
    )
    if outcome == "visible":
        assert result["status"] == "observed"
        assert result["preview"] == evidence
        assert 0.1 <= clock[0] < 0.2
    elif outcome == "cold-visible":
        assert result["status"] == "observed"
        assert result["preview"] == evidence
        assert 11.7 <= clock[0] < 12
    else:
        assert result["status"] == "unverified"
        if outcome in {"hidden", "late"}:
            assert budget <= clock[0] < budget + 0.1
        else:
            assert 0.05 <= clock[0] < 0.1


@pytest.mark.parametrize("invalid", ["action", "fields", "identity", "bytes", "path"])
def test_native_document_boundary_rejects_invalid_requests_before_windows(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, invalid: str
) -> None:
    request, data, controls, source = _native_document_fixture(tmp_path)
    if invalid == "action":
        request["action"] = "run-command"
    elif invalid == "fields":
        request["command"] = "unrelated"
    elif invalid == "identity":
        (source.parent.parent / ".vibetable/workspace.json").write_text(
            json.dumps({"workspaceId": "other"}), encoding="utf-8"
        )
    elif invalid == "bytes":
        source.write_text("user contents", encoding="utf-8")
    else:
        request["relativePath"] = "../user.txt"

    def no_windows() -> None:
        pytest.fail("invalid native requests must never access Windows")

    monkeypatch.setattr(runner, "_DocumentNativeWindows", no_windows)
    result = runner._handle_document_native_request(
        request,
        host_scope=_FakeScope(),
        local_data=data,
        controls=controls,
    )
    assert result["status"] == "unverified"
    assert result["error"]


@pytest.mark.parametrize(
    "observation",
    [
        "exact-new",
        "exact-cr",
        "exact-crlf",
        "extra-line",
        "changed-tail",
        "source-changed",
        "unicode-separator",
        "existing",
        "wrong-text",
        "multiple-documents",
        "multiple-tabs",
        "timeout-str",
        "timeout-bytes",
    ],
)
def test_native_shell_open_closes_only_a_verified_new_single_synthetic_document(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, observation: str
) -> None:
    request, data, controls, source = _native_document_fixture(tmp_path)
    closed: list[tuple[int, int]] = []
    windows = [{"hwnd": 10, "pid": 20, "title": source.name, "visible": True}]
    elapsed = 0.0

    def advance(seconds: float) -> None:
        nonlocal elapsed
        elapsed += seconds

    monkeypatch.setattr(runner.time, "monotonic", lambda: elapsed)
    monkeypatch.setattr(runner.time, "sleep", advance)
    secret_name = "secret-fixture-name.txt"
    secret_text = "secret fixture text 中文\n"
    secret_frame = "\t".join(
        [
            "VIBETABLE_UIA1",
            base64.b64encode(secret_name.encode("utf-8")).decode("ascii"),
            base64.b64encode(secret_text.encode("utf-8")).decode("ascii"),
        ]
    )

    class NativeObserverStub:
        def windows(self):
            if observation == "exact-new" and elapsed < 3:
                return windows[:1]
            return windows

        def document_text(self, _hwnd):
            if observation in {"timeout-str", "timeout-bytes"}:
                stderr = "UIA_STAGE document-query begin elapsedMs=12\n" + "x" * 5000
                # A complete single-document frame on stdout must NOT rescue the
                # timeout (str case); bytes stdout stays a truncated frame
                # fragment (leak probe). Neither may reach the result JSON.
                raise subprocess.TimeoutExpired(
                    ["NativeUiaObserver.exe", "7"],
                    5,
                    output=(
                        secret_frame if observation == "timeout-str" else b"VIBETABLE_UIA1\tcHJp"
                    ),
                    stderr=stderr.encode("utf-8") if observation == "timeout-bytes" else stderr,
                )
            if observation == "multiple-tabs":
                raise subprocess.CalledProcessError(
                    1,
                    ["NativeUiaObserver.exe", "7"],
                    stderr="UIA_TAB_COUNT maximum=1 actual=2\n" + "x" * 5000,
                )
            text = source.read_text(encoding="utf-8")
            if observation == "wrong-text":
                text = "unrelated user text"
            elif observation == "exact-cr":
                text = text.replace("\n", "\r")
            elif observation == "exact-crlf":
                text = text.replace("\n", "\r\n")
            elif observation == "extra-line":
                text += "\n"
            elif observation == "changed-tail":
                text = text.replace("\n", "\r") + "unsaved edit"
            elif observation == "source-changed":
                text += "changed while the editor was opening"
                source.write_bytes(text.encode("utf-8"))
            elif observation == "unicode-separator":
                text = text.replace("\n", "\u2028", 1)
            documents = [{"name": source.name, "text": text}]
            return documents * 2 if observation == "multiple-documents" else documents

        def close_new_document(self, hwnd, pid):
            closed.append((hwnd, pid))
            return True

        def close(self):
            pass

    monkeypatch.setattr(runner, "_DocumentNativeWindows", NativeObserverStub)
    scope = _FakeScope()
    baseline = runner._handle_document_native_request(
        request,
        host_scope=scope,
        local_data=data,
        controls=controls,
    )
    assert baseline["status"] == "observed"
    if observation != "existing":
        windows.append({"hwnd": 30, "pid": 40, "title": source.name, "visible": True})
    request = {**request, "action": "open-observe"}
    result = runner._handle_document_native_request(
        request,
        host_scope=scope,
        local_data=data,
        controls=controls,
    )
    verified = observation in {"exact-new", "exact-cr", "exact-crlf"}
    assert result["status"] == ("observed" if verified else "unverified")
    assert closed == ([(30, 40)] if verified else [])
    if not verified:
        assert "document" not in result
    if observation == "multiple-tabs":
        assert result["window"] == windows[-1]
        assert result["uiaFailure"]["returnCode"] == 1
        assert result["uiaFailure"]["stderr"].startswith("UIA_TAB_COUNT maximum=1 actual=2")
        assert len(result["uiaFailure"]["stderr"]) == 4096
        assert "encoded-script" not in result["error"]
    if observation in {"timeout-str", "timeout-bytes"}:
        assert result["window"] == windows[-1]
        assert result["uiaFailure"]["returnCode"] is None
        assert result["uiaFailure"]["timeoutSeconds"] == 5
        assert result["uiaFailure"]["stderr"].startswith(
            "UIA_STAGE document-query begin elapsedMs=12"
        )
        assert len(result["uiaFailure"]["stderr"]) == 4096
        assert result["error"] == "Shell UIA observation timed out after 5 seconds"
        # Parent-side timing evidence: bounded and parseable.
        from datetime import datetime

        datetime.fromisoformat(result["uiaFailure"]["startedAtUtc"])
        assert isinstance(result["uiaFailure"]["elapsedMs"], int)
        assert result["uiaFailure"]["elapsedMs"] >= 0
        if observation == "timeout-str":
            # A complete single-document frame in stdout is recorded as
            # STRUCTURE ONLY; the run stays unverified and nothing is closed.
            assert result["uiaFailure"]["stdoutType"] == "str"
            assert result["uiaFailure"]["stdoutLength"] == len(secret_frame)
            assert result["uiaFailure"]["stdoutIsSingleDocumentFrame"] is True
        else:
            assert result["uiaFailure"]["stdoutType"] == "bytes"
            assert result["uiaFailure"]["stdoutIsSingleDocumentFrame"] is False
        assert result["status"] == "unverified"
        assert closed == []
        result_json = json.dumps(result)
        assert "EncodedCommand" not in result_json
        assert "encoded-script" not in result_json
        for secret in (secret_name, secret_text):
            encoded = base64.b64encode(secret.encode("utf-8")).decode("ascii")
            assert secret not in result_json
            assert encoded not in result_json
        assert "cHJp" not in result_json


def test_uia_stdout_summary_reports_shape_only_with_a_parse_bound() -> None:
    frame = "VIBETABLE_UIA1\t\t"
    assert runner._uia_stdout_summary(frame) == {
        "stdoutType": "str",
        "stdoutLength": len(frame),
        "stdoutIsSingleDocumentFrame": True,
    }
    # Legacy ConvertTo-Json output no longer satisfies the frame contract.
    legacy = '[{"name":"a.txt","text":"t"}]'
    assert runner._uia_stdout_summary(legacy) == {
        "stdoutType": "str",
        "stdoutLength": len(legacy),
        "stdoutIsSingleDocumentFrame": False,
    }
    # Over-bound payloads are length-only; the shape stays unverified and the
    # payload is never inspected or persisted. The bound is an independent
    # contract length (one past the 65536-char frame bound), not the runner's
    # own constant.
    oversized = "VIBETABLE_UIA1\t" + "Q" * 65537
    assert runner._uia_stdout_summary(oversized) == {
        "stdoutType": "str",
        "stdoutLength": len(oversized),
        "stdoutIsSingleDocumentFrame": None,
    }
    assert runner._uia_stdout_summary(None) == {
        "stdoutType": None,
        "stdoutLength": 0,
        "stdoutIsSingleDocumentFrame": None,
    }


@pytest.mark.parametrize(
    ("name", "text"),
    [
        ("document-native-44444444.txt", "plain ascii content"),
        ("文档-「引号」.txt", '第一行 "引号"\r\nsecond 中文 ✓ line\twith tabs'),
        ("", ""),
    ],
)
def test_uia_document_frame_roundtrips_unicode_tabs_and_empty_values(name: str, text: str) -> None:
    frame = "\t".join(
        [
            "VIBETABLE_UIA1",
            base64.b64encode(name.encode("utf-8")).decode("ascii"),
            base64.b64encode(text.encode("utf-8")).decode("ascii"),
        ]
    )
    assert runner._parse_uia_document_frame(frame) == [{"name": name, "text": text}]


@pytest.mark.parametrize(
    "stdout",
    [
        pytest.param('[{"name":"a.txt","text":"legacy"}]', id="legacy-json"),
        pytest.param("VIBETABLE_UIA2\t\t", id="wrong-version"),
        pytest.param("VIBETABLE_UIA1\t", id="truncated"),
        pytest.param("VIBETABLE_UIA1\ta\tb\tc", id="extra-field"),
        pytest.param("VIBETABLE_UIA1\t\t\n", id="trailing-newline"),
        pytest.param("\tVIBETABLE_UIA1\t\t", id="leading-tab"),
        pytest.param("VIBETABLE_UIA1\t\tVIBETABLE_UIA1\t\t", id="second-frame"),
        # validate=True must reject charset characters that plain base64
        # decoding would silently ignore.
        pytest.param("VIBETABLE_UIA1\tQQ JD\t", id="non-base64-whitespace"),
        pytest.param("VIBETABLE_UIA1\tQUJD=\t", id="extra-padding-suffix"),
        pytest.param("VIBETABLE_UIA1\té\t", id="non-ascii-field"),
        pytest.param(
            "VIBETABLE_UIA1\t" + base64.b64encode("文档".encode()).decode("ascii") + "!\t",
            id="non-base64-suffix",
        ),
        pytest.param(
            "VIBETABLE_UIA1\t" + base64.b64encode(b"\xff").decode("ascii") + "\t",
            id="invalid-utf8",
        ),
        pytest.param(
            # Independent contract length: one past the 65536-char frame bound.
            "VIBETABLE_UIA1\tQQ==\t" + "Q" * 65537,
            id="over-bound",
        ),
    ],
)
def test_uia_document_frame_fails_closed_for_damaged_output(stdout: str) -> None:
    with pytest.raises(ValueError, match="UIA"):
        runner._parse_uia_document_frame(stdout)


def test_uia_document_text_returns_documents_only_from_a_complete_frame(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    name, text = "文档.txt", "第一行\r\nsecond 中文 line\twith tabs"
    frame = "\t".join(
        [
            "VIBETABLE_UIA1",
            base64.b64encode(name.encode("utf-8")).decode("ascii"),
            base64.b64encode(text.encode("utf-8")).decode("ascii"),
        ]
    )
    captured: dict[str, object] = {}

    def capture(command, **kwargs):
        captured.update(kwargs)
        captured["command"] = command
        return SimpleNamespace(stdout=frame)

    with monkeypatch.context() as patch:
        patch.setattr(runner, "_native_document_observer_prepared", True)
        patch.setattr(runner.subprocess, "run", capture)
        documents = runner._DocumentNativeWindows.__new__(
            runner._DocumentNativeWindows
        ).document_text(7)
    # The complete hidden observer must exit 0 before its unchanged frame is parsed.
    assert captured["command"] == [str(runner.NATIVE_DOCUMENT_OBSERVER_EXE), "7"]
    assert captured["timeout"] == 5
    assert captured["check"] is True
    assert captured["creationflags"] == subprocess.CREATE_NO_WINDOW
    assert documents == [{"name": name, "text": text}]


def test_uia_document_text_rejects_legacy_json_output(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def capture(_command, **_kwargs):
        return SimpleNamespace(stdout='[{"name":"a.txt","text":"legacy"}]')

    with monkeypatch.context() as patch:
        patch.setattr(runner, "_native_document_observer_prepared", True)
        patch.setattr(runner.subprocess, "run", capture)
        with pytest.raises(ValueError, match="not a single VIBETABLE_UIA1 frame"):
            runner._DocumentNativeWindows.__new__(runner._DocumentNativeWindows).document_text(7)


def test_uia_document_text_never_parses_a_complete_frame_from_nonzero_exit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    frame = "VIBETABLE_UIA1\t\t"
    parsed = False

    def fail(command, **kwargs):
        assert kwargs["check"] is True
        assert kwargs["timeout"] == 5
        raise subprocess.CalledProcessError(1, command, output=frame)

    def parse(_stdout):
        nonlocal parsed
        parsed = True
        return []

    monkeypatch.setattr(runner, "_native_document_observer_prepared", True)
    monkeypatch.setattr(runner.subprocess, "run", fail)
    monkeypatch.setattr(runner, "_parse_uia_document_frame", parse)
    with pytest.raises(subprocess.CalledProcessError):
        runner._DocumentNativeWindows.__new__(runner._DocumentNativeWindows).document_text(7)
    assert not parsed


@pytest.mark.parametrize("failed", [False, True])
def test_native_uia_preparation_builds_current_sources_once_and_rejects_stale_output(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, failed: bool
) -> None:
    output = tmp_path / "observer/output/NativeUiaObserver.exe"
    output.parent.mkdir(parents=True)
    output.write_bytes(b"stale executable")
    native_output = output.with_name("NativeDocumentObserver.exe")
    native_output.write_bytes(b"native executable")
    commands = []
    bundled_dotnet = tmp_path / ".tools" / "dotnet" / "dotnet.exe"
    bundled_dotnet.parent.mkdir(parents=True)
    bundled_dotnet.touch()
    monkeypatch.setattr(runner, "ROOT", tmp_path)
    compiler = tmp_path / "g++.exe"
    compiler.touch()
    monkeypatch.setattr("qa.next._resolve", lambda _name: str(tmp_path / "gcc.exe"))

    def build(command, **kwargs):
        commands.append(command)
        assert kwargs["timeout"] == 120
        assert kwargs["creationflags"] == subprocess.CREATE_NO_WINDOW
        return SimpleNamespace(returncode=1 if failed else 0, stdout="build", stderr="")

    monkeypatch.setattr(runner, "NATIVE_UIA_OBSERVER_DIRECTORY", tmp_path / "observer")
    monkeypatch.setattr(runner, "NATIVE_UIA_OBSERVER_EXE", output)
    monkeypatch.setattr(runner, "NATIVE_DOCUMENT_OBSERVER_EXE", native_output)
    monkeypatch.setattr(runner, "_native_uia_observer_prepared", False)
    monkeypatch.setattr(runner, "_native_document_observer_prepared", False)
    monkeypatch.setattr(runner.subprocess, "run", build)
    if failed:
        with pytest.raises(subprocess.CalledProcessError):
            runner._prepare_native_uia_observer()
        with pytest.raises(subprocess.CalledProcessError):
            runner._prepare_native_document_observer()
        with pytest.raises(OSError, match="not prepared"):
            runner._DocumentNativeWindows.__new__(runner._DocumentNativeWindows).document_text(7)
    else:
        runner._prepare_native_uia_observer()
        runner._prepare_native_uia_observer()
        runner._prepare_native_document_observer()
        runner._prepare_native_document_observer()
    assert len(commands) == 2
    assert commands[0][:3] == [
        str(bundled_dotnet),
        "build",
        str(runner.NATIVE_UIA_OBSERVER_PROJECT),
    ]
    assert "-p:RestoreLockedMode=true" in commands[0]
    assert commands[0][commands[0].index("--artifacts-path") + 1] == str(
        tmp_path / "observer/artifacts"
    )
    if not failed:
        # The native S42 document helper is compiled from current sources with
        # the pinned w64devkit g++ in the same preparation; it is never launched.
        assert commands[1][0] == str(compiler)
        assert commands[1][commands[1].index("-o") + 1] == str(runner.NATIVE_DOCUMENT_OBSERVER_EXE)
        assert str(runner.NATIVE_DOCUMENT_OBSERVER_SOURCE) in commands[1]
    assert runner._native_uia_observer_prepared is (not failed)
    assert runner._native_document_observer_prepared is (not failed)


@pytest.mark.parametrize("failed", [False, True])
@pytest.mark.parametrize(
    "scenario_id", ["35-data-io-interoperability", "42-file-document-native-operations"]
)
def test_acceptance_prepares_uia_before_native_scenario_and_fails_closed_on_build_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, failed: bool, scenario_id: str
) -> None:
    events = []

    def prepare():
        events.append("prepare")
        if failed:
            raise subprocess.CalledProcessError(1, ["dotnet", "build"])

    def scenario(scenario, **_kwargs):
        events.append("scenario")
        return _passing_scenario_result(scenario)

    _patch_acceptance_preflight(monkeypatch, run_scenario=scenario)
    if scenario_id == "42-file-document-native-operations":
        monkeypatch.setattr(runner, "_prepare_native_document_observer", prepare)
    else:
        monkeypatch.setattr(runner, "_prepare_native_uia_observer", prepare)
    code, report = runner.run_product_acceptance(
        package_root=tmp_path / "package",
        evidence_root=tmp_path / "evidence",
        selected=[scenario_id],
    )
    assert code == (1 if failed else 0)
    assert events == (["prepare"] if failed else ["prepare", "scenario"])
    if failed:
        assert report["scenarios"][0]["error"]["code"] == "NATIVE_UIA_OBSERVER_PREPARATION_FAILED"


@pytest.mark.parametrize("case", ["zero", "multiple", "stem-only"])
def test_native_window_failure_records_only_bounded_fixture_metadata_without_relaxing_match(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    request, data, controls, source = _native_document_fixture(tmp_path)
    ticks = iter(range(0, 1000, 11))
    monkeypatch.setattr(runner.time, "monotonic", lambda: next(ticks))
    request["action"] = "open-observe"
    existing = {"hwnd": 10, "pid": 20, "title": source.name, "visible": True}
    windows = [
        existing,
        {"hwnd": 99, "pid": 98, "title": "unrelated-private-window", "visible": True},
    ]
    if case == "multiple":
        windows.extend(
            {"hwnd": 30 + index, "pid": 40 + index, "title": source.name, "visible": True}
            for index in range(10)
        )
    elif case == "stem-only":
        windows.append(
            {"hwnd": 30, "pid": 40, "title": source.stem + " - Notepad", "visible": True}
        )
    (controls / "document-native-open-baseline.json").write_text(
        json.dumps(
            {
                "operationId": request["operationId"],
                "source": str(source.resolve()),
                "windows": [{"hwnd": 10, "pid": 20}],
            }
        ),
        encoding="utf-8",
    )

    class NativeObserverStub:
        def windows(self):
            return windows

        def document_text(self, _hwnd):
            pytest.fail("an unverified window must never be read through UIA")

        def close_new_document(self, _hwnd, _pid):
            pytest.fail("an unverified window must never be closed")

        def close(self):
            pass

    monkeypatch.setattr(runner, "_DocumentNativeWindows", NativeObserverStub)
    result = runner._handle_document_native_request(
        request, host_scope=_FakeScope(), local_data=data, controls=controls
    )
    assert result["status"] == "unverified"
    assert result["window"] is None
    observation = result["windowObservation"]
    assert observation["candidateCount"] == (10 if case == "multiple" else 0)
    assert observation["matchingStemWindowCount"] == len(windows) - 1
    assert observation["truncated"] is (case == "multiple")
    assert len(observation["windows"]) == min(len(windows) - 1, 8)
    assert observation["windows"][0]["newWindow"] is False
    assert observation["windows"][0]["baselineHwnd"] is True
    assert all(item["stemMatch"] is True for item in observation["windows"])
    assert "unrelated-private-window" not in json.dumps(result)
    if case == "stem-only":
        assert observation["windows"][1]["newWindow"] is True
        assert observation["windows"][1]["fullNameMatch"] is False


def test_native_drag_input_short_write_fails_without_retry_and_releases_buttons(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[int] = []

    class ShortSendInput:
        def __call__(self, count, _events, _size):
            calls.append(count)
            return count - 1 if len(calls) == 1 else count

    native = runner._DocumentNativeWindows.__new__(runner._DocumentNativeWindows)
    monkeypatch.setattr(
        native,
        "user32",
        SimpleNamespace(
            SendInput=ShortSendInput(),
            GetDpiForWindow=lambda _hwnd: 96,
            SetForegroundWindow=lambda _hwnd: True,
            GetForegroundWindow=lambda: 10,
            GetSystemMetrics=lambda number: {76: 0, 77: 0, 78: 1920, 79: 1080}[number],
        ),
        raising=False,
    )
    monkeypatch.setattr(native, "owner", lambda _hwnd: 100)
    monkeypatch.setattr(native, "_root_at", lambda x, _y: 10 if x < 200 else 20)
    request = {"cssX": 50, "cssY": 50, "devicePixelRatio": 1, "action": "copy"}
    target = {
        "hostProcessId": 100,
        "hostHwnd": 10,
        "targetHwnd": 20,
        "webviewX": 0,
        "webviewY": 0,
        "webviewWidth": 1000,
        "webviewHeight": 700,
        "scaleX": 1,
        "scaleY": 1,
        "targetX": 300,
        "targetY": 50,
    }
    with pytest.raises(OSError, match="fewer events"):
        native.drag(request, target, tmp_path, 100)
    assert calls == [3, 3]  # One rejected injection, then only Escape/up cleanup.


def _deny_final_replica_report(monkeypatch: pytest.MonkeyPatch, evidence_root: Path) -> None:
    target = (
        evidence_root / "24-directory-replica-conflict/24-directory-replica-conflict-result.json"
    )
    original = Path.write_text

    def write_text(path, *args, **kwargs):
        if path == target:
            raise PermissionError("final report denied")
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, "write_text", write_text)


@pytest.mark.parametrize("with_node_result", [False, True])
@pytest.mark.parametrize("binary_output", [False, True])
@pytest.mark.parametrize(
    ("close_error", "report_denied"), [(False, False), (True, False), (True, True)]
)
def test_replica_timeout_retains_partial_output_stage_and_primary_failure(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    with_node_result: bool,
    binary_output: bool,
    close_error: bool,
    report_denied: bool,
) -> None:
    from tests.e2e import directory_replica_conflict
    from tests.e2e.test_packaged_replica_hosts import _install_host_test_doubles, _package

    scopes, owners = [], []
    controls = _install_host_test_doubles(monkeypatch, scopes, owners, close_error=close_error)
    evidence_root = tmp_path / "evidence"
    if report_denied:
        _deny_final_replica_report(monkeypatch, evidence_root)
    partial_stdout, partial_stderr = "partial 阶段 output\n", "renderer stalled\n"

    def node_run(command, **kwargs):
        assert kwargs["timeout"] == 180
        if with_node_result:
            evidence = Path(command[command.index("--evidence-dir") + 1])
            (evidence / f"{directory_replica_conflict.SCENARIO_ID}-result.json").write_text(
                json.dumps(
                    {
                        "scenario": directory_replica_conflict.SCENARIO_ID,
                        "stage": "seed",
                        "status": "failed",
                        "error": {"code": "REPLICA_STAGE_DEADLINE"},
                        "bridgeDiagnostics": {
                            "roundTrips": [],
                            "failures": [],
                            "pending": [{"requestType": "workspace.open"}],
                        },
                    }
                ),
                encoding="utf-8",
            )
        error = subprocess.TimeoutExpired(
            command,
            180,
            output=partial_stdout.encode() if binary_output else partial_stdout,
            stderr=partial_stderr.encode() if binary_output else partial_stderr,
        )
        error.add_note("primary node timeout")
        raise error

    monkeypatch.setattr(subprocess, "run", node_run)
    result = directory_replica_conflict.run_directory_replica_conflict(
        package_root=_package(tmp_path / "package"), evidence_root=evidence_root, node="node"
    )
    stage_dir = evidence_root / directory_replica_conflict.SCENARIO_ID / "seed/hosts/left"
    assert (stage_dir / "runner-stdout.log").read_text(encoding="utf-8") == partial_stdout
    assert (stage_dir / "runner-stderr.log").read_text(encoding="utf-8") == partial_stderr
    assert result["status"] == "failed"
    assert result["error"]["name"] == "TimeoutExpired"
    assert "primary node timeout" in result["error"]["notes"]
    if report_denied:
        assert any("final report denied" in note for note in result["error"]["notes"])
    if close_error:
        assert any("close denied" in note for note in result["error"]["notes"])
    else:
        assert all((control / runner.NORMAL_CLOSE_CONTROL_FILE).is_file() for control in controls)
    assert len(result["stages"]) == 1
    stage = result["stages"][0]
    assert stage["stage"] == "seed"
    assert stage["status"] == "failed"
    assert stage["error"]["code"] == "NODE_RUNNER_TIMEOUT"
    assert stage["error"]["timeoutSeconds"] == 180
    assert json.loads((stage_dir / "stage-result.json").read_text(encoding="utf-8")) == stage
    if with_node_result:
        assert result["bridgeDiagnostics"]["pending"] == [{"requestType": "workspace.open"}]
        assert result["bridgeDiagnosticsUnavailableStages"] == []
    else:
        assert stage["bridgeDiagnosticsError"]
        assert result["bridgeDiagnosticsUnavailableStages"] == ["seed"]
    assert len(scopes) == 2
    assert all(scope.closed >= 1 for scope in scopes)
    assert not (evidence_root / directory_replica_conflict.SCENARIO_ID / "fork").exists()


def test_replica_conflict_failed_node_never_seeds_or_reopens(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from tests.e2e import directory_replica_conflict
    from tests.e2e.test_packaged_replica_hosts import _install_host_test_doubles, _package

    scopes, owners = [], []
    controls = _install_host_test_doubles(monkeypatch, scopes, owners)

    def node_run(command, **kwargs):
        del kwargs
        evidence = Path(command[command.index("--evidence-dir") + 1])
        (evidence / "24-directory-replica-conflict-result.json").write_text(
            json.dumps(
                {"scenario": "24-directory-replica-conflict", "status": "passed", "stage": "seed"}
            ),
            encoding="utf-8",
        )
        return subprocess.CompletedProcess(command, 7, "", "node crashed")

    monkeypatch.setattr(subprocess, "run", node_run)
    result = directory_replica_conflict.run_directory_replica_conflict(
        package_root=_package(tmp_path / "package"),
        evidence_root=tmp_path / "evidence",
        node="node",
    )

    assert result["status"] == "failed"
    assert result["error"]["code"] == "REPLICA_STAGE_FAILED"
    assert len(scopes) == 2
    assert all(scope.closed >= 1 for scope in scopes)
    assert not (tmp_path / "evidence/_runtime/24/selected-right/.vibetable").exists()
    assert all((control / runner.NORMAL_CLOSE_CONTROL_FILE).exists() for control in controls)


@pytest.mark.parametrize(
    "failure",
    [
        None,
        "missing",
        "mismatch",
        "failed",
        "timeout",
        "close",
        "exchange",
        "copy",
        "report",
        "resolve",
        "resolve-close",
        "reopen",
    ],
)
def test_replica_conflict_transports_only_closed_successful_stages(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, failure: str | None
) -> None:
    from tests.e2e import directory_replica_conflict
    from tests.e2e.test_directory_replica_payloads import REMOTE, _replica, _write
    from tests.e2e.test_packaged_replica_hosts import _install_host_test_doubles, _package

    scopes, owners = [], []
    controls = _install_host_test_doubles(monkeypatch, scopes, owners)
    ports = iter(range(9200, 9210))
    monkeypatch.setattr(runner, "_reserve_port", lambda: next(ports))
    observed = []
    evidence_root = tmp_path / "evidence"
    if failure == "report":
        _deny_final_replica_report(monkeypatch, evidence_root)
    roots = evidence_root / "_runtime/24"
    left, right = roots / "selected-left", roots / "selected-right"

    def node_run(command, **kwargs):
        assert kwargs["timeout"] == 180
        stage = command[command.index("--replica-stage") + 1]
        evidence = Path(command[command.index("--evidence-dir") + 1])
        observed.append(stage)
        if stage == "seed":
            _replica(left)
        elif stage == "fork-left":
            if failure == "timeout":
                raise subprocess.TimeoutExpired(command, 180)
            assert all(scope.closed >= 1 for scope in scopes[:2])
            assert (right / REMOTE / "publications/base.json").is_file()
            _write(left, REMOTE / "publications/left.json", b"left branch")
        elif stage == "fork-right":
            assert not (right / REMOTE / "publications/left.json").exists()
            _write(right, REMOTE / "publications/right.json", b"right branch")
            if failure == "close":
                scopes[-1].root.exit_code = 1
            if failure == "exchange":
                _write(right, REMOTE / "publications/base.json", b"collision")
            if failure == "copy":
                original_open = Path.open

                def open_payload(target, mode="r", *args, **kwargs):
                    if target == left / REMOTE / "publications/right.json" and mode == "xb":
                        raise PermissionError("replica payload destination denied")
                    return original_open(target, mode, *args, **kwargs)

                monkeypatch.setattr(Path, "open", open_payload)
        elif stage == "verify-resolved":
            assert all(scope.closed >= 1 for scope in scopes[:6])
            assert (left / REMOTE / "publications/right.json").read_bytes() == b"right branch"
        elif stage == "resolve":
            if failure == "resolve-close":
                scopes[-2].root.exit_code = 1
            assert all(scope.closed >= 1 for scope in scopes[:4])
            assert (left / REMOTE / "publications/right.json").read_bytes() == b"right branch"
            assert (right / REMOTE / "publications/left.json").read_bytes() == b"left branch"
        if stage != "fork-left" or failure != "missing":
            result = {
                "scenario": directory_replica_conflict.SCENARIO_ID,
                "status": "failed"
                if (stage, failure)
                in {("fork-left", "failed"), ("resolve", "resolve"), ("verify-resolved", "reopen")}
                else "passed",
                "stage": "seed" if stage == "fork-left" and failure == "mismatch" else stage,
                "bridgeDiagnostics": {"roundTrips": [], "failures": [], "pending": []},
            }
            (evidence / f"{directory_replica_conflict.SCENARIO_ID}-result.json").write_text(
                json.dumps(result), encoding="utf-8"
            )
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr(subprocess, "run", node_run)
    result = runner.run_scenario(
        runner.Scenario(directory_replica_conflict.SCENARIO_ID, "双端冲突", "关闭后运输"),
        package_root=_package(tmp_path / "package"),
        evidence_root=evidence_root,
        node="node",
    )

    assert result["status"] == ("passed" if failure is None else "failed")
    expected = ["seed", "fork-left", "fork-right", "resolve", "verify-resolved"]
    if failure in {"missing", "mismatch", "failed", "timeout"}:
        expected = expected[:2]
    elif failure in {"close", "exchange", "copy"}:
        expected = expected[:3]
    elif failure in {"resolve", "resolve-close"}:
        expected = expected[:4]
    assert observed == expected
    expected_scopes = 8 if len(expected) == 5 else 6 if len(expected) == 4 else 4
    assert len(scopes) == expected_scopes
    assert all(scope.closed >= 1 for scope in scopes)
    assert len(set(controls)) == len(controls)
    if failure == "close":
        # The right host close fails first; ExitStack aborts the remaining left host.
        assert all(
            (control / runner.NORMAL_CLOSE_CONTROL_FILE).is_file() for control in controls[:2]
        )
        assert (controls[-1] / runner.NORMAL_CLOSE_CONTROL_FILE).is_file()
        assert not (controls[-2] / runner.NORMAL_CLOSE_CONTROL_FILE).exists()
    else:
        assert all((control / runner.NORMAL_CLOSE_CONTROL_FILE).is_file() for control in controls)
    if failure in {"missing", "mismatch", "failed", "timeout", "close", "exchange", "copy"}:
        assert not (left / REMOTE / "publications/right.json").exists()
    if failure == "report":
        assert result["error"]["code"] == "REPLICA_INFRASTRUCTURE_FAILED"
        assert result["error"]["name"] == "PermissionError"
        assert "final report denied" in result["error"]["message"]


class _FakeRoot:
    pid = 42

    def __init__(self, exit_code: int | None = None) -> None:
        self.exit_code = exit_code

    def poll(self) -> int | None:
        return self.exit_code

    def wait(self, timeout: float | None = None) -> int:
        if self.exit_code is None:
            raise subprocess.TimeoutExpired(["fake-host"], 0 if timeout is None else timeout)
        return self.exit_code


class _SuccessfulRoot(_FakeRoot):
    def wait(self, timeout: float | None = None) -> int:
        assert timeout is not None
        return 0


class _FakeScope:
    def __init__(self, *, exit_code: int | None = None, members: tuple[int, ...] = ()) -> None:
        self.root = _FakeRoot(exit_code)
        self.members = members
        self.terminate_calls = 0
        self.close_calls = 0

    def snapshot(self) -> Any:
        return SimpleNamespace(members=tuple(SimpleNamespace(pid=pid) for pid in self.members))

    def terminate_all(self) -> Any:
        self.terminate_calls += 1
        self.members = ()
        return runner.ScopeTerminationResult(True, remaining_pids=())

    def wait_empty(self, *, timeout: float = 5.0) -> Any:
        del timeout
        return runner.ScopeWaitResult(self.members)

    def close(self) -> None:
        self.close_calls += 1

    def working_set_snapshot(self) -> ProcessWorkingSetSnapshot:
        return ProcessWorkingSetSnapshot(
            (
                ProcessWorkingSetMember(42, "VibeTable.Next.exe", True, 100),
                ProcessWorkingSetMember(43, "vibetable-backend.exe", True, 200),
                ProcessWorkingSetMember(44, "vibetable-pb.exe", True, 300),
            )
        )


class _FakePortOwnerLease:
    def __init__(
        self,
        *,
        released: bool = True,
        close_error: BaseException | None = None,
    ) -> None:
        self.released = released
        self.close_error = close_error
        self.closed = False
        self.close_calls = 0
        self.cleanup_report: OwnerLeaseCleanupReport | None = None
        self.observe_timeouts: list[float] = []

    def observe_release(self, *, timeout: float) -> PortReleaseReport:
        assert 0 <= timeout <= runner.LIFECYCLE_EXIT_TIMEOUT_SECONDS
        self.observe_timeouts.append(timeout)
        return PortReleaseReport(
            owner_pid=42,
            owner_name="msedgewebview2.exe",
            capture_rows=(),
            release_rows=(),
            decision="captured-owner-exited" if self.released else "captured-owner-still-listening",
            released=self.released,
            owner_exited=self.released,
        )

    def close(self) -> OwnerLeaseCleanupReport:
        if self.cleanup_report is not None:
            return self.cleanup_report
        self.closed = True
        self.close_calls += 1
        if self.close_error is not None:
            self.cleanup_report = OwnerLeaseCleanupReport(
                stable_handle_closed=False,
                errors=(
                    "unable to close captured CDP owner handle "
                    f"({type(self.close_error).__name__})",
                ),
            )
        else:
            self.cleanup_report = OwnerLeaseCleanupReport(stable_handle_closed=True)
        return self.cleanup_report

    def __enter__(self) -> _FakePortOwnerLease:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()


class _CloseFailOwnerHandle:
    pid = 42
    name = "C:\\private\\msedgewebview2.exe"

    def __init__(self) -> None:
        self.close_calls = 0

    def wait(self, timeout: float) -> bool:
        del self, timeout
        return False

    def close(self) -> None:
        self.close_calls += 1
        raise OSError("C:\\private\\handle close denied")


class _CloseFailOwnerAdapter:
    def __init__(self, owner: _CloseFailOwnerHandle) -> None:
        row = TcpListenerRow("TCP", "127.0.0.1:9222", "0.0.0.0:0", "侦听", owner.pid)
        self.samples = iter(((row,), (row,), ()))
        self.owner = owner

    def query_listeners(self, port: int, *, timeout: float) -> tuple[TcpListenerRow, ...]:
        assert port == 9222
        assert timeout > 0
        return next(self.samples)

    def open_owner(self, pid: int) -> _CloseFailOwnerHandle:
        assert pid == self.owner.pid
        return self.owner


def _real_close_failing_owner_lease() -> tuple[
    WindowsTcpListenerOwnerLease,
    _CloseFailOwnerHandle,
]:
    owner = _CloseFailOwnerHandle()
    return _capture_with_adapter(9222, _CloseFailOwnerAdapter(owner)), owner


def _stub_cdp_owner_capture(
    monkeypatch,
    *,
    released: bool = True,
    close_error: BaseException | None = None,
) -> _FakePortOwnerLease:
    lease = _FakePortOwnerLease(released=released, close_error=close_error)
    monkeypatch.setattr(
        runner.WindowsTcpListenerOwnerLease,
        "capture",
        lambda _port: lease,
    )
    return lease


def _write_packaged_workspace(root: Path) -> None:
    metadata = root / ".vibetable"
    for name in (
        "data",
        "topology",
        "objects",
        "audit",
        "snapshots",
        "coordination",
        "quarantine",
        "temp",
    ):
        (metadata / name).mkdir(parents=True)
    (metadata / "workspace.json").write_text(
        json.dumps(
            {
                "contractVersion": "2.0",
                "formatVersion": 3,
                "workspaceId": "11111111-1111-4111-8111-111111111111",
                "displayName": "Packaged runtime baseline",
                "createdAt": "2026-08-29T00:00:00Z",
                "storageMode": "direct",
                "encryptionMode": "convenient",
                "repositoryFormat": "kopia-v4",
                "topologySchemaVersion": 1,
                "businessSchemaVersion": 1,
                "importedFromWorkspaceId": None,
                "sourceSnapshotId": None,
            }
        ),
        encoding="utf-8",
    )


def _prepare_opened_workspace_case(
    monkeypatch,
    tmp_path: Path,
    *,
    observed: dict[str, Any] | None = None,
    owner_released: bool = True,
    owner_close_error: BaseException | None = None,
    members: tuple[int, ...] = (),
    consume_on_state: Path | None = None,
) -> tuple[Path, Path, _FakeScope, _FakePortOwnerLease, list[str], list[dict[str, Any]]]:
    from tests.e2e import packaged_host_lifecycle

    workspace = tmp_path / "workspace"
    _write_packaged_workspace(workspace)
    controls = tmp_path / "controls"
    controls.mkdir()
    events: list[str] = []
    launches: list[dict[str, Any]] = []
    scope = _FakeScope(members=members)
    scope.root = _SuccessfulRoot()
    streams = SimpleNamespace(close=lambda: None)

    def launch(*_args, **_kwargs):
        events.append("launch")
        launches.append(_kwargs)
        before_process_create = _kwargs.get("before_process_create")
        if before_process_create is not None:
            before_process_create()
        return scope, 9222, controls, streams

    def wait_for_cdp(*_args):
        events.append("cdp-ready")

    owner = _FakePortOwnerLease(released=owner_released, close_error=owner_close_error)

    def capture_owner(_port: int) -> _FakePortOwnerLease:
        events.append("owner-captured")
        return owner

    def wait_for_readiness(*_args):
        events.append("readiness")
        return {"ready": True}

    default_observed = {
        "action": "workspace-opened",
        "hostExecutable": "VibeTable.Next.exe",
        "workspaceId": packaged_host_lifecycle.WORKSPACE_ID,
        "sessionEpoch": 7,
        "sessionState": "openedWritable",
    }

    def wait_for_state(*_args, **_kwargs):
        assert (controls / packaged_host_lifecycle.OPEN_WORKSPACE_CONTROL_FILE).is_file()
        events.append(f"state:{_args[2]}")
        if consume_on_state is not None:
            consume_on_state.unlink()
        return default_observed if observed is None else observed

    real_normal_exit = runner._request_normal_exit

    def normal_exit(*args, **kwargs):
        events.append("normal-exit")
        return real_normal_exit(*args, **kwargs)

    monkeypatch.setattr(packaged_host_lifecycle, "_launch_host", launch)
    monkeypatch.setattr(runner, "_wait_for_cdp", wait_for_cdp)
    monkeypatch.setattr(runner.WindowsTcpListenerOwnerLease, "capture", capture_owner)
    monkeypatch.setattr(runner, "_wait_for_readiness", wait_for_readiness)
    monkeypatch.setattr(packaged_host_lifecycle, "_wait_for_state", wait_for_state)
    monkeypatch.setattr(runner, "_request_normal_exit", normal_exit)
    return workspace, controls, scope, owner, events, launches


def test_manifest_accepts_capability_tagged_scenarios_without_a_fixed_count(
    tmp_path: Path,
) -> None:
    manifest = tmp_path / "scenarios.json"
    manifest.write_text(
        json.dumps(
            [
                {
                    "id": "01-query-window",
                    "title": "窗口查询",
                    "requirement": "只加载可见窗口。",
                    "capabilities": ["view-query.window", "release.smoke"],
                },
                {
                    "id": "02-search-rebuild",
                    "title": "搜索重建",
                    "requirement": "索引重建时工作区仍可用。",
                    "capabilities": ["workspace-search.rebuild"],
                },
            ]
        ),
        encoding="utf-8",
    )

    scenarios = runner.load_scenarios(manifest)

    assert [item.id for item in scenarios] == ["01-query-window", "02-search-rebuild"]
    assert scenarios[0].capabilities == ("view-query.window", "release.smoke")


def test_manifest_accepts_three_digit_scenario_ids(tmp_path: Path) -> None:
    manifest = tmp_path / "scenarios.json"
    manifest.write_text(
        json.dumps(
            [
                {
                    "id": "100-long-lived-suite",
                    "title": "三位数场景",
                    "requirement": "场景序号可在长期演进后超过两位数。",
                    "capabilities": ["release.smoke"],
                }
            ]
        ),
        encoding="utf-8",
    )

    assert runner.load_scenarios(manifest)[0].id == "100-long-lived-suite"


@pytest.mark.parametrize("scenario_id", ["scenario", "01_Invalid", "01-"])
def test_manifest_rejects_ids_outside_the_evidence_contract(
    tmp_path: Path,
    scenario_id: str,
) -> None:
    manifest = tmp_path / "scenarios.json"
    manifest.write_text(
        json.dumps(
            [
                {
                    "id": scenario_id,
                    "title": "非法 ID",
                    "requirement": "manifest 与证据边界必须共享同一 ID 契约。",
                    "capabilities": ["release.smoke"],
                }
            ]
        ),
        encoding="utf-8",
    )

    with pytest.raises(ValueError, match="scenario id"):
        runner.load_scenarios(manifest)


def test_manifest_has_unique_capability_tagged_product_scenarios() -> None:
    scenarios = runner.load_scenarios()

    assert scenarios
    assert len({item.id for item in scenarios}) == len(scenarios)
    assert all(item.title and item.requirement and item.capabilities for item in scenarios)
    by_id = {item.id: item.requirement for item in scenarios}
    assert "规范化深比较" in by_id["04-json-round-trip"]
    assert "SHA-256" in by_id["07-attachment-history"]
    assert "幂等键" in by_id["09-atomic-import-scale"]
    assert "BFF" in by_id["10-sse-reconnect"]
    assert "session epoch" in by_id["10-sse-reconnect"]
    assert "外部 ledger 链" in by_id["12-backup-consistency"]
    assert "搜索 generation" in by_id["12-backup-consistency"]
    assert "repository.verify" in by_id["13-protection-policy"]
    assert "retention.apply" in by_id["13-protection-policy"]
    assert "真实 TXT 历史版本" in by_id["14-document-diff"]
    assert "工作区切换" in by_id["15-workspace-snapshot-package"]
    assert "损坏快照包" in by_id["15-workspace-snapshot-package"]
    assert "Dashboard" in by_id["16-dashboard-lifecycle"]
    assert "RecordDocumentLink" in by_id["18-workspace-search"]
    assert "Markdown/JSON" in by_id["18-workspace-search"]
    assert "真实 Tables UI" in by_id["20-kanban-lane-drag"]
    assert "稳定 optionId" in by_id["20-kanban-lane-drag"]
    assert "重开" in by_id["20-kanban-lane-drag"]
    assert "真实 Tables UI" in by_id["21-calendar-date-move"]
    assert "日期" in by_id["21-calendar-date-move"]
    assert "重开" in by_id["21-calendar-date-move"]
    assert "真实 Tables UI" in by_id["22-timeline-date-move"]
    assert "无结束字段" in by_id["22-timeline-date-move"]
    assert "mutation authority" in by_id["22-timeline-date-move"]
    assert "重开" in by_id["22-timeline-date-move"]
    assert "同一 workspace UUID" in by_id["23-directory-replica-recovery"]
    assert "database.opened" in by_id["23-directory-replica-recovery"]
    assert "replica.status" in by_id["23-directory-replica-recovery"]
    assert "独立 local-data" in by_id["24-directory-replica-conflict"]
    assert "败方 recoverySnapshotIds" in by_id["24-directory-replica-conflict"]


def test_node_runner_inventory_matches_the_product_scenario_manifest() -> None:
    completed = subprocess.run(
        [
            str(ensure_node(runner.ROOT)),
            str(runner.NODE_RUNNER),
            "--list-scenarios",
        ],
        cwd=runner.ROOT,
        check=True,
        capture_output=True,
        text=True,
    )

    assert json.loads(completed.stdout) == [scenario.id for scenario in runner.load_scenarios()]


def test_capability_selection_drives_the_release_smoke_subset() -> None:
    selected = runner.select_scenarios(
        runner.load_scenarios(),
        capabilities=("release.smoke",),
    )

    assert [item.id for item in selected] == [
        "01-offline-first-start",
        "02-all-field-schema",
        "08-stale-conflict",
        "16-dashboard-lifecycle",
        "45-common-field-display",
    ]


def test_new_capability_scenarios_are_driven_through_product_ui() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    workspace = source[
        source.index("async function scenario15") : source.index("async function scenario16")
    ]
    dashboard = source[source.index("async function scenario16") : source.index("const scenarios")]
    interface = source[
        source.index("async function scenario17") : source.index("async function scenario18")
    ]
    search = source[source.index("async function scenario18") : source.index("const scenarios")]
    kanban = source[
        source.index("async function scenario20") : source.index(
            "async function waitForCalendarRecordOnDate"
        )
    ]
    calendar = source[
        source.index("async function scenario21") : source.index(
            "async function waitForTimelineRecordInRange"
        )
    ]
    timeline_wait = source[
        source.index("async function waitForTimelineRecordInRange") : source.index(
            "async function dragTimelineRecordToDate"
        )
    ]
    timeline_drag = source[
        source.index("async function dragTimelineRecordToDate") : source.index(
            "async function scenario22"
        )
    ]
    timeline = source[
        source.index("async function scenario22") : source.index("function hasExactWorkspaceWire")
    ]

    assert 'getByTestId("workspace-create")' in workspace
    assert 'getByTestId("snapshot-create")' in workspace
    assert 'getByTestId("snapshot-open-as-new")' in workspace
    assert 'getByTestId("snapshot-export-open")' in workspace
    assert 'getByTestId("snapshot-import")' in workspace
    assert "requestWithStaleWorkspaceScope" in workspace
    assert "seedLegacyLayoutProduct" in dashboard
    assert "rejectLegacyRoutes" in interface
    assert "runRecordManagerProduct" in interface
    legacy = (runner.NODE_RUNNER.parent / "legacy_layout_product.mjs").read_text(encoding="utf-8")
    assert 'getByTestId("legacy-layout-preservation").count() === 0' in legacy
    assert "resumeLegacyLayoutProduct" in legacy
    assert "runApplicationPrint" in legacy
    assert "activateRestartedWorkspace(page, state.workspaceId)" in legacy
    assert 'getByTestId("nav-search")' in search
    search_submit = runner.NODE_RUNNER.with_name("workspace_search_submit.mjs").read_text(
        encoding="utf-8"
    )
    assert 'import { submitWorkspaceSearch } from "./workspace_search_submit.mjs";' in source
    assert 'getByTestId("workspace-search-submit")' in search_submit
    assert 'getByTestId("view-create")' in kanban
    assert 'getByTestId("view-kind-kanban")' in kanban
    assert 'getByTestId("field-display-name")' in kanban
    assert '"field-logical-type"' in kanban
    add_select_option = 'await optionSection.getByRole("button", { name: "添加" }).click();'
    fill_select_option = "await optionInputs.nth(index).fill(optionLabels[index]);"
    assert add_select_option in kanban
    assert fill_select_option in kanban
    assert kanban.index(add_select_option) < kanban.index(fill_select_option)
    assert "optionInputs.first().fill(optionLabels[0])" not in kanban
    assert 'getByTestId("field-plan-button")' in kanban
    assert 'getByTestId("field-apply-button")' in kanban
    assert '"view-kanban-group-field"' in kanban
    assert '"view-kanban-title-field"' in kanban
    assert ".dragTo(" in kanban
    assert '"query.page"' in kanban
    assert '"table.updateCellRequested"' not in kanban
    assert "createV2Field(page, tableId" not in kanban
    assert 'getByTestId("field-display-name")' in calendar
    assert '"field-logical-type"' in calendar
    assert 'getByTestId("field-plan-button")' in calendar
    assert 'getByTestId("field-apply-button")' in calendar
    assert 'getByTestId("view-kind-calendar")' in calendar
    assert '"view-temporal-date-field"' in calendar
    assert '"view-temporal-title-field"' in calendar
    assert "dragCalendarRecordToDate(page" in calendar
    calendar_drag = source[
        source.index("async function dragCalendarRecordToDate") : source.index(
            "async function scenario21"
        )
    ]
    assert "new DataTransfer()" in calendar_drag
    assert "new DragEvent(type" in calendar_drag
    assert 'dispatch(record, "dragstart")' in calendar_drag
    assert 'dispatch(targetDay, "drop")' in calendar_drag
    assert "rawBridgeRequest" not in calendar_drag
    assert '"query.page"' in calendar
    assert '"table.updateCellRequested"' not in calendar
    assert "createV2Field(page, tableId" not in calendar
    assert 'getByTestId("field-display-name")' in timeline
    assert '"field-logical-type"' in timeline
    assert 'getByTestId("field-plan-button")' in timeline
    assert 'getByTestId("field-apply-button")' in timeline
    assert 'getByTestId("view-kind-timeline")' in timeline
    assert '"view-temporal-date-field"' in timeline
    assert '"view-temporal-title-field"' in timeline
    assert "Timeline Anchor" not in timeline
    assert "record.dataset.date === target" in timeline_wait
    assert "start <= target" in timeline_wait
    assert "target <= end" in timeline_wait
    assert "getClientRects().length > 0" in timeline_wait
    assert 'data-start-date="${date}"' not in timeline_wait
    assert "dragTimelineRecordToDate(page" in timeline
    assert "new DataTransfer()" in timeline_drag
    assert "new DragEvent(type" in timeline_drag
    assert 'dispatch(record, "dragstart")' in timeline_drag
    assert 'dispatch(track, "drop")' in timeline_drag
    assert "rawBridgeRequest" not in timeline_drag
    assert '"query.page"' in timeline
    assert '"table.updateCellRequested"' not in timeline
    assert "createV2Field(page, tableId" not in timeline


def test_directory_replica_recovery_uses_one_public_observation_per_checkpoint() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    recovery = source[
        source.index("function hasExactWorkspaceWire") : source.index(
            "async function replicaUiMethod"
        )
    ]

    # Behavioral receipt and revision assertions run in the real scenario;
    # this guard only rejects extra observations and authority bypasses.
    assert recovery.count("await readDirectoryReplicaCheckpoint(") == 2
    assert recovery.count('rawBridgeRequest(page, "query.page"') == 1
    assert recovery.count('rawWorkspaceV2Request(page, "replica.status"') == 1
    assert recovery.count("requestSidecarKill(") == 1
    for forbidden in (
        "replica.synchronize",
        "replica.forceTakeover",
        "workspace_bootstrap_capture",
        "__vibetableE2EBridgeDiagnostics",
        ".sqlite",
        "page.waitForTimeout",
        '"mutation.apply"',
    ):
        assert forbidden not in recovery


def test_content_search_and_restore_scenarios_cover_m6_m7_m8_product_boundaries() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    restore = source[
        source.index("async function scenario12") : source.index("async function scenario13")
    ]
    search = source[source.index("async function scenario18") : source.index("const scenarios")]

    assert 'getByTestId("content-profile-save")' in search
    assert 'getByTestId("content-record-save")' in search
    assert 'getByTestId("content-link-create")' in search
    assert 'getByTestId("content-link-repair")' in search
    assert 'getByTestId("document-unlink")' in search
    assert 'getByTestId("document-unlink-confirm")' in search
    assert '"fileHistory.queryDocuments"' in search
    assert '{ field: "extension", operator: "eq", value: "md" }' in search
    assert '{ field: "extension", operator: "eq", value: ".md" }' not in search
    assert (
        'requestSidecarKill(runtime, "verify ContentProfile and repaired link survive restart")'
        in search
    )
    assert "submitWorkspaceSearch(page, { keyboard: true })" in search
    assert 'kinds.includes("attachment")' in search
    assert 'andKinds.every((kind) => ["record", "attachment"].includes(kind))' in search
    assert 'andKinds.includes("record")' in search
    assert 'andKinds.includes("attachment")' in search
    assert '!andKinds.includes("file")' in search
    assert 'andKinds.every((kind) => kind === "record")' not in search
    assert 'const staleBefore = await rawBridgeRequest(page, "query.page"' in search
    assert "expectedDigest: staleBeforeRow.__vibetableDigest" in search
    assert "contentSaved.payload?.rows?.[0]?.__vibetableDigest" not in search
    assert 'staleMutation.type !== "mutation.apply"' in search
    assert 'staleMutation.payload?.status !== "applied"' in search
    assert "staleMutation.payload?.error?.code" in search
    assert "staleAfterRevision > staleBeforeRevision" in search
    assert "staleMessageWasVisible" in search
    assert 'page.getByTestId("workspace-search-input").locator("input")' in search
    assert "await activeSearchInput.isVisible()" in search
    assert "activeSearchInput.evaluate((element) => element === document.activeElement)" in search
    assert "staleRecord.evaluate((element) => element === document.activeElement)" not in search
    assert '"workspaceSearch.status"' in restore
    assert "restoredSearchStatus.result?.generation" in restore
    assert "snapshotStorageProof.auditLedger.anchorHash" in restore


def test_content_search_runner_provisions_real_markdown_json_and_attachment_files() -> None:
    source = Path(runner.__file__).read_text(encoding="utf-8")

    assert '"18-workspace-search": "e2e-search-attachment"' in source
    assert 'content_markdown_source = controls_dir / "content-reference-a.md"' in source
    assert 'content_json_source = controls_dir / "content-reference-b.json"' in source
    assert "Marigold appears in visible Markdown text" in source
    assert "Cobalt appears in JSON content" in source


def test_lifecycle_harness_requires_a_normal_close_and_empty_process_evidence() -> None:
    report = runner._lifecycle_exit_report(
        normal_exit_requested=True,
        host_exit_code=0,
        members_after_exit=[],
        ports_released=True,
    )

    assert report == {
        "normalExitRequested": True,
        "hostExitCode": 0,
        "membersAfterExit": [],
        "descendantsAfterExit": [],
        "portsReleased": True,
        "errors": [],
        "status": "passed",
    }


def test_host_launch_uses_atomic_job_scope_and_preserves_process_inputs(
    monkeypatch,
    tmp_path: Path,
) -> None:
    launched: list[Any] = []
    fake_scope = object()

    def fake_launch(spec: Any) -> object:
        launched.append(spec)
        return fake_scope

    monkeypatch.setattr(runner.WindowsProcessScope, "launch", fake_launch)
    environment = {"VIBETABLE_TEST": "1"}
    with (
        (tmp_path / "stdout.log").open("wb") as stdout,
        (tmp_path / "stderr.log").open("wb") as stderr,
    ):
        result = runner._launch_host_process(
            ["host.exe", "--quoted", "value with spaces"],
            cwd=tmp_path,
            env=environment,
            stdout=stdout,
            stderr=stderr,
        )

    assert result is fake_scope
    assert len(launched) == 1
    spec = launched[0]
    assert spec.command == ("host.exe", "--quoted", "value with spaces")
    assert spec.cwd == tmp_path
    assert spec.env is environment
    assert spec.stdout is stdout
    assert spec.stderr is stderr


def test_lifecycle_harness_fails_closed_when_a_job_member_or_port_remains() -> None:
    report = runner._lifecycle_exit_report(
        normal_exit_requested=True,
        host_exit_code=0,
        members_after_exit=[{"pid": 7}],
        ports_released=False,
    )

    assert report["status"] == "failed"
    assert report["membersAfterExit"] == [{"pid": 7}]
    assert report["portsReleased"] is False


def test_fault_controller_processes_distinct_sidecar_and_packaged_backend_requests(
    monkeypatch,
    tmp_path: Path,
) -> None:
    class FakeScope:
        root = _FakeRoot()

        def __init__(self) -> None:
            self.targets: list[str] = []

        @staticmethod
        def snapshot() -> Any:
            return SimpleNamespace(members=())

        def terminate_unique(self, executable_name: str) -> Any:
            self.targets.append(executable_name)
            pid = 7 if executable_name == "vibetable-pb.exe" else 8
            return runner.TargetTerminationResult(
                "terminated", terminated_pid=pid, matched_pids=(pid,)
            )

    class FakeNodeProcess:
        returncode = 0

        def __init__(self) -> None:
            self.poll_count = 0

        def poll(self) -> int | None:
            self.poll_count += 1
            action = {
                1: ("sidecar-1", "kill-sidecar"),
                2: ("backend-1", "kill-backend"),
            }.get(self.poll_count)
            if action is not None:
                request_id, fault_action = action
                (tmp_path / "fault-request.json").write_text(
                    json.dumps({"requestId": request_id, "action": fault_action}),
                    encoding="utf-8",
                )
                return None
            return 0

        @staticmethod
        def communicate(timeout: int) -> tuple[str, str]:
            assert timeout == 10
            return "", ""

    scope = FakeScope()
    monkeypatch.setattr(runner.subprocess, "Popen", lambda *args, **kwargs: FakeNodeProcess())
    monkeypatch.setattr(runner.time, "sleep", lambda _seconds: None)

    exit_code, stdout, stderr = runner._run_node_runner(
        ["node", "scenario.mjs"],
        scenario_dir=tmp_path,
        local_data=tmp_path / "local-data",
        host_scope=scope,
    )

    result = json.loads((tmp_path / "fault-result.json").read_text(encoding="utf-8"))
    assert (exit_code, stdout, stderr) == (0, "", "")
    assert result["requestId"] == "backend-1"
    assert result["action"] == "kill-backend"
    assert result["processName"] == "vibetable-backend.exe"
    assert scope.targets == ["vibetable-pb.exe", "vibetable-backend.exe"]


@pytest.mark.parametrize(
    ("scope_result", "expected"),
    [
        (
            runner.TargetTerminationResult("not_found"),
            {
                "status": "failed",
                "code": "BACKEND_PROCESS_NOT_FOUND",
                "matches": [],
            },
        ),
        (
            runner.TargetTerminationResult(
                "terminated",
                terminated_pid=8,
                matched_pids=(8,),
            ),
            {
                "status": "completed",
                "action": "kill-backend",
                "pid": 8,
                "processName": "vibetable-backend.exe",
            },
        ),
        (
            runner.TargetTerminationResult(
                "ambiguous",
                matched_pids=(8, 9),
            ),
            {
                "status": "failed",
                "code": "BACKEND_PROCESS_NOT_UNIQUE",
                "matches": [8, 9],
            },
        ),
    ],
)
def test_fault_controller_uses_verified_job_target_cardinality(
    scope_result: Any,
    expected: dict[str, Any],
) -> None:
    class FakeScope:
        @staticmethod
        def terminate_unique(executable_name: str) -> Any:
            assert executable_name == "vibetable-backend.exe"
            return scope_result

    response = runner._handle_fault_request(
        {"requestId": "backend", "action": "kill-backend"},
        FakeScope(),
    )

    assert response == expected


@pytest.mark.parametrize("backend_present", [False, True])
def test_process_observation_preserves_verified_job_members(backend_present: bool) -> None:
    members = [
        ProcessScopeMember(42, "VibeTable.Next.exe", True),
        ProcessScopeMember(43, "vibetable-pb.exe", True),
    ]
    if backend_present:
        members.append(ProcessScopeMember(44, "vibetable-backend.exe", True))

    class FakeScope:
        @staticmethod
        def snapshot() -> ProcessScopeSnapshot:
            return ProcessScopeSnapshot(tuple(members))

    result = runner._handle_fault_request({"action": "observe-processes"}, FakeScope())

    assert result["status"] == "completed"
    assert result["action"] == "observe-processes"
    assert result["members"] == [
        {"pid": member.pid, "processName": member.executable_name, "identityVerified": True}
        for member in members
    ]


@pytest.mark.parametrize("query_failed", [False, True])
def test_process_observation_never_reports_uncertain_membership_as_empty(
    query_failed: bool,
) -> None:
    class FakeScope:
        @staticmethod
        def snapshot() -> ProcessScopeSnapshot:
            if query_failed:
                raise ProcessScopeQueryError("Job query denied")
            return ProcessScopeSnapshot((ProcessScopeMember(99),))

    result = runner._handle_fault_request({"action": "observe-processes"}, FakeScope())

    assert result["status"] == "failed"
    if query_failed:
        assert result["code"] == "PROCESS_SCOPE_OBSERVATION_FAILED"
        assert "Job query denied" in result["errors"][0]
        assert "members" not in result
    else:
        assert result["code"] == "PROCESS_SCOPE_MEMBER_UNVERIFIED"
        assert result["members"] == [
            {"pid": 99, "processName": "unknown", "identityVerified": False}
        ]


def test_normal_exit_reports_residual_job_members_and_terminates_them(
    monkeypatch,
    tmp_path: Path,
) -> None:
    class FakeScope:
        root = _FakeRoot(0)

        def __init__(self) -> None:
            self.terminated = 0

        @staticmethod
        def snapshot() -> Any:
            return SimpleNamespace(members=(SimpleNamespace(pid=7), SimpleNamespace(pid=8)))

        def terminate_all(self) -> Any:
            self.terminated += 1
            return runner.ScopeTerminationResult(True, remaining_pids=())

        @staticmethod
        def wait_empty(*, timeout: float = 5.0) -> Any:
            del timeout
            return runner.ScopeWaitResult((7, 8))

    scope = FakeScope()
    monkeypatch.setattr(runner.time, "sleep", lambda _seconds: None)

    report = runner._request_normal_exit(
        scope,
        controls_dir=tmp_path,
        cdp_owner=_FakePortOwnerLease(),
    )

    assert report["status"] == "failed"
    assert [member["pid"] for member in report["membersAfterExit"]] == [7, 8]
    assert report["cleanup"]["status"] == "passed"
    assert scope.terminated == 1


def test_normal_exit_passes_when_the_job_is_empty(
    monkeypatch,
    tmp_path: Path,
) -> None:
    class FakeScope:
        root = _FakeRoot(0)

        @staticmethod
        def snapshot() -> Any:
            return SimpleNamespace(members=())

        @staticmethod
        def terminate_all() -> Any:
            pytest.fail("an empty normal-exit scope must not be terminated")

        @staticmethod
        def wait_empty(*, timeout: float = 5.0) -> Any:
            del timeout
            return runner.ScopeWaitResult(())

    monkeypatch.setattr(runner.time, "sleep", lambda _seconds: None)

    report = runner._request_normal_exit(
        FakeScope(),
        controls_dir=tmp_path,
        cdp_owner=_FakePortOwnerLease(),
    )

    assert report["status"] == "passed"
    assert report["membersAfterExit"] == []


def test_normal_exit_timeout_keeps_root_in_members_but_not_legacy_descendants(
    monkeypatch,
    tmp_path: Path,
) -> None:
    scope = _FakeScope(members=(42, 7))
    report = runner._request_normal_exit(
        scope,
        controls_dir=tmp_path,
        cdp_owner=_FakePortOwnerLease(),
    )

    assert [member["pid"] for member in report["membersAfterExit"]] == [42, 7]
    assert report["descendantsAfterExit"] == [{"pid": 7, "name": "unknown"}]
    assert report["hostExitCode"] is None


def test_lifecycle_waits_share_one_absolute_budget_without_polling(monkeypatch) -> None:
    class Clock:
        value = 100.0

        def monotonic(self) -> float:
            return self.value

        def advance(self, seconds: float) -> None:
            self.value += seconds

    clock = Clock()
    waits: list[tuple[str, float]] = []

    class BudgetRoot(_FakeRoot):
        def wait(self, timeout: float | None = None) -> int:
            assert timeout is not None
            waits.append(("host", timeout))
            clock.advance(timeout)
            raise subprocess.TimeoutExpired(["fake-host"], timeout)

    class BudgetScope(_FakeScope):
        def __init__(self) -> None:
            super().__init__(members=())
            self.root = BudgetRoot()

        def wait_empty(self, *, timeout: float = 5.0) -> Any:
            waits.append(("job", timeout))
            clock.advance(timeout)
            return runner.ScopeWaitResult(())

    class BudgetOwner(_FakePortOwnerLease):
        def observe_release(self, *, timeout: float) -> PortReleaseReport:
            waits.append(("owner", timeout))
            assert timeout == 0.0
            return PortReleaseReport(
                owner_pid=42,
                owner_name="msedgewebview2.exe",
                capture_rows=(),
                release_rows=(),
                decision="release-observation-budget-exhausted",
                released=False,
                owner_exited=None,
                errors=("CDP listener release observation exceeded its deadline",),
            )

    monkeypatch.setattr(runner.time, "monotonic", clock.monotonic)
    monkeypatch.setattr(runner.time, "sleep", lambda _seconds: pytest.fail("no polling"))

    report = runner._observe_scope_exit(BudgetScope(), cdp_owner=BudgetOwner())

    assert waits == [("host", 30.0), ("job", 5.0), ("owner", 0.0)]
    assert sum(timeout for _name, timeout in waits) == runner.LIFECYCLE_EXIT_TIMEOUT_SECONDS
    assert report["portsReleased"] is False
    assert report["portRelease"]["decision"] == "release-observation-budget-exhausted"
    assert report["status"] == "failed"


@pytest.mark.parametrize(
    "failure",
    [TimeoutError("node timed out"), ValueError("bad state"), AssertionError("asserted")],
)
def test_run_scenario_reports_lifecycle_when_post_launch_logic_raises(
    monkeypatch,
    tmp_path: Path,
    failure: Exception,
) -> None:
    scenario = runner.Scenario(
        id="02-schema-edit",
        title="schema",
        requirement="fail closed",
    )
    package = tmp_path / "package"
    package.mkdir()
    (package / "VibeTable.Next.exe").write_bytes(b"host")
    (package / "publish-layout.json").write_text(
        json.dumps({"launch": {"host": "VibeTable.Next.exe"}}),
        encoding="utf-8",
    )

    scope = _FakeScope(members=(42, 7))
    monkeypatch.setattr(runner, "_launch_host_process", lambda *_args, **_kwargs: scope)
    monkeypatch.setattr(runner, "_wait_for_cdp", lambda *_args: None)
    cdp_owner = _stub_cdp_owner_capture(monkeypatch)
    monkeypatch.setattr(
        runner,
        "_run_node_runner",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(failure),
    )

    result = runner.run_scenario(
        scenario,
        package_root=package,
        evidence_root=tmp_path / "evidence",
        node="node",
    )

    assert result["status"] == "failed"
    assert result["error"]["code"] == "E2E_INFRASTRUCTURE_FAILED"
    assert result["lifecycle"]["status"] == "failed"
    assert [member["pid"] for member in result["lifecycle"]["membersAfterExit"]] == [42, 7]
    assert result["lifecycle"]["descendantsAfterExit"] == [{"pid": 7, "name": "unknown"}]
    assert scope.terminate_calls == 1
    assert scope.close_calls == 1
    assert cdp_owner.closed is True


def test_run_scenario_success_closes_the_cdp_owner_lease(
    monkeypatch,
    tmp_path: Path,
) -> None:
    scenario = runner.Scenario(id="02-schema-edit", title="schema", requirement="success cleanup")
    package = tmp_path / "package"
    package.mkdir()
    (package / "host.exe").write_bytes(b"host")
    (package / "publish-layout.json").write_text(
        json.dumps({"launch": {"host": "host.exe"}}),
        encoding="utf-8",
    )
    scope = _FakeScope()
    scope.root = _SuccessfulRoot()
    monkeypatch.setattr(runner, "_launch_host_process", lambda *_args, **_kwargs: scope)
    monkeypatch.setattr(runner, "_wait_for_cdp", lambda *_args: None)
    cdp_owner = _stub_cdp_owner_capture(monkeypatch)
    monkeypatch.setattr(runner, "_wait_for_readiness", lambda *_args: {"ready": True})

    def successful_node(
        _command: list[str],
        *,
        scenario_dir: Path,
        local_data: Path,
        host_scope: Any,
        process_network: dict[str, Any] | None = None,
        measure_diff_worker: bool = False,
    ) -> tuple[int, str, str]:
        del local_data, host_scope, process_network, measure_diff_worker
        (scenario_dir / f"{scenario.id}-result.json").write_text(
            json.dumps({"scenario": scenario.id, "status": "passed"}),
            encoding="utf-8",
        )
        return 0, "", ""

    monkeypatch.setattr(runner, "_run_node_runner", successful_node)

    result = runner.run_scenario(
        scenario,
        package_root=package,
        evidence_root=tmp_path / "evidence",
        node="node",
    )

    assert result["status"] == "passed"
    assert result["lifecycle"]["status"] == "passed"
    assert result["lifecycle"]["ownerLeaseCleanup"]["stableHandleClosed"] is True
    assert cdp_owner.observe_timeouts
    assert cdp_owner.closed is True
    assert scope.close_calls == 1


def test_run_scenario_reports_owner_handle_close_failure_without_interrupting_result(
    monkeypatch,
    tmp_path: Path,
) -> None:
    scenarios = (
        runner.Scenario(id="02-schema-edit", title="schema", requirement="close report"),
        runner.Scenario(id="03-view-crud", title="view", requirement="next scenario"),
    )
    package = tmp_path / "package"
    package.mkdir()
    (package / "host.exe").write_bytes(b"host")
    (package / "publish-layout.json").write_text(
        json.dumps({"launch": {"host": "host.exe"}}),
        encoding="utf-8",
    )
    scopes: list[_FakeScope] = []

    def launch(*_args: object, **_kwargs: object) -> _FakeScope:
        scope = _FakeScope()
        scope.root = _SuccessfulRoot()
        scopes.append(scope)
        return scope

    monkeypatch.setattr(runner, "_launch_host_process", launch)
    monkeypatch.setattr(runner, "_wait_for_cdp", lambda *_args: None)
    owners: list[_CloseFailOwnerHandle] = []

    def capture(_port: int) -> WindowsTcpListenerOwnerLease:
        cdp_owner, owner = _real_close_failing_owner_lease()
        owners.append(owner)
        return cdp_owner

    monkeypatch.setattr(
        runner.WindowsTcpListenerOwnerLease,
        "capture",
        capture,
    )
    monkeypatch.setattr(runner, "_wait_for_readiness", lambda *_args: {"ready": True})

    def successful_node(
        command: list[str],
        *,
        scenario_dir: Path,
        **_kwargs: object,
    ) -> tuple[int, str, str]:
        scenario_id = command[command.index("--scenario") + 1]
        (scenario_dir / f"{scenario_id}-result.json").write_text(
            json.dumps({"scenario": scenario_id, "status": "passed"}),
            encoding="utf-8",
        )
        return 0, "", ""

    monkeypatch.setattr(runner, "_run_node_runner", successful_node)

    results = [
        runner.run_scenario(
            scenario,
            package_root=package,
            evidence_root=tmp_path / f"evidence-{index}",
            node="node",
        )
        for index, scenario in enumerate(scenarios)
    ]

    assert len(results) == 2
    for result in results:
        assert result["status"] == "failed"
        assert result["error"]["code"] == "HOST_LIFECYCLE_FAILED"
        assert result["lifecycle"]["ownerLeaseCleanup"] == {
            "stableHandleClosed": False,
            "errors": ["unable to close captured CDP owner handle (OSError)"],
            "status": "failed",
        }
        assert "private" not in result["lifecycleError"]
    assert [owner.close_calls for owner in owners] == [1, 1]
    assert len(scopes) == 2


def test_run_scenario_closes_real_owner_lease_without_replacing_base_exception(
    monkeypatch,
    tmp_path: Path,
) -> None:
    scenario = runner.Scenario(id="02-schema-edit", title="schema", requirement="base error")
    package = tmp_path / "package"
    package.mkdir()
    (package / "host.exe").write_bytes(b"host")
    (package / "publish-layout.json").write_text(
        json.dumps({"launch": {"host": "host.exe"}}),
        encoding="utf-8",
    )
    scope = _FakeScope()
    monkeypatch.setattr(runner, "_launch_host_process", lambda *_args, **_kwargs: scope)
    monkeypatch.setattr(runner, "_wait_for_cdp", lambda *_args: None)
    cdp_owner, owner = _real_close_failing_owner_lease()
    monkeypatch.setattr(
        runner.WindowsTcpListenerOwnerLease,
        "capture",
        lambda _port: cdp_owner,
    )
    monkeypatch.setattr(
        runner,
        "_run_node_runner",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(KeyboardInterrupt("primary interrupt")),
    )

    with pytest.raises(KeyboardInterrupt, match="primary interrupt") as raised:
        runner.run_scenario(
            scenario,
            package_root=package,
            evidence_root=tmp_path / "evidence",
            node="node",
        )

    assert owner.close_calls == 1
    assert raised.value.__notes__ == ["unable to close captured CDP owner handle (OSError)"]
    assert "private" not in str(raised.value.__notes__)


def test_missing_owner_cleanup_report_fails_closed() -> None:
    class MissingReportLease:
        def __init__(self) -> None:
            self.closed = False
            self.close_calls = 0

        def close(self) -> None:
            self.closed = True
            self.close_calls += 1
            return None

    lease: Any = MissingReportLease()
    cleanup = runner._close_owner_lease(lease)

    assert cleanup.as_artifact() == {
        "stableHandleClosed": False,
        "errors": ["captured CDP owner cleanup returned no report"],
        "status": "failed",
    }


@pytest.mark.parametrize(
    "readiness_json",
    [
        None,
        "{",
        "[]",
        "{}",
        '{"ready": false}',
        '{"ready": false, "error": null}',
        '{"ready": false, "error": "  "}',
        '{"ready": 0, "error": "bad"}',
        '{"ready": true, "error": "ignored"}',
    ],
)
def test_cdp_wait_keeps_polling_for_pending_or_malformed_readiness(
    monkeypatch, tmp_path: Path, readiness_json: str | None
) -> None:
    if readiness_json is not None:
        (tmp_path / "vibetable-readiness.json").write_text(readiness_json, encoding="utf-8")
    calls: list[str] = []

    def urlopen(endpoint, **_kwargs):
        calls.append(endpoint)
        if len(calls) == 1:
            raise OSError("not listening yet")
        return io.StringIO('{"webSocketDebuggerUrl": "ws://127.0.0.1:9222/devtools/browser/test"}')

    monkeypatch.setattr(runner.urllib.request, "urlopen", urlopen)
    monkeypatch.setattr(runner.time, "sleep", lambda _seconds: None)
    runner._wait_for_cdp(9222, _FakeScope(), readiness_dir=tmp_path)
    assert calls == ["http://127.0.0.1:9222/json/version"] * 2


def test_run_scenario_surfaces_terminal_readiness_before_cdp_timeout(
    monkeypatch, tmp_path: Path
) -> None:
    scenario = runner.Scenario(id="02-schema-edit", title="schema", requirement="startup")
    package = tmp_path / "package"
    package.mkdir()
    (package / "host.exe").write_bytes(b"host")
    (package / "publish-layout.json").write_text(
        json.dumps({"launch": {"host": "host.exe"}}), encoding="utf-8"
    )
    scope = _FakeScope(members=(42,))
    startup_error = "Product runtime startup failed: COMException: 0x80080005"
    readiness_paths: list[Path] = []
    cdp_calls: list[str] = []
    clock = 0.0

    def launch(command, **_kwargs):
        readiness_dir = Path(command[command.index("--readiness-dir") + 1])
        readiness_paths.append(readiness_dir / "vibetable-readiness.json")
        return scope

    def urlopen(endpoint, **_kwargs):
        cdp_calls.append(endpoint)
        readiness_paths[0].write_text(
            json.dumps({"ready": False, "mode": None, "error": startup_error}), encoding="utf-8"
        )
        raise OSError("timed out")

    def advance_clock(_seconds):
        nonlocal clock
        clock += 1.0

    monkeypatch.setattr(runner, "_launch_host_process", launch)
    monkeypatch.setattr(runner, "CDP_TIMEOUT_SECONDS", 2.0)
    monkeypatch.setattr(runner.time, "monotonic", lambda: clock)
    monkeypatch.setattr(runner.time, "sleep", advance_clock)
    monkeypatch.setattr(runner.urllib.request, "urlopen", urlopen)
    monkeypatch.setattr(
        runner,
        "_run_node_runner",
        lambda *_args, **_kwargs: pytest.fail("Node must not run after terminal startup failure"),
    )
    result = runner.run_scenario(
        scenario, package_root=package, evidence_root=tmp_path / "evidence", node="node"
    )
    assert result["error"]["code"] == "E2E_INFRASTRUCTURE_FAILED"
    assert startup_error in result["error"]["message"]
    assert "CDP endpoint was not ready" not in result["error"]["message"]
    assert len(cdp_calls) == 1
    assert cdp_calls[0].endswith("/json/version")
    assert result["lifecycle"]["normalExitRequested"] is False
    assert result["lifecycle"]["status"] == "failed"
    assert result["lifecycle"]["finalCleanup"]["status"] == "passed"
    assert result["lifecycle"]["finalCleanup"]["remainingPids"] == []
    assert scope.terminate_calls > 0


def test_run_scenario_scope_launch_failure_executes_no_followup_app_logic(
    monkeypatch,
    tmp_path: Path,
) -> None:
    scenario = runner.Scenario(id="02-schema-edit", title="schema", requirement="atomic")
    package = tmp_path / "package"
    package.mkdir()
    (package / "host.exe").write_bytes(b"host")
    (package / "publish-layout.json").write_text(
        json.dumps({"launch": {"host": "host.exe"}}),
        encoding="utf-8",
    )
    monkeypatch.setattr(
        runner,
        "_launch_host_process",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(
            ProcessScopeLaunchError("nested Job denied")
        ),
    )
    monkeypatch.setattr(
        runner,
        "_wait_for_cdp",
        lambda *_args, **_kwargs: pytest.fail("CDP must not run after launch failure"),
    )
    monkeypatch.setattr(
        runner,
        "_run_node_runner",
        lambda *_args, **_kwargs: pytest.fail("Node must not run after launch failure"),
    )

    result = runner.run_scenario(
        scenario,
        package_root=package,
        evidence_root=tmp_path / "evidence",
        node="node",
    )

    assert result["status"] == "failed"
    assert result["error"]["code"] == "PROCESS_SCOPE_LAUNCH_FAILED"
    assert result["lifecycle"]["normalExitRequested"] is False


def test_run_scenario_aggregates_cleanup_failure_without_replacing_primary_error(
    monkeypatch,
    tmp_path: Path,
) -> None:
    scenario = runner.Scenario(id="02-schema-edit", title="schema", requirement="cleanup")
    package = tmp_path / "package"
    package.mkdir()
    (package / "host.exe").write_bytes(b"host")
    (package / "publish-layout.json").write_text(
        json.dumps({"launch": {"host": "host.exe"}}),
        encoding="utf-8",
    )

    class FailingCleanupScope(_FakeScope):
        def terminate_all(self) -> Any:
            return runner.ScopeTerminationResult(
                False,
                remaining_pids=None,
                errors=("terminate denied",),
            )

        def close(self) -> None:
            raise OSError("close denied")

    scope = FailingCleanupScope(members=(42, 7))
    monkeypatch.setattr(runner, "_launch_host_process", lambda *_args, **_kwargs: scope)
    monkeypatch.setattr(runner, "_wait_for_cdp", lambda *_args: None)
    cdp_owner = _stub_cdp_owner_capture(monkeypatch)
    monkeypatch.setattr(
        runner,
        "_run_node_runner",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(ValueError("primary failure")),
    )

    result = runner.run_scenario(
        scenario,
        package_root=package,
        evidence_root=tmp_path / "evidence",
        node="node",
    )

    assert result["error"]["message"] == "primary failure"
    assert "terminate denied" in result["lifecycleError"]
    assert "close denied" in result["lifecycleError"]
    assert cdp_owner.observe_timeouts == []
    assert cdp_owner.closed is True


def test_run_scenario_fails_closed_when_lifecycle_observation_raises(
    monkeypatch,
    tmp_path: Path,
) -> None:
    scenario = runner.Scenario(
        id="02-schema-edit",
        title="schema",
        requirement="fail closed",
    )
    package = tmp_path / "package"
    package.mkdir()
    (package / "host.exe").write_bytes(b"host")
    (package / "publish-layout.json").write_text(
        json.dumps({"launch": {"host": "host.exe"}}),
        encoding="utf-8",
    )

    scope = _FakeScope(members=(42, 7))
    monkeypatch.setattr(runner, "_launch_host_process", lambda *_args, **_kwargs: scope)
    monkeypatch.setattr(runner, "_wait_for_cdp", lambda *_args: None)
    cdp_owner = _stub_cdp_owner_capture(monkeypatch)
    monkeypatch.setattr(
        runner,
        "_run_node_runner",
        lambda *_args, **_kwargs: (0, "", ""),
    )
    monkeypatch.setattr(runner, "_wait_for_readiness", lambda *_args: {"ready": True})
    monkeypatch.setattr(
        runner,
        "_request_normal_exit",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(OSError("process inspection failed")),
    )

    result = runner.run_scenario(
        scenario,
        package_root=package,
        evidence_root=tmp_path / "evidence",
        node="node",
    )

    assert result["status"] == "failed"
    assert result["lifecycle"]["normalExitRequested"] is False
    assert result["lifecycle"]["status"] == "failed"
    assert result["lifecycle"]["errors"] == ["process inspection failed"]
    assert scope.terminate_calls == 1
    assert scope.close_calls == 1
    assert cdp_owner.observe_timeouts == []
    assert cdp_owner.closed is True


def test_normal_close_control_is_limited_to_the_test_mode_host_boundary() -> None:
    composition = (
        runner.ROOT / "desktop" / "src" / "VibeTable.Desktop" / "MainWindow.Product.cs"
    ).read_text(encoding="utf-8")
    controller = (
        runner.ROOT
        / "desktop"
        / "src"
        / "VibeTable.Desktop"
        / "Services"
        / "TestModeHostController.cs"
    ).read_text(encoding="utf-8")

    assert "_e2eControlsDir = startup.TestMode" in composition
    assert "new TestModeHostController(" in composition
    assert "Dispatcher.HasShutdownStarted" in composition
    assert "Dispatcher.HasShutdownFinished" in composition
    assert '"host-normal-close.request"' in controller
    assert 'TryConsume("host-normal-close.request")' in controller
    assert 'request.Type == "host.normalClose"' not in composition
    assert 'request.Type == "host.normalClose"' not in controller


def test_packaged_host_lifecycle_uses_fixed_test_mode_tray_controls() -> None:
    from tests.e2e import packaged_host_lifecycle

    assert packaged_host_lifecycle.WINDOW_CLOSE_CONTROL_FILE == "host-window-close.request"
    assert packaged_host_lifecycle.TRAY_EXIT_CONTROL_FILE == "host-tray-exit.request"
    source = packaged_host_lifecycle.__file__
    assert source is not None
    text = Path(source).read_text(encoding="utf-8")
    assert '"--test-mode-tray-lifecycle"' in text
    assert '"--autostart"' in text
    assert "VibeTable.Next.exe" in text


def test_opened_packaged_workspace_yields_verified_live_session_in_startup_order(
    monkeypatch,
    tmp_path: Path,
) -> None:
    from tests.e2e import packaged_host_lifecycle

    workspace, _controls, scope, owner, events, _launches = _prepare_opened_workspace_case(
        monkeypatch,
        tmp_path,
    )

    class Observer:
        def launch_started(self) -> None:
            events.append("phase:launch-started")

        def host_ready(self) -> None:
            events.append("phase:host-ready")

        def workspace_open_requested(self) -> None:
            events.append("phase:workspace-open-requested")

        def workspace_opened(self) -> None:
            events.append("phase:workspace-opened")

    with packaged_host_lifecycle.opened_packaged_workspace(
        tmp_path / "package",
        workspace,
        tmp_path / "evidence",
        observer=Observer(),
    ) as session:
        events.append("yield")
        assert scope.root.poll() is None
        assert session.cdp_url == "http://127.0.0.1:9222"
        assert session.workspace_evidence["openOutcome"] == "opened-writable"
        assert session.working_set_snapshot().members[0].pid == 42
        with pytest.raises(RuntimeError, match="not complete"):
            _ = session.lifecycle

    assert session.lifecycle["status"] == "passed"
    assert session.lifecycle["membersAfterExit"] == ()
    assert session.lifecycle["portsReleased"] is True
    assert owner.closed is True
    assert scope.close_calls == 1
    assert events == [
        "launch",
        "phase:launch-started",
        "cdp-ready",
        "owner-captured",
        "readiness",
        "phase:host-ready",
        "phase:workspace-open-requested",
        "state:workspace-opened",
        "phase:workspace-opened",
        "yield",
        "normal-exit",
    ]


def test_legacy_workspace_helper_returns_structured_normal_exit_failure(
    monkeypatch,
    tmp_path: Path,
) -> None:
    from tests.e2e import packaged_host_lifecycle

    workspace, _controls, _scope, _owner, _events, _launches = _prepare_opened_workspace_case(
        monkeypatch,
        tmp_path,
        owner_released=False,
    )

    report = packaged_host_lifecycle.open_workspace_with_packaged_host(
        tmp_path / "package",
        workspace,
        tmp_path / "evidence",
    )

    assert report["status"] == "failed"
    assert report["lifecycle"]["normalExitRequested"] is True
    assert report["lifecycle"]["portsReleased"] is False
    assert report["lifecycle"]["status"] == "failed"


def test_opened_packaged_workspace_raises_with_closed_normal_exit_evidence(
    monkeypatch,
    tmp_path: Path,
) -> None:
    from tests.e2e import packaged_host_lifecycle

    workspace, _controls, scope, owner, _events, _launches = _prepare_opened_workspace_case(
        monkeypatch,
        tmp_path,
        owner_released=False,
        members=(43,),
    )

    with (
        pytest.raises(packaged_host_lifecycle.PackagedWorkspaceLifecycleError) as caught,
        packaged_host_lifecycle.opened_packaged_workspace(
            tmp_path / "package",
            workspace,
            tmp_path / "evidence",
        ),
    ):
        pass

    lifecycle = caught.value.session.lifecycle
    assert lifecycle["normalExitRequested"] is True
    assert lifecycle["portsReleased"] is False
    assert lifecycle["status"] == "failed"
    assert lifecycle["membersAfterExit"][0]["pid"] == 43
    lifecycle["membersAfterExit"][0]["pid"] = 999
    assert caught.value.session.lifecycle["membersAfterExit"][0]["pid"] == 43
    assert owner.closed is True
    assert scope.close_calls == 1


def test_legacy_workspace_report_retains_normal_exit_and_scope_cleanup_failures(
    monkeypatch,
    tmp_path: Path,
) -> None:
    from tests.e2e import packaged_host_lifecycle

    workspace, _controls, scope, _owner, _events, _launches = _prepare_opened_workspace_case(
        monkeypatch,
        tmp_path,
        owner_released=False,
    )

    def fail_scope_close() -> None:
        scope.close_calls += 1
        raise OSError("scope close denied")

    monkeypatch.setattr(scope, "close", fail_scope_close)

    report = packaged_host_lifecycle.open_workspace_with_packaged_host(
        tmp_path / "package",
        workspace,
        tmp_path / "evidence",
    )

    assert report["status"] == "failed"
    assert report["lifecycle"]["portsReleased"] is False
    assert any("scope close denied" in error for error in report["lifecycle"]["errors"])
    assert scope.close_calls == 1


def test_opened_workspace_reports_owner_close_failure_once(
    monkeypatch,
    tmp_path: Path,
) -> None:
    from tests.e2e import packaged_host_lifecycle

    workspace, _controls, _scope, _owner, _events, _launches = _prepare_opened_workspace_case(
        monkeypatch,
        tmp_path,
        owner_close_error=OSError("owner close denied"),
    )

    with (
        pytest.raises(packaged_host_lifecycle.PackagedWorkspaceLifecycleError) as caught,
        packaged_host_lifecycle.opened_packaged_workspace(
            tmp_path / "package",
            workspace,
            tmp_path / "evidence",
        ),
    ):
        pass

    matching_errors = [
        error
        for error in caught.value.session.lifecycle["errors"]
        if "unable to close captured CDP owner handle" in error
    ]
    assert len(matching_errors) == 1


def test_legacy_workspace_fault_injection_uses_the_unified_managed_lifecycle(
    monkeypatch,
    tmp_path: Path,
) -> None:
    from tests.e2e import packaged_host_lifecycle

    fault_file = tmp_path / "startup-migration.fault"
    fault_file.write_text("fail-once\n", encoding="utf-8")
    observed = {
        "action": "workspace-open-failed",
        "hostExecutable": "VibeTable.Next.exe",
        "workspaceId": None,
        "sessionEpoch": None,
        "sessionState": None,
        "error": "injected startup migration fault",
    }
    workspace, _controls, scope, owner, events, launches = _prepare_opened_workspace_case(
        monkeypatch,
        tmp_path,
        observed=observed,
        consume_on_state=fault_file,
    )

    report = packaged_host_lifecycle.open_workspace_with_packaged_host(
        tmp_path / "package",
        workspace,
        tmp_path / "evidence",
        startup_fault_file=fault_file,
        expect_open_failure=True,
    )

    assert launches[0]["extra_environment"] == {
        packaged_host_lifecycle.STARTUP_MIGRATION_FAULT_ENVIRONMENT: str(fault_file.resolve())
    }
    assert "state:workspace-open-failed" in events
    assert report["openOutcome"] == "rejected-before-open"
    assert report["writableSessionPublished"] is False
    assert report["startupFaultConsumed"] is True
    assert report["lifecycle"]["status"] == "passed"
    assert owner.closed is True
    assert scope.close_calls == 1


def test_opened_packaged_workspace_probe_failure_preserves_primary_error_and_cleans_scope(
    monkeypatch,
    tmp_path: Path,
) -> None:
    from tests.e2e import packaged_host_lifecycle

    workspace, controls, scope, owner, _events, _launches = _prepare_opened_workspace_case(
        monkeypatch,
        tmp_path,
        members=(42, 43, 44),
    )

    with (
        pytest.raises(
            ValueError,
            match="probe primary",
        ),
        packaged_host_lifecycle.opened_packaged_workspace(
            tmp_path / "package",
            workspace,
            tmp_path / "evidence",
        ),
    ):
        raise ValueError("probe primary")

    assert scope.terminate_calls == 1
    assert scope.close_calls == 1
    assert owner.closed is True
    assert not (controls / runner.NORMAL_CLOSE_CONTROL_FILE).exists()


def test_opened_packaged_workspace_never_yields_non_writable_session(
    monkeypatch,
    tmp_path: Path,
) -> None:
    from tests.e2e import packaged_host_lifecycle

    observed = {
        "action": "workspace-opened",
        "hostExecutable": "VibeTable.Next.exe",
        "workspaceId": packaged_host_lifecycle.WORKSPACE_ID,
        "sessionEpoch": 7,
        "sessionState": "opening",
    }
    workspace, _controls, scope, owner, _events, _launches = _prepare_opened_workspace_case(
        monkeypatch,
        tmp_path,
        observed=observed,
        members=(42, 43, 44),
    )
    yielded = False

    with (
        pytest.raises(AssertionError),
        packaged_host_lifecycle.opened_packaged_workspace(
            tmp_path / "package",
            workspace,
            tmp_path / "evidence",
        ),
    ):
        yielded = True

    assert yielded is False
    assert scope.terminate_calls == 1
    assert scope.close_calls == 1
    assert owner.closed is True


def test_host_lifecycle_artifacts_have_no_pid_tree_ownership_fallback() -> None:
    from tests.e2e import packaged_host_lifecycle

    obsolete_helpers = {
        "_descendants",
        "_windows_processes",
        "_stop_process_tree",
        "_stop_process_ids",
    }
    for module in (runner, packaged_host_lifecycle):
        module_path = module.__file__
        assert module_path is not None
        tree = ast.parse(Path(module_path).read_text(encoding="utf-8"))
        defined = {
            node.name
            for node in ast.walk(tree)
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        }
        assert defined.isdisjoint(obsolete_helpers)
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call) or not node.args:
                continue
            command = node.args[0]
            if not isinstance(command, (ast.List, ast.Tuple)):
                continue
            literal_args = {
                item.value.casefold()
                for item in command.elts
                if isinstance(item, ast.Constant) and isinstance(item.value, str)
            }
            assert "taskkill" not in literal_args


def test_packaged_state_failure_terminates_and_closes_the_job_scope(
    monkeypatch,
    tmp_path: Path,
) -> None:
    from tests.e2e import packaged_host_lifecycle

    scope = _FakeScope(members=(42, 7))
    streams = SimpleNamespace(close=lambda: None)
    monkeypatch.setattr(
        packaged_host_lifecycle,
        "_launch_host",
        lambda *_args, **_kwargs: (scope, 9222, tmp_path, streams),
    )
    monkeypatch.setattr(runner, "_wait_for_cdp", lambda *_args: None)
    cdp_owner = _stub_cdp_owner_capture(monkeypatch)
    monkeypatch.setattr(runner, "_wait_for_readiness", lambda *_args: {"ready": True})
    monkeypatch.setattr(
        packaged_host_lifecycle,
        "_wait_for_state",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(TimeoutError("state missing")),
    )

    with pytest.raises(TimeoutError, match="state missing"):
        packaged_host_lifecycle._run_tray_case(tmp_path, tmp_path / "runtime")

    assert scope.terminate_calls == 1
    assert scope.close_calls == 1
    assert cdp_owner.observe_timeouts == []
    assert cdp_owner.closed is True


def test_packaged_cleanup_failure_is_not_allowed_to_mask_the_primary_error(
    monkeypatch,
    tmp_path: Path,
) -> None:
    from tests.e2e import packaged_host_lifecycle

    class FailingCleanupScope(_FakeScope):
        def terminate_all(self) -> Any:
            self.terminate_calls += 1
            return runner.ScopeTerminationResult(
                False,
                remaining_pids=None,
                errors=("terminate denied",),
            )

    scope = FailingCleanupScope(members=(42, 7))
    streams = SimpleNamespace(close=lambda: None)
    monkeypatch.setattr(
        packaged_host_lifecycle,
        "_launch_host",
        lambda *_args, **_kwargs: (scope, 9222, tmp_path, streams),
    )
    monkeypatch.setattr(runner, "_wait_for_cdp", lambda *_args: None)
    cdp_owner = _stub_cdp_owner_capture(monkeypatch)
    monkeypatch.setattr(runner, "_wait_for_readiness", lambda *_args: {"ready": True})
    monkeypatch.setattr(
        packaged_host_lifecycle,
        "_wait_for_state",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(ValueError("bad state")),
    )

    with pytest.raises(ValueError, match="bad state") as raised:
        packaged_host_lifecycle._run_tray_case(tmp_path, tmp_path / "runtime")

    assert any("terminate denied" in note for note in raised.value.__notes__)
    assert cdp_owner.observe_timeouts == []
    assert cdp_owner.closed is True


def test_packaged_tray_success_observes_and_closes_the_cdp_owner_lease(
    monkeypatch,
    tmp_path: Path,
) -> None:
    from tests.e2e import packaged_host_lifecycle

    scope = _FakeScope()
    scope.root = _SuccessfulRoot()
    streams = SimpleNamespace(close=lambda: None)
    monkeypatch.setattr(
        packaged_host_lifecycle,
        "_launch_host",
        lambda *_args, **_kwargs: (scope, 9222, tmp_path, streams),
    )
    monkeypatch.setattr(runner, "_wait_for_cdp", lambda *_args: None)
    monkeypatch.setattr(runner, "_wait_for_readiness", lambda *_args: {"ready": True})
    states = iter(
        (
            {"action": "visible-startup", "windowVisible": True, "trayVisible": True},
            {"action": "close-to-tray", "windowVisible": False, "trayVisible": True},
        )
    )
    monkeypatch.setattr(packaged_host_lifecycle, "_wait_for_state", lambda *_args: next(states))
    cdp_owner = _stub_cdp_owner_capture(monkeypatch)

    result = packaged_host_lifecycle._run_tray_case(tmp_path, tmp_path / "runtime")

    assert result["status"] == "passed"
    assert result["lifecycle"]["status"] == "passed"
    assert result["lifecycle"]["ownerLeaseCleanup"]["stableHandleClosed"] is True
    assert cdp_owner.observe_timeouts
    assert cdp_owner.closed is True
    assert scope.close_calls == 1


def test_packaged_tray_reports_owner_handle_close_failure_without_raising(
    monkeypatch,
    tmp_path: Path,
) -> None:
    from tests.e2e import packaged_host_lifecycle

    scope = _FakeScope()
    scope.root = _SuccessfulRoot()
    streams = SimpleNamespace(close=lambda: None)
    monkeypatch.setattr(
        packaged_host_lifecycle,
        "_launch_host",
        lambda *_args, **_kwargs: (scope, 9222, tmp_path, streams),
    )
    monkeypatch.setattr(runner, "_wait_for_cdp", lambda *_args: None)
    monkeypatch.setattr(runner, "_wait_for_readiness", lambda *_args: {"ready": True})
    states = iter(
        (
            {"action": "visible-startup", "windowVisible": True, "trayVisible": True},
            {"action": "close-to-tray", "windowVisible": False, "trayVisible": True},
        )
    )
    monkeypatch.setattr(packaged_host_lifecycle, "_wait_for_state", lambda *_args: next(states))
    cdp_owner = _stub_cdp_owner_capture(
        monkeypatch,
        close_error=OSError("C:\\private\\handle close denied"),
    )

    result = packaged_host_lifecycle._run_tray_case(tmp_path, tmp_path / "runtime")

    assert result["status"] == "failed"
    assert result["lifecycle"]["status"] == "failed"
    assert result["lifecycle"]["ownerLeaseCleanup"]["stableHandleClosed"] is False
    assert result["lifecycle"]["errors"] == ["unable to close captured CDP owner handle (OSError)"]
    assert "private" not in str(result)
    assert cdp_owner.close_calls == 1


def test_packaged_launch_closes_stdout_when_opening_stderr_fails(
    monkeypatch,
    tmp_path: Path,
) -> None:
    from tests.e2e import packaged_host_lifecycle

    package = tmp_path / "package"
    package.mkdir()
    (package / "VibeTable.Next.exe").write_bytes(b"host")
    (package / "publish-layout.json").write_text(
        json.dumps({"launch": {"host": "VibeTable.Next.exe"}}),
        encoding="utf-8",
    )
    runtime = tmp_path / "runtime"
    real_open = Path.open

    def fail_stderr_open(path: Path, *args: Any, **kwargs: Any) -> Any:
        if path.name == "host-stderr.log":
            raise OSError("stderr denied")
        return real_open(path, *args, **kwargs)

    monkeypatch.setattr(Path, "open", fail_stderr_open)
    monkeypatch.setattr(runner, "_reserve_port", lambda: 9222)

    with pytest.raises(OSError, match="stderr denied"):
        packaged_host_lifecycle._launch_host(
            package,
            runtime,
            autostart=False,
            tray_lifecycle=False,
        )

    (runtime / "host-stdout.log").rename(runtime / "stdout-closed.log")


def test_packaged_launch_marks_the_phase_immediately_before_process_creation(
    monkeypatch,
    tmp_path: Path,
) -> None:
    from tests.e2e import packaged_host_lifecycle

    package = tmp_path / "package"
    package.mkdir()
    (package / "VibeTable.Next.exe").write_bytes(b"host")
    (package / "publish-layout.json").write_text(
        json.dumps({"launch": {"host": "VibeTable.Next.exe"}}),
        encoding="utf-8",
    )
    events: list[str] = []
    scope = _FakeScope()
    monkeypatch.setattr(runner, "_reserve_port", lambda: 9222)

    def launch_process(*_args, **_kwargs):
        _kwargs["before_process_create"]()
        events.append("process-created")
        return scope

    monkeypatch.setattr(runner, "_launch_host_process", launch_process)

    _scope, _port, _controls, streams = packaged_host_lifecycle._launch_host(
        package,
        tmp_path / "runtime",
        autostart=False,
        tray_lifecycle=False,
        before_process_create=lambda: events.append("launch-started"),
    )
    streams.close()

    assert events == ["launch-started", "process-created"]


@pytest.mark.parametrize("failure_stage", ["stderr-open", "scope-launch"])
def test_packaged_launch_preserves_primary_error_when_log_close_fails(
    monkeypatch,
    tmp_path: Path,
    failure_stage: str,
) -> None:
    from tests.e2e import packaged_host_lifecycle

    package = tmp_path / "package"
    package.mkdir()
    (package / "VibeTable.Next.exe").write_bytes(b"host")
    (package / "publish-layout.json").write_text(
        json.dumps({"launch": {"host": "VibeTable.Next.exe"}}),
        encoding="utf-8",
    )
    runtime = tmp_path / "runtime"
    real_open = Path.open

    class CloseFailure:
        def __init__(self, stream: Any) -> None:
            self.stream = stream

        def __enter__(self) -> Any:
            return self.stream.__enter__()

        def __exit__(self, *exc: object) -> None:
            self.stream.__exit__(*exc)
            raise OSError("stdout close denied")

    def controlled_open(path: Path, *args: Any, **kwargs: Any) -> Any:
        if path.name == "host-stderr.log" and failure_stage == "stderr-open":
            raise ValueError("stderr primary")
        stream = real_open(path, *args, **kwargs)
        return CloseFailure(stream) if path.name == "host-stdout.log" else stream

    monkeypatch.setattr(Path, "open", controlled_open)
    monkeypatch.setattr(runner, "_reserve_port", lambda: 9222)
    if failure_stage == "scope-launch":
        monkeypatch.setattr(
            runner,
            "_launch_host_process",
            lambda *_args, **_kwargs: (_ for _ in ()).throw(
                ProcessScopeLaunchError("scope primary")
            ),
        )

    expected = "stderr primary" if failure_stage == "stderr-open" else "scope primary"
    with pytest.raises((ValueError, ProcessScopeLaunchError), match=expected) as raised:
        packaged_host_lifecycle._launch_host(
            package,
            runtime,
            autostart=False,
            tray_lifecycle=False,
        )

    assert any("stdout close denied" in note for note in raised.value.__notes__)


def test_empty_job_ignores_unowned_system_network_activity(monkeypatch) -> None:
    scope = _FakeScope(exit_code=0)
    monkeypatch.setattr(
        runner,
        "query_windows_tcp_table",
        lambda **_kwargs: (TcpListenerRow("TCP", "0.0.0.0:445", "0.0.0.0:0", "LISTENING", 4),),
    )
    evidence: dict[str, Any] = {"observations": {}, "errors": [], "samples": 0}

    runner._record_process_network(scope, evidence)

    assert evidence["observations"] == {}


def test_empty_job_accepts_a_reused_numeric_port_when_the_listener_is_unowned(
    monkeypatch,
) -> None:
    scope = _FakeScope(exit_code=0)

    class ExitedOwnerLease:
        @staticmethod
        def observe_release(*, timeout: float) -> PortReleaseReport:
            assert 0 <= timeout <= 35
            return PortReleaseReport(
                owner_pid=42,
                owner_name="msedgewebview2.exe",
                capture_rows=(
                    TcpListenerRow("TCP", "127.0.0.1:9222", "0.0.0.0:0", "LISTENING", 42),
                ),
                release_rows=(
                    TcpListenerRow("TCP", "127.0.0.1:9222", "0.0.0.0:0", "LISTENING", 99),
                ),
                decision="captured-owner-exited-port-reused-unowned",
                released=True,
                owner_exited=True,
            )

        @staticmethod
        def close() -> OwnerLeaseCleanupReport:
            return OwnerLeaseCleanupReport(stable_handle_closed=True)

    report = runner._observe_scope_exit(scope, cdp_owner=ExitedOwnerLease())

    assert report["status"] == "passed"
    assert report["portsReleased"] is True
    assert report["portRelease"]["decision"] == ("captured-owner-exited-port-reused-unowned")
    assert report["portRelease"]["releaseRows"][0]["ownership"] == "unowned"


def test_network_evidence_accepts_only_stable_job_members(monkeypatch) -> None:
    class FakeScope:
        root = _FakeRoot()

        def __init__(self) -> None:
            self.samples = iter(
                (
                    ((42, "VibeTable.Next.exe"), (7, "msedgewebview2.exe"), (8, "stale.exe")),
                    ((42, "VibeTable.Next.exe"), (7, "msedgewebview2.exe")),
                )
            )

        def snapshot(self) -> Any:
            return SimpleNamespace(
                members=tuple(
                    SimpleNamespace(
                        pid=pid,
                        executable_name=name,
                        identity_verified=True,
                    )
                    for pid, name in next(self.samples)
                )
            )

    monkeypatch.setattr(
        runner,
        "query_windows_tcp_table",
        lambda **_kwargs: (
            TcpListenerRow("TCP", "127.0.0.1:1", "0.0.0.0:0", "LISTENING", 42),
            TcpListenerRow("TCP", "0.0.0.0:2", "0.0.0.0:0", "LISTENING", 7),
            TcpListenerRow("TCP", "127.0.0.1:4", "127.0.0.1:5", "ESTABLISHED", 8),
            TcpListenerRow("TCP", "0.0.0.0:6", "0.0.0.0:0", "LISTENING", 99),
        ),
    )
    evidence: dict[str, Any] = {"observations": {}, "errors": [], "samples": 0}

    runner._record_process_network(FakeScope(), evidence)

    assert {item["pid"] for item in evidence["observations"].values()} == {42, 7}
    report = runner._process_network_report(evidence, status="completed")
    assert [item["pid"] for item in report["webViewRuntimeBackgroundNetwork"]] == [7]
    assert report["unexpectedProductNonLoopback"] == []
    assert evidence["samples"] == 1


def test_abort_scope_preserves_query_and_termination_failures() -> None:
    class FakeScope:
        root = _FakeRoot()

        @staticmethod
        def snapshot() -> Any:
            raise RuntimeError("membership unavailable")

        @staticmethod
        def terminate_all() -> Any:
            return runner.ScopeTerminationResult(
                False,
                remaining_pids=None,
                errors=("TerminateJobObject failed",),
            )

        @staticmethod
        def wait_empty(*, timeout: float = 5.0) -> Any:
            del timeout
            return runner.ScopeWaitResult(
                None,
                errors=("membership unavailable",),
            )

    report = runner._abort_scope(FakeScope(), reason="readiness failed")

    assert report["status"] == "failed"
    assert report["errors"] == ["readiness failed", "membership unavailable"]
    assert report["cleanup"] == {
        "terminationRequested": False,
        "remainingPids": None,
        "errors": ["TerminateJobObject failed"],
        "status": "failed",
    }


def test_missing_package_is_a_strict_preflight_failure(tmp_path: Path) -> None:
    audit = runner.audit_package(tmp_path / "missing")

    assert audit["passed"] is False
    assert "does not exist" in audit["errors"][0]


def test_atomic_json_write_retries_transient_windows_replace_denial(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    destination = tmp_path / "result.json"
    destination.write_text('{"old": true}\n', encoding="utf-8")
    real_replace = runner.os.replace
    attempts = 0

    def transient_replace(source: Path, target: Path) -> None:
        nonlocal attempts
        attempts += 1
        if attempts < 3:
            raise PermissionError(5, "access denied", str(target))
        real_replace(source, target)

    monkeypatch.setattr(runner.os, "replace", transient_replace)
    monkeypatch.setattr(runner.time, "sleep", lambda _seconds: None)

    runner._write_json_atomic(destination, {"requestId": "second"})

    assert attempts == 3
    assert json.loads(destination.read_text(encoding="utf-8")) == {
        "requestId": "second",
    }
    assert not destination.with_suffix(".json.tmp").exists()


def test_package_fingerprint_is_content_and_path_sensitive(tmp_path: Path) -> None:
    package = tmp_path / "package"
    package.mkdir()
    (package / "a.txt").write_text("alpha", encoding="utf-8")
    first = runner.package_fingerprint(package)
    (package / "a.txt").write_text("beta", encoding="utf-8")
    second = runner.package_fingerprint(package)
    (package / "nested").mkdir()
    (package / "nested" / "a.txt").write_text("alpha", encoding="utf-8")
    third = runner.package_fingerprint(package)

    assert first["packageSha256"] != second["packageSha256"]
    assert first["packageSha256"] != third["packageSha256"]
    assert third["fileCount"] == 2


def test_aggregate_reports_failures_without_skips(tmp_path: Path) -> None:
    scenarios = runner.load_scenarios()
    results = [
        runner._failure_result(
            scenario,
            code="CAPABILITY_MISSING",
            message="not implemented",
        )
        for scenario in scenarios
    ]
    output = tmp_path / "report.json"

    report = runner.write_aggregate(
        output,
        audit={"passed": True},
        results=results,
    )

    assert report["summary"] == {
        "total": len(scenarios),
        "passed": 0,
        "failed": len(scenarios),
        "skipped": 0,
    }
    assert report["status"] == "failed"
    assert (
        json.loads(output.read_text(encoding="utf-8"))["transport"]["browserLaunchAllowed"] is False
    )


def _patch_acceptance_preflight(
    monkeypatch: pytest.MonkeyPatch,
    *,
    run_scenario: Any,
    host_presentation_restart: Any = None,
    file_history_capacity: Any = None,
) -> None:
    monkeypatch.setattr(runner, "audit_package", lambda _package_root: {"passed": True})
    monkeypatch.setattr(runner.shutil, "which", lambda _name: "node")
    monkeypatch.setattr(runner, "run_scenario", run_scenario)
    monkeypatch.setattr(runner, "_prepare_native_uia_observer", lambda: None)
    monkeypatch.setattr(runner, "_prepare_native_document_observer", lambda: None)
    if host_presentation_restart is not None:
        monkeypatch.setattr(
            runner,
            "_run_host_presentation_restart_acceptance",
            host_presentation_restart,
        )
    monkeypatch.setattr(
        runner,
        "_run_file_history_capacity_acceptance",
        file_history_capacity or _passing_scenario_result,
    )


def _latest_acceptance_report(evidence_root: Path) -> dict[str, Any]:
    reports = sorted(evidence_root.glob("*/product-e2e-report.json"), reverse=True)
    assert reports, "run_product_acceptance wrote no report"
    return json.loads(reports[0].read_text(encoding="utf-8"))


def _passing_scenario_result(scenario: Any, **_kwargs: Any) -> dict[str, Any]:
    return {
        "scenario": scenario.id,
        "title": scenario.title,
        "requirement": scenario.requirement,
        "status": "passed",
        "durationMs": 5.0,
    }


def test_interrupted_acceptance_retains_every_selected_scenario(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    selected = ("01-offline-first-start", "02-all-field-schema", "03-schema-errors")
    started: list[str] = []

    def interrupted_second_scenario(scenario: Any, **kwargs: Any) -> dict[str, Any]:
        started.append(scenario.id)
        if scenario.id == "02-all-field-schema":
            raise KeyboardInterrupt("runner killed mid-scenario")
        return _passing_scenario_result(scenario, **kwargs)

    _patch_acceptance_preflight(monkeypatch, run_scenario=interrupted_second_scenario)

    with pytest.raises(KeyboardInterrupt):
        runner.run_product_acceptance(
            package_root=tmp_path / "package",
            evidence_root=tmp_path / "evidence",
            selected=selected,
        )

    assert started == ["01-offline-first-start", "02-all-field-schema"]
    report = _latest_acceptance_report(tmp_path / "evidence")
    assert report["status"] == "failed"
    assert report["summary"] == {"total": 3, "passed": 1, "failed": 2, "skipped": 0}
    assert [item["scenario"] for item in report["scenarios"]] == list(selected)
    assert report["scenarios"][0]["status"] == "passed"
    in_progress = report["scenarios"][1]
    assert in_progress["status"] == "failed"
    assert in_progress["error"]["code"] == "SCENARIO_IN_PROGRESS"
    not_started = report["scenarios"][2]
    assert not_started["status"] == "failed"
    assert not_started["error"]["code"] == "SCENARIO_NOT_STARTED"
    assert not list((tmp_path / "evidence").rglob("*.tmp"))
    progress = capsys.readouterr().out
    assert "[product-e2e] scenario 01-offline-first-start start" in progress
    assert "[product-e2e] scenario 01-offline-first-start passed" in progress
    assert "[product-e2e] scenario 02-all-field-schema start" in progress


def test_interrupted_acceptance_flushes_earlier_failed_scenario_diagnostics(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    selected = ("01-offline-first-start", "02-all-field-schema", "03-schema-errors")
    started: list[str] = []

    def failed_first_then_interrupted(scenario: Any, **_kwargs: Any) -> dict[str, Any]:
        started.append(scenario.id)
        if scenario.id == "01-offline-first-start":
            return runner._failure_result(
                scenario,
                code="NODE_RUNNER_FAILED",
                message="Node runner 退出码非零，场景结果保持结构化失败。",
            )
        if scenario.id == "02-all-field-schema":
            raise KeyboardInterrupt("runner killed mid-scenario")
        return _passing_scenario_result(scenario)

    _patch_acceptance_preflight(monkeypatch, run_scenario=failed_first_then_interrupted)

    with pytest.raises(KeyboardInterrupt):
        runner.run_product_acceptance(
            package_root=tmp_path / "package",
            evidence_root=tmp_path / "evidence",
            selected=selected,
        )

    assert started == ["01-offline-first-start", "02-all-field-schema"]
    progress = capsys.readouterr().out
    assert "[product-e2e] scenario 01-offline-first-start failed" in progress
    assert "NODE_RUNNER_FAILED" in progress


def test_completed_acceptance_keeps_the_full_passing_aggregate(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    _patch_acceptance_preflight(
        monkeypatch,
        run_scenario=_passing_scenario_result,
        host_presentation_restart=_passing_scenario_result,
    )

    exit_code, report = runner.run_product_acceptance(
        package_root=tmp_path / "package",
        evidence_root=tmp_path / "evidence",
    )

    assert exit_code == 0
    assert report["status"] == "passed"
    assert report["summary"]["total"] == len(runner.load_scenarios())
    assert report["summary"]["failed"] == 0
    assert report == _latest_acceptance_report(tmp_path / "evidence")
    wall_clocks = [item.get("runnerWallClockMs") for item in report["scenarios"]]
    assert all(
        isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0
        for value in wall_clocks
    )
    timing_by_scenario = {
        item["scenario"]: item.get("wallClockMs") for item in report["performance"]["scenarios"]
    }
    assert timing_by_scenario == {
        item["scenario"]: item["runnerWallClockMs"] for item in report["scenarios"]
    }


def test_run_scenario_records_wall_clock_phases_between_existing_boundaries(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    scenario = runner.Scenario(id="02-schema-edit", title="schema", requirement="timings")
    package = tmp_path / "package"
    package.mkdir()
    (package / "host.exe").write_bytes(b"host")
    (package / "publish-layout.json").write_text(
        json.dumps({"launch": {"host": "host.exe"}}), encoding="utf-8"
    )
    scope = _FakeScope()
    scope.root = _SuccessfulRoot()
    monkeypatch.setattr(runner, "_launch_host_process", lambda *_args, **_kwargs: scope)
    monkeypatch.setattr(runner, "_wait_for_cdp", lambda *_args: None)
    _stub_cdp_owner_capture(monkeypatch)
    monkeypatch.setattr(runner, "_wait_for_readiness", lambda *_args: {"ready": True})

    def successful_node(
        _command: list[str],
        *,
        scenario_dir: Path,
        **_kwargs: Any,
    ) -> tuple[int, str, str]:
        (scenario_dir / f"{scenario.id}-result.json").write_text(
            json.dumps({"scenario": scenario.id, "status": "passed"}), encoding="utf-8"
        )
        return 0, "", ""

    monkeypatch.setattr(runner, "_run_node_runner", successful_node)

    result = runner.run_scenario(
        scenario,
        package_root=package,
        evidence_root=tmp_path / "evidence",
        node="node",
    )

    phases = result["runnerPhasesMs"]
    assert set(phases) == {"startupMs", "driverMs", "exitMs"}
    assert all(
        isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0
        for value in phases.values()
    )


def test_restored_search_failure_captures_one_read_only_diagnostic_snapshot() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario = source[
        source.index("async function scenario12") : source.index("async function scenario13")
    ]

    assert scenario.count("collectRestoredSearchDiagnostics(") == 1
    assert "restoredSearchCheckPassed ? null" in scenario
    # Diagnostics must not heal the failure: the rebuild pair stays at the
    # pre-snapshot build plus the post-restore rebuild.
    assert scenario.count("rebuildWorkspaceSearchAndWaitForTerminal(") == 2


def test_document_diff_scenario_uses_closed_ui_operation_and_rejects_raw_materialize() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario = source[
        source.index("async function scenario14") : source.index("async function scenario15")
    ]

    assert "await waitForShell(page, recorder, { requireDatabaseOpened: true });" in scenario
    assert 'getByTestId("document-import")' in scenario
    assert 'rawWorkspaceV2Request(page, "fileHistory.restore"' in scenario
    assert 'getByTestId("compare-revision")' in scenario
    assert 'getByTestId("diff-result")' in scenario
    assert "operationId: crypto.randomUUID()" in scenario
    assert 'rawWorkspaceV2Request(page, "fileHistory.materializeDiffPair"' in scenario
    assert 'rawMaterializeFailure.includes("workspace.method_not_public")' in scenario
    assert (
        'acknowledgeExpectedBridgeFailureByCodeIfPresent(page, "CAPABILITY_NOT_PUBLIC")'
        not in scenario
    )
    assert 'rawMaterializeFailure.includes("UNKNOWN_V2_METHOD")' not in scenario


def test_protection_policy_scenario_opens_a_real_workspace_before_settings() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario = source[
        source.index("async function scenario13") : source.index("async function scenario14")
    ]
    shell = "await waitForShell(page, recorder);"
    settings = 'getByTestId("nav-settings")'
    verify = 'getByTestId("repository-verify")'

    assert shell in scenario
    assert scenario.index(shell) < scenario.index(settings) < scenario.index(verify)
    assert "repository-verify" in scenario
    assert "!button.disabled" in scenario


def test_protection_policy_scenario_applies_the_previewed_cleanup_plan_through_ui() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario = source[
        source.index("async function scenario13") : source.index("async function scenario14")
    ]

    preview = 'getByTestId("retention-plan-preview")'
    apply = 'getByTestId("retention-plan-apply")'
    preview_capture = 'beginWorkspaceV2MethodCapture(page, "retention.plan")'
    apply_capture = 'beginWorkspaceV2MethodCapture(page, "retention.apply")'
    response = "const retentionApply = await waitForCapturedBridgeMessage(page, 30_000);"

    assert preview in scenario
    assert apply in scenario
    assert preview_capture in scenario
    assert apply_capture in scenario
    assert response in scenario
    assert scenario.index(preview) < scenario.index(preview_capture) < scenario.index(apply)
    assert (
        scenario.index(apply)
        < scenario.index(apply_capture)
        < scenario.index("await apply.click();")
    )
    assert "cleanupIsEmpty" in scenario
    assert "refusing to apply a non-empty retention cleanup plan" in scenario
    assert "retentionApply.payload?.ok === true" in scenario
    assert "deletedObjects === 0" in scenario
    assert "reclaimedBytes === 0" in scenario


def test_s11_only_allows_native_rejection_in_controlled_ci(monkeypatch: pytest.MonkeyPatch) -> None:
    request = {
        "requestId": "synthetic-s11",
        "action": "click",
        "buttonId": "plugin-confirm-reject",
        "stage": "rejected",
    }
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    monkeypatch.delenv("CI", raising=False)
    assert not runner._allows_s11_native_rejection(request)
    monkeypatch.setenv("CI", "true")
    assert not runner._allows_s11_native_rejection(request)
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    assert runner._allows_s11_native_rejection(request)
    for changes in (
        {"action": "escape"},
        {"buttonId": "plugin-confirm-approve"},
        {"stage": "approved"},
        {"hwnd": 1},
        {"requestId": ""},
        {"requestId": "x" * 129},
    ):
        assert not runner._allows_s11_native_rejection(request | changes)


@pytest.mark.parametrize(
    ("case", "failure"),
    [
        ("queued", "pickup-expired"),
        ("unlink", "pickup-expired"),
        ("foreground", "foreground-expired"),
        ("uia", "uia-timeout"),
        ("uia-no-marker", "uia-timeout"),
        ("uia-entry", "uia-timeout"),
        ("uia-root", "uia-timeout"),
        ("uia-bounds", "uia-timeout"),
        ("uia-before-capture", "uia-timeout"),
        ("uia-during-capture", "uia-timeout"),
        ("late", "observation-expired"),
        ("rollback", "observation-expired"),
        ("idle", None),
        ("prepare-input", "input-expired"),
        ("background", "target-changed"),
        ("obscured", "target-changed"),
        ("foreign", "target-changed"),
        ("resume", "unauthorized"),
        ("normal", None),
    ],
)
def test_s11_rejection_uses_one_publication_deadline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str, failure: str | None
) -> None:
    from unittest.mock import Mock

    from tests.e2e import plugin_application_native as native

    request = {
        "requestId": "native-plugin-1234567890123-abc",
        "action": "click",
        "buttonId": "plugin-confirm-reject",
        "stage": "rejected",
    }
    slot = tmp_path / "plugin-native-request.json"
    slot.write_text(json.dumps(request), encoding="utf-8")
    published = slot.stat().st_mtime
    elapsed = 0.0
    rollback = 0.03 if case == "rollback" else 0
    idle = 0
    staged = tmp_path / "unpublished.tmp"
    if case == "idle":
        slot.rename(staged)
    clock = SimpleNamespace(
        monotonic=lambda: idle + elapsed,
        time=lambda: published + elapsed - rollback,
        sleep=lambda seconds: None,
    )
    monkeypatch.setattr(runner, "time", clock)
    monkeypatch.setattr(native, "time", clock)
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    unlink = Path.unlink

    def consume(path: Path) -> None:
        nonlocal elapsed
        unlink(path)
        if case == "unlink":
            elapsed = 15.02

    monkeypatch.setattr(Path, "unlink", consume)
    node = Mock(returncode=0)

    def poll() -> int | None:
        nonlocal elapsed, idle
        if elapsed:
            return 0
        if case == "idle":
            if not idle:
                idle = 20
                return None
            staged.rename(slot)
        elapsed = 15.0 if case == "queued" else 0.04
        return None

    node.poll.side_effect = poll
    node.communicate.return_value = ("", "")
    monkeypatch.setattr(runner.subprocess, "Popen", lambda *args, **kwargs: node)
    button = {
        "id": request["buttonId"],
        "pid": 12,
        "enabled": True,
        "x": 10,
        "y": 20,
        "width": 30,
        "height": 40,
    }
    observed = {"pid": 12, "hwnd": 14, "buttons": [button]}
    timeouts = []
    foreground_limits = []

    def foreground(hwnd, pid, *, settle_deadline=None):
        nonlocal elapsed
        assert (hwnd, pid) == (14, 12)
        foreground_limits.append(settle_deadline)
        if case == "foreground":
            elapsed = 15.02

    def observe(command, *, timeout, **kwargs):
        nonlocal elapsed
        timeouts.append(timeout)
        if case.startswith("uia"):
            trace = "UIA_STAGE plugin-tree begin elapsedMs=10\r\n"
            if case == "uia-no-marker":
                trace = ""
            elif case == "uia-entry":
                trace = (
                    "UIA_STAGE plugin-dispatch begin elapsedMs=4\r\n"
                    "UIA_STAGE plugin-method entered elapsedMs=31\r\n"
                )
            elif case in {"uia-root", "uia-bounds"}:
                trace = "UIA_STAGE plugin-root begin elapsedMs=5\r\n"
                if case == "uia-bounds":
                    trace += "UIA_STAGE plugin-element end elapsedMs=802\r\n"
            elif case != "uia":
                start = 14_000 if case == "uia-before-capture" else 100
                trace += (
                    f"UIA_STAGE plugin-tree end elapsedMs={start} count=2\r\n"
                    f"UIA_STAGE plugin-capture begin elapsedMs={start}\r\n"
                    "UIA_STAGE plugin-PRIVATE end elapsedMs=14200\r\n"
                    "UIA_STAGE plugin-capture end elapsedMs=PRIVATE\r\n"
                )
            raise subprocess.TimeoutExpired(
                command,
                timeout,
                output=b"PRIVATE_STDOUT",
                stderr=(
                    trace + "PRIVATE_STDERR\nUIA_STAGE plugin-capture end elapsedMs=149"
                ).encode(),
            )
        # A fresh 15 s at pickup would still allow a click at 15,020 ms.
        elapsed = 15.02 if case in {"late", "rollback"} else 14.99
        return SimpleNamespace(stdout=json.dumps(observed))

    def metrics(index):
        nonlocal elapsed
        if case == "prepare-input":
            elapsed = 15.02
        return 0 if index in {76, 77} else 100

    send = Mock(return_value=3)
    window = SimpleNamespace(
        windows=lambda: [
            {"pid": 12, "hwnd": 13, "visible": True, "title": "VibeTable"},
            {"pid": 12, "hwnd": 14, "visible": True, "title": "VibeTable 插件确认"},
        ],
        foreground=foreground,
        foreground_observation={},
        owner=lambda hwnd: 999 if timeouts and case == "foreign" else 12,
        win32_owner=lambda hwnd: 13 if hwnd == 14 else 0,
        user32=SimpleNamespace(
            SendInput=send,
            GetSystemMetrics=metrics,
            GetForegroundWindow=lambda: 99 if case == "background" else 14,
        ),
        _root_at=lambda x, y: 99 if case == "obscured" else 14,
        close=lambda: None,
    )
    monkeypatch.setattr(native.subprocess, "run", observe)
    prepare = Mock()
    monkeypatch.setattr(runner, "_prepare_native_uia_observer", prepare)
    monkeypatch.setattr(runner, "_DocumentNativeWindows", lambda: window)
    phase = "resume" if case == "resume" else "seed"
    runner._run_node_runner_guarded(
        ["node", "--scenario", "11-plugin-mutation", "--persistent-phase", phase],
        scenario_dir=tmp_path,
        local_data=tmp_path,
        host_scope=SimpleNamespace(root=SimpleNamespace(pid=12)),
    )
    assert not slot.exists()
    result = json.loads((tmp_path / "plugin-native-result.json").read_text(encoding="utf-8"))
    assert result["requestId"] == request["requestId"]
    if failure:
        send.assert_not_called()
        assert result["status"] == "failed"
        assert result["error"] == failure
        assert "PRIVATE" not in json.dumps(result)
    else:
        send.assert_called_once()
        assert result["status"] == "completed"
        assert result["input"] == "SendInput"
    if case in {"queued", "unlink", "resume"}:
        prepare.assert_not_called()
        assert foreground_limits == []
    else:
        assert foreground_limits == [pytest.approx(idle + 15)]
        assert timeouts == ([] if case == "foreground" else [pytest.approx(14.96)])
    if case == "uia-no-marker":
        assert result["uiaBudgetMs"] == 14_960
        assert "uiaStage" not in result
        assert "uiaTimelineMs" not in result
    if case == "uia-entry":
        assert result["uiaBudgetMs"] == 14_960
        assert result["uiaStage"] == "plugin-method entered"
        assert result["uiaTimelineMs"] == {"plugin-dispatch begin": 4, "plugin-method entered": 31}
    if case == "uia":
        assert result["uiaStage"] == "plugin-tree begin"
    if case in {"uia-root", "uia-bounds"}:
        stamps = {"plugin-root begin": 5}
        if case == "uia-bounds":
            stamps["plugin-element end"] = 802
        assert result["uiaStage"] == next(reversed(stamps))
        assert result["uiaTimelineMs"] == stamps
        assert result["uiaBudgetMs"] == 14_960
    if case in {"uia-before-capture", "uia-during-capture"}:
        assert result["uiaStage"] == "plugin-capture begin"
        assert result["uiaBudgetMs"] == 14_960
        start = 14_000 if case == "uia-before-capture" else 100
        assert result["uiaTimelineMs"] == {
            "plugin-tree begin": 10,
            "plugin-tree end": start,
            "plugin-capture begin": start,
        }


def test_plugin_invalid_upgrade_is_recorded_as_an_expected_bridge_failure() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario = source[
        source.index("async function scenario11") : source.index("async function scenario12")
    ]

    assert 'beginBridgeMessageCapture(page, ["operation.failed"])' in scenario
    assert "invalidUpgradeFailure = await waitForCapturedBridgeMessage" in scenario
    assert "await acknowledgeExpectedBridgeFailure(page, invalidUpgradeFailure);" in scenario


def test_plugin_lifecycle_waits_for_the_install_enable_request_to_settle() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario = source[
        source.index("async function scenario11") : source.index("async function scenario12")
    ]

    assert (
        "const databaseOpened = await waitForShell(page, recorder, "
        "{ requireDatabaseOpened: true })" in scenario
    )
    assert "const projectKey = databaseOpened.payload.projectKey.trim()" in scenario
    assert 'projectKey: "local:default"' not in scenario
    assert "beginWorkspaceActivationCapture" in source
    assert (
        "beginCapture: (expectation) => "
        "beginWorkspaceActivationCapture(page, expectation)" in source
    )
    assert "beginCapture: (types) => beginBridgeMessageCapture(page, types)" not in source
    first_toggle = scenario.index("await toggle.click();")
    stable_enabled = scenario.index('lifecycleToggle.classList.contains("enabled")')
    assert stable_enabled < first_toggle
    assert scenario.count("!lifecycleToggle.disabled") == 1
    assert (
        "await settledToggle(true); await toggle.click(); await settledToggle(false);" in scenario
    )
    assert "await toggle.click(); await settledToggle(true);" in scenario
    assert "runButton.disabled === !enabled" in scenario


def test_snapshot_corruption_uses_a_stable_selector_and_exact_bridge_failure() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario = source[
        source.index("async function scenario15") : source.index("async function scenario16")
    ]

    assert 'page.getByTestId("snapshot-operation-error")' in scenario
    assert 'corruptRoundTrip?.code === "snapshot.package_invalid"' in scenario
    assert "await acknowledgeExpectedBridgeFailure(page, corruptRoundTrip);" in scenario
    assert '.locator(".n-alert--error")' not in scenario


def test_long_scenario_names_do_not_expand_the_packaged_runtime_path(tmp_path: Path) -> None:
    scenario = runner.Scenario(
        id="15-workspace-snapshot-package",
        title="snapshot",
        requirement="bounded Windows paths",
    )

    runtime_dir = runner._scenario_runtime_directory(tmp_path / "evidence", scenario)

    assert runtime_dir == (tmp_path / "evidence" / "_runtime" / "15").resolve()
    assert scenario.id not in str(runtime_dir)


def test_legacy_scenario_rejects_forged_export_before_adopting_plugin() -> None:
    source = (runner.NODE_RUNNER.parent / "legacy_layout_product.mjs").read_text(encoding="utf-8")
    assert '"legacyLayout.exportRequested", payload' in source
    assert 'rejected.payload?.code === "BAD_PAYLOAD"' in source
    assert source.index("const snapshot = await exportLegacyProduct") < source.index(
        'await installApplication(page, runtime, "record-manager"'
    )


def test_legacy_scenario_reconciles_authority_rows_and_original_definitions() -> None:
    source = (runner.NODE_RUNNER.parent / "legacy_layout_product.mjs").read_text(encoding="utf-8")
    assert "row.id === item.recordId" in source
    assert "row.payload_json === item.rawPayload" in source
    assert "row.parent_id" in source
    assert "isDeepStrictEqual(before.legacyPreservation, after.legacyPreservation)" in source
    assert 'frame.locator("#list-body")' in source


def test_legacy_scenario_reopens_the_same_workspace_after_plugin_adoption() -> None:
    assert runner._PERSISTENT_RESTART_SEED_FIELDS["16-dashboard-lifecycle"] == (
        "workspaceId",
        "tableId",
        "field",
        "projectKey",
    )
    source = inspect.getsource(runner._run_host_presentation_restart_acceptance)
    assert source.index('seed.get("lifecycle", {}).get("status") != "passed"') < source.index(
        "seed_legacy_layouts("
    )
    assert 'phase_results["reopened"] = reopened' in source
    assert '"LEGACY_REOPEN_FAILED"' in source


def test_workspace_switch_scenario_accepts_the_closed_stale_session_error() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario = source[
        source.index("async function scenario15") : source.index("async function scenario16")
    ]

    assert 'stale.payload?.error?.code === "workspace.session_stale"' in scenario


def test_performance_summary_reports_scenarios_bridge_percentiles_and_failures() -> None:
    summary = runner.summarize_performance(
        [
            {
                "scenario": "07-attachment-history",
                "status": "passed",
                "durationMs": 9_500,
                "uiTimings": [{"name": "history.drawer.initialLoad", "durationMs": 125}],
                "bridgeDiagnostics": {
                    "pending": [],
                    "roundTrips": [
                        {
                            "requestType": "history.query",
                            "responseType": "workspace.v2.response",
                            "durationMs": 20,
                        },
                        {
                            "requestType": "history.query",
                            "responseType": "workspace.v2.response",
                            "durationMs": 80,
                        },
                    ],
                },
            },
            {
                "scenario": "10-sse-reconnect",
                "status": "passed",
                "durationMs": 8_000,
                "bridgeDiagnostics": {
                    "pending": [{"requestType": "query.page"}],
                    "roundTrips": [
                        {
                            "requestType": "query.page",
                            "responseType": "operation.failed",
                            "code": "BACKEND_UNAVAILABLE",
                            "durationMs": 3_000,
                        }
                    ],
                },
            },
        ]
    )

    assert summary["assessment"] == {
        "historyQuery": "within-budget",
        "historyDrawer": "within-budget",
        "pendingRequests": 1,
        "bridgeFailures": 1,
    }
    assert summary["scenarios"][0]["durationMs"] == 9_500
    assert summary["byUiAction"] == [
        {
            "name": "history.drawer.initialLoad",
            "count": 1,
            "p50Ms": 125.0,
            "p95Ms": 125.0,
            "maxMs": 125.0,
        }
    ]
    history = next(
        item for item in summary["byOperation"] if item["requestType"] == "history.query"
    )
    assert history == {
        "requestType": "history.query",
        "count": 2,
        "failures": 0,
        "p50Ms": 20.0,
        "p95Ms": 80.0,
        "maxMs": 80.0,
    }


def test_node_runner_only_attaches_to_existing_webview2() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")

    assert "chromium.connectOverCDP" in source
    assert "chromium.launch(" not in source
    assert "chromium.launchPersistentContext(" not in source
    assert "CAPABILITY_MISSING" not in source
    assert "pendingScenario" not in source


def test_node_runner_enforces_closed_history_and_no_external_http() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")

    assert '"history.read"' not in source
    assert '"history.query"' in source
    assert "rawWorkspaceV2Request(" in source
    assert 'rawBridgeRequest(\n    page,\n    "history.queryRequested"' in source
    assert '"history.pageLoaded"' in source
    assert 'rawBridgeRequest(\n    page,\n    "history.previewRestoreRequested"' in source
    assert 'rawBridgeRequest(\n    page,\n    "history.applyRestoreRequested"' in source
    assert '["history.restorePreviewReady"]' in source
    assert '["history.restoreApplied"]' in source
    assert "externalRequests.length === 0" in source
    assert "collectExternalRendererRequests(networkEntries)" in source
    policy = runner.NODE_RUNNER.with_name("renderer_diagnostics_policy.mjs").read_text(
        encoding="utf-8"
    )
    assert 'url.hostname === "app.vibetable.local"' in policy
    assert '["127.0.0.1", "::1", "localhost"]' in policy
    assert "process-network-observations.json" in source
    assert "unexpectedProductNonLoopback.length === 0" in source
    assert "assertCleanBridgeDiagnostics(recorder" in source
    assert "failures.length === 0 && pending.length === 0" in source
    assert "allowedBridgeFailureCodes" not in source
    assert "allowedPageErrors" not in source


def test_node_runner_waits_for_bridge_quiescence_instead_of_a_fixed_delay() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    helper = source[
        source.index("async function waitForBridgeDiagnosticsToSettle") : source.index(
            "async function acknowledgeExpectedBridgeFailure"
        )
    ]
    completion_start = source.index(
        "result.bridgeDiagnostics = await waitForBridgeDiagnosticsToSettle(page)"
    )
    completion = source[
        completion_start : source.index("assertCleanRendererDiagnostics(recorder", completion_start)
    ]

    assert "timeoutMs = 10_000" in helper
    assert "quietMs = 250" in helper
    assert "if (failures.length > 0) return diagnostics" in helper
    assert "if (pending.length === 0)" in helper
    assert "quietSince = null" in helper
    assert "waitForBridgeDiagnosticsToSettle(page)" in completion
    assert "await page.waitForTimeout(250)" not in completion
    assert "JSON.stringify(details)" in source
    assert "serialized.slice(0, 4_000)" in source


def test_natural_aging_seed_closes_the_field_drawer_before_snapshot_navigation() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    seed = source[
        source.index("async function seedNaturalRetentionAging") : source.index(
            "async function resumeNaturalRetentionAging"
        )
    ]

    assert seed.count('await createEmptyTable(page, "A1 ') == 2
    assert seed.count("await closeFieldSettingsDrawer(page);") == 2
    assert "await closeFieldSettingsDrawer(page);\n  const beforeOlder" in seed
    assert "await closeFieldSettingsDrawer(page);\n  const beforeNewer" in seed


def test_expected_bridge_rejection_is_acknowledged_only_after_the_scenario_asserts_it() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario = source[
        source.index("async function scenario03") : source.index("async function scenario04")
    ]

    assert "await acknowledgeExpectedBridgeFailure(page, legacy)" in scenario
    assert "diagnostics.acknowledgedFailures" in source
    assert "diagnostics.failures.splice(index, 1)" in source


def test_failed_scenario_summary_includes_bounded_bridge_diagnostics() -> None:
    summary = runner._format_failed_scenario(
        {
            "scenario": "04-json-round-trip",
            "status": "failed",
            "error": {"code": "SCENARIO_FAILED", "message": "preview timed out"},
            "bridgeDiagnostics": {
                "failures": [
                    {
                        "requestType": "data.previewImport",
                        "code": "IMPORT_INVALID",
                    }
                ],
                "pending": [{"requestType": "data.importSourceRequested"}],
                "roundTrips": [
                    {"requestType": f"request.{index}", "responseType": "response"}
                    for index in range(15)
                ],
            },
        }
    )

    assert summary.startswith("  - 04-json-round-trip: SCENARIO_FAILED preview timed out")
    assert '"requestType":"data.previewImport"' in summary
    assert '"code":"IMPORT_INVALID"' in summary
    assert '"requestType":"data.importSourceRequested"' in summary
    assert '"recentRoundTrips"' in summary
    assert '"requestType":"request.14"' in summary
    assert '"requestType":"request.0"' not in summary
    assert '"requestType":"request.2"' not in summary
    assert '"requestType":"request.3"' in summary
    assert len(summary) <= 4_500


def test_invalid_field_assertion_matches_typed_v2_diagnostic_contract() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario = source[
        source.index("async function scenario03") : source.index("async function scenario04")
    ]

    assert '"field.change.plan"' in source
    assert 'v2Response.type === "field.change.plan"' in scenario
    assert '"field.contract.invalid"' in scenario
    assert "v2Response.payload?.error?.code" in scenario
    assert '"schema.validate"' in scenario
    assert 'legacy.type === "operation.failed"' in scenario


def test_atomic_import_fault_waits_for_transactional_barrier() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    orchestrator = Path(runner.__file__).read_text(encoding="utf-8")

    assert '"mutation-barrier.ready.json"' in source
    assert 'ready.point === "after_record"' in source
    assert "fault.pid === barrier.pid" in source
    assert "VIBETABLE_E2E_MUTATION_BARRIER_DIR" in orchestrator
    assert '"09-atomic-import-scale"' in orchestrator
    assert "confirmImportPreview(page)" in source
    assert 'getByTestId("import-preview-panel")' in source
    assert 'getByTestId("import-confirm")' in source
    assert (
        'page.once("dialog"'
        not in source[
            source.index("async function scenario09") : source.index("async function scenario10")
        ]
    )
    assert '"storage-proof-request.json"' in source
    assert "storageProof.counts?.idempotency === 0" in source
    assert "key NOT LIKE 'field-v2:%'" in orchestrator
    assert "storageProof.counts?.outbox === 0" in source
    assert "handled_storage_proof_ids" in orchestrator
    assert "result.requestId !== requestId" in source
    scenario = source[
        source.index("async function scenario09") : source.index("async function scenario10")
    ]
    assert "beginImportFaultOutcomeCapture(page)" in scenario
    assert "waitForCreatedTask()" in scenario
    assert "openFaultWindow({ deadlineAt: faultDeadline })" in scenario
    assert "waitForMutationBarrier(runtime)" in scenario
    assert "requestSidecarKill(runtime" in scenario
    assert "waitForFailedImportUi(page, faultDeadline)" in scenario
    assert "importFaultCapture.settle({" in scenario
    assert "await acknowledgeExpectedBridgeFailure(page, outcome.failure);" in scenario
    assert scenario.index("beginImportFaultOutcomeCapture(page)") < scenario.index(
        "confirmImportPreview(page)"
    )
    assert (
        scenario.index("waitForMutationBarrier(runtime)")
        < scenario.index("openFaultWindow({ deadlineAt: faultDeadline })")
        < scenario.index("requestSidecarKill(runtime")
    )
    assert scenario.index("verifiedFault") < scenario.index("importFaultCapture.settle({")
    assert scenario.index("waitForFailedImportUi(page, faultDeadline)") < scenario.index(
        "importFaultCapture.settle({"
    )


def test_product_json_scenario_uses_keyboard_and_normalized_deep_comparisons() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    focus_terminal = runner.NODE_RUNNER.with_name("dialog_focus_terminal.mjs").read_text(
        encoding="utf-8"
    )
    scenario = source[
        source.index("async function scenario04") : source.index("async function scenario05")
    ]

    assert 'jsonCell.press("Enter")' in scenario
    assert 'page.keyboard.press("Escape")' in scenario
    assert 'jsonCell.press("Shift+F10")' in scenario
    assert 'operation: "capture"' in scenario
    assert 'target: "json"' in scenario
    assert "hasDialogFocusLeaseRestoredFocusInPage" in scenario
    assert "readDialogFocusLeaseEvidenceInPage" in scenario
    assert 'operation: "has-restored-focus"' in scenario
    assert "field: jsonField" in scenario
    assert "occurrence: 0" in scenario
    assert 'focusLeaseEvidence.terminal?.state === "restored"' in scenario
    assert scenario.index('operation: "capture"') < scenario.index('page.keyboard.press("Escape")')
    assert scenario.index('page.keyboard.press("Escape")') < scenario.index(
        'operation: "has-restored-focus"'
    )
    assert "focusRestorationObserved\n      &&" in scenario
    assert "focusRestoration.documentHasFocus\n      &&" in scenario
    assert "!focusRestoration.documentHasFocus" not in scenario
    assert "focusRestoration = await restoredFocus.jsonValue()" in scenario
    assert "document.activeElement === element" not in scenario
    assert "document.activeElement !== element" in focus_terminal
    assert 'document.activeElement.getAttribute("tabulator-field")' in scenario
    assert "`${jsonField}\\n" in scenario
    assert 'setProductLocale(page, "en-US")' in scenario
    assert 'setProductLocale(page, "zh-CN")' in scenario
    assert "canonicalJsonSet(authoritativeValues)" in scenario
    assert "canonicalJsonSet(exportedValues)" in scenario


def test_verified_purge_receipt_is_exact_evidence() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    backup = source[source.index("async function scenario12") : source.index("const scenarios")]

    assert "preservedChangeSetIds" in backup
    assert "postSnapshotValuePreserved" in backup
    assert "postSnapshotAttachmentPreserved" in backup
    assert "beforeAuditSnapshot === afterAuditSnapshot" not in backup
    assert "snapshotStorageProof.auditLedger?.verified === true" in backup
    assert "preservedSnapshotAnchor === snapshotStorageProof.auditLedger.anchorHash" in backup
    assert 'record.sourceEpoch.startsWith("snapshot-restore:")' in backup
    assert 'record.sourceEpoch === "business-v2"' in backup


def test_node_runner_receives_the_authoritative_compact_runtime_data_root() -> None:
    source = Path(runner.__file__).read_text(encoding="utf-8")
    node_source = runner.NODE_RUNNER.read_text(encoding="utf-8")

    assert '"--data-root",\n                str(readiness_dir / "local-data")' in source
    assert '"data-root"' in node_source[node_source.index("function parseArgs") :]
    assert 'dataRoot: path.resolve(args["data-root"])' in node_source


def test_workspace_creation_reports_the_bridge_failure_without_a_locator_timeout() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    shell = source[
        source.index("async function waitForShell") : source.index("async function selectNValue")
    ]

    assert "const creationOutcome = await Promise.race" in shell
    assert 'item.requestType === "workspace.create"' in shell
    assert "workspace creation failed:" in shell


def test_backup_consistency_uses_current_snapshot_versions_ui_contract() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario = source[source.index("async function scenario12") : source.index("const scenarios")]

    assert 'getByTestId("settings-nav-versions")' in scenario
    assert 'getByTestId("snapshot-create")' in scenario
    assert 'getByTestId("snapshot-restore-open")' in scenario
    assert 'getByTestId("snapshot-restore-preview")' in scenario
    assert "settings-nav-backup" not in scenario
    assert "backup-create" not in scenario
    assert "backup-restore-" not in scenario


def test_fault_scenarios_use_host_allocated_table_and_field_identities() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario09 = source[
        source.index("async function scenario09") : source.index("async function scenario10")
    ]
    scenario11 = source[
        source.index("async function scenario11") : source.index("async function scenario12")
    ]
    scenario12 = source[source.index("async function scenario12") : source.index("const scenarios")]

    assert '"tbl_e2e_atomic_import"' not in scenario09
    assert '"tbl_e2e_plugin_target"' not in scenario11
    assert '"tbl_e2e_backup_consistency"' not in scenario12
    assert 'const tableId = await createEmptyTable(page, "E2E Backup Consistency")' in scenario12
    assert "createV2Field(" in scenario12
    assert "valueField.physicalName" in scenario12
    assert "formulaField.physicalName" in scenario12
    assert "attachmentField.physicalName" in scenario12
    assert "create-table-field-name-" not in scenario12


def test_storage_proof_reads_all_transactional_surfaces_read_only(
    tmp_path: Path,
) -> None:
    local_data = tmp_path / "runtime" / "local-data"
    data_root = local_data / "pocketbase"
    data_root.mkdir(parents=True)
    database = data_root / "data.db"
    connection = sqlite3.connect(database)
    try:
        connection.executescript(
            """
            CREATE TABLE vibetable_tables(table_id TEXT, physical_name TEXT);
            CREATE TABLE e2e_atomic_import(id TEXT);
            CREATE TABLE vibetable_audit_events(table_id TEXT);
            CREATE TABLE vibetable_idempotency_keys(key TEXT);
            CREATE TABLE vibetable_outbox(event_id TEXT, payload_json TEXT);
            INSERT INTO vibetable_tables(table_id, physical_name)
            VALUES ('tbl_e2e_atomic_import', 'e2e_atomic_import');
            INSERT INTO vibetable_idempotency_keys(key)
            VALUES ('metadata:settings:update:test');
            INSERT INTO vibetable_outbox(event_id, payload_json)
            VALUES ('metadata-event', '{"tableId":"metadata:shared_settings"}');
            """
        )
        connection.commit()
    finally:
        connection.close()
    audit_root = data_root.parent / "audit"
    audit_root.mkdir()
    ledger = sqlite3.connect(audit_root / "ledger.db")
    try:
        ledger.execute(
            """
            CREATE TABLE audit_ledger (
                ledger_sequence INTEGER PRIMARY KEY,
                event_id TEXT NOT NULL UNIQUE,
                source_epoch TEXT NOT NULL,
                source_sequence INTEGER NOT NULL,
                mutation_identity TEXT NOT NULL,
                payload_hash TEXT NOT NULL,
                payload BLOB NOT NULL,
                occurred_at TEXT NOT NULL,
                previous_hash TEXT NOT NULL,
                hash TEXT NOT NULL,
                UNIQUE(source_epoch, source_sequence)
            )
            """
        )
        ledger.commit()
    finally:
        ledger.close()

    proof = runner._handle_storage_proof(
        {
            "requestId": "11111111-1111-4111-8111-111111111111",
            "tableId": "tbl_e2e_atomic_import",
        },
        local_data,
    )

    assert proof["status"] == "completed"
    assert proof["requestId"] == "11111111-1111-4111-8111-111111111111"
    assert proof["database"]["readOnly"] is True
    assert proof["auditLedger"] == {
        "path": str(audit_root / "ledger.db"),
        "readOnly": True,
        "verified": True,
        "count": 0,
        "anchorHash": "",
        "sourceHighWatermarks": {},
        "records": [],
    }
    assert proof["counts"] == {
        "records": 0,
        "audit": 0,
        "idempotency": 0,
        "outbox": 0,
    }


def test_storage_proof_resolves_the_workspace_v2_database_from_the_runtime_registry(
    tmp_path: Path,
) -> None:
    local_data = tmp_path / "isolated-host" / "local-data"
    selected_root = tmp_path / "workspace-root"
    data_root = selected_root / ".vibetable" / "data"
    data_root.mkdir(parents=True)
    database = data_root / "data.db"
    connection = sqlite3.connect(database)
    try:
        connection.executescript(
            """
            CREATE TABLE vibetable_tables(table_id TEXT, physical_name TEXT);
            CREATE TABLE workspace_records(id TEXT);
            CREATE TABLE vibetable_audit_events(table_id TEXT);
            CREATE TABLE vibetable_idempotency_keys(key TEXT);
            CREATE TABLE vibetable_outbox(event_id TEXT, payload_json TEXT);
            INSERT INTO vibetable_tables(table_id, physical_name)
            VALUES ('tbl_workspace', 'workspace_records');
            """
        )
        connection.commit()
    finally:
        connection.close()
    audit_root = selected_root / ".vibetable" / "audit"
    audit_root.mkdir()
    ledger = sqlite3.connect(audit_root / "ledger.db")
    try:
        ledger.execute(
            """
            CREATE TABLE audit_ledger (
                ledger_sequence INTEGER PRIMARY KEY,
                event_id TEXT NOT NULL UNIQUE,
                source_epoch TEXT NOT NULL,
                source_sequence INTEGER NOT NULL,
                mutation_identity TEXT NOT NULL,
                payload_hash TEXT NOT NULL,
                payload BLOB NOT NULL,
                occurred_at TEXT NOT NULL,
                previous_hash TEXT NOT NULL,
                hash TEXT NOT NULL,
                UNIQUE(source_epoch, source_sequence)
            )
            """
        )
        ledger.commit()
    finally:
        ledger.close()
    registry_path = local_data / "shell" / "workspace-registry-v2.json"
    registry_path.parent.mkdir(parents=True)
    registry_path.write_text(
        json.dumps(
            {
                "formatVersion": 2,
                "workspaces": [
                    {
                        "workspaceId": "11111111-1111-4111-8111-111111111111",
                        "selectedRoot": str(selected_root),
                        "lastOpenedAt": "2026-08-09T12:00:00Z",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    proof = runner._handle_storage_proof(
        {
            "requestId": "22222222-2222-4222-8222-222222222222",
            "tableId": "tbl_workspace",
        },
        local_data,
    )

    assert proof["status"] == "completed"
    assert proof["database"] == {"path": str(database), "readOnly": True}
    assert proof["counts"] == {
        "records": 0,
        "audit": 0,
        "idempotency": 0,
        "outbox": 0,
    }


def test_audit_ledger_proof_verifies_payload_links_and_record_hashes(
    tmp_path: Path,
) -> None:
    ledger_path = tmp_path / "ledger.db"
    connection = sqlite3.connect(ledger_path)
    payload = b'{"type":"workspace.snapshotRestored"}'
    payload_hash = "sha256:" + hashlib.sha256(payload).hexdigest()
    occurred_at = "2026-07-29T00:00:00Z"
    envelope = {
        "eventId": "snapshot-restore:operation",
        "sourceEpoch": "snapshot-restore:operation",
        "sourceSequence": 1,
        "mutationIdentity": "snapshot-restore:operation",
        "payloadHash": payload_hash,
        "payload": json.loads(payload),
        "occurredAt": occurred_at,
    }
    record_hash = (
        "sha256:"
        + hashlib.sha256(
            json.dumps(
                {
                    "ledgerSequence": 1,
                    "previousHash": "",
                    "envelope": envelope,
                },
                ensure_ascii=False,
                separators=(",", ":"),
            ).encode()
        ).hexdigest()
    )
    try:
        connection.executescript(
            """
            CREATE TABLE audit_ledger (
                ledger_sequence INTEGER PRIMARY KEY,
                event_id TEXT NOT NULL UNIQUE,
                source_epoch TEXT NOT NULL,
                source_sequence INTEGER NOT NULL,
                mutation_identity TEXT NOT NULL,
                payload_hash TEXT NOT NULL,
                payload BLOB NOT NULL,
                occurred_at TEXT NOT NULL,
                previous_hash TEXT NOT NULL,
                hash TEXT NOT NULL,
                UNIQUE(source_epoch, source_sequence)
            );
            """
        )
        connection.execute(
            """
            INSERT INTO audit_ledger VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                1,
                envelope["eventId"],
                envelope["sourceEpoch"],
                1,
                envelope["mutationIdentity"],
                payload_hash,
                payload,
                occurred_at,
                "",
                record_hash,
            ),
        )
        connection.commit()
    finally:
        connection.close()

    proof = runner._audit_ledger_proof(ledger_path)

    assert proof["verified"] is True
    assert proof["count"] == 1
    assert proof["anchorHash"] == record_hash
    assert proof["sourceHighWatermarks"] == {"snapshot-restore:operation": 1}

    connection = sqlite3.connect(ledger_path)
    try:
        connection.execute("UPDATE audit_ledger SET hash = 'sha256:tampered'")
        connection.commit()
    finally:
        connection.close()
    with pytest.raises(RuntimeError, match="chain is invalid"):
        runner._audit_ledger_proof(ledger_path)


def test_process_network_report_rejects_listener_and_remote_non_loopback() -> None:
    evidence = {
        "samples": 2,
        "errors": [],
        "observations": {
            "loopback": {
                "protocol": "TCP",
                "local": "127.0.0.1:4000",
                "remote": "0.0.0.0:0",
                "state": "侦听",
                "pid": 10,
                "processName": "vibetable-pb.exe",
            },
            "listener": {
                "protocol": "TCP",
                "local": "0.0.0.0:5000",
                "remote": "0.0.0.0:0",
                "state": "侦听",
                "pid": 11,
                "processName": "VibeTable.Next.exe",
            },
            "remote": {
                "protocol": "TCP",
                "local": "192.0.2.5:5001",
                "remote": "203.0.113.9:443",
                "state": "ESTABLISHED",
                "pid": 12,
                "processName": "msedgewebview2.exe",
            },
        },
    }

    report = runner._process_network_report(evidence, status="completed")

    assert report["status"] == "completed"
    assert {item["reason"] for item in report["unexpectedNonLoopback"]} == {
        "non_loopback_listener",
        "non_loopback_remote",
    }
    assert [item["processName"] for item in report["unexpectedProductNonLoopback"]] == [
        "VibeTable.Next.exe"
    ]
    assert [item["processName"] for item in report["webViewRuntimeBackgroundNetwork"]] == [
        "msedgewebview2.exe"
    ]


def test_relation_pair_scenario_keeps_public_policy_and_existing_search_contract() -> None:
    scenario = next(item for item in runner.load_scenarios() if item.id == "06-relation-fanout")
    assert "setNull/restrict" in scenario.requirement
    assert "many→one" in scenario.requirement
    assert "内部迁移 cascade 能力保留" in scenario.requirement
    assert set(scenario.capabilities) == {"schema.v2", "relation.pair-edit", "contract.diagnostics"}
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    shared = source[
        source.index("async function runRelationScenario") : source.index(
            "async function scenario28"
        )
    ]
    assert "await editRelationPairScenario(" in shared
    assert "await rejectPublicRelationCascade(" in shared
    assert 'draft.relation.deletePolicy = "cascade"' not in shared
    assert "relation search next page preserves all targets without duplicates" in shared
    assert "relation search preserves the matching Unicode label" in shared


def test_relation_pair_scenario_edits_visible_controls_and_reads_both_authorities() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario = source[
        source.index("async function readRelationPairAuthority") : source.index(
            "async function runRelationScenario"
        )
    ]
    assert "useFieldSettingsStore" not in scenario
    assert 'await header.locator(".tabulator-col-title").click({ button: "right" })' in scenario
    for control in (
        "field-display-name",
        "relation-reciprocal-name",
        "relation-source-cardinality",
        "relation-reciprocal-cardinality",
        "relation-target-display-field",
        "relation-source-display-field",
        "relation-delete-policy",
        "field-plan-source-change",
        "field-plan-reciprocal-change",
    ):
        assert f'"{control}"' in scenario
    assert 'getByTestId("field-plan-button").click()' in scenario
    assert 'getByTestId("field-apply-button").click()' in scenario
    assert "definition.relation.reciprocalFieldId" in scenario
    assert '"query.page"' in scenario
    assert "relationPairIdentitiesAndLinks(committed)" in scenario
    assert "relationPairIdentitiesAndLinks(clearedPolicy)" in scenario
    assert 'error.code === "relation.cardinality.conflict"' in scenario
    assert 'relationPairPatch: { deletePolicy: "cascade" }' in scenario
    assert 'rejected.payload?.error?.code === "field.contract.invalid"' in scenario
    assert "canonicalJsonText(conflictBefore)" in scenario


def test_schema_scenario_uses_authoritative_capabilities_and_stable_identities() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario = source[
        source.index("async function scenario02") : source.index("async function rawBridgeRequest")
    ]

    assert "createEmptyTable(page" in scenario
    assert "createV2Field(page" in scenario
    assert '"field.settings.describe"' in scenario
    assert '"field.change.plan"' in source
    assert '"field.change.apply"' in source
    assert 'field.fieldId?.startsWith("fld_")' in scenario
    assert 'field.physicalName?.startsWith("f_")' in scenario
    assert "updated.planned?.payload?.classes?.every" in scenario
    assert '"field.recycleBin.list"' in scenario
    assert '"retire"' in scenario
    assert '"restore"' in scenario
    assert 'legacyWrite.type === "operation.failed"' in scenario


def test_auto_number_journey_is_bound_to_schema_scenario_runtime_and_restore_boundary() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    schema = source[
        source.index("async function scenario02") : source.index(
            "async function verifyQueryViewGroupingUI"
        )
    ]
    grouping = source[
        source.index("async function verifyQueryViewGroupingUI") : source.index(
            "async function rawBridgeRequest"
        )
    ]
    assert "runAutoNumberJourney(page, recorder, runtime" in schema
    assert "runAutoNumberJourney" not in grouping
    assert source.count("await runAutoNumberJourney(") == 1
    create_table = source[
        source.index("async function createEmptyTable") : source.index(
            "async function createV2Field"
        )
    ]
    assert 'getByTestId("field-display-name").waitFor' in create_table
    journey = runner.NODE_RUNNER.with_name("auto_number_journey.mjs").read_text(encoding="utf-8")
    assert 'override.type === "mutation.apply"' in journey
    assert 'override.payload?.error?.code === "mutation.field.read_only"' in journey
    # 领域型拒绝在请求类型 envelope 内返回 payload.error，不进入 operation.failed
    # 台账；对它调用 acknowledgeExpectedBridgeFailure 会在真实运行时抛错。
    assert "await acknowledgeExpectedBridgeFailure(page, override)" not in journey
    assert "await insertRowFromToolbar(page)" in journey
    assert 'getByTestId("grid-add-first-row").click()' in journey
    backup = source[
        source.index("async function scenario12") : source.index("async function scenario33")
    ]
    assert backup.index("prepareAutoNumberSnapshot(") < backup.index(
        'getByTestId("snapshot-create")'
    )
    assert backup.index("verifyAutoNumberSnapshot(") > backup.index(
        "const restoredBootstrap = await waitForCapturedBridgeMessage"
    )


def test_schema_scenario_waits_for_submit_completion_without_a_fixed_delay() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario = source[
        source.index("async function scenario02") : source.index("async function rawBridgeRequest")
    ]

    assert "createEmptyTable(page" in scenario
    assert "waitForCreateTableSubmission(page, submit)" in source
    assert "waitForTimeout(1_000)" not in scenario
    assert "create table submission did not complete before timeout" in source
    assert "inputVisible" in source
    assert "submitDisabled" in source


def test_realtime_scenario_refreshes_the_active_table_without_reselection() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario = source[
        source.index("async function scenario10") : source.index("async function scenario11")
    ]

    assert "waitForTableRecovery" not in scenario
    assert "waitForActiveTableBackend" in scenario
    assert '"mutation.apply"' in scenario
    assert '"after-reconnect"' in scenario
    assert "waitForStableGridState(page" in scenario
    assert "expectedMatchingCells: 1" in scenario
    assert "stableForMs: 1_500" in scenario
    assert "waitForTimeout(750)" not in scenario
    assert "grid did not reach a stable expected state" in source


# Edge close may use Playwright's 30s graceful-close window; allow 5s to settle.
# Browser phases stay separate from the protocol group; Job cleanup adds 5s + 5s.
_THEME_NODE_WATCHDOG_SECONDS = 30 + 10 + 35
_LOOKUP_NODE_WATCHDOG_SECONDS = 30 + 15 + 35
_NODE_JOB_CLEANUP_SECONDS = 5


def _run_node_contract_files(test_files: Sequence[Path], evidence: Path, *, timeout: float) -> None:
    command = [
        str(ensure_node(runner.ROOT)),
        "--test",
        "--test-concurrency=1",
        *(str(path) for path in test_files),
    ]
    evidence.mkdir(parents=True, exist_ok=True)
    stdout_path, stderr_path = evidence / "stdout.log", evidence / "stderr.log"
    failure: BaseException | None = None
    cleanup_errors: list[str] = []
    returncode = None
    with stdout_path.open("wb") as stdout, stderr_path.open("wb") as stderr:
        scope = runner._launch_host_process(
            command, cwd=runner.ROOT, env=runner.os.environ.copy(), stdout=stdout, stderr=stderr
        )
        try:
            try:
                returncode = scope.root.wait(timeout=timeout)
            except BaseException as error:
                failure = error
            terminate = failure is not None
            if not terminate:
                try:
                    empty = scope.wait_empty(timeout=_NODE_JOB_CLEANUP_SECONDS)
                    if not empty.success:
                        cleanup_errors.append(f"Node Job not empty after root exit: {empty}")
                        terminate = True
                except (OSError, RuntimeError) as error:
                    cleanup_errors.append(f"Node Job empty check failed: {error}")
                    terminate = True
            if terminate:
                try:
                    result = scope.terminate_all(timeout=_NODE_JOB_CLEANUP_SECONDS)
                    if not result.success:
                        cleanup_errors.append(f"Node Job termination failed: {result}")
                except (OSError, RuntimeError) as error:
                    cleanup_errors.append(f"Node Job termination failed: {error}")
        finally:
            try:
                scope.close()
            except (OSError, RuntimeError) as error:
                cleanup_errors.append(f"Node Job close failed: {error}")
    output = stdout_path.read_text(encoding="utf-8", errors="replace")
    errors = stderr_path.read_text(encoding="utf-8", errors="replace")
    diagnostics = (
        f"Node contract stdout ({stdout_path}):\n{output or '<no captured output>'}",
        f"Node contract stderr ({stderr_path}):\n{errors or '<no captured output>'}",
    )
    if failure is not None:
        for note in (*diagnostics, *cleanup_errors):
            failure.add_note(note)
        raise failure
    assert not cleanup_errors, "\n".join((*cleanup_errors, *diagnostics))
    assert returncode == 0, "\n".join(diagnostics)


def test_bridge_recovery_and_workspace_wire_contracts_use_the_locked_node_runtime() -> None:
    test_files = [
        runner.NODE_RUNNER.with_name("bridge_failure_policy.test.mjs"),
        runner.NODE_RUNNER.with_name("bridge_capture_wait.test.mjs"),
        runner.NODE_RUNNER.with_name("plugin_applications.test.mjs"),
        runner.NODE_RUNNER.with_name("plugin_surface_api.test.mjs"),
        runner.NODE_RUNNER.with_name("plugin_models.test.mjs"),
        runner.NODE_RUNNER.with_name("workspace_snapshot_package.test.mjs"),
        runner.NODE_RUNNER.with_name("plugin_surface_outputs.test.mjs"),
        runner.NODE_RUNNER.with_name("plugin_transactions.test.mjs"),
        runner.NODE_RUNNER.with_name("plugin_datasets.test.mjs"),
        runner.NODE_RUNNER.with_name("plugin_integration.test.mjs"),
        runner.NODE_RUNNER.with_name("plugin_sdk_examples.test.mjs"),
        runner.NODE_RUNNER.with_name("plugin_print_preview.test.mjs"),
        runner.NODE_RUNNER.with_name("plugin_print_preview_target.test.mjs"),
        runner.NODE_RUNNER.with_name("plugin_capability_services.test.mjs"),
        runner.NODE_RUNNER.with_name("plugin_application_security.test.mjs"),
        runner.NODE_RUNNER.with_name("plugin_application_commit_unknown.test.mjs"),
        runner.NODE_RUNNER.with_name("bridge_diagnostics_instrumentation.test.mjs"),
        runner.NODE_RUNNER.with_name("renderer_diagnostics_policy.test.mjs"),
        runner.NODE_RUNNER.with_name("dialog_focus_terminal.test.mjs"),
        runner.NODE_RUNNER.with_name("field_settings_drawer.test.mjs"),
        runner.NODE_RUNNER.with_name("dashboard_panel_editor_completion.test.mjs"),
        runner.NODE_RUNNER.with_name("import_fault_outcome.test.mjs"),
        runner.NODE_RUNNER.with_name("bridge_raw_request.test.mjs"),
        runner.NODE_RUNNER.with_name("packaged_runtime_probe.test.mjs"),
        runner.NODE_RUNNER.with_name("packaged_rpc_probe.test.mjs"),
        runner.NODE_RUNNER.with_name("preview_artifact_publication.test.mjs"),
        runner.NODE_RUNNER.with_name("scenario08_stale_conflict.test.mjs"),
        runner.NODE_RUNNER.with_name("scenario10_retired_paste_rejection.test.mjs"),
        runner.NODE_RUNNER.with_name("scenario18_recovery_boundary.test.mjs"),
        runner.NODE_RUNNER.with_name("table_mutation_receipt_capture.test.mjs"),
        runner.NODE_RUNNER.with_name("table_delete_catalog_log.test.mjs"),
        runner.NODE_RUNNER.with_name("workspace_activation_readiness.test.mjs"),
        runner.NODE_RUNNER.with_name("workspace_search_submit.test.mjs"),
        runner.NODE_RUNNER.with_name("workspace_search_terminal.test.mjs"),
        runner.NODE_RUNNER.with_name("workspace_v2_method_terminal.test.mjs"),
        runner.NODE_RUNNER.with_name("host_presentation_restart.test.mjs"),
        runner.NODE_RUNNER.with_name("test_phase_evidence.test.mjs"),
        runner.NODE_RUNNER.with_name("directory_replica_conflict_ui.test.mjs"),
        runner.NODE_RUNNER.with_name("restored_search_diagnostics.test.mjs"),
        runner.NODE_RUNNER.with_name("dashboard_native_output_settlement.test.mjs"),
        runner.NODE_RUNNER.with_name("data_io_interoperability.test.mjs"),
        runner.NODE_RUNNER.with_name("calculation_chain_journey.test.mjs"),
        runner.NODE_RUNNER.with_name("collection_formula_journey.test.mjs"),
        runner.NODE_RUNNER.with_name("common_field_display_journey.test.mjs"),
        runner.NODE_RUNNER.with_name("file_history_capacity_journey.test.mjs"),
        runner.NODE_RUNNER.with_name("file_workflow_combination.test.mjs"),
        runner.NODE_RUNNER.with_name("file_document_native_operations_journey.test.mjs"),
        runner.NODE_RUNNER.with_name("file_document_operations_journey.test.mjs"),
        runner.NODE_RUNNER.with_name("file_restore_crash_journey.test.mjs"),
        runner.NODE_RUNNER.with_name("source_import_journey.test.mjs"),
        runner.NODE_RUNNER.with_name("isolated_native_clipboard_guard.test.mjs"),
    ]
    _run_node_contract_files(
        test_files, runner.ROOT / "build/qa/node-contracts/protocol", timeout=30
    )


def test_connected_theme_surface_contract_uses_its_independent_phase_budgets() -> None:
    _run_node_contract_files(
        [runner.NODE_RUNNER.with_name("theme_surface_probe.test.mjs")],
        runner.ROOT / "build/qa/node-contracts/theme",
        timeout=_THEME_NODE_WATCHDOG_SECONDS,
    )


def test_lookup_sources_viewport_contract_uses_its_independent_phase_budgets() -> None:
    _run_node_contract_files(
        [runner.NODE_RUNNER.with_name("lookup_sources_viewport.test.mjs")],
        runner.ROOT / "build/qa/node-contracts/lookup-viewport",
        timeout=_LOOKUP_NODE_WATCHDOG_SECONDS,
    )


@pytest.mark.parametrize(
    ("stdout", "stderr", "expected_stdout", "expected_stderr"),
    [
        (
            b"last test passed\xff",
            b"pending Edge phase\xfe",
            "last test passed\ufffd",
            "pending Edge phase\ufffd",
        ),
        ("last test passed", "pending Edge phase", "last test passed", "pending Edge phase"),
    ],
)
def test_node_contract_timeout_preserves_output_and_original_failure(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    stdout: bytes | str,
    stderr: bytes | str,
    expected_stdout: str,
    expected_stderr: str,
) -> None:
    failure = subprocess.TimeoutExpired(["locked-node", "--test"], 30, output=stdout, stderr=stderr)

    def wait(*, timeout: float) -> None:
        assert timeout == 30
        raise failure

    def launch(command, **kwargs):
        kwargs["stdout"].write(stdout if isinstance(stdout, bytes) else stdout.encode())
        kwargs["stderr"].write(stderr if isinstance(stderr, bytes) else stderr.encode())
        return SimpleNamespace(
            root=SimpleNamespace(wait=wait),
            terminate_all=lambda **_kwargs: runner.ScopeTerminationResult(True, (), ()),
            close=lambda: None,
        )

    monkeypatch.setattr(f"{__name__}.ensure_node", lambda root: Path("locked-node"))
    monkeypatch.setattr(runner, "ROOT", tmp_path)
    monkeypatch.setattr(runner, "_launch_host_process", launch)
    with pytest.raises(subprocess.TimeoutExpired) as caught:
        test_bridge_recovery_and_workspace_wire_contracts_use_the_locked_node_runtime()

    assert caught.value is failure
    rendered = str(caught.getrepr())
    assert expected_stdout in "\n".join(caught.value.__notes__)
    assert expected_stderr in "\n".join(caught.value.__notes__)
    assert expected_stdout in rendered
    assert expected_stderr in rendered


def test_node_contract_aggregation_excludes_browser_setup(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = []

    def run(command, **kwargs):
        assert not any(
            Path(item).name in {"theme_surface_probe.test.mjs", "lookup_sources_viewport.test.mjs"}
            for item in command
        )
        return subprocess.CompletedProcess(command, 0, "", "")

    def scoped(files, evidence, *, timeout):
        calls.append((files, timeout))
        if timeout == 30:
            run([str(path) for path in files])

    monkeypatch.setattr(subprocess, "run", run)
    monkeypatch.setattr(f"{__name__}.ensure_node", lambda root: Path("locked-node"))
    monkeypatch.setattr(
        __import__(__name__, fromlist=["_run_node_contract_files"]),
        "_run_node_contract_files",
        scoped,
        raising=False,
    )
    test_bridge_recovery_and_workspace_wire_contracts_use_the_locked_node_runtime()
    assert len(calls) == 1
    assert calls[0][1] == 30
    test_connected_theme_surface_contract_uses_its_independent_phase_budgets()
    assert len(calls) == 2
    assert calls[1][1] == 30 + 10 + 35
    assert [path.name for path in calls[1][0]] == ["theme_surface_probe.test.mjs"]
    test_lookup_sources_viewport_contract_uses_its_independent_phase_budgets()
    assert len(calls) == 3
    assert calls[2][1] == 30 + 15 + 35
    assert [path.name for path in calls[2][0]] == ["lookup_sources_viewport.test.mjs"]


def test_node_contract_timeout_drains_owned_descendants_and_retains_failure(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    failure = subprocess.TimeoutExpired(["locked-node"], 30)
    state = {"child_alive": True, "closed": False}

    def wait(*, timeout):
        assert timeout == 30
        raise failure

    def terminate_all(*, timeout):
        assert timeout == 5
        state["child_alive"] = False
        return runner.ScopeTerminationResult(True, (), ())

    scope = SimpleNamespace(
        root=SimpleNamespace(wait=wait),
        terminate_all=terminate_all,
        close=lambda: state.update(closed=True),
    )

    def launch(command, **kwargs):
        kwargs["stdout"].write(b"partial Node output\xff")
        kwargs["stderr"].write(b"pending Edge launch\xfe")
        return scope

    def old_run(*args, **kwargs):
        raise failure

    monkeypatch.setattr(runner, "ROOT", tmp_path)
    monkeypatch.setattr(runner, "_launch_host_process", launch)
    monkeypatch.setattr(subprocess, "run", old_run)
    monkeypatch.setattr(f"{__name__}.ensure_node", lambda root: Path("locked-node"))
    with pytest.raises(subprocess.TimeoutExpired) as caught:
        test_bridge_recovery_and_workspace_wire_contracts_use_the_locked_node_runtime()
    assert caught.value is failure
    assert state == {"child_alive": False, "closed": True}
    assert any("partial Node output\ufffd" in note for note in failure.__notes__)
    assert any("pending Edge launch\ufffd" in note for note in failure.__notes__)


@pytest.mark.parametrize(
    "mode", ["normal", "orphan", "query-error", "terminate-error", "close-error"]
)
def test_node_contract_scope_cleanup_cannot_turn_a_failure_into_pass(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, mode: str
) -> None:
    calls = []
    timeout_failure = subprocess.TimeoutExpired(["locked-node"], 30)

    def wait(*, timeout):
        assert timeout == 30
        if mode in {"terminate-error", "close-error"}:
            raise timeout_failure
        return 0

    def empty(*, timeout):
        assert timeout == 5
        calls.append("empty")
        if mode == "query-error":
            raise OSError("cannot query owned Job")
        return runner.ScopeWaitResult(() if mode == "normal" else (123,))

    def terminate(*, timeout):
        assert timeout == 5
        calls.append("terminate")
        if mode == "terminate-error":
            return runner.ScopeTerminationResult(True, (123,), ("owned child still running",))
        return runner.ScopeTerminationResult(True, (), ())

    def close():
        calls.append("close")
        if mode == "close-error":
            raise OSError("Job close denied")

    scope = SimpleNamespace(
        root=SimpleNamespace(wait=wait), wait_empty=empty, terminate_all=terminate, close=close
    )
    monkeypatch.setattr(runner, "_launch_host_process", lambda *args, **kwargs: scope)
    monkeypatch.setattr(f"{__name__}.ensure_node", lambda root: Path("locked-node"))
    if mode == "normal":
        _run_node_contract_files([], tmp_path, timeout=30)
        assert calls == ["empty", "close"]
    elif mode in {"orphan", "query-error"}:
        with pytest.raises(AssertionError, match="Node Job"):
            _run_node_contract_files([], tmp_path, timeout=30)
        assert calls == ["empty", "terminate", "close"]
    else:
        with pytest.raises(subprocess.TimeoutExpired) as failure:
            _run_node_contract_files([], tmp_path, timeout=30)
        assert failure.value is timeout_failure
        assert calls == ["terminate", "close"]
        notes = "\n".join(failure.value.__notes__)
        assert (
            "owned child still running" in notes
            if mode == "terminate-error"
            else "Job close denied" in notes
        )


def test_realtime_scenario_recovers_a_packaged_backend_with_a_fresh_safe_session() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    scenario = source[
        source.index("async function scenario10") : source.index("async function scenario11")
    ]

    assert "requestPackagedProcessKill(" in scenario
    assert 'return requestPackagedProcessKill(runtime, "kill-sidecar", reason)' in source
    assert '"kill-backend"' in scenario
    assert 'backendFault.processName === "vibetable-backend.exe"' in scenario
    assert "rawWorkspaceV2Request(" in scenario
    assert '"workspace.close"' in scenario
    assert "beginWritableWorkspaceBootstrapCapture" in scenario
    assert "recoveredSession.sessionEpoch > backendSourceSession.sessionEpoch" in scenario
    assert "requestWithStaleWorkspaceScope" in scenario
    assert '"retention.update"' in scenario
    assert 'staleBackendWrite.payload?.error?.code === "workspace.session_stale"' in scenario
    assert (
        "retentionAfterStaleWrite.policyRevision === retentionBeforeStaleWrite.policyRevision"
        in scenario
    )
    assert '"after-backend-recovery"' in scenario


def test_plugin_confirmation_assertion_is_not_constant_true() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")

    assert (
        'successfulTask.state === "succeeded" && successfulTask.collection === pluginTable.tableId'
        in source
    )
    assert 'await rows() === 1 && await page.locator(".host-confirmation").isHidden()' in source
    assert "before.runId === pending.runId" in source
    assert "pending.pendingConfirmation.preview.affectedCount === 1" in source
    assert 'task.state === "cancelled" && await rows() === 1' in source
    assert 'getByTestId("plugin-toggle")' in source
    assert 'getByTestId("plugin-upgrade")' in source
    assert 'path.join(runtime.controlsDir, "invalid-plugin-upgrade")' in source
    assert "invalid upgrade source is rejected without replacing the installation" in source


@pytest.mark.parametrize(
    ("node_result", "expected_code", "expected_message"),
    [
        (
            {"status": "passed"},
            "NODE_RUNNER_FAILED",
            "node crashed",
        ),
        (
            {
                "status": "failed",
                "error": {
                    "code": "SCENARIO_FAILED",
                    "message": "authoritative assertion failed",
                },
            },
            "SCENARIO_FAILED",
            "authoritative assertion failed",
        ),
    ],
)
def test_nonzero_node_exit_preserves_structured_scenario_failure_but_rejects_passing_json(
    monkeypatch,
    tmp_path: Path,
    node_result: dict[str, Any],
    expected_code: str,
    expected_message: str,
) -> None:
    scenario = runner.Scenario(
        id="01-offline-first-start",
        title="offline",
        requirement="fail closed",
    )
    package = tmp_path / "package"
    package.mkdir()
    (package / "host.exe").write_bytes(b"host")
    (package / "publish-layout.json").write_text(
        json.dumps({"launch": {"host": "host.exe"}}),
        encoding="utf-8",
    )

    scope = _FakeScope()
    monkeypatch.setattr(runner, "_launch_host_process", lambda *_args, **_kwargs: scope)
    monkeypatch.setattr(runner, "_wait_for_cdp", lambda *_args: None)
    _stub_cdp_owner_capture(monkeypatch)
    monkeypatch.setattr(
        runner,
        "_wait_for_readiness",
        lambda *_args: {"ready": True},
    )
    monkeypatch.setattr(
        runner,
        "_request_normal_exit",
        lambda *_args, **_kwargs: {
            "normalExitRequested": True,
            "hostExitCode": 0,
            "membersAfterExit": [],
            "portsReleased": True,
            "errors": [],
            "status": "passed",
        },
    )

    def fake_node(
        _command: list[str],
        *,
        scenario_dir: Path,
        local_data: Path,
        host_scope: Any,
        process_network: dict[str, Any] | None = None,
        measure_diff_worker: bool = False,
    ) -> tuple[int, str, str]:
        del local_data
        del host_scope
        del process_network, measure_diff_worker
        (scenario_dir / f"{scenario.id}-result.json").write_text(
            json.dumps({"scenario": scenario.id, **node_result}),
            encoding="utf-8",
        )
        (scenario_dir / "process-network-observations.json").write_text(
            json.dumps(
                {
                    "status": "completed",
                    "samples": 1,
                    "observations": [],
                    "unexpectedNonLoopback": [],
                    "errors": [],
                }
            ),
            encoding="utf-8",
        )
        return 7, "", "node crashed"

    monkeypatch.setattr(runner, "_run_node_runner", fake_node)
    result = runner.run_scenario(
        scenario,
        package_root=package,
        evidence_root=tmp_path / "evidence",
        node="node",
    )

    assert result["status"] == "failed"
    assert result["nodeExitCode"] == 7
    assert result["error"]["code"] == expected_code
    assert expected_message in result["error"]["message"]


RECOVERY_SAMPLE_NAMES = (
    "recovery.sidecar.killToReadableTable",
    "recovery.backend.killToWritableSession",
    "recovery.workspace.closeAfterBackendExit",
    "recovery.workspace.reopenAfterBackendExit",
)


def _recovery_timing_result():
    return {
        "scenario": "10-sse-reconnect",
        "status": "passed",
        "lifecycle": {"status": "passed"},
        "uiTimings": [
            {"name": name, "durationMs": index * 100.5}
            for index, name in enumerate(RECOVERY_SAMPLE_NAMES, start=1)
        ],
    }


def test_recovery_timings_are_separate_and_require_clean_lifecycle() -> None:
    result = _recovery_timing_result()
    summary = runner.summarize_performance([result])
    assert summary["byUiAction"] == []
    assert summary["recovery"] == {
        "status": "measured",
        "clock": "node-performance-now",
        "runs": [
            {"durationsMs": dict(zip(RECOVERY_SAMPLE_NAMES, (100.5, 201, 301.5, 402), strict=True))}
        ],
        "unmeasuredRuns": 0,
    }
    result["lifecycle"]["status"] = "failed"
    summary = runner.summarize_performance([result])
    assert summary["recovery"]["status"] == "not-measured"
    assert summary["recovery"]["runs"] == []
    assert summary["recovery"]["unmeasuredRuns"] == 1


@pytest.mark.parametrize(
    "defect", ["scenario-failed", "missing", "duplicate", "unknown", "negative", "bool", "nan"]
)
def test_recovery_summary_rejects_partial_or_invalid_measurements(defect: str) -> None:
    result = _recovery_timing_result()
    if defect == "scenario-failed":
        result["status"] = "failed"
    elif defect == "missing":
        result["uiTimings"].pop()
    elif defect == "duplicate":
        result["uiTimings"].append(result["uiTimings"][0])
    elif defect == "unknown":
        result["uiTimings"][0]["name"] = "recovery.unknown"
    else:
        result["uiTimings"][0]["durationMs"] = {"negative": -1, "bool": True, "nan": float("nan")}[
            defect
        ]
    summary = runner.summarize_performance([result])
    assert summary["recovery"]["status"] == "not-measured"
    assert summary["recovery"]["runs"] == []
    assert summary["recovery"]["unmeasuredRuns"] == 1


def test_recovery_summary_does_not_claim_unscheduled_recovery() -> None:
    result = _recovery_timing_result()
    result["scenario"] = "07-attachment-history"
    assert runner.summarize_performance([result])["recovery"] == {
        "status": "not-measured",
        "clock": "node-performance-now",
        "runs": [],
        "unmeasuredRuns": 0,
    }


@pytest.mark.parametrize(
    "diagnostics",
    [
        None,
        {},
        {"roundTrips": [], "failures": []},
        {"roundTrips": [], "failures": [], "pending": "invalid"},
        {"roundTrips": [], "failures": [], "pending": [{"requestId": "pending"}]},
        {"roundTrips": [], "failures": [{"code": "unexpected"}], "pending": []},
    ],
)
def test_replica_success_requires_complete_clean_bridge_diagnostics(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    diagnostics: object,
) -> None:
    from tests.e2e import directory_replica_conflict as replica

    host = SimpleNamespace(
        cdp_url="http://localhost:9123",
        evidence_dir=tmp_path,
        controls_dir=tmp_path / "controls",
        local_data_root=tmp_path / "data",
    )
    result = {
        "scenario": replica.SCENARIO_ID,
        "stage": "seed",
        "status": "passed",
        "bridgeDiagnostics": diagnostics,
    }
    (tmp_path / f"{replica.SCENARIO_ID}-result.json").write_text(
        json.dumps(result), encoding="utf-8"
    )
    monkeypatch.setattr(
        subprocess, "run", lambda *args, **kwargs: subprocess.CompletedProcess(args[0], 0, "", "")
    )
    stages = []
    with pytest.raises(replica._StageError, match="bridge diagnostics"):
        replica._run_stage("node", "seed", host, tmp_path / "state.json", stages)
    retained = json.loads((tmp_path / "stage-result.json").read_text(encoding="utf-8"))
    assert retained["status"] == "failed"
    assert retained["bridgeDiagnostics"] == diagnostics


def test_host_presentation_seed_failure_does_not_launch_resume(monkeypatch, tmp_path: Path) -> None:
    scenario = runner.Scenario("33-host-grid-presentation", "presentation", "restart")
    calls: list[object] = []

    def fail_seed(*_args: object, **kwargs: object) -> dict[str, object]:
        calls.append(kwargs["persistent_run"])
        return {"status": "failed", "lifecycle": {"status": "failed"}}

    monkeypatch.setattr(runner, "run_scenario", fail_seed)
    result = runner._run_host_presentation_restart_acceptance(
        scenario, package_root=tmp_path, run_root=tmp_path / "evidence", node="node"
    )

    assert result["status"] == "failed"
    assert result["error"]["code"] == "HOST_PRESENTATION_SEED_FAILED"
    assert len(calls) == 1


@pytest.mark.parametrize("managed_default", [False, True])
def test_host_presentation_resume_failure_propagates_and_keeps_phase_evidence(
    monkeypatch, tmp_path: Path, managed_default: bool
) -> None:
    scenario = runner.Scenario("33-host-grid-presentation", "presentation", "restart")
    workspace_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    calls: list[runner._PersistentScenarioRun] = []

    def two_phases(*_args: object, **kwargs: object) -> dict[str, object]:
        persistent = kwargs["persistent_run"]
        assert isinstance(persistent, runner._PersistentScenarioRun)
        calls.append(persistent)
        if persistent.phase == "seed":
            created_root = (
                persistent.readiness_dir / "local-data" / "shell" / "workspaces" / workspace_id
                if managed_default
                else persistent.workspace_root
            )
            manifest = created_root / ".vibetable" / "workspace.json"
            manifest.parent.mkdir(parents=True)
            manifest.write_text(json.dumps({"workspaceId": workspace_id}), encoding="utf-8")
            registry = (
                persistent.readiness_dir / "local-data" / "shell" / "workspace-registry-v2.json"
            )
            registry.parent.mkdir(parents=True, exist_ok=True)
            registry.write_text(
                json.dumps(
                    {
                        "workspaces": [
                            {
                                "workspaceId": workspace_id,
                                "selectedRoot": str(created_root),
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            return {
                "status": "passed",
                "lifecycle": {"status": "passed"},
                "workspaceId": workspace_id,
                "tableId": "table-1",
                "fields": {"title": "Title", "status": "Status"},
                "state": {"keyword": "preserved"},
                "revision": "revision-1",
                "commands": {"exportId": "export-id", "urlId": "url-id"},
            }
        return {"status": "failed", "lifecycle": {"status": "passed"}}

    monkeypatch.setattr(runner, "run_scenario", two_phases)
    result = runner._run_host_presentation_restart_acceptance(
        scenario, package_root=tmp_path, run_root=tmp_path / "evidence", node="node"
    )

    assert result["error"]["code"] == "HOST_PRESENTATION_RESUME_FAILED"
    assert [run.phase for run in calls] == ["seed", "resume"]
    assert calls[0].readiness_dir == calls[1].readiness_dir
    expected_root = (
        calls[0].readiness_dir / "local-data" / "shell" / "workspaces" / workspace_id
        if managed_default
        else calls[0].workspace_root
    )
    assert calls[1].workspace_root == expected_root
    assert json.loads(calls[1].state_path.read_text(encoding="utf-8"))["workspaceRoot"] == str(
        expected_root
    )
    assert calls[0].scenario_dir != calls[1].scenario_dir
    assert result["phases"]["resume"]["status"] == "failed"


@pytest.mark.parametrize(
    "invalid", ["manifest-id", "registry-id", "outside", "missing", "duplicate"]
)
def test_host_presentation_invalid_workspace_does_not_launch_resume(
    monkeypatch, tmp_path: Path, invalid: str
) -> None:
    scenario = runner.Scenario("33-host-grid-presentation", "presentation", "restart")
    workspace_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    calls: list[str] = []

    def seed(*_args: object, **kwargs: object) -> dict[str, object]:
        persistent = kwargs["persistent_run"]
        assert isinstance(persistent, runner._PersistentScenarioRun)
        calls.append(persistent.phase)
        assert persistent.phase == "seed"
        created_root = (
            persistent.readiness_dir / "local-data" / "shell" / "workspaces" / workspace_id
        )
        if invalid == "outside":
            created_root = tmp_path / "unrelated" / workspace_id
        manifest = created_root / ".vibetable" / "workspace.json"
        manifest.parent.mkdir(parents=True)
        if invalid != "missing":
            manifest.write_text(
                json.dumps(
                    {"workspaceId": "other-id" if invalid == "manifest-id" else workspace_id}
                ),
                encoding="utf-8",
            )
        registry = persistent.readiness_dir / "local-data" / "shell" / "workspace-registry-v2.json"
        registry.parent.mkdir(parents=True, exist_ok=True)
        entry = {
            "workspaceId": "other-id" if invalid == "registry-id" else workspace_id,
            "selectedRoot": str(created_root),
        }
        registry.write_text(
            json.dumps({"workspaces": [entry, entry] if invalid == "duplicate" else [entry]}),
            encoding="utf-8",
        )
        return {
            "status": "passed",
            "lifecycle": {"status": "passed"},
            "workspaceId": workspace_id,
            "tableId": "table-1",
            "fields": {},
            "state": {},
            "revision": "revision-1",
            "commands": {"exportId": "export-id", "urlId": "url-id"},
        }

    monkeypatch.setattr(runner, "run_scenario", seed)
    result = runner._run_host_presentation_restart_acceptance(
        scenario, package_root=tmp_path, run_root=tmp_path / "evidence", node="node"
    )
    assert result["error"]["code"] == "HOST_PRESENTATION_SEED_INVALID"
    assert calls == ["seed"]
    assert not (tmp_path / "evidence" / scenario.id / "persistent" / "seed-state.json").exists()


def test_natural_aging_seed_records_the_created_managed_workspace(
    monkeypatch, tmp_path: Path
) -> None:
    workspace_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    state_path = tmp_path / "persistent" / "seed-state.json"
    created_root = state_path.parent / "host" / "local-data" / "shell" / "workspaces" / workspace_id

    def seed(*_args: object, **_kwargs: object) -> dict[str, object]:
        manifest = created_root / ".vibetable" / "workspace.json"
        manifest.parent.mkdir(parents=True)
        manifest.write_text(json.dumps({"workspaceId": workspace_id}), encoding="utf-8")
        registry = (
            state_path.parent / "host" / "local-data" / "shell" / "workspace-registry-v2.json"
        )
        registry.parent.mkdir(parents=True, exist_ok=True)
        registry.write_text(
            json.dumps(
                {"workspaces": [{"workspaceId": workspace_id, "selectedRoot": str(created_root)}]}
            ),
            encoding="utf-8",
        )
        return {
            "status": "passed",
            "workspaceId": workspace_id,
            "olderSnapshotId": "older",
            "newerSnapshotId": "newer",
        }

    monkeypatch.setattr(runner, "run_scenario", seed)
    monkeypatch.setattr(runner, "ensure_node", lambda _root: Path("node"))
    monkeypatch.setattr(runner.sys, "platform", "win32")
    result = runner.run_natural_aging_phase(
        phase="seed",
        state_path=state_path,
        package_root=tmp_path,
        evidence_root=tmp_path / "evidence",
        package_audit={"passed": True, "fingerprint": "fixture"},
    )
    assert result["status"] == "passed"
    state = json.loads(state_path.read_text(encoding="utf-8"))
    assert state["workspaceRoot"] == str(created_root)
    assert state["workspaceId"] == workspace_id


def test_host_presentation_resume_state_comparison_is_structural_and_complete() -> None:
    source = runner.NODE_RUNNER.read_text(encoding="utf-8")
    resume = source[
        source.index("async function resumeHostPresentation") : source.index(
            "async function scenario13"
        )
    ]
    helper = resume[resume.index("function equivalentPresentationState") :]
    completed = subprocess.run(
        [
            str(ensure_node(runner.ROOT)),
            "--eval",
            (
                f"{helper}\n"
                "const expected={sorts:[{field:'Title',direction:'asc'}],filters:[{logic:'AND',value:''}],columns:[{name:'Title',order:1,frozen:true}]};\n"
                "const reorderedKeys={columns:[{frozen:true,order:1,name:'Title'}],filters:[{value:'',logic:'AND'}],sorts:[{direction:'asc',field:'Title'}]};\n"
                "const changedSort={...reorderedKeys,sorts:[{direction:'desc',field:'Title'}]};\n"
                "if (!equivalentPresentationState(reorderedKeys, expected) || equivalentPresentationState(changedSort, expected)) process.exit(1);"
            ),
        ],
        cwd=runner.ROOT,
        check=False,
        capture_output=True,
        text=True,
    )

    assert completed.returncode == 0, completed.stderr
    assert "waitForShell" not in resume


def _plugin_restart_workspace(persistent: runner._PersistentScenarioRun) -> None:
    workspace_id = "11111111-2222-4111-8111-111111111111"
    created_root = persistent.workspace_root
    manifest = created_root / ".vibetable" / "workspace.json"
    manifest.parent.mkdir(parents=True, exist_ok=True)
    manifest.write_text(json.dumps({"workspaceId": workspace_id}), encoding="utf-8")
    registry = persistent.readiness_dir / "local-data" / "shell" / "workspace-registry-v2.json"
    registry.parent.mkdir(parents=True, exist_ok=True)
    registry.write_text(
        json.dumps(
            {"workspaces": [{"workspaceId": workspace_id, "selectedRoot": str(created_root)}]}
        ),
        encoding="utf-8",
    )


@pytest.mark.parametrize("migrated", [False, True])
def test_plugin_host_restart_seed_and_resume_share_the_plugin_workspace(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, migrated: bool
) -> None:
    scenario = runner.Scenario("11-plugin-mutation", "plugin", "restart")
    workspace_id = "11111111-2222-4111-8111-111111111111"
    package_hash = "sha256:" + "3f" * 32
    calls: list[runner._PersistentScenarioRun] = []

    def two_phases(*_args: object, **kwargs: object) -> dict[str, object]:
        persistent = kwargs["persistent_run"]
        assert isinstance(persistent, runner._PersistentScenarioRun)
        calls.append(persistent)
        _plugin_restart_workspace(persistent)
        if persistent.phase != "seed":
            return {
                "status": "passed",
                "lifecycle": {"status": "passed"},
                **({"legacyMigration": {"installationId": "legacy000000001"}} if migrated else {}),
            }
        return {
            "status": "passed",
            "lifecycle": {"status": "passed"},
            "workspaceId": workspace_id,
            "projectKey": f"local:{workspace_id}",
            "pluginId": "com.vibetable.e2e.mutation-boundary",
            "tableId": "table-plugin",
            "packageHash": package_hash,
            "legacyPackage": str(tmp_path / "evidence/11-plugin-mutation/seed/legacy.vtplugin"),
        }

    monkeypatch.setattr(runner, "run_scenario", two_phases)

    def seed_legacy(workspace: Path, approved: Path, seed: Mapping[str, Any]) -> dict[str, Any]:
        assert seed["lifecycle"]["status"] == "passed"
        assert workspace.is_relative_to(approved)
        return {"pluginId": "com.vibetable.e2e.legacy-worker", "installationId": "legacy000000001"}

    monkeypatch.setattr(runner, "_seed_retired_plugin", seed_legacy)
    monkeypatch.setattr(
        runner, "_verify_retired_plugin_preservation", lambda *_: {"rawUnchanged": True}
    )
    result = runner._run_host_presentation_restart_acceptance(
        scenario, package_root=tmp_path, run_root=tmp_path / "evidence", node="node"
    )

    assert result["status"] == ("passed" if migrated else "failed")
    if not migrated:
        assert result["error"]["code"] == "PLUGIN_HISTORICAL_PRESERVATION_CHANGED"
    assert [run.phase for run in calls] == ["seed", "resume"]
    assert calls[0].readiness_dir == calls[1].readiness_dir
    assert calls[1].workspace_root == calls[0].workspace_root
    state = json.loads(calls[1].state_path.read_text(encoding="utf-8"))
    assert state["workspaceId"] == workspace_id
    assert state["projectKey"] == f"local:{workspace_id}"
    assert state["pluginId"] == "com.vibetable.e2e.mutation-boundary"
    assert state["packageHash"] == package_hash
    assert state["legacyPlugin"]["installationId"] == "legacy000000001"
    assert state["workspaceRoot"] == str(calls[1].workspace_root)
    assert set(result["phases"]) == {"seed", "resume"}


def test_plugin_host_restart_seed_missing_plugin_identity_is_invalid(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    scenario = runner.Scenario("11-plugin-mutation", "plugin", "restart")
    workspace_id = "11111111-2222-4111-8111-111111111111"
    calls: list[str] = []

    def seed_without_hash(*_args: object, **kwargs: object) -> dict[str, object]:
        persistent = kwargs["persistent_run"]
        assert isinstance(persistent, runner._PersistentScenarioRun)
        calls.append(persistent.phase)
        _plugin_restart_workspace(persistent)
        return {
            "status": "passed",
            "lifecycle": {"status": "passed"},
            "workspaceId": workspace_id,
            "projectKey": f"local:{workspace_id}",
            "pluginId": "com.vibetable.e2e.mutation-boundary",
            "tableId": "table-plugin",
        }

    monkeypatch.setattr(runner, "run_scenario", seed_without_hash)
    result = runner._run_host_presentation_restart_acceptance(
        scenario, package_root=tmp_path, run_root=tmp_path / "evidence", node="node"
    )

    assert result["status"] == "failed"
    assert result["error"]["code"] == "HOST_PRESENTATION_SEED_INVALID"
    assert calls == ["seed"]
    assert not (tmp_path / "evidence" / scenario.id / "persistent" / "seed-state.json").exists()


@pytest.mark.parametrize(
    "scenario_id", ["11-plugin-mutation", "54-plugin-models", "15-workspace-snapshot-package"]
)
def test_plugin_host_restart_acceptance_is_selected_only_for_its_scenarios(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, scenario_id: str
) -> None:
    routed: list[str] = []

    def record_restart(scenario: Any, **_kwargs: object) -> dict[str, Any]:
        routed.append(scenario.id)
        return _passing_scenario_result(scenario)

    _patch_acceptance_preflight(
        monkeypatch,
        run_scenario=_passing_scenario_result,
        host_presentation_restart=record_restart,
    )

    exit_code, report = runner.run_product_acceptance(
        package_root=tmp_path / "package",
        evidence_root=tmp_path / "evidence",
        selected=(scenario_id,),
    )

    assert exit_code == 0
    assert report["status"] == "passed"
    assert routed == [scenario_id]

    routed.clear()
    _patch_acceptance_preflight(
        monkeypatch,
        run_scenario=_passing_scenario_result,
        host_presentation_restart=record_restart,
    )
    exit_code, report = runner.run_product_acceptance(
        package_root=tmp_path / "package",
        evidence_root=tmp_path / "evidence2",
        selected=("01-offline-first-start",),
    )

    assert exit_code == 0
    assert report["status"] == "passed"
    assert routed == []
    assert (tmp_path / "evidence2").exists()


def test_sparse_diff_workbooks_have_frozen_independent_values(tmp_path: Path) -> None:
    import xml.etree.ElementTree as ET
    import zipfile

    runner._write_sparse_diff_workbooks(tmp_path)
    ns = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    values = []
    for version in ("before", "after"):
        cells = {}
        with zipfile.ZipFile(tmp_path / f"sparse-{version}.xlsx") as archive:
            shared = ET.fromstring(archive.read("xl/sharedStrings.xml"))
            assert len(shared.findtext("s:si/s:t", namespaces=ns) or "") == 200000
            for sheet in (1, 2):
                root = ET.fromstring(archive.read(f"xl/worksheets/sheet{sheet}.xml"))
                dimension = root.find("s:dimension", ns)
                assert dimension is not None
                assert dimension.get("ref") == "A1:XFD1048576"
                for cell in root.findall(".//s:c", ns):
                    cells[(sheet, cell.get("r"))] = cell.findtext("s:v", namespaces=ns)
        assert len(cells) == 10004
        values.append(cells)
    delta = {
        key: (value, values[1][key]) for key, value in values[0].items() if values[1][key] != value
    }
    assert delta == {(1, f"A{i * 200 + 1}"): (str(2 * i + 1), str(-(2 * i + 1))) for i in range(75)}


@pytest.mark.parametrize("verified", [True, False])
def test_document_diff_worker_memory_uses_only_verified_job_members(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, verified: bool
) -> None:
    class Scope:
        @staticmethod
        def working_set_snapshot() -> ProcessWorkingSetSnapshot:
            return ProcessWorkingSetSnapshot(
                (
                    ProcessWorkingSetMember(
                        71, "VibeTable.DocumentDiff.Worker.exe", verified, 123456
                    ),
                    ProcessWorkingSetMember(72, "unrelated.exe", True, 999999999),
                )
            )

    class Node:
        polls = 0
        returncode = 0

        def poll(self) -> int | None:
            self.polls += 1
            return None if self.polls == 1 else 0

        @staticmethod
        def communicate(timeout: int) -> tuple[str, str]:
            assert timeout == 10
            return "", ""

    monkeypatch.setattr(runner.subprocess, "Popen", lambda *_args, **_kwargs: Node())
    monkeypatch.setattr(runner.time, "sleep", lambda _seconds: None)
    runner._run_node_runner(
        ["node"],
        scenario_dir=tmp_path,
        local_data=tmp_path,
        host_scope=Scope(),
        measure_diff_worker=True,
    )
    evidence = json.loads((tmp_path / "document-diff-worker-memory.json").read_text())
    assert evidence["samples"] == 1
    assert "blindSpots" in evidence
    if verified:
        assert evidence["workers"] == {
            "71": {"pid": 71, "samples": 1, "peakWorkingSetBytes": 123456}
        }
        assert not evidence["errors"]
    else:
        assert not evidence["workers"]
        assert evidence["errors"]


def test_file_workflow_combination_registers_a_strict_persistent_seed_whitelist() -> None:
    assert runner._PERSISTENT_RESTART_SEED_FIELDS["39-file-workflow-combination"] == (
        "workspaceId",
        "chain",
        "files",
        "recordId",
    )


def test_file_workflow_combination_routes_through_the_two_host_restart_acceptance(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    routed: list[str] = []

    def record_restart(scenario: Any, **_kwargs: object) -> dict[str, Any]:
        routed.append(scenario.id)
        return _passing_scenario_result(scenario)

    _patch_acceptance_preflight(
        monkeypatch,
        run_scenario=_passing_scenario_result,
        host_presentation_restart=record_restart,
    )

    exit_code, report = runner.run_product_acceptance(
        package_root=tmp_path / "package",
        evidence_root=tmp_path / "evidence",
        selected=("39-file-workflow-combination",),
    )

    assert exit_code == 0
    assert report["status"] == "passed"
    assert routed == ["39-file-workflow-combination"]


def test_file_workflow_combination_seed_whitelist_gates_the_resume_launch(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    scenario = runner.Scenario("39-file-workflow-combination", "combination", "restart")
    workspace_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    calls: list[runner._PersistentScenarioRun] = []

    def two_phases(*_args: object, **kwargs: object) -> dict[str, object]:
        persistent = kwargs["persistent_run"]
        assert isinstance(persistent, runner._PersistentScenarioRun)
        calls.append(persistent)
        if persistent.phase == "seed":
            created_root = (
                persistent.readiness_dir / "local-data" / "shell" / "workspaces" / workspace_id
            )
            manifest = created_root / ".vibetable" / "workspace.json"
            manifest.parent.mkdir(parents=True)
            manifest.write_text(json.dumps({"workspaceId": workspace_id}), encoding="utf-8")
            registry = (
                persistent.readiness_dir / "local-data" / "shell" / "workspace-registry-v2.json"
            )
            registry.parent.mkdir(parents=True, exist_ok=True)
            registry.write_text(
                json.dumps(
                    {
                        "workspaces": [
                            {"workspaceId": workspace_id, "selectedRoot": str(created_root)}
                        ]
                    }
                ),
                encoding="utf-8",
            )
            seed: dict[str, object] = {
                "status": "passed",
                "lifecycle": {"status": "passed"},
                "workspaceId": workspace_id,
                "chain": {"main": {"tableId": "table-main"}},
                "files": [{"name": "document-format.docx"}],
                # "recordId" deliberately missing.
            }
            return seed
        return {"status": "passed", "lifecycle": {"status": "passed"}}

    monkeypatch.setattr(runner, "run_scenario", two_phases)
    result = runner._run_host_presentation_restart_acceptance(
        scenario, package_root=tmp_path, run_root=tmp_path / "evidence", node="node"
    )

    assert result["status"] == "failed"
    assert result["error"]["code"] == "HOST_PRESENTATION_SEED_INVALID"
    assert [run.phase for run in calls] == ["seed"]


def test_file_workflow_combination_keeps_diff_worker_measurement_seed_only() -> None:
    # Whitespace-normalized source scan: the runner must measure the actual
    # diff Worker for S39 exactly like S14, but only in phases that run diff
    # sessions (the seed), and must keep failing when samples are missing.
    source = " ".join(Path(runner.__file__).read_text(encoding="utf-8").split())
    measurement = (
        'measure_diff_worker=scenario.id in {"14-document-diff", "39-file-workflow-combination"} '
        'and (persistent_run is None or persistent_run.phase == "seed"),'
    )
    gate = (
        'elif ( scenario.id in {"14-document-diff", "39-file-workflow-combination"} '
        'and (persistent_run is None or persistent_run.phase == "seed") and '
        '( not (result.get("documentDiffWorkerMemory") or {}).get("workers") '
        'or (result.get("documentDiffWorkerMemory") or {}).get("errors") ) ): '
        'result["status"] = "failed"'
    )
    sparse = (
        'if scenario.id in {"14-document-diff", "39-file-workflow-combination"} and '
        '( persistent_run is None or persistent_run.phase == "seed" ): '
        "_write_sparse_diff_workbooks(controls_dir)"
    )
    assert measurement in source
    assert gate in source
    assert sparse in source
    assert source.count("_write_sparse_diff_workbooks(controls_dir)") == 1


def test_file_workflow_combination_dispatches_dedicated_persistent_phases() -> None:
    source = Path(runner.NODE_RUNNER).read_text(encoding="utf-8")
    seed_branch = source[
        source.index('args["persistent-phase"] === "seed"') : source.index(
            "seedNaturalRetentionAging(candidate, checks);"
        )
    ]
    resume_branch = source[
        source.index('args["persistent-phase"] === "resume"') : source.index(
            "resumeNaturalRetentionAging(candidate, checks, args.state);"
        )
    ]
    assert 'args.scenario === "39-file-workflow-combination"' in seed_branch
    assert "scenario39Seed(candidate, checks, runtime)" in seed_branch
    assert 'args.scenario === "39-file-workflow-combination"' in resume_branch
    assert "scenario39Resume(candidate, checks, args.state, runtime)" in resume_branch


def test_file_workflow_combination_supplies_calculation_chain_helpers() -> None:
    source = Path(runner.NODE_RUNNER).read_text(encoding="utf-8")
    seed = source.split("async function scenario39Seed(", 1)[1]
    supplied = seed.split("const helpers = {", 1)[1].split("};", 1)[0]
    journey = Path(runner.NODE_RUNNER).with_name("calculation_chain_journey.mjs")
    required = (
        journey.read_text(encoding="utf-8")
        .split("export async function runCalculationChainJourney(", 1)[1]
        .split("const {", 1)[1]
        .split("} = helpers;", 1)[0]
    )
    required_names = {name.strip() for name in required.split(",") if name.strip()}
    supplied_names = {name.strip() for name in supplied.split(",") if name.strip()}
    assert required_names <= supplied_names


def _capacity_fake_fixtures(tmp_path: Path) -> dict[str, str]:
    fixtures: dict[str, str] = {}
    for scale in runner.CAPACITY_FIXTURE_SCALES:
        workspace_root = tmp_path / scale / "workspace"
        manifest = workspace_root / ".vibetable" / "workspace.json"
        manifest.parent.mkdir(parents=True)
        workspace_id = f"capacity-{scale}-workspace"
        manifest.write_text(json.dumps({"workspaceId": workspace_id}), encoding="utf-8")
        fixture_path = tmp_path / scale / "fixture.json"
        fixture_path.write_text(
            json.dumps(
                {
                    "fixtures": [
                        {
                            "name": scale,
                            "workspaceRoot": str(workspace_root),
                            "manifestPath": str(manifest),
                            "selectedMultiDocumentId": "doc-1",
                            "selectedMultiRelativePath": f"capacity/{scale}/multi.txt",
                            "identity": {"workspaceId": workspace_id, "sessionEpoch": 1},
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )
        fixtures[scale] = str(fixture_path)
    return fixtures


def test_file_history_capacity_routes_through_its_own_acceptance(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    routed: list[str] = []

    def record_capacity(scenario: Any, **_kwargs: object) -> dict[str, Any]:
        routed.append(scenario.id)
        return _passing_scenario_result(scenario)

    _patch_acceptance_preflight(
        monkeypatch,
        run_scenario=_passing_scenario_result,
    )
    monkeypatch.setattr(
        runner,
        "_run_file_history_capacity_acceptance",
        record_capacity,
    )

    exit_code, report = runner.run_product_acceptance(
        package_root=tmp_path / "package",
        evidence_root=tmp_path / "evidence",
        selected=(runner.CAPACITY_SCENARIO_ID,),
    )

    assert exit_code == 0
    assert report["status"] == "passed"
    assert routed == [runner.CAPACITY_SCENARIO_ID]


def test_file_history_capacity_producer_failure_never_launches_a_host(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    scenario = runner.Scenario(runner.CAPACITY_SCENARIO_ID, "capacity", "restart")
    launched: list[object] = []

    def fail_producer(*_args: object, **_kwargs: object) -> dict[str, object]:
        return {"status": "failed", "code": "CAPACITY_FIXTURE_PRODUCTION_FAILED"}

    def record_launch(*_args: object, **kwargs: object) -> dict[str, object]:
        launched.append(kwargs.get("persistent_run"))
        return _passing_scenario_result(scenario)

    monkeypatch.setattr(runner, "_produce_file_history_capacity_fixtures", fail_producer)
    monkeypatch.setattr(runner, "run_scenario", record_launch)

    result = runner._run_file_history_capacity_acceptance(
        scenario, package_root=tmp_path, run_root=tmp_path / "evidence", node="node"
    )

    assert result["status"] == "failed"
    assert result["error"]["code"] == "CAPACITY_FIXTURE_PRODUCTION_FAILED"
    assert launched == []


@pytest.mark.parametrize("failing_scale", runner.CAPACITY_FIXTURE_SCALES)
def test_file_history_capacity_one_failed_scale_never_aggregates_pass(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, failing_scale: str
) -> None:
    scenario = runner.Scenario(runner.CAPACITY_SCENARIO_ID, "capacity", "restart")
    fixtures = _capacity_fake_fixtures(tmp_path)
    runs: list[runner._PersistentScenarioRun] = []

    def produce(*_args: object, **_kwargs: object) -> dict[str, object]:
        return {"status": "passed", "fixtures": fixtures}

    def per_scale(scenario: Any, **kwargs: object) -> dict[str, object]:
        persistent = kwargs["persistent_run"]
        assert isinstance(persistent, runner._PersistentScenarioRun)
        runs.append(persistent)
        fixture_scale = str(persistent.state_path).replace("\\", "/").split("/")[-2]
        if fixture_scale == failing_scale:
            return {"status": "failed", "lifecycle": {"status": "passed"}}
        return {"status": "passed", "lifecycle": {"status": "passed"}, "durationMs": 5.0}

    monkeypatch.setattr(runner, "_produce_file_history_capacity_fixtures", produce)
    monkeypatch.setattr(runner, "run_scenario", per_scale)

    result = runner._run_file_history_capacity_acceptance(
        scenario, package_root=tmp_path, run_root=tmp_path / "evidence", node="node"
    )

    assert result["status"] == "failed"
    assert result["error"]["code"] == "CAPACITY_SCALE_FAILED"
    # Both scales keep their own full phase results; neither substitutes the other.
    assert set(result["phases"]) >= {"producer", *runner.CAPACITY_FIXTURE_SCALES}
    assert result["phases"][failing_scale]["status"] == "failed"
    assert [run.phase for run in runs] == ["capacity", "capacity"]
    assert len({str(run.readiness_dir) for run in runs}) == len(runs)


def test_file_history_capacity_combined_pass_keeps_both_scale_results(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    scenario = runner.Scenario(runner.CAPACITY_SCENARIO_ID, "capacity", "restart")
    fixtures = _capacity_fake_fixtures(tmp_path)

    def produce(*_args: object, **_kwargs: object) -> dict[str, object]:
        return {
            "status": "passed",
            "elapsedSeconds": 1.5,
            "fixtures": fixtures,
        }

    def per_scale(scenario: Any, **kwargs: object) -> dict[str, object]:
        persistent = kwargs["persistent_run"]
        fixture_scale = str(persistent.state_path).replace("\\", "/").split("/")[-2]
        return {
            "status": "passed",
            "lifecycle": {"status": "passed"},
            "durationMs": 60_000.0,
            "runnerPhasesMs": {"driverMs": 50_000.0},
            "evidenceDirectory": str(persistent.scenario_dir),
            "uiTimings": [{"name": f"{fixture_scale}-first-screen", "durationMs": 12.0}],
        }

    monkeypatch.setattr(runner, "_produce_file_history_capacity_fixtures", produce)
    monkeypatch.setattr(runner, "run_scenario", per_scale)

    result = runner._run_file_history_capacity_acceptance(
        scenario, package_root=tmp_path, run_root=tmp_path / "evidence", node="node"
    )

    assert result["status"] == "passed"
    assert set(result["scales"]) == set(runner.CAPACITY_FIXTURE_SCALES)
    assert all(item["status"] == "passed" for item in result["scales"].values())
    assert len(result["uiTimings"]) == len(runner.CAPACITY_FIXTURE_SCALES)
    assert result["durationMs"] == 121_500.0


@pytest.mark.parametrize("metadata_case", ["missing-identity", "empty", "outside", "valid"])
def test_file_history_capacity_producer_validates_metadata(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, metadata_case: str
) -> None:
    # Drive the real producer validation: a faked Job-scoped `go test` writes
    # scenario fixtures straight to disk (with streamed log output); the
    # runner must reject invalid metadata without ever launching a Host.
    created: list[Path] = []

    def fake_launch(
        command: Sequence[str],
        *,
        cwd: Path,
        env: Mapping[str, str],
        stdout: IO[bytes],
        stderr: IO[bytes],
    ) -> Any:
        del cwd
        assert str(command[0]).endswith(("go.exe", "go"))
        fixture_root = Path(str(env[runner.CAPACITY_FIXTURE_ENV]))
        for scale in runner.CAPACITY_FIXTURE_SCALES:
            entry = {
                "name": scale,
                "workspaceRoot": str(fixture_root / scale / "workspace"),
                "manifestPath": str(
                    fixture_root / scale / "workspace" / ".vibetable" / "workspace.json"
                ),
                "selectedMultiDocumentId": "doc-1",
                "selectedMultiRelativePath": f"capacity/{scale}/multi.txt",
                "identity": {"workspaceId": f"capacity-{scale}-workspace", "sessionEpoch": 1},
            }
            if scale == "depth-4096" and metadata_case == "missing-identity":
                entry.pop("identity")
            if metadata_case == "outside":
                entry["workspaceRoot"] = str(tmp_path / "foreign-workspace")
            path = fixture_root / scale / "fixture.json"
            path.parent.mkdir(parents=True)
            entries = [] if metadata_case == "empty" else [entry]
            path.write_text(json.dumps({"fixtures": entries}), encoding="utf-8")
            created.append(path)
        stdout.write(b"go test streamed output\n")
        stderr.write(b"")
        return _FakeScope(exit_code=0, members=())

    monkeypatch.setattr(runner, "_launch_host_process", fake_launch)
    monkeypatch.setattr("qa.fault_injection._resolve", lambda tool: tool)
    monkeypatch.setattr(runner, "CAPACITY_FIXTURE_BASE", tmp_path / "capacity-base")
    launched: list[object] = []
    monkeypatch.setattr(
        runner,
        "run_scenario",
        lambda *args, **kwargs: launched.append(kwargs.get("persistent_run")) or {},
    )

    producer = runner._produce_file_history_capacity_fixtures(tmp_path / "evidence")

    if metadata_case == "valid":
        assert producer["status"] == "passed"
        assert set(producer["fixtures"]) == set(runner.CAPACITY_FIXTURE_SCALES)
    else:
        assert producer["status"] == "failed"
        assert producer["code"] == "CAPACITY_FIXTURE_METADATA_INVALID"
    assert created
    assert all(path.is_file() for path in created)
    for path in created:
        retained = tmp_path / "evidence" / "fixtures" / f"{path.parent.name}.json"
        assert retained.read_bytes() == path.read_bytes()
    assert Path(str(producer["stdout"])).read_bytes() == b"go test streamed output\n"
    assert producer["lifecycle"]["status"] == "passed"
    assert launched == []


def _capacity_producer_scope_fake(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    scope: Any,
) -> None:
    monkeypatch.setattr(
        runner,
        "_launch_host_process",
        lambda *args, **kwargs: scope,
    )
    monkeypatch.setattr("qa.fault_injection._resolve", lambda tool: tool)
    monkeypatch.setattr(runner, "CAPACITY_FIXTURE_BASE", tmp_path / "capacity-base")


def test_capacity_producer_normal_ownership_drains_without_termination(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    scope = _FakeScope(exit_code=0, members=())
    _capacity_producer_scope_fake(monkeypatch, tmp_path, scope)

    producer = runner._produce_file_history_capacity_fixtures(tmp_path / "evidence")

    # A normally exited go root is proven empty and closed; the empty Job is
    # never terminated unconditionally. This run has no fixtures, so the
    # metadata check fails afterwards, but the lifecycle must be clean.
    assert scope.terminate_calls == 0
    assert scope.close_calls == 1
    assert producer["lifecycle"]["status"] == "passed"
    assert producer["returncode"] == 0
    assert producer["code"] == "CAPACITY_FIXTURE_METADATA_INVALID"


def test_capacity_producer_timeout_terminates_the_job_tree_and_keeps_partial_logs(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    class _StreamingTimeoutScope(_FakeScope):
        def __init__(self) -> None:
            super().__init__(exit_code=None, members=(101,))

    scope = _StreamingTimeoutScope()

    def fake_launch(
        command: Sequence[str],
        *,
        cwd: Path,
        env: Mapping[str, str],
        stdout: IO[bytes],
        stderr: IO[bytes],
    ) -> Any:
        del command, cwd, env
        stdout.write(b"partial go output before the deadline\n")
        return scope

    monkeypatch.setattr(runner, "_launch_host_process", fake_launch)
    monkeypatch.setattr("qa.fault_injection._resolve", lambda tool: tool)
    monkeypatch.setattr(runner, "CAPACITY_FIXTURE_BASE", tmp_path / "capacity-base")

    producer = runner._produce_file_history_capacity_fixtures(tmp_path / "evidence")

    assert producer["status"] == "failed"
    assert producer["code"] == "CAPACITY_FIXTURE_PRODUCTION_TIMEOUT"
    assert producer["returncode"] is None
    assert Path(str(producer["stdout"])).read_bytes() == b"partial go output before the deadline\n"
    lifecycle = producer["lifecycle"]
    assert lifecycle["status"] == "failed"
    assert lifecycle["waitEmpty"]["status"] == "failed"
    assert lifecycle["termination"]["status"] == "passed"
    assert scope.terminate_calls == 1
    assert scope.close_calls == 1


def test_capacity_producer_cleanup_failure_never_passes(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    class _CloseFailingScope(_FakeScope):
        def close(self) -> None:
            self.close_calls += 1
            raise RuntimeError("close failed")

    scope = _CloseFailingScope(exit_code=0, members=())
    _capacity_producer_scope_fake(monkeypatch, tmp_path, scope)

    producer = runner._produce_file_history_capacity_fixtures(tmp_path / "evidence")

    assert producer["status"] == "failed"
    assert producer["code"] == "CAPACITY_PRODUCER_CLEANUP_FAILED"
    assert producer["lifecycle"]["status"] == "failed"
    assert "close failed" in producer["error"]
    assert scope.close_calls == 1


@pytest.mark.parametrize("mode", ["already", "async", "denied", "hung", "changed", "owner"])
def test_native_foreground_synchronizes_one_accepted_activation_and_fails_closed(mode: str) -> None:
    calls: list[str] = []
    current = 10 if mode == "already" else 20

    def activate(_hwnd: int) -> bool:
        calls.append("activate")
        return mode != "denied"

    def synchronize(*_args: object) -> bool:
        nonlocal current
        calls.append("synchronize")
        if mode != "changed":
            current = 10
        return mode != "hung"

    native = runner._DocumentNativeWindows.__new__(runner._DocumentNativeWindows)
    native.user32 = SimpleNamespace(
        GetForegroundWindow=lambda: current,
        SetForegroundWindow=activate,
        SendMessageTimeoutW=synchronize,
    )
    native.owner = lambda _hwnd: 200 if mode == "owner" or _hwnd == 20 else 100
    if mode in {"already", "async"}:
        native.foreground(10, 100)
        assert native.foreground_observation["afterHwnd"] == 10
    else:
        with pytest.raises((OSError, ValueError)):
            native.foreground(10, 100)
    if mode == "changed":
        assert native.foreground_observation["beforePid"] == 200
        assert native.foreground_observation["afterPid"] == 200
        assert native.foreground_observation["hostOwnerPid"] == 100
    assert calls == (
        []
        if mode in {"already", "owner"}
        else ["activate"]
        if mode == "denied"
        else ["activate", "synchronize"]
    )


@contextmanager
def _owned_native_uia_window(command: list[str]):
    from concurrent.futures import ThreadPoolExecutor

    with subprocess.Popen(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        creationflags=subprocess.CREATE_NO_WINDOW,
    ) as process:
        native = None
        hwnd = None
        primary_error: BaseException | None = None
        print(
            f"UIA_TARGET launch pid={process.pid} utc={runner.datetime.now(runner.UTC).isoformat()}"
        )
        try:
            native = runner._DocumentNativeWindows()
            assert process.stdout is not None
            with ThreadPoolExecutor(max_workers=1) as reader:
                ready = reader.submit(process.stdout.readline)
                try:
                    identity = json.loads(ready.result(timeout=30))
                except BaseException:
                    process.kill()
                    raise
            assert identity["pid"] == process.pid
            assert identity["apartment"] == "STA"
            print(f"UIA_TARGET identity={identity}")
            hwnd = identity["hwnd"]
            assert native.owner(hwnd) == process.pid
            windows = [
                item for item in native.windows() if item["pid"] == process.pid and item["visible"]
            ]
            assert len(windows) == 1
            assert windows[0]["hwnd"] == hwnd
            # Diagnostic WM_NULL only: zero extra wait, no readiness decision,
            # focus change, retry or business operation before the cold observer.
            pump_result = runner.ctypes.c_size_t()
            pump_started = runner.time.monotonic()
            pump_responded = native.user32.SendMessageTimeoutW(
                hwnd, 0, 0, 0, 0x0002 | 0x0020, 0, runner.ctypes.byref(pump_result)
            )
            print(
                f"UIA_TARGET pump responded={bool(pump_responded)} elapsedMs={(runner.time.monotonic() - pump_started) * 1000:.3f}"
            )
            yield native, hwnd
        except BaseException as exception:
            primary_error = exception
            if native is not None and hwnd is not None and process.poll() is None:
                try:
                    owned = native.owner(hwnd) == process.pid
                    result = runner.ctypes.c_size_t()
                    responsive = owned and bool(
                        native.user32.SendMessageTimeoutW(
                            hwnd, 0, 0, 0, 0x0002 | 0x0020, 0, runner.ctypes.byref(result)
                        )
                    )
                    print(f"UIA_TARGET failure pump owned={owned} responded={responsive}")
                except (OSError, ValueError) as diagnostic_error:
                    print(f"UIA_TARGET failure pump unavailable={type(diagnostic_error).__name__}")
            raise
        finally:
            try:
                if native is not None and hwnd is not None and process.poll() is None:
                    assert native.owner(hwnd) == process.pid
                    assert native.close_new_document(hwnd, process.pid)
                    process.wait(timeout=5)
            except BaseException as cleanup_error:
                if primary_error is None:
                    raise
                primary_error.add_note(
                    f"UIA_TARGET cleanup failed ({type(cleanup_error).__name__})"
                )
            finally:
                if native is not None:
                    native.close()
                if process.poll() is None:
                    process.kill()
                _, stderr = process.communicate(timeout=5)
                print(f"UIA_TARGET exit={process.returncode}")
                # Owned synthetic target stderr locates Add-Type/Shown/callback/pump.
                # Preserve it on the original exception, including readiness timeout.
                if stderr:
                    print(f"UIA_TARGET stderr:\n{stderr[-4096:]}")
                    if primary_error is not None:
                        primary_error.add_note(f"UIA_TARGET stderr:\n{stderr[-4096:]}")
        assert process.returncode == 0, stderr


@pytest.mark.parametrize("phase", ["readiness", "observer"])
def test_native_uia_readiness_failure_keeps_target_stage_stderr_on_the_original_error(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], phase: str
) -> None:
    import concurrent.futures

    class Target:
        pid = 123
        returncode: int | None = None
        stdout = io.StringIO()

        def __enter__(self):
            return self

        def __exit__(self, *_args: object) -> None:
            pass

        def poll(self) -> int | None:
            return self.returncode

        def kill(self) -> None:
            self.returncode = 1

        def communicate(self, *, timeout: float) -> tuple[str, str]:
            assert timeout == 5
            return "", "UIA_TARGET_STAGE assemblies begin utc=synthetic"

    class Reader:
        def __init__(self, *, max_workers: int) -> None:
            assert max_workers == 1

        def __enter__(self):
            return self

        def __exit__(self, *_args: object) -> None:
            pass

        def submit(self, *_args: object) -> SimpleNamespace:
            def result(*, timeout: float) -> str:
                assert timeout == 30
                if phase == "readiness":
                    raise TimeoutError("target did not report ready")
                return json.dumps({"hwnd": 10, "pid": 123, "apartment": "STA"})

            return SimpleNamespace(result=result)

    monkeypatch.setattr(runner.subprocess, "Popen", lambda *_args, **_kwargs: Target())
    monkeypatch.setattr(concurrent.futures, "ThreadPoolExecutor", Reader)
    monkeypatch.setattr(
        runner,
        "_DocumentNativeWindows",
        lambda: SimpleNamespace(
            close=lambda: None,
            owner=lambda _hwnd: 123,
            windows=lambda: [{"hwnd": 10, "pid": 123, "visible": True}],
            user32=SimpleNamespace(SendMessageTimeoutW=lambda *_args: 1),
            close_new_document=lambda *_args: False,
        ),
    )
    with (
        pytest.raises(TimeoutError) as failure,
        _owned_native_uia_window(["owned-synthetic-fixture"]),
    ):
        raise TimeoutError("observer did not finish")
    assert str(failure.value) == (
        "target did not report ready" if phase == "readiness" else "observer did not finish"
    )
    assert any("UIA_TARGET_STAGE assemblies begin" in note for note in failure.value.__notes__)
    output = capsys.readouterr().out
    assert "UIA_TARGET_STAGE assemblies begin" in output
    if phase == "observer":
        assert str(failure.value) == "observer did not finish"
        assert any("UIA_TARGET cleanup failed" in note for note in failure.value.__notes__)
        assert "failure pump owned=True responded=True" in output


def _native_edit_fixture_command(startup_delay_ms: int = 0, mode: str = "single") -> list[str]:
    target = r"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
[Console]::Error.WriteLine(('UIA_TARGET_STAGE assemblies begin utc=' + [DateTime]::UtcNow.ToString('o')))
Add-Type -AssemblyName System.Windows.Forms
[Console]::Error.WriteLine(('UIA_TARGET_STAGE assemblies end utc=' + [DateTime]::UtcNow.ToString('o')))
$form = [Windows.Forms.Form]::new()
$edit = [Windows.Forms.TextBox]::new()
$edit.Multiline = $true
$edit.ReadOnly = $true
$edit.Text = "第一行 '引号' `"双引号`" 制表`t结尾`r`nsecond line"
$form.Controls.Add($edit)
EXTRA_CONTROLS
[Console]::Error.WriteLine(('UIA_TARGET_STAGE controls ready utc=' + [DateTime]::UtcNow.ToString('o')))
try {
    [Console]::Error.WriteLine(('UIA_TARGET_STAGE show begin utc=' + [DateTime]::UtcNow.ToString('o')))
    $form.Show()
    [Console]::Error.WriteLine(('UIA_TARGET_STAGE show end utc=' + [DateTime]::UtcNow.ToString('o')))
    $null = $form.BeginInvoke([Action]{
        [Console]::Error.WriteLine(('UIA_TARGET_STAGE ready callback begin utc=' + [DateTime]::UtcNow.ToString('o')))
        [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject @{
            hwnd = $form.Handle.ToInt64(); pid = $PID;
            apartment = [System.Threading.Thread]::CurrentThread.GetApartmentState().ToString()
        }))
        [Console]::Error.WriteLine(('UIA_TARGET_STAGE ready callback end utc=' + [DateTime]::UtcNow.ToString('o')))
    })
    [System.Threading.Thread]::Sleep(STARTUP_DELAY_MS)
    [Console]::Error.WriteLine(('UIA_TARGET_STAGE pump begin utc=' + [DateTime]::UtcNow.ToString('o')))
    [Windows.Forms.Application]::Run($form)
    [Console]::Error.WriteLine(('UIA_TARGET_STAGE pump end utc=' + [DateTime]::UtcNow.ToString('o')))
} finally { $form.Close(); $form.Dispose() }
""".replace("STARTUP_DELAY_MS", str(startup_delay_ms))
    extra = ""
    if mode == "multiple":
        extra = """
$second = [Windows.Forms.TextBox]::new()
$second.Top = 60
$second.Text = 'PRIVATE_SECOND_EDIT'
$form.Controls.Add($second)
"""
    elif mode == "absent":
        target = target.replace("$form.Controls.Add($edit)", "")
    target = target.replace("EXTRA_CONTROLS", extra)
    return [
        "powershell.exe",
        "-Sta",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        base64.b64encode(target.encode("utf-16-le")).decode("ascii"),
    ]


@pytest.mark.skipif(runner.os.name != "nt", reason="Windows UIA provider initialization")
@pytest.mark.parametrize("startup_delay_ms", [0, 6000])
def test_native_document_provider_reads_owned_edit_with_precompiled_observer(
    monkeypatch: pytest.MonkeyPatch, startup_delay_ms: int
) -> None:
    # Preparation builds current sources once; it never launches/prewarms the observer.
    runner._prepare_native_document_observer()
    run = subprocess.run
    captured = {}

    def observe(command, **kwargs):
        assert command == [str(runner.NATIVE_DOCUMENT_OBSERVER_EXE), str(hwnd)]
        assert kwargs["timeout"] == 5
        assert kwargs["check"] is True
        assert kwargs["creationflags"] == subprocess.CREATE_NO_WINDOW
        started = runner.time.monotonic()
        try:
            result = run(command, **kwargs)
        except subprocess.TimeoutExpired as error:
            stderr = error.stderr
            if isinstance(stderr, bytes):
                stderr = stderr.decode("utf-8", errors="replace")
            error.add_note(f"UIA timeout stages:\n{(stderr or '')[-4096:]}")
            raise
        captured.update(stdout=result.stdout, stderr=result.stderr)
        print(
            f"UIA_OBSERVER elapsedMs={(runner.time.monotonic() - started) * 1000:.3f} exit={result.returncode}"
        )
        print(result.stderr)
        return result

    with _owned_native_uia_window(_native_edit_fixture_command(startup_delay_ms)) as (native, hwnd):
        with monkeypatch.context() as patch:
            patch.setattr(runner.subprocess, "run", observe)
            documents = native.document_text(hwnd)
        assert len(documents) == 1
        assert isinstance(documents[0]["name"], str)
        assert documents[0]["text"] == "第一行 '引号' \"双引号\" 制表\t结尾\r\nsecond line"
        frame = captured["stdout"]
        assert frame.startswith("VIBETABLE_UIA1\t")
        assert frame.count("\t") == 2
        assert "\n" not in frame
        assert "\r" not in frame
        assert runner._UIA_FRAME_PATTERN.fullmatch(frame)
        for stage in ("document-query end", "encode begin", "encode end", "output end"):
            assert f"UIA_STAGE {stage}" in captured["stderr"]
        begin = next(
            line for line in captured["stderr"].splitlines() if "UIA_STAGE observer begin" in line
        )
        assert "utc=" in begin
        assert "apartment=MTA" in begin
        tabs = next(
            line for line in captured["stderr"].splitlines() if "UIA_STAGE tab-query end" in line
        )
        assert tabs.endswith("count=0")


@pytest.mark.skipif(runner.os.name != "nt", reason="Windows UIA owned rejection fixture")
@pytest.mark.parametrize("mode", ["multiple", "absent"])
def test_native_document_observer_rejects_ambiguous_or_absent_owned_provider(mode: str) -> None:
    runner._prepare_native_document_observer()
    with _owned_native_uia_window(_native_edit_fixture_command(mode=mode)) as (native, hwnd):
        if mode == "multiple":
            with pytest.raises(subprocess.CalledProcessError) as caught:
                native.document_text(hwnd)
            assert caught.value.returncode == 1
            assert caught.value.stdout == ""
            assert "UIA_DOCUMENT_COUNT expected=1 actual=2" in caught.value.stderr
            assert "read-text begin" not in caught.value.stderr
            assert "PRIVATE_SECOND_EDIT" not in caught.value.stderr
        else:
            with pytest.raises(subprocess.TimeoutExpired) as timed:
                native.document_text(hwnd)
            assert timed.value.timeout == 5
            assert not timed.value.stdout
            stderr = timed.value.stderr
            if isinstance(stderr, bytes):
                stderr = stderr.decode("utf-8", errors="replace")
            assert "UIA_STAGE document-query begin" in (stderr or "")
            assert "UIA_STAGE document-query end" not in (stderr or "")


@pytest.fixture(scope="module")
def native_value_only_fixture() -> Path:
    if runner.os.name != "nt":
        pytest.skip("Windows UIA ValuePattern fixture")
    directory = runner.ROOT / "build/qa/native-uia-observer-fixture"
    directory.mkdir(parents=True, exist_ok=True)
    project = directory / "ValueOnlyFixture.csproj"
    project.write_text(
        """<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType><TargetFramework>net10.0-windows</TargetFramework>
    <UseWPF>true</UseWPF><ImplicitUsings>enable</ImplicitUsings><Nullable>enable</Nullable>
    <TreatWarningsAsErrors>true</TreatWarningsAsErrors><PlatformTarget>x64</PlatformTarget>
    <RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>
  </PropertyGroup>
</Project>
""",
        encoding="utf-8",
    )
    (directory / "Program.cs").write_text(
        """using System.Windows;
using System.Windows.Controls;
using System.Windows.Automation;
using System.Windows.Automation.Peers;
using System.Windows.Automation.Provider;
using System.Windows.Interop;

internal static class Program
{
    [STAThread]
    public static void Main(string[] args)
    {
        var application = new Application();
        var panel = new StackPanel();
        var emptyBounds = new EmptyBoundsButton { Width = 120, Height = 32, Content = "空边界" };
        var clickable = new Button { Width = 120, Height = 32, Content = "可点击" };
        AutomationProperties.SetAutomationId(emptyBounds, "plugin-empty-bounds");
        AutomationProperties.SetAutomationId(clickable, "plugin-clickable");
        panel.Children.Add(new ValueOnlyElement());
        panel.Children.Add(emptyBounds);
        panel.Children.Add(clickable);
        var window = new Window { Width = 400, Height = 300, Content = panel };
        ComboBox? modelCombo = null;
        if (args is ["--model-combo"])
        {
            AutomationProperties.SetAutomationId(window, "PluginModelWindow");
            modelCombo = new ComboBox { Width = 220, Height = 30 };
            AutomationProperties.SetAutomationId(modelCombo, "PluginModelTable_people");
            modelCombo.Items.Add("实际模型表一");
            modelCombo.Items.Add("实际模型表二");
            modelCombo.SelectedIndex = 1;
            panel.Children.Add(modelCombo);
        }
        window.Loaded += (_, _) => window.Dispatcher.BeginInvoke(new Action(() =>
        {
            if (modelCombo is not null) modelCombo.Focus();
            Console.WriteLine(System.Text.Json.JsonSerializer.Serialize(new {
                hwnd = new WindowInteropHelper(window).Handle.ToInt64(),
                pid = Environment.ProcessId, apartment = "STA"
            }));
        }));
        application.Run(window);
    }
}

internal sealed class ValueOnlyElement : FrameworkElement
{
    public ValueOnlyElement() { Width = 300; Height = 100; }
    protected override AutomationPeer OnCreateAutomationPeer() => new ValueOnlyPeer(this);
}

internal sealed class ValueOnlyPeer(FrameworkElement owner) : FrameworkElementAutomationPeer(owner), IValueProvider
{
    protected override AutomationControlType GetAutomationControlTypeCore() => AutomationControlType.Edit;
    protected override string GetClassNameCore() => "ValueOnlyFixture";
    protected override string GetNameCore() => "VALUE_ONLY_FIXTURE";
    public override object? GetPattern(PatternInterface patternInterface) => patternInterface == PatternInterface.Value ? this : null;
    public bool IsReadOnly => true;
    public string Value => "PRIVATE_VALUE_ONLY" + new string('x', 4079);
    public void SetValue(string value) => throw new InvalidOperationException();
}

// A plugin- prefixed WPF button whose peer reports an Empty bounding rect:
// a control without usable on-screen geometry, as UIA exposes it.
internal sealed class EmptyBoundsButton : Button
{
    protected override AutomationPeer OnCreateAutomationPeer() => new EmptyBoundsButtonPeer(this);
}

internal sealed class EmptyBoundsButtonPeer(EmptyBoundsButton owner) : ButtonAutomationPeer(owner)
{
    protected override Rect GetBoundingRectangleCore() => Rect.Empty;
}
""",
        encoding="utf-8",
    )
    output = directory / "output"
    dotnet = runner._resolve_executable("dotnet", repo_root=runner.ROOT)
    for command in (
        [
            dotnet,
            "restore",
            str(project),
            "--use-lock-file",
            "--artifacts-path",
            str(directory / "artifacts"),
        ],
        [
            dotnet,
            "build",
            str(project),
            "--configuration",
            "Release",
            "--no-restore",
            "--artifacts-path",
            str(directory / "artifacts"),
            "--output",
            str(output),
        ],
    ):
        try:
            subprocess.run(
                command,
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=True,
                timeout=120,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        except subprocess.CalledProcessError as error:
            error.add_note(error.stdout + error.stderr)
            raise
    return output / "ValueOnlyFixture.exe"


def test_native_document_observer_rejects_over_limit_value_pattern(
    native_value_only_fixture: Path, tmp_path: Path
) -> None:
    runner._prepare_native_document_observer()
    runner._prepare_native_uia_observer()
    with _owned_native_uia_window([str(native_value_only_fixture)]) as (native, hwnd):
        with pytest.raises(subprocess.CalledProcessError) as caught:
            native.document_text(hwnd)
        error = caught.value
        assert error.returncode == 1
        assert error.stdout == ""
        assert "UIA_STAGE pattern end" in error.stderr
        assert "kind=value" in error.stderr
        assert "UIA_OBSERVER_ERROR UIA_TEXT_LIMIT" in error.stderr
        assert "PRIVATE_VALUE_ONLY" not in error.stderr
        assert "VALUE_ONLY_FIXTURE" not in error.stderr
        assert "output end" not in error.stderr
        # The same real WPF window verifies the plugin-chrome observer's full
        # ordered stage timeline (entry boundaries, root, tree, capture,
        # serialize) with monotonic elapsedMs and no private content.
        chrome_png = tmp_path / "plugin-chrome-stages.png"
        chrome = subprocess.run(
            [
                str(runner.NATIVE_UIA_OBSERVER_EXE),
                "--screenshot",
                str(hwnd),
                str(chrome_png),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=True,
            timeout=5,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        assert {button["id"] for button in json.loads(chrome.stdout)["buttons"]} == {
            "plugin-empty-bounds",
            "plugin-clickable",
        }
        names, elapsed = _uia_stage_timeline(chrome.stderr)
        assert names == [
            *_PLUGIN_CHROME_ENTRY_STAGES,
            "plugin-capture begin",
            "plugin-pixels end",
            "plugin-capture end",
            "plugin-serialize begin",
            "plugin-properties end",
            "plugin-json end",
            "plugin-serialize end",
        ]
        assert len(elapsed) == len(names) - 1
        assert elapsed == sorted(elapsed)
        for secret in ("PRIVATE_VALUE_ONLY", "VALUE_ONLY_FIXTURE", "空边界", "可点击"):
            assert secret not in chrome.stderr
        assert chrome_png.read_bytes()[:8] == b"\x89PNG\r\n\x1a\n"


def test_native_model_combo_observer_reads_real_selection_and_popup_options(
    native_value_only_fixture: Path,
) -> None:
    if runner.os.environ.get("GITHUB_ACTIONS") != "true" or runner.os.environ.get("CI") != "true":
        pytest.skip("real model ComboBox observation requires the controlled GitHub CI runner")
    runner._prepare_native_uia_observer()
    with _owned_native_uia_window([str(native_value_only_fixture), "--model-combo"]) as (
        native,
        hwnd,
    ):

        def observe(timeout: float):
            result = subprocess.run(
                [str(runner.NATIVE_UIA_OBSERVER_EXE), "--buttons", str(hwnd)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=True,
                timeout=timeout,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
            value = json.loads(result.stdout)
            assert value["automationId"] == "PluginModelWindow"
            assert value["hwnd"] == hwnd
            assert value["pid"] == native.owner(hwnd)
            assert len(value["combos"]) == 1
            assert value["combos"][0]["id"] == "PluginModelTable_people"
            return value

        observation = observe(5)
        combo = observation["combos"][0]
        assert combo["expanded"] is False
        assert combo["selected"] == "实际模型表二"
        native.foreground(hwnd, observation["pid"])
        active = observe(5)
        assert active["pid"] == observation["pid"]
        combo = active["combos"][0]
        assert combo["enabled"] is True
        assert combo["focused"] is True
        assert native.owner(hwnd) == observation["pid"]
        assert int(native.user32.GetForegroundWindow() or 0) == hwnd
        from tests.e2e.plugin_application_native import _send_input

        # Open only after the fixture's exact root passed the single-window handshake.
        _send_input(native, vkeys=[0x73])
        deadline = runner.time.monotonic() + 5
        while True:
            remaining = deadline - runner.time.monotonic()
            assert remaining > 0, "owned ComboBox popup did not become observable"
            observation = observe(remaining)
            combo = observation["combos"][0]
            if (
                combo["expanded"]
                and len(combo["choices"]) == 2
                and all(
                    not item["offscreen"] and item["width"] > 0 and item["height"] > 0
                    for item in combo["choices"]
                )
            ):
                break
            runner.time.sleep(min(0.05, max(0, deadline - runner.time.monotonic())))
        assert {item["name"] for item in combo["choices"]} == {"实际模型表一", "实际模型表二"}
        assert all(item["pid"] == observation["pid"] for item in combo["choices"])
        assert all(item["width"] > 0 and item["height"] > 0 for item in combo["choices"])


@pytest.mark.parametrize("foreign", [False, True])
def test_model_combo_fixture_opens_popup_after_exact_root_check(monkeypatch, foreign):
    from tests.e2e import plugin_application_native

    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    state = {"verified": False, "opened": False, "reads": 0, "owner": 7}
    native = SimpleNamespace(
        owner=lambda _hwnd: state["owner"],
        user32=SimpleNamespace(GetForegroundWindow=lambda: 8),
    )

    def foreground(hwnd, pid):
        assert (hwnd, pid) == (8, 7)
        if foreign:
            state["owner"] = 9

    native.foreground = foreground

    @contextmanager
    def window(_command):
        assert state["opened"] is False
        state["verified"] = True
        yield native, 8

    def read(*_args, **_kwargs):
        state["reads"] += 1
        expanded = state["opened"] and state["reads"] >= 5
        return SimpleNamespace(
            stdout=json.dumps(
                {
                    "automationId": "PluginModelWindow",
                    "hwnd": 8,
                    "pid": 7,
                    "combos": [
                        {
                            "id": "PluginModelTable_people",
                            "enabled": True,
                            "focused": True,
                            "expanded": expanded,
                            "selected": "实际模型表二",
                            "choices": [
                                {
                                    "name": name,
                                    "pid": 7,
                                    "offscreen": False,
                                    "width": 20,
                                    "height": 20,
                                }
                                for name in ("实际模型表一", "实际模型表二")
                            ]
                            if expanded
                            else [],
                        }
                    ],
                }
            )
        )

    def send(_native, *, vkeys):
        assert state["verified"] is True
        assert state["reads"] == 2
        assert vkeys == [0x73]
        state["opened"] = True

    monkeypatch.setattr(runner, "_prepare_native_uia_observer", lambda: None)
    monkeypatch.setattr(f"{__name__}._owned_native_uia_window", window)
    monkeypatch.setattr(subprocess, "run", read)
    monkeypatch.setattr(plugin_application_native, "_send_input", send)
    monkeypatch.setattr(runner.time, "sleep", lambda _seconds: None)
    if foreign:
        with pytest.raises(AssertionError):
            test_native_model_combo_observer_reads_real_selection_and_popup_options(
                Path("mock-only")
            )
        assert state["opened"] is False
    else:
        test_native_model_combo_observer_reads_real_selection_and_popup_options(Path("mock-only"))
        assert state["opened"] is True
        assert state["reads"] == 5


def _uia_stage_timeline(stderr: str) -> tuple[list[str], list[int]]:
    """Observer stage names in emission order, with elapsedMs when present."""
    names: list[str] = []
    elapsed: list[int] = []
    for line in (stderr or "").splitlines():
        if not line.startswith("UIA_STAGE "):
            continue
        content = line[len("UIA_STAGE ") :]
        if " elapsedMs=" in content:
            name, rest = content.split(" elapsedMs=", 1)
            names.append(name)
            elapsed.append(int(rest.split(maxsplit=1)[0]))
        else:
            names.append(content)
    return names, elapsed


# Entry boundaries from Main into the plugin-chrome path: a hung S48
# --screenshot must be locatable before plugin-root, too.
_PLUGIN_CHROME_ENTRY_STAGES = [
    "managed entered",
    "observer begin",
    "plugin-dispatch begin",
    "plugin-method entered",
    "plugin-hwnd parsed",
    "plugin-dpi begin",
    "plugin-dpi end",
    "plugin-encoding begin",
    "plugin-encoding end",
    "plugin-root begin",
    "plugin-element end",
    "plugin-root end",
    "plugin-tree begin",
    "plugin-tree end",
]


def test_native_plugin_chrome_observer_projects_empty_button_bounds(
    native_value_only_fixture: Path,
) -> None:
    """Empty UIA button bounds must remain serializable without granting input."""
    runner._prepare_native_uia_observer()
    with _owned_native_uia_window([str(native_value_only_fixture)]) as (native, hwnd):
        chrome = subprocess.run(
            [str(runner.NATIVE_UIA_OBSERVER_EXE), "--buttons", str(hwnd)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
            timeout=5,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        assert chrome.returncode == 0, chrome.stderr
        for secret in ("PRIVATE_VALUE_ONLY", "VALUE_ONLY_FIXTURE", "空边界", "可点击"):
            assert secret not in chrome.stderr
        names, elapsed = _uia_stage_timeline(chrome.stderr)
        assert names == [
            *_PLUGIN_CHROME_ENTRY_STAGES,
            "plugin-serialize begin",
            "plugin-properties end",
            "plugin-json end",
            "plugin-serialize end",
        ]
        assert len(elapsed) == len(names) - 1
        assert elapsed == sorted(elapsed)
        observation = json.loads(chrome.stdout)
        assert observation["hwnd"] == hwnd
        assert observation["pid"] == native.owner(hwnd)
        assert 0 < observation["width"] < 8192
        assert 0 < observation["height"] < 8192
        buttons = {button["id"]: button for button in observation["buttons"]}
        assert set(buttons) == {"plugin-empty-bounds", "plugin-clickable"}
        empty = buttons["plugin-empty-bounds"]
        assert (empty["x"], empty["y"], empty["width"], empty["height"]) == (0, 0, 0, 0)
        clickable = buttons["plugin-clickable"]
        assert 0 < clickable["width"] < 8192
        assert 0 < clickable["height"] < 8192
        assert clickable["enabled"] is True
        for button in buttons.values():
            assert button["pid"] == observation["pid"]
            assert isinstance(button["focused"], bool)
            assert button["name"]


@pytest.mark.parametrize(
    "network_case", ["clean", "missing", "errors", "remote", "unsampled", "incomplete"]
)
def test_source_migration_requires_completed_local_process_network_evidence(
    monkeypatch, tmp_path: Path, network_case: str
) -> None:
    scenario = runner.Scenario(
        id="35-data-io-interoperability", title="source migration", requirement="offline attachment"
    )
    package = tmp_path / "package"
    package.mkdir()
    (package / "host.exe").write_bytes(b"host")
    (package / "publish-layout.json").write_text(
        json.dumps({"launch": {"host": "host.exe"}}), encoding="utf-8"
    )
    scope = _FakeScope()
    scope.root = _SuccessfulRoot()
    monkeypatch.setattr(runner, "_launch_host_process", lambda *_args, **_kwargs: scope)
    monkeypatch.setattr(runner, "_wait_for_cdp", lambda *_args: None)
    _stub_cdp_owner_capture(monkeypatch)
    monkeypatch.setattr(runner, "_wait_for_readiness", lambda *_args: {"ready": True})
    monkeypatch.setattr(
        runner,
        "_request_normal_exit",
        lambda *_args, **_kwargs: {
            "normalExitRequested": True,
            "hostExitCode": 0,
            "membersAfterExit": [],
            "portsReleased": True,
            "errors": [],
            "status": "passed",
        },
    )

    def successful_node(
        _command: list[str],
        *,
        scenario_dir: Path,
        local_data: Path,
        host_scope: Any,
        process_network: dict[str, Any] | None = None,
        measure_diff_worker: bool = False,
    ) -> tuple[int, str, str]:
        del local_data, host_scope, measure_diff_worker
        assert process_network is not None, "the real Host scope must be monitored for scenario 35"
        (scenario_dir / f"{scenario.id}-result.json").write_text(
            json.dumps({"scenario": scenario.id, "status": "passed"}), encoding="utf-8"
        )
        report = {
            "status": "completed",
            "samples": 1,
            "errors": [],
            "unexpectedProductNonLoopback": [],
        }
        if network_case == "errors":
            report["errors"] = ["TCP observation unavailable"]
        elif network_case == "remote":
            report["unexpectedProductNonLoopback"] = [{"processName": "VibeTable.Sidecar"}]
        elif network_case == "unsampled":
            report["samples"] = 0
        elif network_case == "incomplete":
            report["status"] = "monitoring"
        if network_case != "missing":
            (scenario_dir / "process-network-observations.json").write_text(
                json.dumps(report), encoding="utf-8"
            )
        return 0, "", ""

    monkeypatch.setattr(runner, "_run_node_runner", successful_node)
    result = runner.run_scenario(
        scenario, package_root=package, evidence_root=tmp_path / "evidence", node="node"
    )
    assert result["status"] == ("passed" if network_case == "clean" else "failed")
    if network_case == "clean":
        assert result["processNetwork"]["status"] == "completed"
        assert result["processNetwork"]["unexpectedProductNonLoopback"] == []
    else:
        assert result["error"]["code"] == "PROCESS_NETWORK_OBSERVATION_FAILED"


@pytest.mark.skipif(runner.os.name != "nt", reason="Windows atomic control publication contract")
def test_document_native_request_slot_is_consumed_before_the_next_rename(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The driver must consume the native request slot before Node renames.

    The Node journey publishes each request by renaming a complete ``.tmp``
    onto ``file-document-native-request.json`` (fs.rename == MoveFileExW) only
    AFTER awaiting the previous requestId's ack. The runner therefore deletes
    the consumed slot before handling; the next rename then targets a
    NONEXISTENT file. Keeping the stale slot would make the rename race the
    runner's next plain read handle — on Windows MoveFileExW cannot replace an
    open destination regardless of share flags, the real EPERM from CI
    37239042992 scenario 42.

    A fake node process (no real UI) drives exactly two requests — copy then
    cancel — with same-id acks observed from the real ``_write_json_atomic``
    ack file. The single real ``os.replace`` is interleaved at the runner's
    next actual ``Path.open`` of the request slot, mirroring the worst-case
    Node rename instant.
    """
    import os

    scenario_dir = tmp_path / "scenario"
    scenario_dir.mkdir()
    controls_dir = tmp_path / "controls"
    controls_dir.mkdir()
    request_slot = scenario_dir / "file-document-native-request.json"
    cancel_tmp = scenario_dir / "file-document-native-request.json.tmp"
    ack_file = scenario_dir / "file-document-native-result.json"
    copy_request = {"requestId": "copy-1", "action": "copy", "source": "a", "target": "b"}
    cancel_request = {"requestId": "cancel-1", "action": "cancel"}
    request_slot.write_text(json.dumps(copy_request), encoding="utf-8")
    cancel_tmp.write_text(json.dumps(cancel_request), encoding="utf-8")

    handled: list[dict[str, object]] = []

    def fake_native_handler(request: dict[str, object], **_kwargs: object) -> dict[str, object]:
        # Record only; assertions happen at the end so the interleaved old
        # driver's real failure is observed instead of short-circuited.
        handled.append(
            {
                "requestId": request.get("requestId"),
                "action": request.get("action"),
                "slotPresent": request_slot.exists(),
            }
        )
        return {
            "requestId": request.get("requestId"),
            "status": "completed",
            "action": request.get("action"),
        }

    monkeypatch.setattr(runner, "_handle_document_native_request", fake_native_handler)

    class _FakeNodeProcess:
        """poll() four times: three loop iterations, then exit code 0."""

        def __init__(self) -> None:
            self._polls = 0
            self.returncode: int | None = None
            self.acked: list[str] = []

        def poll(self) -> int | None:
            self._polls += 1
            try:
                ack = json.loads(ack_file.read_text(encoding="utf-8"))
            except OSError, json.JSONDecodeError:
                ack = None
            ack_id = ack.get("requestId") if isinstance(ack, dict) else None
            if isinstance(ack_id, str) and ack_id not in self.acked:
                # Same requestId is kept in the ack file; only marked as sent.
                # The real producer exits only after its current id was acked,
                # so every poll records an existing ack BEFORE deciding exit.
                self.acked.append(ack_id)
            if self._polls > 3:
                self.returncode = 0
                return 0
            return None

        def communicate(self, timeout: float = 10) -> tuple[str, str]:
            return "", ""

        def kill(self) -> None:
            raise AssertionError("fake node process was killed")

    node = _FakeNodeProcess()
    monkeypatch.setattr(runner.subprocess, "Popen", lambda *_args, **_kwargs: node)

    replace_attempts: list[dict[str, object]] = []
    intercepted = False
    original_open = runner.Path.open

    def opened(path: Path, *args: object, **kwargs: object) -> object:
        nonlocal intercepted
        if path != request_slot or intercepted or not node.acked:
            return original_open(path, *args, **kwargs)
        intercepted = True
        try:
            stream = original_open(path, *args, **kwargs)
        except FileNotFoundError:
            # Post-fix contract: the consumed slot no longer exists. Publish
            # the next request with one REAL replace onto the nonexistent
            # target (atomic publication), then re-raise so this poll reads
            # nothing and the next loop iteration handles the cancel request.
            try:
                os.replace(cancel_tmp, request_slot)
                replace_attempts.append({"replacedOnto": "missing", "succeeded": True})
            except OSError as failure:
                replace_attempts.append(
                    {
                        "replacedOnto": "missing",
                        "succeeded": False,
                        "error": repr(failure),
                    }
                )
            raise
        # Pre-fix driver: the stale slot still exists and this plain read
        # handle is open — the Node rename races exactly this instant.
        try:
            os.replace(cancel_tmp, request_slot)
            replace_attempts.append({"replacedOnto": "existing", "succeeded": True})
        except OSError as failure:
            replace_attempts.append(
                {
                    "replacedOnto": "existing",
                    "succeeded": False,
                    "winError": getattr(failure, "winerror", None),
                }
            )
        return stream

    monkeypatch.setattr(runner.Path, "open", opened)

    code, stdout, stderr = runner._run_node_runner(
        [
            "node",
            "--controls-dir",
            str(controls_dir),
            "--scenario",
            "42-file-document-native-operations",
        ],
        scenario_dir=scenario_dir,
        local_data=tmp_path / "local-data",
        host_scope=SimpleNamespace(),
    )

    assert (code, stdout, stderr) == (0, "", "")
    # Exactly one real os.replace, and only onto the CONSUMED (missing) slot.
    # The pre-fix driver records the genuine WinError 5 replace failure over
    # its own open read handle here — the CI EPERM — not a missing symbol.
    assert replace_attempts == [{"replacedOnto": "missing", "succeeded": True}]
    # Both requests handled exactly once, in order, with the slot already
    # consumed at handler time.
    assert handled == [
        {"requestId": "copy-1", "action": "copy", "slotPresent": False},
        {"requestId": "cancel-1", "action": "cancel", "slotPresent": False},
    ]
    # Acks were observed for each id in order (same-id ack files kept).
    assert node.acked == ["copy-1", "cancel-1"]
    # The published request and its tmp are gone: nothing left to collide.
    assert not request_slot.exists()
    assert not cancel_tmp.exists()


def test_document_native_request_slot_delete_failure_propagates_before_handling(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A failing slot deletion must fail the driver before any handling."""
    scenario_dir = tmp_path / "scenario"
    scenario_dir.mkdir()
    controls_dir = tmp_path / "controls"
    controls_dir.mkdir()
    request_slot = scenario_dir / "file-document-native-request.json"
    request_slot.write_text(json.dumps({"requestId": "copy-1", "action": "copy"}), encoding="utf-8")

    handled: list[dict[str, object]] = []

    def fake_native_handler(request: dict[str, object], **_kwargs: object) -> dict[str, object]:
        handled.append({"requestId": request.get("requestId")})
        return {"requestId": request.get("requestId"), "status": "completed"}

    monkeypatch.setattr(runner, "_handle_document_native_request", fake_native_handler)

    class _FakeNodeProcess:
        """poll() three times: two bounded loop iterations, then exit code 0."""

        def __init__(self) -> None:
            self._polls = 0
            self.returncode: int | None = None

        def poll(self) -> int | None:
            self._polls += 1
            if self._polls > 2:
                self.returncode = 0
                return 0
            return None

        def communicate(self, timeout: float = 10) -> tuple[str, str]:
            return "", ""

        def kill(self) -> None:
            raise AssertionError("fake node process was killed")

    monkeypatch.setattr(runner.subprocess, "Popen", lambda *_args, **_kwargs: _FakeNodeProcess())

    original_unlink = runner.Path.unlink

    def failing_unlink(path: Path, *args: object, **kwargs: object) -> None:
        # Precisely the owned request slot; every other unlink stays real.
        if path == request_slot:
            raise PermissionError(5, "simulated slot delete failure")
        return original_unlink(path, *args, **kwargs)

    monkeypatch.setattr(runner.Path, "unlink", failing_unlink)

    with pytest.raises(PermissionError, match="simulated slot delete failure"):
        runner._run_node_runner(
            [
                "node",
                "--controls-dir",
                str(controls_dir),
                "--scenario",
                "42-file-document-native-operations",
            ],
            scenario_dir=scenario_dir,
            local_data=tmp_path / "local-data",
            host_scope=SimpleNamespace(),
        )
    # No handler ran and no ack was published: deletion is a hard precondition.
    assert handled == []
    assert not (scenario_dir / "file-document-native-result.json").exists()


@pytest.mark.parametrize("node_raises", [False, True])
def test_plugin_contrast_cleanup_failure_preserves_original_node_error(
    tmp_path, monkeypatch, node_raises
):
    from tests.e2e import plugin_application_native as native

    scenario = "49-plugin-application-security"
    primary = {"code": "SCENARIO_FAILED", "message": "original contrast assertion"}
    if not node_raises:
        (tmp_path / f"{scenario}-result.json").write_text(
            json.dumps({"status": "failed", "error": primary})
        )

    def guarded(*_args, **_kwargs):
        if node_raises:
            raise RuntimeError("node failed before result")
        return (1, "node failed", "")

    monkeypatch.setattr(runner, "_run_node_runner_guarded", guarded)

    def restore(**_kwargs):
        raise OSError("restore failed")

    monkeypatch.setattr(native, "restore_system_contrast", restore)
    with pytest.raises(OSError, match="restore failed"):
        runner._run_node_runner(
            ["node", "--scenario", scenario],
            scenario_dir=tmp_path,
            local_data=tmp_path,
            host_scope=SimpleNamespace(),
        )
    cleanup = json.loads((tmp_path / "plugin-contrast-cleanup.json").read_text())
    assert cleanup["status"] == "failed"
    assert cleanup["error"] == "restore failed"
    assert cleanup["primaryError"] == (
        {"name": "RuntimeError", "message": "node failed before result"} if node_raises else primary
    )


@pytest.mark.parametrize(
    "mode",
    [
        "root",
        "foreign",
        "null",
        "owner",
        "denied",
        "hung",
        "sync-budget",
        "request-budget",
        "activation-budget",
    ],
)
def test_native_foreground_null_observation_shares_budget_and_keeps_fail_closed(
    mode: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = [0.0]
    current = [20]
    calls: list[tuple[str, int]] = []
    samples = [0]
    owner = [100]

    def foreground() -> int:
        value = current[0]
        if value == 0:
            samples[0] += 1
            if samples[0] > 1 and mode in {"root", "foreign"}:
                current[0] = 10 if mode == "root" else 30
                value = current[0]
        return value

    def activate(hwnd: int) -> bool:
        calls.append(("activate", hwnd))
        if mode == "activation-budget":
            clock[0] = 1.5
        return mode != "denied"

    def synchronize(*args: object) -> bool:
        assert isinstance(args[5], int)
        calls.append(("synchronize", args[5]))
        current[0] = 0
        if mode == "owner":
            owner[0] = 200
        if mode in {"sync-budget", "activation-budget"}:
            clock[0] = 1.9
        return mode != "hung"

    native = runner._DocumentNativeWindows.__new__(runner._DocumentNativeWindows)
    native.user32 = SimpleNamespace(
        GetForegroundWindow=foreground,
        SetForegroundWindow=activate,
        SendMessageTimeoutW=synchronize,
    )
    native.owner = lambda hwnd: owner[0] if hwnd == 10 else 300
    monkeypatch.setattr(runner.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(
        runner.time, "sleep", lambda seconds: clock.__setitem__(0, clock[0] + seconds)
    )
    deadline = 0.03 if mode == "request-budget" else 15.0
    if mode == "root":
        native.foreground(10, 100, settle_deadline=deadline)
        assert native.foreground_observation["afterHwnd"] == 10
        assert native.foreground_observation["hostOwnerPid"] == 100
    else:
        with pytest.raises((OSError, ValueError)):
            native.foreground(10, 100, settle_deadline=deadline)
    assert [name for name, _ in calls].count("activate") == 1
    if mode == "denied":
        assert calls == [("activate", 10)]
    else:
        assert calls == [
            ("activate", 10),
            (
                "synchronize",
                30 if mode == "request-budget" else 500 if mode == "activation-budget" else 2000,
            ),
        ]
    assert clock[0] <= min(deadline, 2.0)
    if mode in {"null", "sync-budget", "request-budget", "activation-budget"}:
        assert clock[0] == min(deadline, 2.0)
        assert native.foreground_observation["afterHwnd"] == 0
    if mode == "foreign":
        assert clock[0] == 0.05
        assert native.foreground_observation["afterHwnd"] == 30
    if mode == "owner":
        assert clock[0] == 0
        assert native.foreground_observation["hostOwnerPid"] == 200


@pytest.mark.parametrize("expired", [False, True])
def test_native_foreground_settling_requires_accepted_activation_and_live_budget(
    expired: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = []
    samples = iter([20 if expired else 10, 0, 10])
    native = runner._DocumentNativeWindows.__new__(runner._DocumentNativeWindows)
    native.user32 = SimpleNamespace(
        GetForegroundWindow=lambda: next(samples),
        SetForegroundWindow=lambda hwnd: calls.append(hwnd) or True,
    )
    native.owner = lambda _hwnd: 100
    monkeypatch.setattr(runner.time, "monotonic", lambda: 10.0)
    monkeypatch.setattr(
        runner.time, "sleep", lambda _seconds: pytest.fail("no accepted activation")
    )
    with pytest.raises(
        OSError,
        match=r"packaged Host (foreground synchronization deadline expired|cannot become the foreground input owner)",
    ):
        native.foreground(10, 100, settle_deadline=10.0 if expired else 25.0)
    assert calls == []


def _plugin_records_schema_from_migration() -> tuple[tuple[str, str], ...]:
    """The real Go-owned columns, parsed live from the PocketBase migration."""
    source = (
        runner.ROOT / "sidecar" / "migrations" / "2026092601_plugin_shared_state.go"
    ).read_text(encoding="utf-8")
    fields = source.split('name: "vibetable_plugin_records"', 1)[1].split("uniqueGroups", 1)[0]
    columns: list[tuple[str, str]] = [("id", "TEXT PRIMARY KEY")]
    for part in fields.split('{name: "')[1:]:
        name = part.split('"', 1)[0]
        kind = part.split('kind: "', 1)[1].split('"', 1)[0]
        columns.append((name, "INTEGER" if kind == "number" else "TEXT"))
    return tuple(columns)


def test_legacy_plugin_fixture_schema_matches_the_pocketbase_migration() -> None:
    # The synthetic-fixture table below is derived from this real declaration,
    # so a helper writing columns the Go collection does not have (CI 4da:
    # created/updated) fails in these tests instead of only on CI, and any
    # future migration drift breaks here loudly.
    assert _plugin_records_schema_from_migration() == (
        ("id", "TEXT PRIMARY KEY"),
        ("kind", "TEXT"),
        ("project_key", "TEXT"),
        ("plugin_id", "TEXT"),
        ("item_key", "TEXT"),
        ("payload_json", "TEXT"),
        ("seq", "INTEGER"),
    )


def _closed_legacy_plugin_fixture(tmp_path: Path) -> tuple[Path, Path, dict[str, Any]]:
    approved = tmp_path / "persistent"
    workspace = approved / "workspace"
    data = workspace / ".vibetable/data"
    data.mkdir(parents=True)
    workspace_id = "11111111-2222-4111-8111-111111111111"
    (workspace / ".vibetable/workspace.json").write_text(
        json.dumps({"workspaceId": workspace_id}), encoding="utf-8"
    )
    with closing(sqlite3.connect(data / "data.db")) as connection, connection:
        columns = ",".join(
            f"{name} {kind}" for name, kind in _plugin_records_schema_from_migration()
        )
        connection.execute(f"CREATE TABLE vibetable_plugin_records ({columns})")
    controls = tmp_path / "seed/controls"
    controls.mkdir(parents=True)
    runner._prepare_retired_plugin_packages(controls, active=False)
    seed: dict[str, Any] = {
        "workspaceId": workspace_id,
        "lifecycle": {"status": "passed"},
        "legacyPackage": str(controls / "legacy-worker.vtplugin"),
    }
    return workspace, approved, seed


def test_retired_plugin_fixture_preserves_four_original_kinds_and_large_unknown_setting(
    tmp_path: Path,
) -> None:
    from backend.infrastructure.plugin_package import inspect_plugin_package

    workspace, approved, seed = _closed_legacy_plugin_fixture(tmp_path)
    metadata = runner._seed_retired_plugin(workspace, approved, seed)
    proof = json.loads((approved / "legacy-plugin-preservation.json").read_text(encoding="utf-8"))
    assert metadata["installationId"] == "legacy000000001"
    assert len(metadata["installationId"]) == 15
    assert {row["kind"] for row in proof["records"]} == {
        "installation",
        "revision",
        "setting",
        "audit",
    }
    installed = json.loads(proof["records"][0]["rawPayload"])
    assert installed["projectKey"] == "local:11111111222241118111111111111111"
    assert "installationId" not in installed
    settings = json.loads(proof["records"][2]["rawPayload"])
    assert settings["value"]["future"]["nested"] == [None, False, "保留"]
    assert len(proof["records"][2]["rawPayload"].encode()) > 256 * 1024
    original = Path(seed["legacyPackage"])
    assert inspect_plugin_package(original).manifest["$schema"] == "vibetable.plugin-manifest.v1"
    assert runner._verify_retired_plugin_preservation(workspace, approved) == {
        "recordCount": 4,
        "rawUnchanged": True,
        "originalPackageUnchanged": True,
    }


@pytest.mark.parametrize("change", ["setting", "audit", "package"])
def test_retired_plugin_preservation_proof_detects_reopen_side_effects(
    tmp_path: Path, change: str
) -> None:
    workspace, approved, seed = _closed_legacy_plugin_fixture(tmp_path)
    metadata = runner._seed_retired_plugin(workspace, approved, seed)
    if change == "package":
        (workspace / ".vibetable/data/state/plugin-packages" / metadata["packageName"]).write_bytes(
            b"changed"
        )
    else:
        with (
            closing(sqlite3.connect(workspace / ".vibetable/data/data.db")) as connection,
            connection,
        ):
            connection.execute(
                "UPDATE vibetable_plugin_records SET payload_json='{}' WHERE kind=?", (change,)
            )
    with pytest.raises(ValueError, match="changed while reopening or exporting"):
        runner._verify_retired_plugin_preservation(workspace, approved)


def test_retired_plugin_seed_requires_successful_owned_host_close(tmp_path: Path) -> None:
    workspace, approved, seed = _closed_legacy_plugin_fixture(tmp_path)
    seed["lifecycle"] = {"status": "failed"}
    with pytest.raises(ValueError, match="Host must close"):
        runner._seed_retired_plugin(workspace, approved, seed)
    with closing(sqlite3.connect(workspace / ".vibetable/data/data.db")) as connection:
        assert (
            connection.execute("SELECT COUNT(*) FROM vibetable_plugin_records").fetchone()[0] == 0
        )
    assert not (workspace / ".vibetable/data/state/plugin-packages").exists()


@pytest.mark.skipif(runner.os.name != "nt", reason="Windows Node-free Host acceptance environment")
def test_plugin_host_path_is_node_free_while_sdk_build_and_driver_keep_parent_environment(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    node = ensure_node(runner.ROOT)
    parent_path = str(node.parent) + runner.os.pathsep + runner.os.environ.get("PATH", "")
    monkeypatch.setenv("PATH", parent_path)
    assert runner.shutil.which("node") is not None
    scenario = runner.Scenario("47-plugin-surface-api", "surface", "Node-free Host")
    package = tmp_path / "package"
    package.mkdir()
    (package / "host.exe").write_bytes(b"synthetic unlaunched Host")
    (package / "publish-layout.json").write_text(
        json.dumps({"launch": {"host": "host.exe"}}), encoding="utf-8"
    )
    scope = _FakeScope()
    scope.root = _SuccessfulRoot()
    captured: dict[str, object] = {}

    def launch(*_args: object, **kwargs: Any) -> _FakeScope:
        captured["hostPath"] = kwargs["env"]["PATH"]
        assert str(node.parent) not in kwargs["env"]["PATH"]
        return scope

    monkeypatch.setattr(runner, "_launch_host_process", launch)
    monkeypatch.setattr(runner, "_wait_for_cdp", lambda *_: None)
    _stub_cdp_owner_capture(monkeypatch)
    monkeypatch.setattr(runner, "_wait_for_readiness", lambda *_: {"ready": True})
    monkeypatch.setattr(runner, "_prepare_retired_plugin_packages", lambda *_args, **_kwargs: None)
    actual_run = subprocess.run
    builds = []

    def run(command: Any, **kwargs: Any) -> Any:
        if len(command) > 1 and str(command[1]).endswith("vibetable_plugin.py"):
            assert kwargs.get("env", runner.os.environ)["PATH"] == parent_path
            builds.append(command[2])
            return subprocess.CompletedProcess(command, 0, "", "")
        return actual_run(command, **kwargs)

    monkeypatch.setattr(runner.subprocess, "run", run)

    def driver(command: list[str], *, scenario_dir: Path, **_kwargs: Any) -> tuple[int, str, str]:
        assert command[0] == str(node)
        assert runner.os.environ["PATH"] == parent_path
        assert runner.shutil.which("node") is not None
        # Execute the real locked Node as the parent-side driver, without a browser.
        actual_run([command[0], "--version"], check=True, capture_output=True)
        (scenario_dir / f"{scenario.id}-result.json").write_text(
            json.dumps({"scenario": scenario.id, "status": "passed"}), encoding="utf-8"
        )
        captured["launch"] = json.loads((scenario_dir / "launch.json").read_text(encoding="utf-8"))
        return 0, "", ""

    monkeypatch.setattr(runner, "_run_node_runner", driver)
    result = runner.run_scenario(
        scenario, package_root=package, evidence_root=tmp_path / "evidence", node=str(node)
    )
    assert result["status"] == "passed"
    assert builds == ["build", "pack"]
    assert runner.os.environ["PATH"] == parent_path
    evidence = captured["launch"]
    assert isinstance(evidence, dict)
    assert evidence["hostNodeRuntimeAvailable"] is False
    assert evidence["hostPath"] == captured["hostPath"]
    assert all(
        Path(entry).is_relative_to(Path(runner.os.environ["SYSTEMROOT"]))
        for entry in evidence["hostPath"].split(runner.os.pathsep)
    )


@pytest.mark.skipif(runner.os.name != "nt", reason="Windows current-directory executable search")
def test_plugin_host_node_probe_rejects_node_in_package_current_directory(tmp_path: Path) -> None:
    package = tmp_path / "package"
    package.mkdir()
    (package / "node.exe").write_bytes(b"synthetic lookup fixture, never executed")
    with pytest.raises(ValueError, match="still resolves a Node runtime"):
        runner._scenario_host_environment("11-plugin-mutation", package)


def test_other_scenarios_keep_existing_host_environment(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("PATH", "existing-parent-tools")
    environment, evidence = runner._scenario_host_environment("02-schema-edit", tmp_path)
    assert environment["PATH"] == "existing-parent-tools"
    assert evidence == {}
    assert runner.os.environ["PATH"] == "existing-parent-tools"


@pytest.mark.parametrize("include_other_workspace", [True, False])
def test_application_restart_requires_and_preserves_second_workspace_authority(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, include_other_workspace: bool
) -> None:
    scenario = runner.Scenario("48-plugin-applications", "applications", "workspace isolation")
    workspace_id = "11111111-2222-4111-8111-111111111111"
    other = {
        "workspaceId": "22222222-2222-4222-8222-222222222222",
        "projectKey": "local:22222222222242228222222222222222",
        "tableId": "other-table",
        "installationId": "other-installation",
        "revision": 2,
        "version": "1.0.0",
        "packageHash": "sha256:" + "ab" * 32,
        "rows": [{"id": "other-row", "text": "other workspace private row"}],
    }
    calls: list[str] = []

    def phases(*_args: object, **kwargs: object) -> dict[str, object]:
        persistent = kwargs["persistent_run"]
        assert isinstance(persistent, runner._PersistentScenarioRun)
        calls.append(persistent.phase)
        if persistent.phase == "resume":
            state = json.loads(persistent.state_path.read_text(encoding="utf-8"))
            assert state["workspaceId"] == workspace_id
            assert state["crossWorkspace"] == other
            return {"status": "passed", "lifecycle": {"status": "passed"}}
        _plugin_restart_workspace(persistent)
        return {
            "status": "passed",
            "lifecycle": {"status": "passed"},
            "workspaceId": workspace_id,
            "projectKey": "local:11111111222241118111111111111111",
            "tableId": "original-table",
            "pluginId": "com.vibetable.e2e.application-a",
            "packageHash": "sha256:" + "ab" * 32,
            "sessionEpoch": 5,
            **({"crossWorkspace": other} if include_other_workspace else {}),
        }

    monkeypatch.setattr(runner, "run_scenario", phases)
    result = runner._run_host_presentation_restart_acceptance(
        scenario, package_root=tmp_path, run_root=tmp_path / "evidence", node="node"
    )
    if include_other_workspace:
        assert result["status"] == "passed"
        assert calls == ["seed", "resume"]
    else:
        assert result["status"] == "failed"
        assert result["error"]["code"] == "HOST_PRESENTATION_SEED_INVALID"
        assert calls == ["seed"]


def test_retired_plugin_migration_fixture_builds_a_separate_native_application(
    tmp_path: Path,
) -> None:
    from backend.infrastructure.plugin_package import inspect_plugin_package

    runner._prepare_retired_plugin_packages(tmp_path, active=True)
    old = inspect_plugin_package(tmp_path / "legacy-worker.vtplugin").manifest
    native = inspect_plugin_package(tmp_path / "legacy-worker-api3.vtplugin").manifest
    assert old["$schema"] == "vibetable.plugin-manifest.v1"
    assert old["compatibility"]["pluginApi"] == "2.x"
    assert old["actions"][0]["workerEntry"]
    assert native["pluginId"] == old["pluginId"]
    assert native["$schema"] == "vibetable.plugin-manifest.v2"
    assert native["compatibility"]["pluginApi"] == "3.x"
    assert native["version"] == "2.0.0"
    assert native["actions"][0]["presentation"] == "application"
    assert native["actions"][0]["entry"] == "ui/index.html"
    assert native["permissions"]["privateStorage"] is True
    assert (tmp_path / "legacy-worker-api3/dist/boundary.js").is_file()


def _migrated_plugin_records(proof: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    actual = json.loads(json.dumps(proof["records"]))
    installation = next(row for row in actual if row["kind"] == "installation")
    payload = json.loads(installation["rawPayload"])
    manifest = json.loads(
        (runner.ROOT / "tests/fixtures/plugins/mutation-boundary/manifest.json").read_text(
            encoding="utf-8"
        )
    )
    manifest.update(pluginId=proof["pluginId"], version="2.0.0")
    payload.update(
        version="2.0.0",
        packageHash="sha256:" + "f" * 64,
        manifest=manifest,
        revision=2,
        blockingReasons=[],
    )
    installation["rawPayload"] = json.dumps(payload)
    prior = next(row for row in actual if row["kind"] == "revision")
    prior["rawPayload"] = json.dumps(json.loads(prior["rawPayload"]) | {"state": "rollback"})
    actual.extend(
        [
            {
                "recordId": "native000000001",
                "kind": "revision",
                "itemKey": payload["packageHash"],
                "rawPayload": json.dumps(
                    {"packageHash": payload["packageHash"], "state": "current"}
                ),
                "seq": 10,
            },
            {
                "recordId": "native000000002",
                "kind": "audit",
                "itemKey": "upgraded",
                "rawPayload": json.dumps(
                    {"eventType": "upgrade", "packageHash": payload["packageHash"]}
                ),
                "seq": 11,
            },
        ]
    )
    return actual, {
        key: payload[key] for key in ("pluginId", "version", "packageHash", "revision")
    } | {"installationId": proof["installationId"]}


@pytest.mark.parametrize("change", [None, "setting", "audit", "reinstall", "not-upgraded"])
def test_migration_proof_only_allows_in_place_upgrade_and_preserves_originals(
    tmp_path: Path, change: str | None
) -> None:
    workspace, approved, seed = _closed_legacy_plugin_fixture(tmp_path)
    runner._seed_retired_plugin(workspace, approved, seed)
    proof = json.loads((approved / "legacy-plugin-preservation.json").read_text(encoding="utf-8"))
    actual, migration = _migrated_plugin_records(proof)
    if change in {"setting", "audit"}:
        next(row for row in actual if row["kind"] == change)["rawPayload"] += " "
    elif change == "reinstall":
        next(row for row in actual if row["kind"] == "installation")["recordId"] = "other0000000001"
    elif change == "not-upgraded":
        actual = proof["records"]
    if change:
        with pytest.raises(ValueError, match=r"historical|migration"):
            runner._verify_legacy_migration_records(actual, proof, migration)
    else:
        runner._verify_legacy_migration_records(actual, proof, migration)
        with (
            closing(sqlite3.connect(workspace / ".vibetable/data/data.db")) as connection,
            connection,
        ):
            connection.execute("DELETE FROM vibetable_plugin_records")
            connection.executemany(
                "INSERT INTO vibetable_plugin_records (id,kind,project_key,plugin_id,item_key,payload_json,seq) VALUES (?,?,?,?,?,?,?)",
                [
                    (
                        row["recordId"],
                        row["kind"],
                        "local:test",
                        proof["pluginId"],
                        row["itemKey"],
                        row["rawPayload"],
                        row["seq"],
                    )
                    for row in actual
                ],
            )
        assert (
            runner._verify_retired_plugin_preservation(workspace, approved, migration)[
                "migrationValidated"
            ]
            is True
        )


def test_historical_archive_accepts_wire_sequence_strings_but_preserves_raw_bytes(
    tmp_path: Path,
) -> None:
    import zipfile

    workspace, approved, seed = _closed_legacy_plugin_fixture(tmp_path)
    runner._seed_retired_plugin(workspace, approved, seed)
    proof_path = approved / "legacy-plugin-preservation.json"
    proof = json.loads(proof_path.read_text(encoding="utf-8"))
    records = [row | {"seq": str(row["seq"])} for row in proof["records"]]
    archive_path = approved / "preserved.zip"

    def write_archive() -> None:
        with zipfile.ZipFile(archive_path, "w") as archive:
            archive.writestr("records.json", json.dumps(records))
            archive.writestr(
                "preservation.json", json.dumps({"missingPackages": 0, "diagnostics": []})
            )
            archive.writestr(
                "packages/" + proof["packageHash"][7:] + ".vtplugin",
                Path(seed["legacyPackage"]).read_bytes(),
            )

    write_archive()
    assert runner._verify_legacy_plugin_archive(archive_path, proof_path)["rawPreserved"] is True
    records[2]["rawPayload"] += " "
    write_archive()
    with pytest.raises(ValueError, match="historical raw records changed"):
        runner._verify_legacy_plugin_archive(archive_path, proof_path)


@pytest.mark.parametrize(
    ("scenario", "phase", "elapsed", "budget"),
    [
        ("35-data-io-interoperability", None, 181, None),
        ("35-data-io-interoperability", None, 481, 480),
        ("34-relation-lookup-data-io", None, 181, 180),
        ("39-file-workflow-combination", "seed", 181, None),
        ("39-file-workflow-combination", "seed", 361, 360),
        ("39-file-workflow-combination", "resume", 181, 180),
    ],
)
def test_guarded_runner_budgets_the_combined_file_import_journey(
    tmp_path, monkeypatch, scenario, phase, elapsed, budget
):
    class Node:
        returncode = None
        polls = 0
        killed = False

        def poll(self):
            self.polls += 1
            if self.polls > 1:
                self.returncode = 0
            return self.returncode

        def communicate(self, *, timeout):
            return "retained stdout", "retained stderr"

        def kill(self):
            self.killed = True

    node = Node()
    monkeypatch.setattr(runner.subprocess, "Popen", lambda *args, **kwargs: node)
    # Time advances at the first process poll, independent of how often it is read.
    monkeypatch.setattr(runner.time, "monotonic", lambda: elapsed if node.polls else 0)
    monkeypatch.setattr(runner.time, "sleep", lambda seconds: None)
    command = ["node", "--scenario", scenario]
    if phase:
        command.extend(["--persistent-phase", phase])
    if budget is None:
        assert runner._run_node_runner_guarded(
            command, scenario_dir=tmp_path, local_data=tmp_path, host_scope=SimpleNamespace()
        ) == (0, "retained stdout", "retained stderr")
        assert not node.killed
    else:
        with pytest.raises(subprocess.TimeoutExpired) as caught:
            runner._run_node_runner_guarded(
                command, scenario_dir=tmp_path, local_data=tmp_path, host_scope=SimpleNamespace()
            )
        assert caught.value.timeout == budget
        assert caught.value.output == "retained stdout"
        assert node.killed
