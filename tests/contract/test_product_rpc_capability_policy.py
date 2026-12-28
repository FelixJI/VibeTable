"""Public contract tests for the Product capability and routing policy seam."""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import cast

import pytest

from contracts.v2.product_rpc_capability_policy import (
    GO_OUTPUT,
    MANIFEST,
    MANIFEST_SCHEMA,
    POLICY,
    TS_OUTPUT,
    ProductCapabilityPolicyError,
    build_manifest,
)
from tests.contract.test_product_contracts import _validate

type PolicyMutation = Callable[[dict[str, object]], None]


def _remove_first_rpc(source: dict[str, object]) -> None:
    methods = source["rpcMethods"]
    assert isinstance(methods, list)
    methods.pop()


def _invalidate_first_rpc_scope(source: dict[str, object]) -> None:
    methods = source["rpcMethods"]
    assert isinstance(methods, list)
    assert methods
    first = methods[0]
    assert isinstance(first, dict)
    first["scope"] = "session"


def test_policy_joins_catalog_and_inventory_with_migrated_current_owners() -> None:
    manifest = build_manifest()

    assert manifest["contractVersion"] == "2.0"
    assert len(manifest["rpcMethods"]) == 129
    assert len(manifest["eventTopics"]) == 6
    preservation = next(
        item for item in manifest["rpcMethods"] if item["method"] == "pluginPreservation.snapshot"
    )
    assert preservation == {
        "method": "pluginPreservation.snapshot",
        "scope": "workspace",
        "audience": "hostOnly",
        "capabilityId": "plugin.preservation",
        "owner": "goSidecar",
        "effect": "read",
    }
    protection = {
        item["method"]: (item["audience"], item["effect"])
        for item in manifest["rpcMethods"]
        if item["capabilityId"] == "plugin.protection"
    }
    assert protection == {
        "plugin.fieldProtection.describe": ("hostOnly", "read"),
        "plugin.fieldProtection.enable": ("hostOnly", "write"),
        "plugin.fieldProtection.list": ("hostOnly", "read"),
        "plugin.fieldProtection.release": ("hostOnly", "write"),
    }
    assert all(
        item["owner"] == "goSidecar" and item["scope"] == "workspace"
        for item in manifest["rpcMethods"]
        if item["capabilityId"] == "plugin.protection"
    )
    schema = next(item for item in manifest["rpcMethods"] if item["method"] == "schema.getTable")
    assert schema == {
        "method": "schema.getTable",
        "scope": "workspace",
        "audience": "rendererPublic",
        "capabilityId": "schema.query",
        "owner": "goSidecar",
        "effect": "read",
    }
    assert {item["method"] for item in manifest["rpcMethods"] if item["owner"] != "pythonBff"} == {
        "command.list",
        "command.run",
        "data.importHistory",
        "file.applyHostChange",
        "file.saveHostFile",
        "path.registerExportTarget",
        "path.registerImportSource",
        "path.requestExportTarget",
        "path.requestImportSource",
        "path.resolveGrant",
        "path.revokeExportTarget",
        "plugin.cancelInstall",
        "plugin.fieldProtection.describe",
        "plugin.fieldProtection.enable",
        "plugin.fieldProtection.list",
        "plugin.fieldProtection.release",
        "shortcut.list",
        "shortcut.save",
        "shortcut.delete",
        "shortcut.launch",
        "contentProfile.commit",
        "contentProfile.delete",
        "contentProfile.load",
        "events.reconcile",
        "field.change.apply",
        "field.change.cancel",
        "field.change.plan",
        "field.change.status",
        "field.recycleBin.list",
        "field.settings.describe",
        "file.list",
        "formula.draft.validate",
        "formula.preview",
        "formula.validate",
        "gridState.get",
        "gridState.save",
        "history.applyRestore",
        "history.previewRestore",
        "history.read",
        "insights.dashboardQueryLimits",
        "insights.deleteDashboardWorkspace",
        "insights.executeDashboardQuery",
        "insights.listDashboards",
        "insights.panelManifest",
        "insights.readDashboardWorkspace",
        "insights.saveDashboardDraft",
        "interface.commit",
        "interface.delete",
        "interface.list",
        "interface.load",
        "legacyLayout.snapshot",
        "lookup.draft.preview",
        "lookup.list",
        "lookup.query",
        "lookup.valuePage",
        "materialGroup.commit",
        "materialGroup.delete",
        "materialGroup.listByDocument",
        "mutation.apply",
        "mutation.preview",
        "plugin.cancelTask",
        "plugin.commitInstall",
        "plugin.describeAction",
        "plugin.inspectInstall",
        "plugin.resolveFile",
        "plugin.resolveInteraction",
        "plugin.rollback",
        "plugin.setEnabledExecution",
        "plugin.startAction",
        "plugin.uninstall",
        "plugin.upgrade",
        "plugin.listAudit",
        "plugin.listAuditPage",
        "plugin.listCatalog",
        "plugin.listPendingCleanup",
        "plugin.setEnabled",
        "pluginPreservation.snapshot",
        "preset.delete",
        "preset.list",
        "preset.save",
        "query.cursorFetch",
        "query.cursorOpen",
        "query.page",
        "query.readRows",
        "query.selectionOpen",
        "query.validateSnapshot",
        "query.view",
        "recordDocumentLink.applyMatches",
        "recordDocumentLink.commit",
        "recordDocumentLink.delete",
        "recordDocumentLink.list",
        "recordDocumentLink.listByDocument",
        "recordDocumentLink.previewMatches",
        "recordDocumentLink.repair",
        "relation.applyDelta",
        "relation.createTarget",
        "relation.inspectPair",
        "relation.previewDelta",
        "relation.searchTargets",
        "relation.updateSingle",
        "schema.delete",
        "schema.describe",
        "schema.getTable",
        "task.cancel",
        "task.create",
        "task.status",
        "schema.list",
        "version.compare",
        "version.create",
        "version.delete",
        "version.list",
        "version.promote",
        "version.save",
        "schema.table.create",
        "settings.commitWorkCalendar",
        "settings.readWorkCalendar",
        "table.applyPaste",
        "table.previewPaste",
        "settings.readDevice",
        "settings.saveDevice",
    }
    schema_list = next(item for item in manifest["rpcMethods"] if item["method"] == "schema.list")
    assert schema_list == {
        "method": "schema.list",
        "scope": "workspace",
        "audience": "rendererPublic",
        "capabilityId": "schema.query",
        "owner": "goSidecar",
        "effect": "read",
    }
    query_page = next(item for item in manifest["rpcMethods"] if item["method"] == "query.page")
    assert query_page == {
        "method": "query.page",
        "scope": "workspace",
        "audience": "rendererPublic",
        "capabilityId": "schema.query",
        "owner": "goSidecar",
        "effect": "read",
    }
    assert (
        next(item for item in manifest["rpcMethods"] if item["method"] == "query.validateSnapshot")[
            "owner"
        ]
        == "goSidecar"
    )
    assert {item["owner"] for item in manifest["eventTopics"]} == {
        "goSidecar",
        "wpfHost",
    }
    events = {item["topic"]: item for item in manifest["eventTopics"]}
    assert events["data.changed"]["owner"] == "goSidecar"
    assert events["plugin.catalog.changed"]["owner"] == "goSidecar"
    assert events["realtime.recovered"]["owner"] == "goSidecar"
    assert events["task.changed"]["owner"] == "wpfHost"
    assert events["plugin.interaction.requested"]["audience"] == "rendererPublic"
    assert "plugin.file.requested" not in events


def test_generated_manifest_schema_is_closed_for_joined_entries() -> None:
    schema = json.loads(MANIFEST_SCHEMA.read_text(encoding="utf-8"))

    assert schema["additionalProperties"] is False
    rpc = schema["properties"]["rpcMethods"]["items"]
    assert rpc["additionalProperties"] is False
    assert schema["properties"]["rpcMethods"]["uniqueItems"] is True
    assert schema["properties"]["eventTopics"]["uniqueItems"] is True
    assert set(rpc["required"]) == {
        "method",
        "scope",
        "audience",
        "capabilityId",
        "owner",
        "effect",
    }


POLICY_MUTATIONS: list[tuple[PolicyMutation, str]] = [
    (lambda source: source.update(unknown=True), "policy has unknown or missing fields"),
    (
        _remove_first_rpc,
        "rpcMethods must exactly match catalog canonical order",
    ),
    (
        _invalidate_first_rpc_scope,
        "rpcMethods scope is invalid",
    ),
]


@pytest.mark.parametrize(
    ("mutate", "message"),
    POLICY_MUTATIONS,
)
def test_policy_fails_closed_for_authored_policy_mismatches(
    tmp_path: Path, mutate: PolicyMutation, message: str
) -> None:
    source = json.loads(POLICY.read_text(encoding="utf-8"))
    mutate(source)
    policy = tmp_path / "policy.json"
    policy.write_text(json.dumps(source), encoding="utf-8")

    with pytest.raises(ProductCapabilityPolicyError, match=message):
        build_manifest(policy)


def test_generated_types_and_current_owner_adapters_are_exact() -> None:
    from backend.contracts.generated_product_rpc_capabilities import (
        CurrentOwner,
        current_owner_methods,
    )

    public_types = TS_OUTPUT.read_text(encoding="utf-8")
    assert "export type ProductRpcMethod" in public_types
    global_methods = public_types.split("export const PRODUCT_RPC_GLOBAL_METHODS = ", 1)[1]
    assert json.loads(global_methods.split(" as const;", 1)[0]) == [
        "settings.readDevice",
        "settings.saveDevice",
    ]
    assert '"schema.getTable"' in public_types
    assert '"plugin.upgrade"' not in public_types
    methods = current_owner_methods("pythonBff")
    assert len(methods) == 9
    assert methods[0] == "data.applyImport"
    assert "data.readSheet" in methods
    assert '"data.readSheet"' not in public_types
    assert current_owner_methods("pythonWorker") == (
        "plugin.cancelTask",
        "plugin.commitInstall",
        "plugin.describeAction",
        "plugin.inspectInstall",
        "plugin.resolveFile",
        "plugin.resolveInteraction",
        "plugin.rollback",
        "plugin.setEnabledExecution",
        "plugin.startAction",
        "plugin.uninstall",
        "plugin.upgrade",
    )
    assert current_owner_methods("goSidecar") == (
        "contentProfile.commit",
        "contentProfile.delete",
        "contentProfile.load",
        "events.reconcile",
        "field.change.apply",
        "field.change.cancel",
        "field.change.plan",
        "field.change.status",
        "field.recycleBin.list",
        "field.settings.describe",
        "file.list",
        "formula.draft.validate",
        "formula.preview",
        "formula.validate",
        "history.applyRestore",
        "history.previewRestore",
        "history.read",
        "insights.dashboardQueryLimits",
        "insights.deleteDashboardWorkspace",
        "insights.executeDashboardQuery",
        "insights.listDashboards",
        "insights.panelManifest",
        "insights.readDashboardWorkspace",
        "insights.saveDashboardDraft",
        "interface.commit",
        "interface.delete",
        "interface.list",
        "interface.load",
        "legacyLayout.snapshot",
        "lookup.draft.preview",
        "lookup.list",
        "lookup.query",
        "lookup.valuePage",
        "materialGroup.commit",
        "materialGroup.delete",
        "materialGroup.listByDocument",
        "mutation.apply",
        "mutation.preview",
        "plugin.fieldProtection.describe",
        "plugin.fieldProtection.enable",
        "plugin.fieldProtection.list",
        "plugin.fieldProtection.release",
        "plugin.listAudit",
        "plugin.listAuditPage",
        "plugin.listCatalog",
        "plugin.listPendingCleanup",
        "plugin.setEnabled",
        "pluginPreservation.snapshot",
        "preset.delete",
        "preset.list",
        "preset.save",
        "query.cursorFetch",
        "query.cursorOpen",
        "query.page",
        "query.readRows",
        "query.selectionOpen",
        "query.validateSnapshot",
        "query.view",
        "recordDocumentLink.applyMatches",
        "recordDocumentLink.commit",
        "recordDocumentLink.delete",
        "recordDocumentLink.list",
        "recordDocumentLink.listByDocument",
        "recordDocumentLink.previewMatches",
        "recordDocumentLink.repair",
        "relation.applyDelta",
        "relation.createTarget",
        "relation.inspectPair",
        "relation.previewDelta",
        "relation.searchTargets",
        "relation.updateSingle",
        "schema.delete",
        "schema.describe",
        "schema.getTable",
        "schema.list",
        "schema.table.create",
        "settings.commitWorkCalendar",
        "settings.readWorkCalendar",
        "table.applyPaste",
        "table.previewPaste",
        "version.compare",
        "version.create",
        "version.delete",
        "version.list",
        "version.promote",
        "version.save",
    )
    assert current_owner_methods("wpfHost") == (
        "command.list",
        "command.run",
        "data.importHistory",
        "file.applyHostChange",
        "file.saveHostFile",
        "gridState.get",
        "gridState.save",
        "path.registerExportTarget",
        "path.registerImportSource",
        "path.requestExportTarget",
        "path.requestImportSource",
        "path.resolveGrant",
        "path.revokeExportTarget",
        "plugin.cancelInstall",
        "settings.readDevice",
        "settings.saveDevice",
        "shortcut.delete",
        "shortcut.launch",
        "shortcut.list",
        "shortcut.save",
        "task.cancel",
        "task.create",
        "task.status",
    )
    for method in ("task.startExecution", "task.cancelExecution", "data.readSheet"):
        entry = next(item for item in build_manifest()["rpcMethods"] if item["method"] == method)
        assert entry["audience"] == "hostOnly"
        assert entry["owner"] == "pythonBff"
    with pytest.raises(ValueError, match="unknown current owner"):
        current_owner_methods(cast(CurrentOwner, "retiredOwner"))

    go_adapter = GO_OUTPUT.read_text(encoding="utf-8")
    assert "type RPCDescriptor struct {" in go_adapter
    assert "func RPCDescriptors() []RPCDescriptor" in go_adapter
    assert "func CurrentOwnerRPCDescriptors(owner CurrentOwner) []RPCDescriptor" in go_adapter
    assert (
        '{Method: "schema.getTable", Scope: WorkspaceScope, Audience: RendererPublic, '
        'CapabilityID: "schema.query", Owner: GoSidecar, Effect: ReadEffect}' in go_adapter
    )
    assert (
        '{Method: "settings.saveDevice", Scope: GlobalScope, Audience: RendererPublic, '
        'CapabilityID: "host.preferences", Owner: WpfHost, Effect: WriteEffect}' in go_adapter
    )


def test_generated_manifest_validates_against_its_closed_schema() -> None:
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    schema = json.loads(MANIFEST_SCHEMA.read_text(encoding="utf-8"))

    _validate(manifest, schema, schema)


def test_schema_field_change_go_owner_retires_python_routes() -> None:
    from backend.contracts.product_rpc import PYTHON_PRODUCT_RPC_REGISTRY

    seven = {
        "field.change.apply",
        "field.change.cancel",
        "field.change.plan",
        "field.change.status",
        "field.recycleBin.list",
        "schema.table.create",
        "schema.delete",
    }
    for method in sorted(seven):
        entry = next(item for item in build_manifest()["rpcMethods"] if item["method"] == method)
        expected_capability = (
            "schema.definition"
            if method
            in {
                "field.change.apply",
                "field.change.cancel",
                "field.change.plan",
                "schema.table.create",
                "schema.delete",
            }
            else "schema.query"
        )
        expected_effect = (
            "read" if method in {"field.change.status", "field.recycleBin.list"} else "write"
        )
        assert entry == {
            "method": method,
            "scope": "workspace",
            "audience": "rendererPublic",
            "capabilityId": expected_capability,
            "owner": "goSidecar",
            "effect": expected_effect,
        }
    assert not (set(PYTHON_PRODUCT_RPC_REGISTRY) & seven)


def test_preservation_is_read_only_and_host_only() -> None:
    manifest = build_manifest()
    assert next(
        item for item in manifest["rpcMethods"] if item["method"] == "legacyLayout.snapshot"
    ) == {
        "method": "legacyLayout.snapshot",
        "scope": "workspace",
        "audience": "hostOnly",
        "capabilityId": "legacy.preservation",
        "owner": "goSidecar",
        "effect": "read",
    }
