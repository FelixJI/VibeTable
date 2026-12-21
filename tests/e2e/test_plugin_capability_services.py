"""Closed native picker and real SDK package regressions; no GUI is opened."""

from __future__ import annotations

import json
import subprocess
import sys
import zipfile
from datetime import datetime
from pathlib import Path

import pytest

from backend.infrastructure.plugin_package import inspect_plugin_package
from qa.product_scenario_manifest import load_scenarios
from qa.release_eligibility import FILE_IO_SCENARIO_IDS
from tests.e2e.plugin_capability_packages import (
    prepare_capability_packages,
    prepare_network_gateway_packages,
)
from tests.e2e.plugin_file_dialog import select_control, validate_file_request


def test_real_picker_is_denied_outside_controlled_ci(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    monkeypatch.setenv("CI", "true")
    with pytest.raises(ValueError, match="controlled GitHub CI"):
        validate_file_request({"requestId": "id", "action": "cancel", "kind": "read"}, tmp_path)


def test_base_file_picker_uses_the_fixed_controls_root_file(monkeypatch, tmp_path: Path) -> None:
    """The .base wizard picker accepts exactly one fixed synthetic file name."""
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    source = tmp_path / "35-feishu-base-import.base"
    source.write_bytes(b"synthetic-envelope")
    assert (
        validate_file_request({"requestId": "id", "action": "select", "kind": "base"}, tmp_path)
        == source
    )
    # A missing source file must fail closed before any picker input.
    source.unlink()
    with pytest.raises(ValueError, match="picker source is missing"):
        validate_file_request({"requestId": "id", "action": "select", "kind": "base"}, tmp_path)


def test_scenario35_import_kinds_select_fixed_unicode_controls_files(
    monkeypatch, tmp_path: Path
) -> None:
    """S35's main CSV/XLSX imports pick exactly two fixed Unicode sources."""
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    csv_source = tmp_path / "导入-源-Cafe\u0301-👩🏽‍💻.csv"
    xlsx_source = tmp_path / "数据-源-👩🏽‍💻.xlsx"
    csv_source.write_text("\ufeffLabel\r\n", encoding="utf-8")
    # The XLSX fixture is produced by the journey's locked Python helper; the
    # contract here only needs the fixed name to resolve inside the root.
    xlsx_source.write_bytes(b"synthetic-workbook")
    assert (
        validate_file_request(
            {"requestId": "id", "action": "select", "kind": "import-unicode-csv"}, tmp_path
        )
        == csv_source
    )
    assert (
        validate_file_request(
            {"requestId": "id", "action": "select", "kind": "import-unicode-xlsx"}, tmp_path
        )
        == xlsx_source
    )
    # A missing synthetic source must fail closed before any picker input.
    csv_source.unlink()
    with pytest.raises(ValueError, match="picker source is missing"):
        validate_file_request(
            {"requestId": "id", "action": "select", "kind": "import-unicode-csv"}, tmp_path
        )


def test_scenario35_import_kinds_use_the_host_import_dialog_title() -> None:
    """The new kinds must hit the real SelectImportSource dialog, not a stub."""
    from tests.e2e.plugin_file_dialog import TITLES

    assert TITLES["import-unicode-csv"] == "Import table data"
    assert TITLES["import-unicode-xlsx"] == TITLES["import"]


@pytest.mark.parametrize(
    "change", [{"path": "C:/outside"}, {"kind": "other"}, {"action": "approve"}, {"requestId": ""}]
)
def test_picker_rejects_unlisted_paths_actions_and_identifiers(
    monkeypatch, tmp_path: Path, change
) -> None:
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    (tmp_path / "52-input.csv").write_text("synthetic", encoding="utf-8")
    request = {"requestId": "id", "action": "select", "kind": "read"} | change
    with pytest.raises(ValueError, match="picker"):
        validate_file_request(request, tmp_path)


def test_picker_has_fixed_paths_and_unambiguous_owned_controls(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    source = tmp_path / "52-input.csv"
    source.write_text("synthetic", encoding="utf-8")
    assert (
        validate_file_request({"requestId": "id", "action": "select", "kind": "read"}, tmp_path)
        == source
    )
    control = {
        "role": "accept",
        "pid": 7,
        "enabled": True,
        "x": 10,
        "y": 20,
        "width": 30,
        "height": 40,
    }
    assert select_control({"controls": [control]}, "accept", 7) == control
    for controls in [
        [],
        [control, control],
        [control | {"pid": 8}],
        [control | {"x": float("nan")}],
    ]:
        with pytest.raises(ValueError, match="picker control"):
            select_control({"controls": controls}, "accept", 7)


def test_capability_package_contains_compiled_real_sdk_without_worker(tmp_path: Path) -> None:
    prepare_capability_packages(tmp_path)
    for archive in sorted(tmp_path.glob("*.vtplugin")):
        inspected = inspect_plugin_package(archive)
        assert inspected.manifest["permissions"]["files"] == ["pickRead", "pickWrite"]
        with zipfile.ZipFile(archive) as package:
            manifest = json.loads(package.read("manifest.json"))
            assert all("workerEntry" not in action for action in manifest["actions"])
            script = package.read("dist/services.js").decode()
            assert "vibetable.plugin-api.v1" in script
            assert "data.import.start" in script
            assert "attachments.previewChange" in script
            assert "@vibetable/plugin-sdk" not in script


def test_capability_services_is_an_independent_file_lane_and_uses_owned_native_pickers() -> None:
    scenarios = {item.id: item for item in load_scenarios()}
    assert "52-plugin-capability-services" in FILE_IO_SCENARIO_IDS
    assert "plugin.files" in scenarios["52-plugin-capability-services"].capabilities
    root = Path(__file__).resolve().parents[2]
    source = (root / "tests/e2e/product_e2e_runner.py").read_text(encoding="utf-8")
    assert "file_result = handle_file_dialog(" in source
    assert "host_scope=host_scope" in source


def test_network_gateway_packages_bundle_the_real_sdk_without_worker(tmp_path: Path) -> None:
    prepare_network_gateway_packages(tmp_path)
    for name in ("network-gateway", "network-gateway-other"):
        archive = tmp_path / f"{name}.vtplugin"
        inspected = inspect_plugin_package(archive)
        assert inspected.manifest["pluginId"] == f"com.vibetable.e2e.{name}"
        assert inspected.manifest["permissions"]["network"] == {"domains": [], "methods": []}
        with zipfile.ZipFile(archive) as package:
            manifest = json.loads(package.read("manifest.json"))
            assert all("workerEntry" not in action for action in manifest["actions"])
            script = package.read("ui/gateway.js").decode()
            assert "services.configure" in script
            assert "secrets.set" in script
            assert "network.open" in script
            assert "@vibetable/plugin-sdk" not in script


@pytest.mark.parametrize("origin", ["http://example.invalid:8080", "http://127.0.0.1:65536"])
def test_network_native_approval_rejects_origins_outside_the_fixture(origin: str) -> None:
    from tests.e2e.plugin_application_native import _validate_request

    request = {
        "requestId": "test",
        "action": "click",
        "buttonId": "plugin-service-approve",
        "stage": "network-approved",
        "origin": "http://127.0.0.1:32123",
    }
    _validate_request(request)
    with pytest.raises(ValueError, match="loopback fixture"):
        _validate_request(request | {"origin": origin})


def test_review_native_approval_binds_exact_plugin_before_input(
    monkeypatch, tmp_path: Path
) -> None:
    import time
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native

    request = {
        "requestId": "review",
        "action": "click",
        "buttonId": "plugin-service-approve",
        "stage": "review-network-approved",
        "origin": "http://127.0.0.1:32123",
    }
    native._validate_request(request)
    with pytest.raises(ValueError, match="loopback fixture"):
        native._validate_request(request | {"buttonId": "plugin-service-cancel"})

    hwnd, pid = 4, 7
    window = SimpleNamespace(
        windows=lambda: [
            {"hwnd": hwnd, "pid": pid, "visible": True, "title": native._SERVICE_TITLE}
        ],
        foreground=lambda *_: None,
        user32=SimpleNamespace(GetForegroundWindow=lambda: hwnd),
        _root_at=lambda *_: hwnd,
    )
    plugin_label = {
        "id": "PluginServicePlugin",
        "name": "插件  com.vibetable.e2e.network-gateway",
        "pid": pid,
    }
    observation = {
        "automationId": "PluginServiceApproval",
        "texts": [
            {"id": "PluginServiceOrigin", "name": request["origin"], "pid": pid},
            plugin_label,
        ],
    }
    button = {"x": 5, "y": 5, "width": 10, "height": 10}
    inputs = []
    monkeypatch.setattr(native, "_owned_confirmation_root", lambda *_: 1)
    monkeypatch.setattr(native, "_observe_owned_chrome", lambda *_, **_kw: (observation, button))
    monkeypatch.setattr(native, "_require_complete_confirmation_text", lambda _: None)
    monkeypatch.setattr(native, "_send_input", lambda *_, **coords: inputs.append(coords))

    def approve():
        return native._handle_service_approval(
            window, tmp_path / "observer.exe", pid, request, tmp_path, deadline=time.monotonic() + 1
        )

    with pytest.raises(ValueError, match="expected origin and plugin"):
        approve()
    assert inputs == []
    plugin_label["name"] = "插件  com.vibetable.document-review"
    assert approve()["boundPlugin"] == "com.vibetable.document-review"
    assert inputs == [{"x": 10, "y": 10}]


def test_document_review_picker_reopens_the_same_fixed_report(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    request = {"requestId": "review", "action": "select", "kind": "review-save"}
    target = validate_file_request(request, tmp_path)
    assert target == tmp_path / "document-review.json"
    opening = request | {"kind": "review-open"}
    with pytest.raises(ValueError, match="picker source is missing"):
        validate_file_request(opening, tmp_path)
    target.write_text("{}", encoding="utf-8")
    assert validate_file_request(opening, tmp_path) == target


def test_picker_rechecks_job_identity_before_any_native_input(monkeypatch, tmp_path: Path) -> None:
    from types import SimpleNamespace

    from tests.e2e import plugin_file_dialog as picker
    from tests.e2e import product_e2e_runner as runner

    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    (tmp_path / "52-input.csv").write_text("synthetic", encoding="utf-8")
    scope = SimpleNamespace(
        root=SimpleNamespace(pid=7),
        snapshot=lambda: SimpleNamespace(members=[SimpleNamespace(pid=7, identity_verified=False)]),
    )

    def forbidden_native():
        raise AssertionError("unverified Job member must never reach native window APIs")

    monkeypatch.setattr(runner, "_DocumentNativeWindows", forbidden_native)
    result = picker.handle_file_dialog(
        {"requestId": "id", "kind": "read", "action": "select"},
        host_scope=scope,
        controls=tmp_path,
        evidence=tmp_path,
    )
    assert result["status"] == "failed"
    assert "Job-owned" in result["error"]


def test_picker_rechecks_retirement_after_finding_the_owned_dialog(
    monkeypatch, tmp_path: Path
) -> None:
    from types import SimpleNamespace

    from tests.e2e import plugin_file_dialog as picker
    from tests.e2e import product_e2e_runner as runner

    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    (tmp_path / "52-input.csv").write_text("synthetic", encoding="utf-8")
    snapshots = iter([True, False])
    scope = SimpleNamespace(
        root=SimpleNamespace(pid=7),
        snapshot=lambda: SimpleNamespace(
            members=[SimpleNamespace(pid=7, identity_verified=next(snapshots))]
        ),
    )
    closed = []
    native = SimpleNamespace(
        windows=lambda: [{"pid": 7, "visible": True, "title": "Replace attachment", "hwnd": 10}],
        foreground=lambda hwnd, pid: None,
        close=lambda: closed.append(True),
    )
    monkeypatch.setattr(runner, "_DocumentNativeWindows", lambda: native)

    def forbidden_input(*args, **kwargs):
        raise AssertionError("retired Host must never receive input")

    monkeypatch.setattr(picker, "_send_input", forbidden_input)
    result = picker.handle_file_dialog(
        {"requestId": "id", "kind": "read", "action": "select"},
        host_scope=scope,
        controls=tmp_path,
        evidence=tmp_path,
    )
    assert result["status"] == "failed"
    assert "Job-owned" in result["error"]
    assert closed == [True]


@pytest.mark.parametrize("failed_observation", [1, 2, 3])
@pytest.mark.parametrize("failure", ["timeout", "nonzero"])
def test_picker_observer_failure_keeps_bounded_stage_evidence_without_input(
    tmp_path: Path, monkeypatch, failure: str, failed_observation: int
) -> None:
    from types import SimpleNamespace

    from tests.e2e import plugin_file_dialog as picker
    from tests.e2e import product_e2e_runner as runner

    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    (tmp_path / "52-input.csv").write_text("synthetic", encoding="utf-8")
    sent: list[str] = []
    stages = "UIA_STAGE file-dispatch begin elapsedMs=1\nUIA_STAGE file-tree begin elapsedMs=120\n"
    filler = "x" * 5000
    payload = stages.encode() + b"\xff" + filler.encode()
    expected = stages + "\ufffd" + filler
    command = ["NativeUiaObserver.exe", "--file-dialog", "10", "7"]
    observation = {"hwnd": 10, "pid": 7, "title": "Replace attachment", "controls": []}
    calls = 0
    run = subprocess.run
    child = tmp_path / "observer.py"
    child.write_text(
        f"import sys\nsys.stderr.buffer.write({payload!r})\n"
        "print('PRIVATE_DIALOG_STDOUT')\nsys.exit(1)\n",
        encoding="utf-8",
    )

    def observe(*_args, **kwargs):
        nonlocal calls
        calls += 1
        if calls < failed_observation:
            return SimpleNamespace(stdout=json.dumps(observation).encode())
        if failure == "timeout":
            raise subprocess.TimeoutExpired(
                command,
                kwargs["timeout"],
                output=b'{"secret": "PRIVATE_DIALOG_STDOUT"}',
                stderr=payload,
            )
        return run([sys.executable, str(child)], **kwargs)

    scope = SimpleNamespace(
        root=SimpleNamespace(pid=7),
        snapshot=lambda: SimpleNamespace(members=[SimpleNamespace(pid=7, identity_verified=True)]),
    )
    native = SimpleNamespace(
        windows=lambda: [{"pid": 7, "visible": True, "title": "Replace attachment", "hwnd": 10}],
        foreground=lambda *_: None,
        owner=lambda _: 7,
        user32=SimpleNamespace(GetForegroundWindow=lambda: 10),
        close=lambda: None,
    )
    monkeypatch.setattr(runner, "_DocumentNativeWindows", lambda: native)
    monkeypatch.setattr(picker.subprocess, "run", observe)
    monkeypatch.setattr(picker, "_send_input", lambda *_args, **_kwargs: sent.append("input"))
    result = picker.handle_file_dialog(
        {"requestId": "observer-failure", "kind": "read", "action": "select"},
        host_scope=scope,
        controls=tmp_path,
        evidence=tmp_path,
    )
    assert result["status"] == "failed"
    assert result["requestId"] == "observer-failure"
    uia_failure = result["uiaFailure"]
    if failed_observation == 3:
        assert result["error"] == "picker control is missing or ambiguous"
        observer_error = result["cleanup"]
    else:
        assert "cleanup" not in result
        observer_error = result["error"]
    if failure == "timeout":
        assert uia_failure["returnCode"] is None
        assert uia_failure["timeoutSeconds"] == 10
        assert "timed out after 10 seconds" in observer_error
    else:
        assert uia_failure["returnCode"] == 1
        assert "timeoutSeconds" not in uia_failure
    assert uia_failure["stderr"] == expected[:4096]
    datetime.fromisoformat(uia_failure["startedAtUtc"])
    assert isinstance(uia_failure["elapsedMs"], int)
    assert uia_failure["elapsedMs"] >= 0
    assert calls == failed_observation
    assert sent == []
    assert "PRIVATE_DIALOG_STDOUT" not in json.dumps(result)


def _simulate_picker(
    monkeypatch,
    tmp_path: Path,
    action: str,
    *,
    retire_observation: int | None = None,
    fail_initial_input: bool = False,
    durations: tuple[float, ...] = (),
    request_age: float = 0.0,
):
    from types import SimpleNamespace

    from tests.e2e import plugin_file_dialog as picker
    from tests.e2e import product_e2e_runner as runner

    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    (tmp_path / "52-input.csv").write_text("synthetic", encoding="utf-8")
    elapsed = 0.0
    monkeypatch.setattr(picker, "time", SimpleNamespace(monotonic=lambda: elapsed))
    state = {"owned": True, "observations": 0, "visible": True}
    inputs = []
    scope = SimpleNamespace(
        root=SimpleNamespace(pid=7),
        snapshot=lambda: SimpleNamespace(
            members=[SimpleNamespace(pid=7, identity_verified=state["owned"])]
        ),
    )
    native = SimpleNamespace(
        windows=lambda: [
            {"pid": 7, "visible": state["visible"], "title": "Replace attachment", "hwnd": 10}
        ],
        foreground=lambda *_: None,
        close=lambda: None,
        owner=lambda _: 7,
        _root_at=lambda *_: 10,
        user32=SimpleNamespace(GetForegroundWindow=lambda: 10),
    )
    controls = [
        {
            "role": role,
            "pid": 7,
            "enabled": True,
            "focused": True,
            "x": x,
            "y": 20,
            "width": 30,
            "height": 40,
        }
        for role, x in (("cancel", 10), ("filename", 50), ("accept", 90))
    ]

    def observe(*args, **kwargs):
        nonlocal elapsed
        index = state["observations"]
        state["observations"] += 1
        if index < len(durations):
            duration = durations[index]
            if duration > kwargs["timeout"]:
                raise subprocess.TimeoutExpired(args[0], kwargs["timeout"])
            elapsed += duration
        if state["observations"] == retire_observation:
            state["owned"] = False
        return SimpleNamespace(
            stdout=json.dumps(
                {"hwnd": 10, "pid": 7, "title": "Replace attachment", "controls": controls}
            ).encode()
        )

    def send(*args, **kwargs):
        inputs.append({"jobOwnedAtSend": state["owned"], "input": kwargs})
        if fail_initial_input and len(inputs) == 1:
            raise OSError("synthetic initial input failure")
        if kwargs.get("x") in {25, 105}:
            state["visible"] = False

    monkeypatch.setattr(runner, "_DocumentNativeWindows", lambda: native)
    monkeypatch.setattr(picker.subprocess, "run", observe)
    monkeypatch.setattr(picker, "_send_input", send)
    result = picker.handle_file_dialog(
        {"requestId": "synthetic-picker", "kind": "read", "action": action},
        request_age=request_age,
        host_scope=scope,
        controls=tmp_path,
        evidence=tmp_path,
    )
    return result, inputs, state["observations"]


def test_picker_allows_slow_uia_initialization_without_replaying_input(monkeypatch, tmp_path: Path):
    result, inputs, observations = _simulate_picker(
        monkeypatch, tmp_path, "select", durations=(7, 1, 1, 1)
    )
    assert result["status"] == "completed", result
    assert observations == 4
    assert [item["input"].get("x") for item in inputs] == [65, None, 105]
    assert inputs[1]["input"]["text"] == str(tmp_path / "52-input.csv")


def test_picker_stops_before_late_accept_when_observations_accumulate(monkeypatch, tmp_path: Path):
    result, inputs, observations = _simulate_picker(
        monkeypatch, tmp_path, "select", request_age=4, durations=(7, 6, 1, 9)
    )
    assert result["status"] == "failed"
    assert observations == 4
    assert 0 < result["uiaFailure"]["timeoutSeconds"] < 7
    assert [item["input"].get("x") for item in inputs] == [65, None]


@pytest.mark.parametrize(
    ("action", "retire_observation", "fail_initial_input"),
    [
        ("cancel", 2, False),
        ("select", 2, False),
        ("select", 3, False),
        ("select", 4, False),
        ("cancel", 3, True),
    ],
)
def test_picker_never_inputs_after_job_retires_during_observer(
    monkeypatch, tmp_path: Path, action: str, retire_observation: int, fail_initial_input: bool
) -> None:
    result, inputs, _ = _simulate_picker(
        monkeypatch,
        tmp_path,
        action,
        retire_observation=retire_observation,
        fail_initial_input=fail_initial_input,
    )
    assert all(item["jobOwnedAtSend"] for item in inputs), inputs
    assert result["status"] == "failed"
    assert "Job-owned" in str(result)


@pytest.mark.parametrize("change", ["job", "owner", "foreground", "title", "expired", "none"])
def test_picker_revalidates_input_owner_after_hit_testing(
    monkeypatch, tmp_path: Path, change: str
) -> None:
    from types import SimpleNamespace

    from tests.e2e import plugin_file_dialog as picker
    from tests.e2e import product_e2e_runner as runner

    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    (tmp_path / "52-input.csv").write_text("synthetic", encoding="utf-8")
    state = {
        "owned": True,
        "owner": 7,
        "foreground": 10,
        "title": "Replace attachment",
        "visible": True,
    }
    inputs = []
    scope = SimpleNamespace(
        root=SimpleNamespace(pid=7),
        snapshot=lambda: SimpleNamespace(
            members=[SimpleNamespace(pid=7, identity_verified=state["owned"])]
        ),
    )

    elapsed = 0.0
    monkeypatch.setattr(picker, "time", SimpleNamespace(monotonic=lambda: elapsed))

    def hit_test(*args):
        nonlocal elapsed
        if change == "expired":
            elapsed = 25.0
        elif change == "job":
            state["owned"] = False
        elif change == "owner":
            state["owner"] = 8
        elif change == "foreground":
            state["foreground"] = 11
        elif change == "title":
            state["title"] = "foreign dialog"
        return 10

    native = SimpleNamespace(
        windows=lambda: [
            {"pid": 7, "visible": state["visible"], "title": state["title"], "hwnd": 10}
        ],
        foreground=lambda *_: None,
        close=lambda: None,
        owner=lambda _: state["owner"],
        _root_at=hit_test,
        user32=SimpleNamespace(GetForegroundWindow=lambda: state["foreground"]),
    )
    observation = {
        "hwnd": 10,
        "pid": 7,
        "title": "Replace attachment",
        "controls": [
            {
                "role": "cancel",
                "pid": 7,
                "enabled": True,
                "focused": True,
                "x": 10,
                "y": 20,
                "width": 30,
                "height": 40,
            }
        ],
    }

    def send(*args, **kwargs):
        inputs.append(
            {
                "jobOwnedAtSend": state["owned"],
                "owner": state["owner"],
                "foreground": state["foreground"],
                "title": state["title"],
            }
        )
        state["visible"] = False

    monkeypatch.setattr(runner, "_DocumentNativeWindows", lambda: native)
    monkeypatch.setattr(
        picker.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(stdout=json.dumps(observation).encode()),
    )
    monkeypatch.setattr(picker, "_send_input", send)
    result = picker.handle_file_dialog(
        {"requestId": "retire-after-observe", "kind": "read", "action": "cancel"},
        host_scope=scope,
        controls=tmp_path,
        evidence=tmp_path,
    )
    if change == "expired":
        assert "deadline" in result["error"]
    if change == "none":
        assert result["status"] == "completed"
        assert inputs == [
            {"jobOwnedAtSend": True, "owner": 7, "foreground": 10, "title": "Replace attachment"}
        ]
    else:
        assert result["status"] == "failed"
        assert inputs == []
