"""Application acceptance fixture and native input trust-boundary contracts."""

from __future__ import annotations

import json
import subprocess
import zipfile
from pathlib import Path

import pytest

from backend.infrastructure.plugin_package import PluginPackageError, inspect_plugin_package
from scripts.node_toolchain import ensure_node
from tests.e2e.plugin_application_native import _validate_request
from tests.e2e.plugin_application_packages import prepare_application_packages


def test_application_packages_have_real_worker_free_entry_members(tmp_path: Path) -> None:
    prepare_application_packages(tmp_path)
    packages = sorted(tmp_path.glob("*.vtplugin"))
    expected = {
        "app-a": ("com.vibetable.e2e.application-a", "1.0.0"),
        "app-b": ("com.vibetable.e2e.application-b", "1.0.0"),
        "app-upgrade": ("com.vibetable.e2e.application-a", "2.0.0"),
        "app-upgrade-v3": ("com.vibetable.e2e.application-a", "3.0.0"),
    }
    assert {package.stem for package in packages} == set(expected) | {"app-incompatible"}
    for package in packages:
        if package.stem == "app-incompatible":
            with pytest.raises(PluginPackageError, match="exceeds host"):
                inspect_plugin_package(package)
            continue
        inspected = inspect_plugin_package(package)
        with zipfile.ZipFile(package) as archive:
            manifest = json.loads(archive.read("manifest.json"))
            assert manifest["actions"][0]["presentation"] == "application"
            assert all("workerEntry" not in action for action in manifest["actions"])
            assert all(action["entry"] in archive.namelist() for action in manifest["actions"])
            if manifest["pluginId"] == "com.vibetable.e2e.application-a":
                assert manifest["permissions"]["files"] == ["pickRead"]
            else:
                assert manifest["permissions"]["files"] == []
            assert (manifest["pluginId"], manifest["version"]) == expected[package.stem]
        assert inspected.manifest is not None


@pytest.mark.parametrize(
    "change",
    [
        {"action": "invoke"},
        {"buttonId": "foreign-admin-button"},
        # 已移除的旧原生宿主行按钮（停止/返回/管理插件）不再是合法 QA 目标。
        {"buttonId": "plugin-stop"},
        {"buttonId": "plugin-return"},
        {"buttonId": "plugin-manage"},
        {"stage": "../outside"},
        {"requestId": ""},
        {"path": "outside.png"},
    ],
)
def test_native_plugin_input_rejects_outside_the_closed_qa_request(change: dict[str, str]) -> None:
    request = {
        "requestId": "owned-request",
        "action": "observe",
        "buttonId": "plugin-recover",
        "stage": "application",
    }
    request.update(change)
    with pytest.raises(ValueError, match="native plugin"):
        _validate_request(request)


@pytest.mark.parametrize(
    "change",
    [{"buttonId": "plugin-confirm-approve"}, {"stage": "application"}],
)
def test_native_menu_recovery_rejects_other_controls_and_stages(change):
    request = {
        "requestId": "owned-recovery",
        "action": "recover",
        "buttonId": "plugin-recover",
        "stage": "loop",
    }
    request.update(change)
    with pytest.raises(ValueError, match="recovery scope"):
        _validate_request(request)


@pytest.mark.parametrize(
    "change",
    [
        {"expectCount": 0},
        {"expectCount": 5},
        {"expectCount": "2"},
        {"expectCount": True},
        {"buttonId": "plugin-confirm-reject"},
        {"stage": "concurrent"},
    ],
)
def test_pending_confirmation_scope_is_closed(change):
    request = {
        "requestId": "pending-request",
        "action": "confirm-pending",
        "buttonId": "plugin-confirm-approve",
        "stage": "pending",
        "expectCount": 2,
    }
    request.update(change)
    with pytest.raises(ValueError, match="pending confirmation scope"):
        _validate_request(request)


def test_pending_confirmation_rejects_foreign_fields() -> None:
    request = {
        "requestId": "pending-request",
        "action": "confirm-pending",
        "buttonId": "plugin-confirm-approve",
        "stage": "pending",
        "expectCount": 2,
        "hwnd": 12,
    }
    with pytest.raises(ValueError, match="request fields are invalid"):
        _validate_request(request)


@pytest.mark.parametrize(
    "change",
    [
        {"hwnd": 0},
        {"hwnd": True},
        {"hwnd": "12"},
        {"expectEffects": []},
        {"expectEffects": ["tbl_head:rec1"]},
        {"expectEffects": ["tbl_head:rec1:upsert"]},
        {"expectEffects": ["tbl_head:rec1:insert", "../escape:rec1:insert"]},
        {"expectEffects": "tbl_head:rec1:insert"},
        {"buttonId": "plugin-recover"},
        {"stage": "approved"},
    ],
)
def test_exact_confirmation_scope_is_closed(change):
    request = {
        "requestId": "exact-request",
        "action": "confirm-exact",
        "buttonId": "plugin-confirm-approve",
        "stage": "concurrent",
        "hwnd": 4242,
        "expectEffects": ["tbl_head:rec1:update", "tbl_line:rec2:insert"],
    }
    request.update(change)
    with pytest.raises(ValueError, match="exact confirmation scope"):
        _validate_request(request)


def test_exact_confirmation_scope_accepts_only_its_own_field_set():
    request = {
        "requestId": "exact-request",
        "action": "confirm-exact",
        "buttonId": "plugin-confirm-approve",
        "stage": "concurrent",
        "hwnd": 4242,
        "expectEffects": ["tbl_head:rec1:update"],
    }
    request["expectRecords"] = ["tbl_head:rec1"]
    with pytest.raises(ValueError, match="request fields are invalid"):
        _validate_request(request)


def test_confirmation_effects_parse_only_the_details_edit_top_level() -> None:
    from tests.e2e.plugin_application_native import _parse_confirmation_effects

    details = json.dumps(
        [
            {
                "tableId": "tbl_head",
                "recordId": "head1",
                "operation": "update",
                "kind": "update",
                "requested": {"tableId": "tbl_line", "recordId": "decoy1", "operation": None},
                "binding": {"tableId": "tbl_alloc"},
            },
            {"tableId": "tbl_line", "recordId": "line1", "operation": "insert"},
        ]
    )
    observation = {
        "texts": [
            {
                "kind": "text",
                "value": "插件 com.vibetable.examples.transaction-conformance · 动作 open-transactions",
            },
            {"kind": "edit", "value": details, "truncated": False},
        ]
    }
    assert _parse_confirmation_effects(observation) == [
        "tbl_head:head1:update",
        "tbl_line:line1:insert",
    ]


def test_confirmation_effects_fail_closed_without_exactly_one_details_array() -> None:
    from tests.e2e.plugin_application_native import _parse_confirmation_effects

    good = json.dumps([{"tableId": "t", "recordId": "r", "operation": "insert"}])
    for texts in (
        [{"kind": "edit", "value": good, "truncated": False}, {"kind": "edit", "value": good}],
        [{"kind": "edit", "value": "[not json", "truncated": False}],
        [{"kind": "edit", "value": good, "truncated": True}],
        [{"kind": "text", "value": good}],
        [{"kind": "edit", "value": json.dumps([{"tableId": "t"}])}],
    ):
        with pytest.raises(ValueError, match=r"canonical effect identity|detail|array"):
            _parse_confirmation_effects({"texts": texts})


@pytest.mark.parametrize(
    "failure",
    [
        None,
        "missing",
        "owner",
        "cycle",
        "effects",
        "truncated",
        "overflow",
        "disabled",
        "obscured",
        "foreground",
        "foreground-changed",
        "owner-changed",
        "owner-root-changed",
        "duplicate-button",
    ],
)
def test_exact_confirmation_input_requires_owned_complete_matching_chrome(
    tmp_path, monkeypatch, failure
):
    import time
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native

    sent, focused, observed = [], [], []

    def take_foreground(*args):
        focused.append(args)
        # The exact input path must still demand the real activation; when the
        # peer confirmation window keeps the foreground right it fails closed.
        if failure == "foreground":
            raise OSError("packaged Host cannot become the foreground input owner")

    window = {"hwnd": 20, "pid": 12, "visible": True, "title": "VibeTable 插件确认"}
    host = {"hwnd": 14, "pid": 12, "visible": True, "title": "VibeTable"}
    api = SimpleNamespace(
        windows=lambda: [host] if failure == "missing" else [host, window],
        owner=lambda hwnd: (
            99
            if (failure == "owner" and hwnd == 14)
            or (failure == "owner-changed" and observed and hwnd == 20)
            else 12
        ),
        win32_owner=lambda hwnd: (
            {20: 21, 21: 14, 14: 20}[hwnd]
            if failure == "cycle"
            else 0
            if failure == "owner-root-changed" and observed
            else 14
            if hwnd == 20
            else 0
        ),
        user32=SimpleNamespace(
            GetForegroundWindow=lambda: 30 if failure == "foreground-changed" and observed else 20
        ),
        foreground=take_foreground,
        foreground_observation={"hostHwnd": 20, "hostPid": 12},
        _root_at=lambda *_args: 999 if failure == "obscured" else 20,
    )
    detail = {
        "tableId": "tbl_head",
        "recordId": "foreign" if failure == "effects" else "head1",
        "operation": "update",
    }
    observation = {
        "texts": [
            {"kind": "edit", "value": json.dumps([detail]), "truncated": failure == "truncated"}
        ],
        "textOverflow": 1 if failure == "overflow" else 0,
        "buttons": [
            {
                "id": "plugin-confirm-approve",
                "pid": 12,
                "enabled": failure != "disabled",
                "x": 10,
                "y": 20,
                "width": 40,
                "height": 20,
            }
        ],
    }
    if failure == "duplicate-button":
        observation["buttons"].append(dict(observation["buttons"][0]))

    def observe(*_args, **_kwargs):
        observed.append(True)
        return observation

    monkeypatch.setattr(native, "_observe_confirmation_chrome", observe)
    monkeypatch.setattr(native, "_send_input", lambda _native, **kwargs: sent.append(kwargs))
    request = {
        "requestId": "exact-request",
        "hwnd": 20,
        "buttonId": "plugin-confirm-approve",
        "stage": "concurrent",
        "expectEffects": ["tbl_head:head1:update"],
    }
    if failure:
        with pytest.raises((OSError, ValueError)):
            native._handle_confirmation_exact(
                api, tmp_path / "observer.exe", 12, request, tmp_path, deadline=time.monotonic() + 5
            )
        assert sent == []
    else:
        result = native._handle_confirmation_exact(
            api, tmp_path / "observer.exe", 12, request, tmp_path, deadline=time.monotonic() + 5
        )
        assert focused == [(20, 12)]
        assert sent == [{"x": 30, "y": 30}]
        assert result["hwnd"] == 20
        assert result["win32OwnerRoot"] == 14
        assert result["boundEffects"] == ["tbl_head:head1:update"]
        assert result["input"] == "SendInput"


def test_pending_confirmation_reads_two_windows_passively_without_foreground(tmp_path, monkeypatch):
    import time
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native

    # Cloud run 42044079567 job 127313256227 (#58): two same-PID owned
    # confirmation popups fight over the one foreground right, so a read-only
    # pending evidence pass must not demand per-window activation at all.
    host = {"hwnd": 14, "pid": 12, "visible": True, "title": "VibeTable"}
    windows = [
        {"hwnd": 20, "pid": 12, "visible": True, "title": "VibeTable 插件确认"},
        {"hwnd": 30, "pid": 12, "visible": True, "title": "VibeTable 插件确认"},
    ]
    activations = []

    def denied_foreground(*args, **_kwargs):
        activations.append(args)
        raise OSError("packaged Host cannot become the foreground input owner")

    api = SimpleNamespace(
        windows=lambda: [host, *windows],
        owner=lambda _hwnd: 12,
        win32_owner=lambda hwnd: 14 if hwnd in {20, 30} else 0,
        user32=SimpleNamespace(GetForegroundWindow=lambda: 30),
        foreground=denied_foreground,
    )
    commands = []

    def observe(command, **kwargs):
        commands.append(command)
        hwnd = int(command[2])
        detail = {"tableId": f"tbl_{hwnd}", "recordId": f"rec{hwnd}", "operation": "update"}
        return SimpleNamespace(
            stdout=json.dumps(
                {
                    "pid": 12,
                    "hwnd": hwnd,
                    "texts": [
                        {"kind": "text", "value": "插件确认", "truncated": False},
                        {"kind": "edit", "value": json.dumps([detail]), "truncated": False},
                    ],
                    "textOverflow": 0,
                    "buttons": [
                        {
                            "id": "plugin-confirm-approve",
                            "pid": 12,
                            "enabled": True,
                            "x": 10,
                            "y": 20,
                            "width": 40,
                            "height": 20,
                        }
                    ],
                }
            )
        )

    monkeypatch.setattr(native.subprocess, "run", observe)
    request = {
        "requestId": "pending-request",
        "action": "confirm-pending",
        "buttonId": "plugin-confirm-approve",
        "stage": "pending",
        "expectCount": 2,
    }
    result = native._handle_confirmation_pending(
        api, tmp_path / "observer.exe", 12, request, tmp_path, deadline=time.monotonic() + 5
    )
    assert activations == []
    # Passive read reuses the observer's safe --buttons path: the same full
    # UIA texts/buttons, without the foreground-dependent BitBlt capture.
    assert [command[1:3] for command in commands] == [
        ["--buttons", "20"],
        ["--buttons", "30"],
    ]
    assert result["action"] == "confirm-pending"
    assert [window["hwnd"] for window in result["windows"]] == [20, 30]
    assert [window["effects"] for window in result["windows"]] == [
        ["tbl_20:rec20:update"],
        ["tbl_30:rec30:update"],
    ]
    assert {window["win32OwnerRoot"] for window in result["windows"]} == {14}
    assert all(window["approveButton"]["enabled"] for window in result["windows"])
    assert result["input"] is None
    # No activation was attempted, so the foreground evidence stays empty
    # instead of fabricating an activation fact.
    assert result["foreground"] is None
    assert result["foregroundHwnd"] == 30
    assert list(tmp_path.glob("*.png")) == []


@pytest.mark.parametrize(
    ("failure", "message"),
    [
        ("identity", "different window"),
        ("owner-root", "Host main window"),
        ("truncated", "binding is not complete"),
        ("overflow", "bounded observation"),
        ("effects", "canonical effect identity"),
        ("disabled", "exactly one enabled expected button"),
    ],
)
def test_pending_confirmation_passive_read_fails_closed_without_foreground(
    tmp_path, monkeypatch, failure, message
):
    import time
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native

    def denied_foreground(*args, **_kwargs):
        raise OSError("packaged Host cannot become the foreground input owner")

    owned = {20, 30}
    if failure == "owner-root":
        # The second popup's GW_OWNER chain no longer ends at the Host main window.
        owned = {20}

    api = SimpleNamespace(
        windows=lambda: [
            {"hwnd": 14, "pid": 12, "visible": True, "title": "VibeTable"},
            {"hwnd": 20, "pid": 12, "visible": True, "title": "VibeTable 插件确认"},
            {"hwnd": 30, "pid": 12, "visible": True, "title": "VibeTable 插件确认"},
        ],
        owner=lambda _hwnd: 12,
        win32_owner=lambda hwnd: 14 if hwnd in owned else 0,
        foreground=denied_foreground,
    )
    detail = {"tableId": "tbl_head", "recordId": "head1", "operation": "update"}
    if failure == "effects":
        detail = {"recordId": "head1"}

    def observe(command, **kwargs):
        return SimpleNamespace(
            stdout=json.dumps(
                {
                    "pid": 99 if failure == "identity" else 12,
                    "hwnd": int(command[2]),
                    "texts": [
                        {
                            "kind": "edit",
                            "value": json.dumps([detail]),
                            "truncated": failure == "truncated",
                        }
                    ],
                    "textOverflow": 1 if failure == "overflow" else 0,
                    "buttons": [
                        {
                            "id": "plugin-confirm-approve",
                            "pid": 12,
                            "enabled": failure != "disabled",
                            "x": 10,
                            "y": 20,
                            "width": 40,
                            "height": 20,
                        }
                    ],
                }
            )
        )

    monkeypatch.setattr(native.subprocess, "run", observe)
    request = {
        "requestId": "pending-request",
        "action": "confirm-pending",
        "buttonId": "plugin-confirm-approve",
        "stage": "pending",
        "expectCount": 2,
    }
    with pytest.raises((OSError, ValueError), match=message):
        native._handle_confirmation_pending(
            api, tmp_path / "observer.exe", 12, request, tmp_path, deadline=time.monotonic() + 5
        )


@pytest.mark.parametrize("failure", [None, "missing", "disabled", "foreign", "background", "dpi"])
def test_native_recovery_uses_the_owned_enabled_window_menu_without_renderer_uia(
    tmp_path, monkeypatch, failure
):
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native
    from tests.e2e import product_e2e_runner as runner

    sent = []

    def menu_string(_menu, index, text, _length, _flags):
        text.value = "恢复界面(&U)" if index == 1 and failure != "missing" else "Close"
        return len(text.value)

    api = SimpleNamespace(
        GetSystemMenu=lambda *_args: 88,
        GetMenuItemCount=lambda *_args: 2,
        GetMenuStringW=menu_string,
        GetMenuState=lambda *_args: 1 if failure == "disabled" else 0,
        GetMenuItemID=lambda *_args: 4096,
        GetForegroundWindow=lambda: 99 if failure == "background" else 14,
        GetDpiForWindow=lambda _hwnd: 0 if failure == "dpi" else 144,
    )
    monkeypatch.setattr(
        runner,
        "_prepare_native_uia_observer",
        lambda: pytest.fail("hung renderer UIA is not needed"),
    )
    monkeypatch.setattr(native, "_send_input", lambda _native, **kwargs: sent.append(kwargs))
    monkeypatch.setattr(
        runner,
        "_DocumentNativeWindows",
        lambda: SimpleNamespace(
            user32=api,
            windows=lambda: [{"pid": 12, "hwnd": 14, "visible": True, "title": "VibeTable"}],
            foreground=lambda *_args: None,
            foreground_observation={"hostHwnd": 14, "hostPid": 12},
            owner=lambda _hwnd: 99 if failure == "foreign" else 12,
            close=lambda: None,
        ),
    )
    result = native.handle_plugin_native_request(
        {
            "requestId": "owned-recovery",
            "action": "recover",
            "buttonId": "plugin-recover",
            "stage": "loop",
        },
        host_pid=12,
        evidence=tmp_path,
    )
    if failure:
        assert result["status"] == "failed"
        assert not sent
    else:
        assert result["status"] == "completed"
        assert result["menu"] == {"id": 4096, "label": "恢复界面(&U)"}
        assert result["input"] == "SendInput"
        assert result["dpi"] == 144
        assert sent == [{"recovery_menu": True}]


def test_recovery_input_opens_the_system_menu_and_releases_modifiers():
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native

    events = []

    def send(count, inputs, _size):
        events.extend(
            (inputs[index].payload.keyboard.vk, inputs[index].payload.keyboard.flags)
            for index in range(count)
        )
        return count

    native._send_input(SimpleNamespace(user32=SimpleNamespace(SendInput=send)), recovery_menu=True)
    assert events == [(0x12, 0), (0x20, 0), (0x20, 2), (0x12, 2), (0x55, 0), (0x55, 2)]


def test_system_contrast_is_refused_outside_controlled_github_runner(monkeypatch) -> None:
    from tests.e2e import plugin_application_native as native

    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    monkeypatch.setenv("CI", "true")
    with pytest.raises(OSError, match="controlled GitHub CI runner"):
        native._require_controlled_contrast_runner()


def test_controlled_contrast_scope_restores_original_flags_and_scheme_on_cleanup(
    monkeypatch, tmp_path: Path
) -> None:
    from tests.e2e import plugin_application_native as native

    current = {"flags": 2, "scheme": "original scheme"}
    calls = []

    def parameters(flags=None, scheme=""):
        if flags is not None:
            calls.append((flags, scheme))
            current.update(flags=flags, scheme=scheme)
        return dict(current)

    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    monkeypatch.setattr(native, "_contrast_original", None)
    monkeypatch.setattr(native, "_contrast_parameters", parameters)
    try:
        enabled = native._change_system_contrast("contrast-on", tmp_path)
        assert enabled["observed"]["flags"] == 3
        assert json.loads((tmp_path / "plugin-contrast-original.json").read_text()) == {
            "flags": 2,
            "scheme": "original scheme",
        }
    finally:
        restored = native.restore_system_contrast()
    assert restored["status"] == "restored"
    assert current == {"flags": 2, "scheme": "original scheme"}
    assert calls == [(3, "original scheme"), (2, "original scheme")]


def test_team_tasks_authored_script_keeps_hash_routes_closed() -> None:
    root = Path(__file__).resolve().parents[2]
    completed = subprocess.run(
        [str(ensure_node(root)), "--test", "tests/e2e/team_tasks_app_routes.test.mjs"],
        cwd=root,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
        timeout=30,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr


def test_contrast_restore_mismatch_keeps_exact_facts_and_fails_closed(tmp_path, monkeypatch):
    from tests.e2e import plugin_application_native as native

    original = {"flags": 126, "scheme": ""}
    observed = {"flags": 126, "scheme": "unexpected scheme"}
    calls = []

    def parameters(flags=None, scheme=""):
        if flags is not None:
            calls.append((flags, scheme))
        return dict(observed)

    monkeypatch.setattr(native, "_contrast_original", original)
    monkeypatch.setattr(native, "_contrast_parameters", parameters)
    with pytest.raises(OSError, match="restoration did not match"):
        native.restore_system_contrast(evidence=tmp_path)
    diagnostic = json.loads((tmp_path / "plugin-contrast-restoration.json").read_text())
    assert diagnostic == {
        "status": "failed",
        "original": original,
        "attempt": original,
        "onObserved": None,
        "observed": observed,
        "error": "controlled runner system contrast restoration did not match the recorded original",
    }
    assert calls == [(126, "")]
    assert native._contrast_original == original


def test_native_contrast_failure_returns_actual_restoration_facts(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native
    from tests.e2e import product_e2e_runner as runner

    original = {"flags": 126, "scheme": ""}
    observed = {"flags": 127, "scheme": ""}
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    monkeypatch.setattr(native, "_contrast_original", original)
    monkeypatch.setattr(native, "_contrast_parameters", lambda *_args: dict(observed))
    monkeypatch.setattr(runner, "_prepare_native_uia_observer", lambda: None)
    monkeypatch.setattr(
        runner,
        "_DocumentNativeWindows",
        lambda: SimpleNamespace(
            windows=lambda: [{"pid": 12, "hwnd": 14, "visible": True, "title": "VibeTable"}],
            owner=lambda _hwnd: 12,
            foreground=lambda *_args, **_kwargs: None,
            close=lambda: None,
        ),
    )
    result = native.handle_plugin_native_request(
        {
            "requestId": "restoration-request",
            "action": "contrast-off",
            "buttonId": "plugin-recover",
            "stage": "contrast",
        },
        host_pid=12,
        evidence=tmp_path,
    )
    assert result["status"] == "failed"
    assert result["requestId"] == "restoration-request"
    assert result["contrast"]["original"] == original
    assert result["contrast"]["observed"] == observed
    assert native._contrast_original == original


@pytest.mark.parametrize("action", ["contrast-on", "contrast-off"])
def test_system_contrast_requests_succeed_without_a_foreground_input_owner(
    tmp_path, monkeypatch, action
):
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native
    from tests.e2e import product_e2e_runner as runner

    # Windows can temporarily report no foreground window during a contrast transition.
    activations = []
    writes = []
    current = {"flags": 127 if action == "contrast-off" else 126, "scheme": ""}

    def parameters(flags=None, scheme=""):
        if flags is not None:
            writes.append((flags, scheme))
            current.update(flags=flags, scheme=scheme)
        return dict(current)

    window = runner._DocumentNativeWindows.__new__(runner._DocumentNativeWindows)
    window.user32 = SimpleNamespace(
        GetForegroundWindow=lambda: 0,
        SetForegroundWindow=lambda hwnd: activations.append(("activate", hwnd)) or True,
        SendMessageTimeoutW=lambda *args: activations.append(("synchronize", args[5])) or True,
    )
    window.owner = lambda _hwnd: 12
    window.windows = lambda: [{"pid": 12, "hwnd": 14, "visible": True, "title": "VibeTable"}]
    window.close = lambda: None
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    monkeypatch.setattr(
        native,
        "_contrast_original",
        None if action == "contrast-on" else {"flags": 126, "scheme": ""},
    )
    monkeypatch.setattr(native, "_contrast_on_observed", None)
    monkeypatch.setattr(native, "_contrast_parameters", parameters)
    monkeypatch.setattr(
        runner,
        "_prepare_native_uia_observer",
        lambda: pytest.fail("system settings must not depend on the UIA observer"),
    )
    monkeypatch.setattr(runner, "_DocumentNativeWindows", lambda: window)

    result = native.handle_plugin_native_request(
        {
            "requestId": "no-foreground-window",
            "action": action,
            "buttonId": "plugin-recover",
            "stage": "contrast",
        },
        host_pid=12,
        evidence=tmp_path,
    )
    assert result["status"] == "completed", result
    assert activations == []
    if action == "contrast-off":
        assert writes == [(126, "")]
        assert result["contrast"]["status"] == "restored"
        assert result["contrast"]["observed"] == {"flags": 126, "scheme": ""}
        assert native._contrast_original is None
    else:
        assert writes == [(127, "")]
        assert result["contrast"]["status"] == "enabled"
        assert result["contrast"]["observed"]["flags"] & 1 == 1


def test_system_contrast_requests_keep_the_owned_host_identity_gate(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native
    from tests.e2e import product_e2e_runner as runner

    writes = []
    original = {"flags": 126, "scheme": ""}
    window = runner._DocumentNativeWindows.__new__(runner._DocumentNativeWindows)
    window.user32 = SimpleNamespace(GetForegroundWindow=lambda: 0)
    window.owner = lambda _hwnd: 99
    window.windows = lambda: [{"pid": 12, "hwnd": 14, "visible": True, "title": "VibeTable"}]
    window.close = lambda: None
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("CI", "true")
    monkeypatch.setattr(native, "_contrast_original", dict(original))
    monkeypatch.setattr(
        native, "_contrast_parameters", lambda flags=None, scheme="": writes.append((flags, scheme))
    )
    monkeypatch.setattr(runner, "_prepare_native_uia_observer", lambda: None)
    monkeypatch.setattr(runner, "_DocumentNativeWindows", lambda: window)

    result = native.handle_plugin_native_request(
        {
            "requestId": "foreign-owner",
            "action": "contrast-off",
            "buttonId": "plugin-recover",
            "stage": "contrast",
        },
        host_pid=12,
        evidence=tmp_path,
    )
    assert result["status"] == "failed"
    assert "changed" in result["error"]
    assert writes == []
    assert native._contrast_original == original


def test_contrast_evidence_failure_does_not_prevent_os_restoration(tmp_path, monkeypatch):
    from tests.e2e import plugin_application_native as native

    original = {"flags": 126, "scheme": ""}
    calls = []

    def parameters(flags=None, scheme=""):
        if flags is not None:
            calls.append((flags, scheme))
        return dict(original)

    real_write = Path.write_text

    def write(path, data, **kwargs):
        if (
            path.name == "plugin-contrast-restoration.json"
            and json.loads(data)["status"] == "attempting"
        ):
            raise OSError("diagnostic write failed")
        return real_write(path, data, **kwargs)

    monkeypatch.setattr(native, "_contrast_original", original)
    monkeypatch.setattr(native, "_contrast_parameters", parameters)
    monkeypatch.setattr(Path, "write_text", write)
    with pytest.raises(OSError, match="diagnostic write failed"):
        native.restore_system_contrast(evidence=tmp_path)
    assert calls == [(126, "")]
    diagnostic = json.loads((tmp_path / "plugin-contrast-restoration.json").read_text())
    assert diagnostic["observed"] == original
    assert diagnostic["status"] == "failed"


def test_unspecified_off_scheme_only_accepts_the_observed_enabled_default(tmp_path, monkeypatch):
    from tests.e2e import plugin_application_native as native

    original = {"flags": 126, "scheme": ""}
    current = {"flags": 127, "scheme": "High Contrast Black"}
    on_observed = dict(current)

    def parameters(flags=None, scheme=""):
        if flags is not None:
            current["flags"] = flags
            if scheme:
                current["scheme"] = scheme
        return dict(current)

    monkeypatch.setattr(native, "_contrast_original", original)
    monkeypatch.setattr(native, "_contrast_on_observed", on_observed, raising=False)
    monkeypatch.setattr(native, "_contrast_parameters", parameters)
    result = native.restore_system_contrast(evidence=tmp_path)
    assert result["status"] == "restored"
    assert result["onObserved"] == on_observed
    assert result["schemeMaterialization"] == "unspecified-default-materialized"
    assert native._contrast_original is None


def test_highcontrast_get_reads_borrowed_system_pointer_without_freeing(monkeypatch):
    import ctypes
    from ctypes import wintypes
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native

    class Value(ctypes.Structure):
        _fields_ = [("size", wintypes.UINT), ("flags", wintypes.DWORD), ("scheme", ctypes.c_void_p)]

    # GET borrows one stable system-owned pointer: repeated reads return the
    # same value, and LocalFree on that borrowed address corrupts the heap
    # (remote CI QA parent exit 0xC0000374). SET keeps caller-owned storage.
    buffer = ctypes.create_unicode_buffer("High Contrast Black")
    address = ctypes.addressof(buffer)
    freed = []

    def spi(action, size, pointer, update):
        value = ctypes.cast(pointer, ctypes.POINTER(Value)).contents
        if action == 0x42:
            assert value.scheme is None
            value.flags = 127
            value.scheme = address
        else:
            assert ctypes.wstring_at(value.scheme) == "explicit scheme"
        return True

    def free(pointer):
        freed.append(pointer)
        return None

    monkeypatch.setattr(
        ctypes,
        "WinDLL",
        lambda name, **_kwargs: SimpleNamespace(SystemParametersInfoW=spi, LocalFree=free),
    )
    assert native._contrast_parameters() == {"flags": 127, "scheme": "High Contrast Black"}
    assert native._contrast_parameters() == {"flags": 127, "scheme": "High Contrast Black"}
    assert freed == []
    native._contrast_parameters(126, "explicit scheme")
    assert freed == []


def test_highcontrast_get_failure_does_not_free_partially_filled_pointer(monkeypatch):
    import ctypes
    from ctypes import wintypes
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native

    class Value(ctypes.Structure):
        _fields_ = [("size", wintypes.UINT), ("flags", wintypes.DWORD), ("scheme", ctypes.c_void_p)]

    freed = []
    # Keep the borrowed buffer alive for the whole call, like the stable
    # system-owned GET pointer whose address only makes sense while borrowed.
    buffer = ctypes.create_unicode_buffer("High Contrast Black")
    address = ctypes.addressof(buffer)

    def spi(action, size, pointer, update):
        if action == 0x42:
            # A failing GET can still leave the borrowed pointer filled, so
            # any re-added free-on-error path must fail this regression too.
            value = ctypes.cast(pointer, ctypes.POINTER(Value)).contents
            value.flags = 127
            value.scheme = address
        return False

    def free(pointer):
        freed.append(pointer)
        return None

    monkeypatch.setattr(
        ctypes,
        "WinDLL",
        lambda name, **_kwargs: SimpleNamespace(SystemParametersInfoW=spi, LocalFree=free),
    )
    with pytest.raises(OSError, match="WinError"):
        native._contrast_parameters()
    assert freed == []


@pytest.mark.parametrize(
    ("original", "on_observed", "restored"),
    [
        (
            {"flags": 126, "scheme": "explicit"},
            {"flags": 127, "scheme": "explicit"},
            {"flags": 126, "scheme": "other"},
        ),
        (
            {"flags": 127, "scheme": ""},
            {"flags": 127, "scheme": "Black"},
            {"flags": 127, "scheme": "Black"},
        ),
        (
            {"flags": 126, "scheme": ""},
            {"flags": 127, "scheme": "Black"},
            {"flags": 126, "scheme": "White"},
        ),
        ({"flags": 126, "scheme": ""}, None, {"flags": 126, "scheme": "Black"}),
        (
            {"flags": 126, "scheme": ""},
            {"flags": 127, "scheme": "Black"},
            {"flags": 124, "scheme": "Black"},
        ),
    ],
)
def test_contrast_restoration_rejects_unproved_scheme_or_flag_changes(
    tmp_path, monkeypatch, original, on_observed, restored
):
    from tests.e2e import plugin_application_native as native

    monkeypatch.setattr(native, "_contrast_original", original)
    monkeypatch.setattr(native, "_contrast_on_observed", on_observed)
    monkeypatch.setattr(native, "_contrast_parameters", lambda *_args: dict(restored))
    with pytest.raises(OSError, match="restoration did not match"):
        native.restore_system_contrast(evidence=tmp_path)
    assert native._contrast_original == original


def test_native_chrome_settles_owned_readiness_before_its_single_screenshot(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native

    button = {
        "id": "plugin-recover",
        "pid": 12,
        "enabled": True,
        "x": 10,
        "y": 20,
        "width": 30,
        "height": 40,
    }
    commands = []

    def observe(command, **kwargs):
        commands.append(command)
        assert 0 < kwargs["timeout"] <= 15
        return SimpleNamespace(
            stdout=json.dumps(
                {"pid": 12, "hwnd": 14, "buttons": [] if len(commands) == 1 else [button]}
            )
        )

    monkeypatch.setattr(native.subprocess, "run", observe)
    monkeypatch.setattr(native.time, "sleep", lambda _delay: None)
    owned = SimpleNamespace(owner=lambda _hwnd: 12, _root_at=lambda _x, _y: 14)
    observation, found = native._observe_owned_chrome(
        owned,
        tmp_path / "observer",
        14,
        12,
        {"action": "observe", "stage": "contrast", "buttonId": "plugin-recover"},
        tmp_path / "capture.png",
        deadline=native.time.monotonic() + 15,
    )
    assert [command[1] for command in commands] == ["--buttons", "--buttons", "--screenshot"]
    assert found == button
    assert json.loads((tmp_path / "plugin-native-observation.json").read_text()) == observation


def test_native_chrome_foreign_owner_fails_without_observation_retry(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native

    calls = []

    def observe(*args, **kwargs):
        calls.append(args)
        return SimpleNamespace(stdout=json.dumps({"pid": 99, "hwnd": 14, "buttons": []}))

    monkeypatch.setattr(native.subprocess, "run", observe)
    owned = SimpleNamespace(owner=lambda _hwnd: 12)
    with pytest.raises(ValueError, match="identity changed"):
        native._observe_owned_chrome(
            owned,
            tmp_path / "observer",
            14,
            12,
            {"action": "observe", "stage": "contrast", "buttonId": "plugin-recover"},
            tmp_path / "capture.png",
            deadline=native.time.monotonic() + 15,
        )
    assert len(calls) == 1


def test_native_recovery_settle_polls_the_existing_budget_until_recover_reenables(
    tmp_path, monkeypatch
):
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native

    # DOM readiness can precede host recovery; capture only the enabled endpoint.
    button = {
        "id": "plugin-recover",
        "pid": 12,
        "enabled": False,
        "x": 846,
        "y": 35,
        "width": 70,
        "height": 24,
    }
    commands = []

    def observe(command, **kwargs):
        commands.append(command[1])
        payload = dict(button)
        if len(commands) > 3:
            payload["enabled"] = True
        return SimpleNamespace(stdout=json.dumps({"pid": 12, "hwnd": 14, "buttons": [payload]}))

    monkeypatch.setattr(native.subprocess, "run", observe)
    monkeypatch.setattr(native.time, "sleep", lambda _delay: None)
    owned = SimpleNamespace(owner=lambda _hwnd: 12, _root_at=lambda _x, _y: 14)
    observation, found = native._observe_owned_chrome(
        owned,
        tmp_path / "observer",
        14,
        12,
        {"action": "observe", "stage": "crashed", "buttonId": "plugin-recover"},
        tmp_path / "capture.png",
        deadline=native.time.monotonic() + 15,
    )
    assert found["enabled"] is True
    assert commands == ["--buttons", "--buttons", "--buttons", "--buttons", "--screenshot"]
    assert observation["pid"] == 12


def test_native_recovery_settle_exhausts_its_request_budget_when_never_reenabled(
    tmp_path, monkeypatch
):
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native

    button = {
        "id": "plugin-recover",
        "pid": 12,
        "enabled": False,
        "x": 10,
        "y": 20,
        "width": 30,
        "height": 40,
    }
    clock = [100.0]
    calls = []

    def observe(command, **kwargs):
        calls.append(command)
        clock[0] += 8
        return SimpleNamespace(
            stdout=json.dumps({"pid": 12, "hwnd": 14, "buttons": [dict(button)]})
        )

    monkeypatch.setattr(native.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(native.time, "sleep", lambda _delay: None)
    monkeypatch.setattr(native.subprocess, "run", observe)
    owned = SimpleNamespace(owner=lambda _hwnd: 12, _root_at=lambda _x, _y: 14)
    with pytest.raises(OSError, match="did not settle within its request budget"):
        native._observe_owned_chrome(
            owned,
            tmp_path / "observer",
            14,
            12,
            {"action": "observe", "stage": "recovered", "buttonId": "plugin-recover"},
            tmp_path / "capture.png",
            deadline=112,
        )
    assert len(calls) == 2


def test_native_recovery_settle_fails_at_once_when_a_foreign_window_owns_the_entry(
    tmp_path, monkeypatch
):
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native

    button = {
        "id": "plugin-recover",
        "pid": 12,
        "enabled": True,
        "x": 10,
        "y": 20,
        "width": 30,
        "height": 40,
    }
    calls = []

    def observe(command, **kwargs):
        calls.append(command)
        return SimpleNamespace(
            stdout=json.dumps({"pid": 12, "hwnd": 14, "buttons": [dict(button)]})
        )

    monkeypatch.setattr(native.subprocess, "run", observe)
    monkeypatch.setattr(native.time, "sleep", lambda _delay: None)
    owned = SimpleNamespace(owner=lambda _hwnd: 12, _root_at=lambda _x, _y: 99)
    with pytest.raises(OSError, match="missing, disabled or obscured"):
        native._observe_owned_chrome(
            owned,
            tmp_path / "observer",
            14,
            12,
            {"action": "observe", "stage": "crashed", "buttonId": "plugin-recover"},
            tmp_path / "capture.png",
            deadline=native.time.monotonic() + 15,
        )
    assert len(calls) == 1


@pytest.mark.parametrize(
    ("stage", "button_id"),
    [("crashed", "plugin-confirm-approve"), ("recovered", "plugin-confirm-reject")],
)
def test_native_recovery_stages_do_not_wait_for_other_plugin_buttons(
    tmp_path, monkeypatch, stage, button_id
):
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native

    recover = {
        "id": "plugin-recover",
        "pid": 12,
        "enabled": True,
        "x": 8,
        "y": 8,
        "width": 8,
        "height": 8,
    }
    calls = []

    def observe(command, **kwargs):
        calls.append(command)
        return SimpleNamespace(
            stdout=json.dumps({"pid": 12, "hwnd": 14, "buttons": [dict(recover)]})
        )

    monkeypatch.setattr(native.subprocess, "run", observe)
    monkeypatch.setattr(native.time, "sleep", lambda _delay: None)
    owned = SimpleNamespace(owner=lambda _hwnd: 12, _root_at=lambda _x, _y: 14)
    with pytest.raises(OSError, match="missing, disabled or obscured"):
        native._observe_owned_chrome(
            owned,
            tmp_path / "observer",
            14,
            12,
            {"action": "observe", "stage": stage, "buttonId": button_id},
            tmp_path / "capture.png",
            deadline=native.time.monotonic() + 15,
        )
    assert len(calls) == 1


@pytest.mark.parametrize("as_bytes", [True, False])
@pytest.mark.parametrize("failure", ["timeout", "nonzero"])
def test_native_plugin_observer_failure_keeps_bounded_stage_stderr_without_input(
    tmp_path: Path, monkeypatch, failure: str, as_bytes: bool
) -> None:
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native
    from tests.e2e import product_e2e_runner as runner

    # The observer's stderr carries fixed UIA_STAGE boundaries; a failure
    # result must keep them bounded (4096) instead of only str(error), must
    # never keep the stdout chrome document, and must not send input.
    sent: list[str] = []
    stderr = (
        "UIA_STAGE plugin-root begin elapsedMs=2\n"
        "UIA_STAGE plugin-capture begin elapsedMs=4100\n" + "x" * 5000
    )
    command = ["NativeUiaObserver.exe", "--screenshot", "14"]
    payload = stderr.encode("utf-8") if as_bytes else stderr

    def observe(*_args, **_kwargs):
        if failure == "timeout":
            raise subprocess.TimeoutExpired(
                command, 5, output=b'{"secret": "PRIVATE_CHROME_STDOUT"}', stderr=payload
            )
        raise subprocess.CalledProcessError(
            1, command, output=b'{"secret": "PRIVATE_CHROME_STDOUT"}', stderr=payload
        )

    monkeypatch.setattr(native.subprocess, "run", observe)
    monkeypatch.setattr(native, "_send_input", lambda *_args, **_kwargs: sent.append("input"))
    monkeypatch.setattr(runner, "_prepare_native_uia_observer", lambda: None)
    monkeypatch.setattr(
        runner,
        "_DocumentNativeWindows",
        lambda: SimpleNamespace(
            windows=lambda: [{"pid": 12, "hwnd": 14, "visible": True, "title": "VibeTable"}],
            foreground=lambda *_args: None,
            close=lambda: None,
        ),
    )
    result = native.handle_plugin_native_request(
        {
            "requestId": "observer-failure",
            "action": "click",
            "buttonId": "plugin-recover",
            "stage": "application",
        },
        host_pid=12,
        evidence=tmp_path,
    )
    assert result["status"] == "failed"
    assert result["requestId"] == "observer-failure"
    uia_failure = result["uiaFailure"]
    if failure == "timeout":
        assert uia_failure["returnCode"] is None
        assert uia_failure["timeoutSeconds"] == 5
        assert "timed out after 5 seconds" in result["error"]
    else:
        assert uia_failure["returnCode"] == 1
        assert "timeoutSeconds" not in uia_failure
    assert uia_failure["stderr"].startswith("UIA_STAGE plugin-root begin elapsedMs=2")
    assert len(uia_failure["stderr"]) == 4096
    assert sent == []
    assert "PRIVATE_CHROME_STDOUT" not in json.dumps(result)


def test_failed_on_scheme_observation_still_restores_but_cannot_exempt_mismatch(
    tmp_path, monkeypatch
):
    from tests.e2e import plugin_application_native as native

    original = {"flags": 126, "scheme": ""}
    calls = []

    def parameters(flags=None, scheme=""):
        if flags is not None:
            calls.append((flags, scheme))
            return {"flags": 126, "scheme": "Black"}
        if not calls:
            raise OSError("on scheme read failed")
        return {"flags": 126, "scheme": "Black"}

    monkeypatch.setattr(native, "_contrast_original", original)
    monkeypatch.setattr(native, "_contrast_on_observed", {"flags": 127, "scheme": ""})
    monkeypatch.setattr(native, "_contrast_parameters", parameters)
    with pytest.raises(OSError, match="on scheme read failed"):
        native.restore_system_contrast(evidence=tmp_path)
    assert calls == [(126, "")]
    diagnostic = json.loads((tmp_path / "plugin-contrast-restoration.json").read_text())
    assert diagnostic["status"] == "failed"
    assert diagnostic["observed"] == {"flags": 126, "scheme": "Black"}
    assert native._contrast_original == original


def test_native_foreground_failure_retains_current_owner_facts_without_retry(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native
    from tests.e2e import product_e2e_runner as runner

    attempts = []
    observation = {
        "beforeHwnd": 10,
        "beforePid": 21,
        "hostHwnd": 14,
        "hostPid": 12,
        "activationAccepted": True,
        "activationSynchronized": True,
        "afterHwnd": 16,
        "afterPid": 22,
        "hostOwnerPid": 12,
    }

    def foreground(*args, **_kwargs):
        attempts.append(args)
        raise OSError("packaged Host cannot become the foreground input owner")

    monkeypatch.setattr(runner, "_prepare_native_uia_observer", lambda: None)
    monkeypatch.setattr(
        runner,
        "_DocumentNativeWindows",
        lambda: SimpleNamespace(
            windows=lambda: [{"pid": 12, "hwnd": 14, "visible": True, "title": "VibeTable"}],
            foreground=foreground,
            foreground_observation=observation,
            close=lambda: None,
        ),
    )
    result = native.handle_plugin_native_request(
        {
            "requestId": "restored-owner",
            "action": "observe",
            "buttonId": "plugin-recover",
            "stage": "contrast-restored",
        },
        host_pid=12,
        evidence=tmp_path,
    )
    assert result["status"] == "failed"
    assert result["foreground"] == observation
    assert result["stage"] == "contrast-restored"
    assert attempts == [(14, 12)]


def test_native_plugin_click_on_zero_bounds_button_fails_without_input(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native
    from tests.e2e import product_e2e_runner as runner

    # A click whose only observed button has an Empty (zero-projected) bounds
    # must fail closed; the real caller sends input only after a ready
    # observation, so sent staying empty is meaningful for action=click.
    sent = []

    def observe(*_args, **_kwargs):
        return SimpleNamespace(
            stdout=json.dumps(
                {
                    "pid": 12,
                    "hwnd": 14,
                    "buttons": [
                        {
                            "id": "plugin-recover",
                            "pid": 12,
                            "enabled": True,
                            "focused": False,
                            "x": 0,
                            "y": 0,
                            "width": 0,
                            "height": 0,
                        }
                    ],
                }
            )
        )

    monkeypatch.setattr(native.subprocess, "run", observe)
    monkeypatch.setattr(native, "_send_input", lambda *_args, **_kwargs: sent.append("input"))
    monkeypatch.setattr(runner, "_prepare_native_uia_observer", lambda: None)
    monkeypatch.setattr(
        runner,
        "_DocumentNativeWindows",
        lambda: SimpleNamespace(
            windows=lambda: [{"pid": 12, "hwnd": 14, "visible": True, "title": "VibeTable"}],
            foreground=lambda *_args: None,
            owner=lambda _hwnd: 12,
            close=lambda: None,
        ),
    )
    result = native.handle_plugin_native_request(
        {
            "requestId": "zero-bounds-click",
            "action": "click",
            "buttonId": "plugin-recover",
            "stage": "application",
        },
        host_pid=12,
        evidence=tmp_path,
    )
    assert result["status"] == "failed"
    assert result["requestId"] == "zero-bounds-click"
    assert "missing, disabled or obscured" in result["error"]
    assert sent == []


@pytest.mark.parametrize(
    ("action", "stage"),
    [
        ("observe", "contrast"),
        ("observe", "contrast-restored"),
        ("observe", "application"),
        ("contrast-on", "contrast"),
        ("contrast-off", "contrast"),
    ],
)
def test_native_contrast_actions_only_wait_for_foreground_when_observing(
    tmp_path, monkeypatch, action, stage
):
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native
    from tests.e2e import product_e2e_runner as runner

    samples = iter([20, 0, 14])
    calls = []
    clock = [10.0]
    window = runner._DocumentNativeWindows.__new__(runner._DocumentNativeWindows)
    window.user32 = SimpleNamespace(
        GetForegroundWindow=lambda: next(samples, 14),
        SetForegroundWindow=lambda hwnd: calls.append(("activate", hwnd)) or True,
        SendMessageTimeoutW=lambda *args: calls.append(("synchronize", args[5])) or True,
    )
    window.owner = lambda hwnd: 12 if hwnd == 14 else 21
    window.windows = lambda: [{"pid": 12, "hwnd": 14, "visible": True, "title": "VibeTable"}]
    window.close = lambda: None
    monkeypatch.setattr(runner, "_prepare_native_uia_observer", lambda: None)
    monkeypatch.setattr(runner, "_DocumentNativeWindows", lambda: window)
    monkeypatch.setattr(runner.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(
        runner.time, "sleep", lambda seconds: clock.__setitem__(0, clock[0] + seconds)
    )

    def observe(*args, **kwargs):
        assert window.foreground_observation["afterHwnd"] == 14
        assert window.foreground_observation["hostOwnerPid"] == 12
        calls.append(("observe", kwargs["deadline"]))
        return {"pid": 12, "hwnd": 14}, {"x": 0, "y": 0, "width": 10, "height": 10}

    monkeypatch.setattr(native, "_observe_owned_chrome", observe)

    def change_contrast(requested_action, _evidence):
        assert window.owner(14) == 12
        assert calls == []
        calls.append(("contrast", requested_action))
        return {"status": "restored" if requested_action == "contrast-off" else "enabled"}

    monkeypatch.setattr(native, "_change_system_contrast", change_contrast)
    result = native.handle_plugin_native_request(
        {
            "requestId": "null-transition",
            "action": action,
            "buttonId": "plugin-recover",
            "stage": stage,
        },
        host_pid=12,
        evidence=tmp_path,
    )
    if action in {"contrast-on", "contrast-off"}:
        assert result["status"] == "completed", result
        assert calls == [("contrast", action)]
        return
    if stage == "application":
        assert result["status"] == "failed"
        assert result["foreground"]["afterHwnd"] == 0
        assert len(calls) == 2
    else:
        assert result["status"] == "completed", result
        assert calls[-1] == ("observe", 25.0)
        assert result["foreground"]["nullForegroundSamples"] == 1
    assert [name for name, _ in calls].count("activate") == 1
    assert calls[1] == ("synchronize", 2000)


def test_application_workspace_isolation_acceptance_checks_real_scope_receipts() -> None:
    root = Path(__file__).resolve().parents[2]
    completed = subprocess.run(
        [str(ensure_node(root)), "--test", "tests/e2e/plugin_workspace_isolation.test.mjs"],
        cwd=root,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
        timeout=30,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr


def test_native_chrome_uses_remaining_request_budget_for_cold_start(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native

    button = {
        "id": "plugin-confirm-reject",
        "pid": 12,
        "enabled": True,
        "x": 10,
        "y": 20,
        "width": 30,
        "height": 40,
    }
    clock = [100.0]
    calls = []

    def observe(command, **kwargs):
        calls.append(command)
        # CI recorded 4.6 seconds before capture even started. The existing
        # request budget must cover startup and capture without a second cap.
        assert kwargs["timeout"] == 12
        clock[0] += 6
        return SimpleNamespace(stdout=json.dumps({"pid": 12, "hwnd": 14, "buttons": [button]}))

    monkeypatch.setattr(native.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(native.subprocess, "run", observe)
    owned = SimpleNamespace(owner=lambda _hwnd: 12, _root_at=lambda _x, _y: 14)
    _, found = native._observe_owned_chrome(
        owned,
        tmp_path / "observer",
        14,
        12,
        {"action": "click", "stage": "rejected", "buttonId": button["id"]},
        tmp_path / "capture.png",
        deadline=112,
    )
    assert found == button
    assert len(calls) == 1


def test_native_input_is_rejected_after_request_deadline(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native
    from tests.e2e import product_e2e_runner as runner

    clock = [100.0]
    sent = []

    def observe(*args, **kwargs):
        clock[0] = kwargs["deadline"]
        return {}, {"x": 0, "y": 0, "width": 10, "height": 10}

    monkeypatch.setattr(native.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(native, "_observe_owned_chrome", observe)
    monkeypatch.setattr(native, "_send_input", lambda *a, **kw: sent.append(True))
    monkeypatch.setattr(runner, "_prepare_native_uia_observer", lambda: None)
    monkeypatch.setattr(
        runner,
        "_DocumentNativeWindows",
        lambda: SimpleNamespace(
            windows=lambda: [{"pid": 12, "hwnd": 14, "visible": True, "title": "VibeTable"}],
            foreground=lambda *a: None,
            close=lambda: None,
        ),
    )
    result = native.handle_plugin_native_request(
        {
            "requestId": "expired",
            "action": "click",
            "buttonId": "plugin-recover",
            "stage": "application",
        },
        host_pid=12,
        evidence=tmp_path,
    )
    assert result["status"] == "failed"
    assert "request budget" in result["error"]
    assert sent == []


@pytest.mark.parametrize("foreground_hwnd", [20, 30, 0, 14, 999])
def test_concurrent_confirmation_file_handshake_approves_foreground_bound_request_first(
    tmp_path, monkeypatch, foreground_hwnd
):
    """Replay #558 through JS file RPC and real Python activation/input guards.

    Win32/UIA are controlled seams here; this is not a packaged WPF run.
    """
    import time
    from types import SimpleNamespace

    from tests.e2e import plugin_application_native as native
    from tests.e2e import product_e2e_runner as runner

    root = Path(__file__).resolve().parents[2]
    host = {"hwnd": 14, "pid": 12, "visible": True, "title": "VibeTable"}
    pending_hwnds = [20, 30]
    active = [foreground_hwnd]
    sent, activations, checks = [], [], []
    window = runner._DocumentNativeWindows.__new__(runner._DocumentNativeWindows)
    window.user32 = SimpleNamespace(
        GetForegroundWindow=lambda: active[0],
        # Reproduce accepted+synchronized activation which leaves the peer
        # foreground. The production guard must refuse any input in that case.
        SetForegroundWindow=lambda hwnd: activations.append(hwnd) or True,
        SendMessageTimeoutW=lambda *args: True,
    )
    window.owner = lambda hwnd: 12 if hwnd in {14, 20, 30} else 99
    window.win32_owner = lambda hwnd: 14 if hwnd in pending_hwnds else 0
    window.windows = lambda: (
        [host]
        + [
            {"hwnd": hwnd, "pid": 12, "visible": True, "title": "VibeTable 插件确认"}
            for hwnd in pending_hwnds
        ]
    )
    window._root_at = lambda *_args: active[0]

    def observe(_native, _observer, hwnd, _pid, screenshot, **_kwargs):
        if screenshot is not None:
            screenshot.write_text("controlled observation seam", encoding="utf-8")
        return {
            "pid": 12,
            "hwnd": hwnd,
            "texts": [
                {
                    "kind": "edit",
                    "value": json.dumps(
                        [
                            {"tableId": "tbl_head", "recordId": "shared", "operation": "update"},
                            {
                                "tableId": "tbl_line",
                                "recordId": f"line{hwnd}",
                                "operation": "insert",
                            },
                        ]
                    ),
                }
            ],
            "buttons": [
                {
                    "id": "plugin-confirm-approve",
                    "pid": 12,
                    "enabled": True,
                    "x": 0,
                    "y": 0,
                    "width": 10,
                    "height": 10,
                }
            ],
        }

    def send(_native, **_kwargs):
        assert not (tmp_path / "plugin-native-request.json").exists()
        sent.append(active[0])
        pending_hwnds.remove(active[0])
        active[0] = pending_hwnds[0] if pending_hwnds else 14

    monkeypatch.setattr(native, "_observe_confirmation_chrome", observe)
    monkeypatch.setattr(native, "_send_input", send)
    pending = native._handle_confirmation_pending(
        window,
        tmp_path / "observer",
        12,
        {"requestId": "both-pending", "expectCount": 2},
        tmp_path,
        deadline=time.monotonic() + 5,
    )
    (tmp_path / "pending.json").write_text(json.dumps(pending), encoding="utf-8")
    script = """
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const { approveConcurrentConfirmations, matchPendingWindowsToRequests } = await import(pathToFileURL(process.argv[1]));
const evidenceDir = process.argv[2];
const pending = JSON.parse(await fs.readFile(`${evidenceDir}/pending.json`, 'utf8'));
const preview = hwnd => ({ effects: [
  { tableId: 'tbl_head', recordId: 'shared', operation: 'update' },
  { tableId: 'tbl_line', recordId: `line${hwnd}`, operation: 'insert' },
] });
const prepared = { first: preview(20), second: preview(30) };
const mapping = matchPendingWindowsToRequests(pending.windows, prepared.first, prepared.second);
const recorder = { check(name, success, evidence) {
  if (!success) throw new Error(`${name}: ${JSON.stringify(evidence)}`);
} };
await approveConcurrentConfirmations({ evidenceDir }, recorder, pending, prepared, mapping);
"""
    child = subprocess.Popen(
        [
            str(ensure_node(root)),
            "--input-type=module",
            "-e",
            script,
            str(root / "tests/e2e/plugin_integration.mjs"),
            str(tmp_path),
        ],
        cwd=root,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    deadline = time.monotonic() + 10
    try:
        while child.poll() is None and time.monotonic() < deadline:
            request_file = tmp_path / "plugin-native-request.json"
            request = runner._read_json(request_file)
            if request is not None and request["requestId"] not in checks:
                # Match the real driver: consume the slot before acknowledging it.
                request_file.unlink()
                checks.append(request["requestId"])
                try:
                    result = native._handle_confirmation_exact(
                        window,
                        tmp_path / "observer",
                        12,
                        request,
                        tmp_path,
                        deadline=time.monotonic() + 5,
                    )
                except (OSError, ValueError) as error:
                    result = {
                        "requestId": request["requestId"],
                        "status": "failed",
                        "error": str(error),
                    }
                runner._write_json_atomic(tmp_path / "plugin-native-result.json", result)
            time.sleep(0.01)
        stdout, stderr = child.communicate(timeout=1)
    finally:
        if child.poll() is None:
            child.kill()
            child.communicate()
    if foreground_hwnd in {20, 30}:
        assert child.returncode == 0, stdout + stderr
        assert sent == [foreground_hwnd, 30 if foreground_hwnd == 20 else 20]
        assert len(checks) == 2
    else:
        assert child.returncode != 0
        assert "foreground is not one of the bound pending confirmations" in stderr
        assert checks == []
        assert sent == []
    assert activations == []
    assert pending["foregroundHwnd"] == foreground_hwnd
    assert pending["input"] is None
    assert pending["foreground"] is None
