"""Contract tests for the Product runtime ownership inventory seam."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from contracts.v2.product_runtime_inventory import (
    ProductRuntimeInventoryError,
    load_product_runtime_inventory,
)

ROOT = Path(__file__).parents[2]
CATALOG = ROOT / "contracts" / "v2" / "fixtures" / "product-rpc-catalog.json"
INVENTORY = ROOT / "contracts" / "v2" / "product-runtime-ownership-inventory.json"


def _inventory_source() -> dict[str, object]:
    return json.loads(INVENTORY.read_text(encoding="utf-8"))


def _write_inventory(tmp_path: Path, source: dict[str, object]) -> Path:
    path = tmp_path / INVENTORY.name
    path.write_text(json.dumps(source, ensure_ascii=False), encoding="utf-8")
    return path


def _assert_error(
    expected_code: str,
    *,
    inventory_path: Path,
) -> ProductRuntimeInventoryError:
    with pytest.raises(ProductRuntimeInventoryError) as caught:
        load_product_runtime_inventory(inventory_path=inventory_path)
    assert caught.value.code == expected_code
    return caught.value


def test_inventory_covers_the_fresh_product_catalog_with_migrated_current_owners() -> None:
    catalog = json.loads(CATALOG.read_text(encoding="utf-8"))

    inventory = load_product_runtime_inventory()

    assert tuple(record.name for record in inventory.rpc_methods) == tuple(catalog["rpcMethods"])
    assert tuple(record.name for record in inventory.events) == tuple(catalog["eventTopics"])
    schema_get_table = inventory.require("rpc", "schema.getTable")
    assert schema_get_table.current_route == "goSidecar"
    assert schema_get_table.target_owner == "GO_AUTHORITY"
    file_list = inventory.require("rpc", "file.list")
    assert file_list.current_path == (
        "wpfHost",
        "goSidecar",
        "pocketBase",
    )
    assert file_list.evidence[0] == "sidecar/internal/productrpc/attachment.go"
    assert "file.token" not in catalog["rpcMethods"]
    reconcile = inventory.require("rpc", "events.reconcile")
    assert reconcile.current_route == "goSidecar"
    assert reconcile.target_owner == "GO_AUTHORITY"
    assert {
        record.name for record in inventory.rpc_methods if record.current_route == "goSidecar"
    } == {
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
        "materialGroup.commit",
        "materialGroup.delete",
        "materialGroup.listByDocument",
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
        "version.compare",
        "version.create",
        "version.delete",
        "version.list",
        "version.promote",
        "version.save",
        "schema.table.create",
        "table.applyPaste",
        "table.previewPaste",
        "settings.commitWorkCalendar",
        "settings.readWorkCalendar",
    }
    query_page = inventory.require("rpc", "query.page")
    assert query_page.group_id == "rpc.query-page"
    assert query_page.current_path == ("wpfHost", "goSidecar", "pocketBase")
    assert query_page.classification == "GO_AUTHORITY"
    assert query_page.cancellation == "cooperative"
    assert query_page.product_scenarios == ("04-json-round-trip",)
    snapshot = inventory.require("rpc", "query.validateSnapshot")
    assert snapshot.current_route == "goSidecar"
    protection = inventory.require("rpc", "plugin.fieldProtection.enable")
    assert protection.group_id == "rpc.plugin-field-protection"
    assert protection.current_path == ("wpfHost", "goSidecar", "pocketBase")
    assert protection.classification == "GO_AUTHORITY"
    assert protection.product_scenarios == ("54-plugin-models",)
    assert protection.evidence[0] == ("sidecar/internal/fieldprotection/fieldprotection.go")
    assert inventory.require("rpc", "plugin.fieldProtection.describe").current_route == "goSidecar"
    assert inventory.require("rpc", "plugin.fieldProtection.release").current_route == "goSidecar"
    assert snapshot.current_path == ("wpfHost", "goSidecar", "pocketBase")
    assert snapshot.classification == "GO_AUTHORITY"
    assert snapshot.cancellation == "cooperative"
    assert {
        record.name for record in inventory.rpc_methods if record.current_route == "wpfHost"
    } == {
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
        "shortcut.list",
        "shortcut.save",
        "shortcut.delete",
        "shortcut.launch",
        "gridState.get",
        "gridState.save",
        "settings.readDevice",
        "settings.saveDevice",
        "task.cancel",
        "task.create",
        "task.status",
    }
    device_settings = inventory.require("rpc", "settings.readDevice")
    assert device_settings.group_id == "rpc.device-settings"
    assert device_settings.current_path == ("renderer", "wpfHost")
    assert device_settings.product_scenarios == ()
    assert device_settings.evidence == (
        "backend/__main__.py",
        "desktop/src/VibeTable.Desktop/MainWindow.Product.cs",
        "desktop/src/VibeTable.Desktop/Services/DeviceSettingsRequestController.cs",
        "desktop/src/VibeTable.Desktop/Services/DeviceSettingsStore.cs",
        "desktop/src/VibeTable.Desktop/Services/WebMessageRouter.cs",
        "backend/contracts/settings_commands.py",
    )


def test_inventory_rejects_duplicate_json_properties(tmp_path: Path) -> None:
    text = INVENTORY.read_text(encoding="utf-8")
    duplicate = text.replace(
        '  "inventoryVersion": "1.0",',
        '  "inventoryVersion": "1.0",\n  "inventoryVersion": "1.0",',
        1,
    )
    inventory_path = tmp_path / INVENTORY.name
    inventory_path.write_text(duplicate, encoding="utf-8")

    error = _assert_error("duplicateProperty", inventory_path=inventory_path)

    assert error.subjects == ("inventoryVersion",)


def test_inventory_rejects_unknown_fields(tmp_path: Path) -> None:
    source = _inventory_source()
    source["unexpected"] = True

    error = _assert_error(
        "invalidShape",
        inventory_path=_write_inventory(tmp_path, source),
    )

    assert error.subjects == ("unexpected",)


def test_inventory_requires_exact_product_rpc_coverage(tmp_path: Path) -> None:
    source = _inventory_source()
    groups = source["groups"]
    assert isinstance(groups, list)
    group = next(item for item in groups if item["id"] == "rpc.schema-query-read")
    assert group["names"] == ["query.validateSnapshot"]
    removed = group["names"][0]
    groups.remove(group)

    error = _assert_error(
        "coverageMismatch",
        inventory_path=_write_inventory(tmp_path, source),
    )

    assert error.subjects == (f"missing:{removed}",)


def test_inventory_rejects_names_outside_the_effect_partition(tmp_path: Path) -> None:
    source = _inventory_source()
    groups = source["groups"]
    assert isinstance(groups, list)
    group = next(item for item in groups if item["id"] == "rpc.schema-query-read")
    group["effects"]["read"].append("schema.undeclared")

    error = _assert_error(
        "invalidSemantics",
        inventory_path=_write_inventory(tmp_path, source),
    )

    assert error.subjects == ("rpc.schema-query-read",)


def test_inventory_rejects_unknown_scenario_and_evidence_references(tmp_path: Path) -> None:
    source = _inventory_source()
    groups = source["groups"]
    assert isinstance(groups, list)
    group = groups[0]
    group["productScenarios"] = ["unknown-scenario"]

    scenario_error = _assert_error(
        "invalidReference",
        inventory_path=_write_inventory(tmp_path, source),
    )
    assert scenario_error.subjects == ("unknown-scenario",)

    group["productScenarios"] = []
    group["evidence"] = ["contracts/v2/does-not-exist.json"]
    evidence_error = _assert_error(
        "invalidReference",
        inventory_path=_write_inventory(tmp_path, source),
    )
    assert evidence_error.subjects == ("contracts/v2/does-not-exist.json",)


def test_inventory_rejects_evidence_outside_the_repository(tmp_path: Path) -> None:
    source = _inventory_source()
    groups = source["groups"]
    assert isinstance(groups, list)
    outside = tmp_path / "outside-evidence.py"
    outside.write_text("# not repository evidence\n", encoding="utf-8")
    groups[0]["evidence"] = [str(outside)]

    error = _assert_error(
        "invalidReference",
        inventory_path=_write_inventory(tmp_path, source),
    )

    assert error.subjects == (str(outside),)


def test_inventory_rejects_classification_target_mismatches(tmp_path: Path) -> None:
    source = _inventory_source()
    groups = source["groups"]
    assert isinstance(groups, list)
    group = next(item for item in groups if item["id"] == "rpc.device-settings")
    group["targetOwner"] = "GO_AUTHORITY"

    error = _assert_error(
        "invalidSemantics",
        inventory_path=_write_inventory(tmp_path, source),
    )

    assert error.subjects == ("rpc.device-settings",)


def test_inventory_rejects_temporary_bff_without_a_python_route(tmp_path: Path) -> None:
    source = _inventory_source()
    groups = source["groups"]
    assert isinstance(groups, list)
    group = next(item for item in groups if item["id"] == "rpc.file-list-read")
    group["currentRoute"] = "goSidecar"
    group["classification"] = "TEMPORARY_BFF"

    error = _assert_error(
        "invalidSemantics",
        inventory_path=_write_inventory(tmp_path, source),
    )

    assert error.subjects == ("rpc.file-list-read",)


def test_require_reports_unknown_entries() -> None:
    inventory = load_product_runtime_inventory()

    with pytest.raises(ProductRuntimeInventoryError) as caught:
        inventory.require("rpc", "schema.unknown")

    assert caught.value.code == "unknownEntry"
    assert caught.value.subjects == ("rpc:schema.unknown",)
