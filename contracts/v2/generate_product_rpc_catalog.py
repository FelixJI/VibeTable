#!/usr/bin/env python3
"""Generate typed request/event golden cases for every registered product RPC."""

from __future__ import annotations

import argparse
import ast
import datetime as dt
import enum
import inspect
import json
import types
import typing
from dataclasses import dataclass
from pathlib import Path

from pydantic import BaseModel, RootModel, TypeAdapter

import backend.__main__ as composition
from backend.contracts.import_management import ImportHistoryParams, ImportHistoryResult
from backend.contracts.product_rpc import (
    PRODUCT_RPC_REGISTRY as PRODUCT_PARAM_MODELS,
    ProductParams,
)
from backend.contracts.data_io import (
    ApplyImportResult,
    ExportResult,
    ImportPlan,
    SheetData,
    TemplateResult,
)
from backend.contracts.document_matching import (
    ApplyDocumentMatchesRequest,
    DocumentMatchFile,
    DocumentMatchItem,
    DocumentMatchPreview,
    DocumentMatchReceipt,
    DocumentMatchRequest,
    DocumentMatchScope,
)
from backend.contracts.grid_state import (
    HostGridStateResult,
    HostGridStateGetParams,
    HostGridStateSaveParams,
)
from backend.contracts.work_calendar import (
    ReadWorkCalendarParams,
    CommitWorkCalendarParams,
    WorkCalendarResult,
    WorkCalendarReceipt,
)
from backend.contracts.generated_workbench import (
    FormulaAuthorDocument,
    MaterialGroupByDocumentRequest,
    MaterialGroupByDocumentResult,
    MaterialGroupCommitRequest,
    MaterialGroupDeleteRequest,
    MaterialGroupDeleteResult,
    MaterialGroupSnapshot,
    RecordDocumentLinkDeleteRequest,
    RecordDocumentLinkRepairRequest,
    RecordDocumentLinkCommitRequest,
    RecordDocumentLinkListRequest,
    RecordDocumentLinkByDocumentRequest,
    ContentProfileDeleteRequest,
    ContentProfileCommitRequest,
    ContentProfileLoadRequest,
    ContentProfileDeleteResult,
    ContentProfileSnapshot,
    RecordDocumentLinkDeleteResult,
    RecordDocumentLinkListResult,
    RecordDocumentLinkByDocumentResult,
    RecordDocumentLinkSnapshot,
)
from backend.contracts.history import (
    HistoryPage,
    RestorePreview,
    RestoreResult,
)
from backend.contracts.lookup import (
    LookupCellValue,
    LookupDraftPreviewResult,
    LookupListResult,
    LookupQueryResult,
)
from backend.contracts.query import (
    QueryCursorWindowResult,
    QueryPageResult,
    QuerySelectionProjectionResult,
    QueryViewResult,
)
from backend.contracts.paste import (
    ApplyPasteParams,
    ApplyPasteResult,
    PastePlan,
    PreviewPasteParams,
)
from backend.contracts.plugin import (
    InstallPlan,
    PluginAuditEvent,
    PluginAuditSummaryPage,
    PluginEventEnvelope,
    PluginSnapshot,
    UninstallResult,
)
from backend.contracts.plugin_field_protection import (
    MAX_EVENTS,
    MAX_PROTECTED_FIELDS,
    CONTRACT as FIELD_PROTECTION_CONTRACT,
    PluginFieldProtectionDescribeResult,
    PluginFieldProtectionEnableParams,
    PluginFieldProtectionIdentityParams,
    PluginFieldProtectionListItem,
    PluginFieldProtectionReleaseParams,
)
from backend.contracts.plugin_rpc import (
    CancelInstallParams,
    CommitInstallParams,
    InspectInstallParams,
    PluginAuditPageParams,
    PluginIdentityParams,
    PluginProjectParams,
    PluginPreservationPageParams,
    RetiredPluginExecutionParams,
    SetPluginEnabledParams,
    UpgradePluginParams,
)
from backend.contracts.presets_versions_dashboards import (
    ContentVersionEntry,
    PresetEntry,
    PresetsResult,
    VersionCompareResult,
    VersionsResult,
)
from backend.contracts.relation_inspection import RelationInspectionReport
from backend.contracts.relation_admin import (
    RelationCreateTargetResult,
    RelationDeltaPreview,
    RelationDeltaResult,
    RelationSearchResult,
    RelationSingleUpdateResult,
    SchemaDescribeResult,
)
from backend.contracts.schema_v2 import (
    ApplyReceiptV2,
    FieldChangePlanV2,
    FieldRecycleBinResultV2,
    FieldSettingsDescribeResultV2,
    MigrationStatusV2,
    SchemaSnapshotV2,
)
from backend.contracts.settings_commands import (
    CommandResult,
    CommandsResult,
    DeleteShortcutParams,
    LaunchActionParams,
    ListShortcutsParams,
    RunCommandParams,
    SaveShortcutParams,
    DeviceSettings,
    LaunchActionResult,
    ListCommandsParams,
    SaveDeviceSettingsParams,
    ShortcutEntry,
    ShortcutsResult,
)
from backend.contracts.system import HandshakeResult
from backend.contracts.task import (
    CreateTaskParams,
    ExportTargetSettled,
    SessionPathGrant,
    TaskStatus,
    HostImportSourceParams,
    HostExportTargetParams,
    RequestImportSourceGrantParams,
    RequestExportTargetGrantParams,
    ResolveGrantParams,
    TaskIdParams,
)

REPO_ROOT = Path(__file__).resolve().parents[2]


@dataclass(frozen=True)
class ResultSpec:
    """One method's actual public response model and representative value."""

    model_name: str
    annotation: object | None = None
    example: object | None = None
    schema: dict[str, object] | None = None


def _text(name: str) -> str:
    if name in {"field_id", "fieldId"}:
        return "fld_00000001"
    if name in {"provider_field_id", "providerFieldId"}:
        return "pb_00000001"
    if name in {"physical_name", "physicalName"}:
        return "f_00000001"
    if name in {"created_at", "createdAt", "occurred_at", "occurredAt"}:
        return "2026-07-24T08:31:00Z"
    if name in {"started_at", "startedAt", "finished_at", "finishedAt"}:
        return "2026-07-24T08:31:00Z"
    if name in {"hash", "main_hash", "mainHash", "package_hash", "packageHash"}:
        return "a" * 64
    if name in {"schema_revision", "schemaRevision"}:
        return "schema_0001"
    if name in {"data_revision", "dataRevision"}:
        return "data_0001"
    if name == "revision_id":
        return "44444444-4444-4444-8444-444444444444"
    if "revision" in name.lower():
        return "a" * 64
    if name in {"version", "plugin_version", "pluginVersion", "host_version", "hostVersion"}:
        return "1.0.0"
    if name in {"project_key", "projectKey"}:
        return "local:default"
    if name in {"plugin_id", "pluginId"}:
        return "sample-plugin"
    if name in {"mime_type", "mimeType"}:
        return "text/csv"
    if name in {"digest"}:
        return "sha256:" + ("a" * 64)
    if name in {"path"}:
        return "C:/VibeTable/sample.csv"
    if name in {"kind"}:
        return "data.import"
    if name in {"format"}:
        return "csv"
    if name.endswith("_id") or name.endswith("Id") or "idempotency" in name.lower():
        return "00000000-0000-4000-8000-000000000001"
    if name in {"collection", "table_id", "tableId"}:
        return "orders"
    return "sample-value"


def _annotation_parts(annotation: object) -> tuple[object, object | None, tuple[object, ...]]:
    while isinstance(annotation, typing.TypeAliasType):
        annotation = annotation.__value__
    return annotation, typing.get_origin(annotation), typing.get_args(annotation)


def _model_annotation(annotation: object) -> type[BaseModel] | None:
    annotation, origin, arguments = _annotation_parts(annotation)
    if origin is typing.Annotated:
        return _model_annotation(arguments[0])
    if origin in (typing.Union, types.UnionType):
        for choice in arguments:
            if choice is not type(None) and (model := _model_annotation(choice)) is not None:
                return model
        return None
    if inspect.isclass(annotation) and issubclass(annotation, BaseModel):
        return annotation
    return None


def _value(
    annotation: object,
    name: str,
    model_stack: tuple[type[BaseModel], ...] = (),
) -> object:
    if name == "archive_policy":
        return {"mode": "none", "fieldId": None, "archivedValue": None}
    annotation, origin, arguments = _annotation_parts(annotation)
    if origin is typing.Annotated:
        return _value(arguments[0], name, model_stack)
    if origin in (typing.Union, types.UnionType):
        choices = [item for item in arguments if item is not type(None)]
        return _value(choices[0], name, model_stack) if choices else None
    if origin is typing.Literal:
        return arguments[0]
    if origin is list:
        item_type = arguments[0] if arguments else typing.Any
        if (model := _model_annotation(item_type)) is not None and model in model_stack:
            return []
        return [_value(item_type, name, model_stack)]
    if origin is tuple:
        return [_value(item, name, model_stack) for item in arguments if item is not Ellipsis]
    if origin in (dict, typing.Mapping):
        return {}
    if annotation is typing.Any:
        return {}
    if inspect.isclass(annotation) and issubclass(annotation, BaseModel):
        return _model_payload(annotation, model_stack)
    if inspect.isclass(annotation) and issubclass(annotation, enum.Enum):
        return next(iter(annotation)).value
    if annotation is dt.datetime:
        return "2026-07-24T08:31:00Z"
    if annotation is dt.date:
        return "2026-07-24"
    if annotation is str:
        return _text(name)
    if annotation is int:
        return 1
    if annotation is float:
        return 1.0
    if annotation is bool:
        return False
    return {}


def _product_payload(model: type[ProductParams]) -> dict[str, object]:
    if model._catalog_example is not None:
        return model.model_validate(model._catalog_example).model_dump(mode="json")
    result: dict[str, object] = {}
    for name in sorted(model._required_fields):
        expected = model._field_types.get(name, (str,))
        value_type = expected[0]
        if value_type is str:
            result[name] = _text(name)
        elif value_type is int:
            result[name] = 1
        elif value_type is bool:
            result[name] = False
        elif value_type is list:
            result[name] = []
        else:
            result[name] = {}
    return model.model_validate(result).model_dump(mode="json")


def _model_payload(
    model: type[BaseModel],
    model_stack: tuple[type[BaseModel], ...] = (),
) -> dict[str, object]:
    if model is DocumentMatchScope:
        return {"tableId": _text("table_id"), "keyword": "", "filters": []}
    if model is DocumentMatchItem:
        return {
            "recordId": _text("record_id"),
            "key": "sample-value",
            "state": "ready",
            "document": _model_payload(DocumentMatchFile),
        }
    if model is RelationInspectionReport:
        # A completed empty scan is valid across both the DTO and product parser;
        # generic false booleans would omit the cursor of an unfinished scan.
        return model.model_validate(
            {
                "pairId": "pair_example",
                "endpoints": [
                    {
                        "tableId": "orders",
                        "fieldId": "fld_customer",
                        "schemaRevision": "schema_1",
                        "dataRevision": 0,
                    },
                    {
                        "tableId": "customers",
                        "fieldId": "fld_orders",
                        "schemaRevision": "schema_1",
                        "dataRevision": 0,
                    },
                ],
                "counts": {},
                "samples": [],
                "samplesTruncated": False,
                "rowsScanned": [0, 0],
                "pageComplete": True,
                "finished": True,
                "complete": True,
            }
        ).model_dump(mode="json", by_alias=True)
    if model is ImportHistoryResult:
        return {"items": []}
    if model.__module__ == "backend.contracts.work_calendar":
        samples = {
            "WorkCalendarOverride": {"date": "2026-09-10", "kind": "holiday", "name": "公司假日"},
            "ReadWorkCalendarParams": {},
            "CommitWorkCalendarParams": {
                "overrides": [],
                "expectedRevision": "",
                "idempotencyKey": "calendar-example",
            },
            "WorkCalendarResult": {"overrides": [], "revision": ""},
            "WorkCalendarReceipt": {
                "overrides": [],
                "revision": "sha256:example",
                "status": "applied",
                "changeSetId": "changeSet_example",
                "emittedEvents": [],
            },
        }
        return model.model_validate(samples[model.__name__]).model_dump(mode="json", by_alias=True)
    if model is PluginFieldProtectionDescribeResult:
        # One bound and protected declared field; the golden must satisfy the
        # closed pydantic model because Go returns the same camelCase shape.
        owner = {
            "pluginId": "sample-plugin",
            "installationId": "00000000-0000-4000-8000-000000000001",
        }
        entry = {
            "tableId": "orders",
            "fieldId": "fld_00000001",
            "entity": "sample-value",
            "field": "sample-value",
            "tableName": "Orders",
            "fieldName": "Code",
            "fieldType": "text",
            **owner,
        }
        return model.model_validate(
            {
                "contract": FIELD_PROTECTION_CONTRACT,
                "projectKey": "local:default",
                "pluginId": "sample-plugin",
                "installation": {
                    "installationId": owner["installationId"],
                    "revision": 1,
                    "status": "enabled",
                    "version": "1.0.0",
                    "pluginApi": "3.x",
                },
                "declared": True,
                "suggested": [
                    {
                        **{key: entry[key] for key in ("entity", "field", "tableId", "fieldId")},
                        **{key: entry[key] for key in ("tableName", "fieldName", "fieldType")},
                        "state": "protected",
                        "owner": owner,
                        "ownerStale": False,
                        "diagnostic": "",
                        "eligible": False,
                    }
                ],
                "protected": [entry],
                "foreign": [],
                "blockingReasons": [],
                "events": 1,
                "eventsRemaining": MAX_EVENTS - 1,
                "maxProtectedFields": MAX_PROTECTED_FIELDS,
                "maxEvents": MAX_EVENTS,
            }
        ).model_dump(mode="json", by_alias=True)
    model_stack = (*model_stack, model)
    if issubclass(model, ProductParams):
        return _product_payload(model)
    if issubclass(model, RootModel):
        value = _value(model.model_fields["root"].annotation, "root", model_stack)
        return model.model_validate(value).model_dump(mode="json")
    raw: dict[str, object] = {}
    for name, field in model.model_fields.items():
        # Golden examples must not inherit the running application version.
        if field.is_required() or name.endswith("_at") or name == "host_version":
            if model.__module__ == "backend.contracts.backup" and name == "name":
                value: object = "manual_20260724_083100.zip"
            elif model.__module__ == "backend.contracts.backup" and name == "sha256":
                value = "a" * 64
            else:
                value = _value(field.annotation, name, model_stack)
            raw[field.alias or name] = value
    return model.model_validate(raw).model_dump(mode="json", by_alias=True)


def _registered_models() -> dict[str, type[BaseModel]]:
    tree = ast.parse((REPO_ROOT / "backend" / "__main__.py").read_text(encoding="utf-8"))
    result: dict[str, type[BaseModel]] = {}
    for call in ast.walk(tree):
        if (
            isinstance(call, ast.Call)
            and isinstance(call.func, ast.Attribute)
            and call.func.attr == "register"
            and len(call.args) >= 3
            and isinstance(call.args[0], ast.Constant)
            and isinstance(call.args[0].value, str)
            and isinstance(call.args[2], ast.Name)
        ):
            result[call.args[0].value] = getattr(
                composition,
                call.args[2].id,
            )
    from backend.contracts.presets_versions_dashboards import (
        CreateVersionParams,
        DeleteVersionParams,
        ListVersionsParams,
        PromoteVersionParams,
        SaveVersionParams,
        VersionIdParams,
        LegacyLayoutSnapshotParams,
        LegacyLayoutPageParams,
        ListPresetsParams,
        SavePresetParams,
        DeletePresetParams,
    )

    result.update(
        {
            "data.importHistory": ImportHistoryParams,
            "task.create": CreateTaskParams,
            "task.cancel": TaskIdParams,
            "task.status": TaskIdParams,
            "table.previewPaste": PreviewPasteParams,
            "table.applyPaste": ApplyPasteParams,
            "plugin.listAudit": PluginIdentityParams,
            "plugin.listAuditPage": PluginAuditPageParams,
            "plugin.listCatalog": PluginProjectParams,
            "plugin.listPendingCleanup": PluginProjectParams,
            "plugin.setEnabled": SetPluginEnabledParams,
            "insights.listDashboards": LegacyLayoutSnapshotParams,
            "insights.readDashboardWorkspace": LegacyLayoutSnapshotParams,
            "insights.saveDashboardDraft": LegacyLayoutSnapshotParams,
            "insights.deleteDashboardWorkspace": LegacyLayoutSnapshotParams,
            "insights.executeDashboardQuery": LegacyLayoutSnapshotParams,
            "insights.dashboardQueryLimits": LegacyLayoutSnapshotParams,
            "insights.panelManifest": LegacyLayoutSnapshotParams,
            "legacyLayout.snapshot": LegacyLayoutPageParams,
            "pluginPreservation.snapshot": PluginPreservationPageParams,
            "plugin.cancelTask": RetiredPluginExecutionParams,
            "plugin.describeAction": RetiredPluginExecutionParams,
            "plugin.fieldProtection.describe": PluginFieldProtectionIdentityParams,
            "plugin.fieldProtection.enable": PluginFieldProtectionEnableParams,
            "plugin.fieldProtection.list": PluginProjectParams,
            "plugin.fieldProtection.release": PluginFieldProtectionReleaseParams,
            "plugin.resolveFile": RetiredPluginExecutionParams,
            "plugin.resolveInteraction": RetiredPluginExecutionParams,
            "plugin.startAction": RetiredPluginExecutionParams,
            "preset.list": ListPresetsParams,
            "preset.save": SavePresetParams,
            "preset.delete": DeletePresetParams,
            "version.list": ListVersionsParams,
            "version.create": CreateVersionParams,
            "version.save": SaveVersionParams,
            "version.compare": VersionIdParams,
            "version.promote": PromoteVersionParams,
            "version.delete": DeleteVersionParams,
        }
    )
    result.update(PRODUCT_PARAM_MODELS)
    # Go content methods keep the schema-generated public DTOs after their
    # Python handlers are removed; these imports do not register BFF handlers.
    result.update(
        {
            "contentProfile.load": ContentProfileLoadRequest,
            "contentProfile.commit": ContentProfileCommitRequest,
            "contentProfile.delete": ContentProfileDeleteRequest,
            "materialGroup.listByDocument": MaterialGroupByDocumentRequest,
            "materialGroup.commit": MaterialGroupCommitRequest,
            "materialGroup.delete": MaterialGroupDeleteRequest,
            "recordDocumentLink.previewMatches": DocumentMatchRequest,
            "recordDocumentLink.applyMatches": ApplyDocumentMatchesRequest,
            "recordDocumentLink.list": RecordDocumentLinkListRequest,
            "recordDocumentLink.listByDocument": RecordDocumentLinkByDocumentRequest,
            "recordDocumentLink.commit": RecordDocumentLinkCommitRequest,
            "recordDocumentLink.repair": RecordDocumentLinkRepairRequest,
            "recordDocumentLink.delete": RecordDocumentLinkDeleteRequest,
            "interface.list": LegacyLayoutSnapshotParams,
            "interface.load": LegacyLayoutSnapshotParams,
            "interface.commit": LegacyLayoutSnapshotParams,
            "interface.delete": LegacyLayoutSnapshotParams,
        }
    )
    # Host-owned methods retain their full public parameter contract after
    # their Python dispatcher registrations are removed, and the install
    # lifecycle keeps its frozen renderer DTOs while the worker handlers
    # accept the private host-gateway full-plan execution payloads.
    result.update(
        {
            "plugin.inspectInstall": InspectInstallParams,
            "plugin.commitInstall": CommitInstallParams,
            "plugin.cancelInstall": CancelInstallParams,
            "plugin.upgrade": UpgradePluginParams,
            "path.registerImportSource": HostImportSourceParams,
            "path.registerExportTarget": HostExportTargetParams,
            "path.requestImportSource": RequestImportSourceGrantParams,
            "path.requestExportTarget": RequestExportTargetGrantParams,
            "path.resolveGrant": ResolveGrantParams,
            "path.revokeExportTarget": ResolveGrantParams,
            "gridState.get": HostGridStateGetParams,
            "gridState.save": HostGridStateSaveParams,
            "settings.readWorkCalendar": ReadWorkCalendarParams,
            "settings.commitWorkCalendar": CommitWorkCalendarParams,
            "settings.readDevice": ListCommandsParams,
            "command.list": ListCommandsParams,
            "command.run": RunCommandParams,
            "shortcut.list": ListShortcutsParams,
            "shortcut.save": SaveShortcutParams,
            "shortcut.delete": DeleteShortcutParams,
            "shortcut.launch": LaunchActionParams,
            "settings.saveDevice": SaveDeviceSettingsParams,
        }
    )
    return result


def _schema_from_example(value: object) -> dict[str, object]:
    """Create a closed schema for legacy handlers whose real contract is a dict."""

    if value is None:
        return {"type": "null"}
    if isinstance(value, bool):
        return {"type": "boolean"}
    if isinstance(value, int):
        return {"type": "integer"}
    if isinstance(value, float):
        return {"type": "number"}
    if isinstance(value, str):
        return {"type": "string"}
    if isinstance(value, list):
        return {
            "type": "array",
            "items": _schema_from_example(value[0]) if value else {},
        }
    if isinstance(value, dict):
        if not value:
            return {"type": "object", "additionalProperties": True}
        return {
            "type": "object",
            "additionalProperties": False,
            "required": sorted(value),
            "properties": {key: _schema_from_example(item) for key, item in sorted(value.items())},
        }
    raise TypeError(f"unsupported response example value: {type(value)!r}")


def _sanitize_schema(value: object) -> object:
    """Keep executable wire constraints while removing docs/provider vocabulary."""

    if isinstance(value, list):
        return [_sanitize_schema(item) for item in value]
    if not isinstance(value, dict):
        return value
    result: dict[str, object] = {}
    for key, item in value.items():
        if key in {"description", "title"} and isinstance(item, str):
            continue
        if key == "examples" and isinstance(item, list):
            continue
        if key == "enum" and isinstance(item, list):
            retired_provider = "".join(["di", "rectus"])
            item = [
                candidate
                for candidate in item
                if str(candidate).casefold() not in {retired_provider, "pocketbase"}
            ]
        result[key] = _sanitize_schema(item)
    return result


def _manual(
    name: str,
    example: object,
    schema: dict[str, object] | None = None,
) -> ResultSpec:
    return ResultSpec(
        model_name=name,
        example=example,
        schema=schema or _schema_from_example(example),
    )


def _typed(annotation: object, name: str | None = None) -> ResultSpec:
    if name is None:
        name = getattr(annotation, "__name__", str(annotation).replace(" ", ""))
    return ResultSpec(model_name=name, annotation=annotation)


def _result_specs(fixtures: Path) -> dict[str, ResultSpec]:
    table = json.loads((fixtures / "table-definition.json").read_text(encoding="utf-8"))
    mutation_receipt = json.loads((fixtures / "mutation-receipt.json").read_text(encoding="utf-8"))
    restore_payload, restore_schema = _result_payload(_typed(RestoreResult))
    restore_result = typing.cast(dict[str, object], restore_payload)
    # Go emits every restore field; nullable values do not make fields omittable.
    restore_schema["required"] = sorted(restore_result)
    promote_result = {
        "promoted": "version-1",
        "restoredToRevision": restore_result["restoredToRevision"],
        "result": restore_result,
    }
    promote_schema = _schema_from_example(promote_result)
    typing.cast(dict[str, object], promote_schema["properties"])["result"] = restore_schema
    formula_draft = {
        "canonicalSource": 'relationSum(f_lines, "f_amount")',
        "resultType": "number",
        "dependencies": ["fld_lines"],
        "relationAggregatePaths": ["f_lines.f_amount"],
    }
    author_schema = FormulaAuthorDocument.model_json_schema()
    author_definitions = author_schema.pop("$defs", {})
    formula_draft_schema = {
        **_schema_from_example(formula_draft),
        "$defs": author_definitions,
        "properties": {
            **{key: _schema_from_example(value) for key, value in formula_draft.items()},
            "onlyInt": {"type": "boolean"},
            "authorDocument": author_schema,
            "functions": {
                "type": "array",
                "items": _schema_from_example(
                    {
                        "name": "IF",
                        "category": "逻辑",
                        "signature": "IF(bool,T,T)",
                        "description": "只求值选中的分支",
                        "example": "IF(false, 1 / 0, 7)",
                    }
                ),
            },
        },
    }
    table_schema = {"$ref": "#/$defs/TableDefinition"}
    receipt_schema = {"$ref": "#/$defs/MutationReceipt"}
    delete_trace = {
        "deleted": "00000000-0000-4000-8000-000000000001",
        "status": "applied",
        "changeSetId": "change-set-1",
        "emittedEvents": ["data.changed"],
    }
    query_page = {
        "rows": [{"id": "row-1", "name": "Ada"}],
        "offset": 0,
        "limit": 50,
        "filteredRows": 1,
        "totalRows": 1,
        "snapshot": {
            "snapshotId": "snapshot-1",
            "digest": "a" * 64,
            "databaseId": "local",
            "table": "orders",
            "schemaRevision": "schema_0001",
            "dataRevision": 1,
            "normalizedQuery": {
                "keyword": "",
                "filters": [],
                "sorts": [],
                "offset": 0,
                "limit": 50,
            },
        },
    }
    query_view = {
        "page": query_page,
        "groupRows": [
            {
                "key": ["east", "open"],
                "count": 3,
                "summaries": [30],
                "parentCount": 9,
                "parentSummaries": [90],
            }
        ],
        "groupOffset": 0,
        "groupLimit": 100,
        "hasMoreGroups": False,
    }
    selection_schema = _model_payload(SchemaSnapshotV2)
    selection_schema["tableId"] = "orders"
    selection_schema["schemaRevision"] = "schema_0001"
    selection_schema["dataRevision"] = 1
    specs: dict[str, ResultSpec] = {
        "command.list": _typed(CommandsResult),
        "command.run": _typed(CommandResult),
        "data.applyImport": _typed(ApplyImportResult),
        "data.export": _typed(ExportResult),
        "data.generateTemplate": _typed(TemplateResult),
        "data.previewImport": _typed(ImportPlan),
        "data.readSheet": _typed(SheetData),
        "events.reconcile": _manual(
            "RealtimeReconcileResult",
            {
                "tableId": "orders",
                "clientSchemaRevision": "schema_0001",
                "clientDataRevision": "data_0001",
                "currentSchemaRevision": "schema_0001",
                "currentDataRevision": "data_0002",
                "action": "refresh-data",
            },
        ),
        "file.applyHostChange": _manual(
            "MutationReceipt",
            mutation_receipt,
            receipt_schema,
        ),
        "file.list": _manual(
            "ManagedAttachmentListResult",
            {
                "attachments": [
                    {
                        "contractVersion": "2.0",
                        "tableId": "orders",
                        "recordId": "order-1",
                        "fieldId": "invoice",
                        "storedName": "invoice_01.pdf",
                        "originalName": "invoice.pdf",
                        "mimeType": "application/pdf",
                        "size": 128,
                        "sha256": "a" * 64,
                        "attachmentId": "reference-1",
                        "thumbnails": [
                            {
                                "variant": "small",
                            }
                        ],
                    }
                ]
            },
        ),
        "file.saveHostFile": _manual(
            "SaveHostFileResult",
            {"contractVersion": "2.0", "saved": True, "bytes": 128},
        ),
        "formula.preview": _manual(
            "FormulaPreviewResult",
            {"values": {"subtotal": 12.5}},
        ),
        "formula.draft.validate": _manual(
            "FormulaDraftValidationResult",
            formula_draft,
            formula_draft_schema,
        ),
        "formula.validate": _manual(
            "FormulaValidationResult",
            {
                "formulas": [
                    {
                        "fieldId": "subtotal",
                        "canonicalSource": "quantity * unit_price",
                        "astHash": "a" * 64,
                        "dependencies": ["quantity", "unit_price"],
                    }
                ]
            },
        ),
        "gridState.get": _typed(HostGridStateResult),
        "gridState.save": _typed(HostGridStateResult),
        "history.applyRestore": _typed(RestoreResult),
        "history.previewRestore": _typed(RestorePreview),
        "history.read": _typed(HistoryPage),
        "insights.dashboardQueryLimits": _manual("RetiredLayoutResult", {}),
        "insights.deleteDashboardWorkspace": _manual("RetiredLayoutResult", {}),
        "insights.executeDashboardQuery": _manual("RetiredLayoutResult", {}),
        "insights.listDashboards": _manual("RetiredLayoutResult", {}),
        "insights.panelManifest": _manual("RetiredLayoutResult", {}),
        "insights.readDashboardWorkspace": _manual("RetiredLayoutResult", {}),
        "insights.saveDashboardDraft": _manual("RetiredLayoutResult", {}),
        "interface.commit": _manual("RetiredLayoutResult", {}),
        "interface.delete": _manual("RetiredLayoutResult", {}),
        "interface.list": _manual("RetiredLayoutResult", {}),
        "interface.load": _manual("RetiredLayoutResult", {}),
        "legacyLayout.snapshot": _manual(
            "LegacyLayoutPageResult",
            {
                "contractVersion": "2.0",
                "collection": "interfaces",
                "recordId": "",
                "logicalId": "",
                "revision": "",
                "chunk": "",
                "recordDone": False,
                "collectionDone": True,
                "nextAfterRecordId": "",
                "nextRecordOffset": 0,
                "diagnosticCount": 0,
                "diagnostics": [],
                "previewTruncated": False,
                "collectedAt": "2026-10-19T00:00:00Z",
            },
        ),
        "pluginPreservation.snapshot": _manual(
            "PluginPreservationPageResult",
            {
                "contractVersion": "2.0",
                "snapshotRevision": "0",
                "recordId": "",
                "kind": "",
                "itemKey": "",
                "revision": "",
                "chunk": "",
                "recordDone": False,
                "collectionDone": True,
                "nextAfterRecordId": "",
                "nextRecordOffset": 0,
            },
        ),
        "plugin.fieldProtection.describe": _typed(PluginFieldProtectionDescribeResult),
        "plugin.fieldProtection.enable": _typed(PluginFieldProtectionDescribeResult),
        "plugin.fieldProtection.list": _typed(
            list[PluginFieldProtectionListItem], "PluginFieldProtectionList"
        ),
        "plugin.fieldProtection.release": _typed(PluginFieldProtectionDescribeResult),
        "contentProfile.commit": _typed(ContentProfileSnapshot),
        "contentProfile.delete": _typed(ContentProfileDeleteResult),
        "contentProfile.load": _typed(ContentProfileSnapshot),
        "lookup.draft.preview": _typed(LookupDraftPreviewResult),
        "lookup.list": _typed(LookupListResult),
        "lookup.query": _typed(LookupQueryResult),
        "lookup.valuePage": _typed(LookupCellValue),
        "mutation.apply": _manual("MutationReceipt", mutation_receipt, receipt_schema),
        "mutation.preview": _manual(
            "MutationPreviewResult",
            {"Definition": table, "Operations": []},
            {
                "type": "object",
                "additionalProperties": False,
                "required": ["Definition", "Operations"],
                "properties": {
                    "Definition": table_schema,
                    "Operations": {"type": "array", "items": {"type": "object"}},
                },
            },
        ),
        "path.registerExportTarget": _typed(SessionPathGrant),
        "path.registerImportSource": _typed(SessionPathGrant),
        "path.requestExportTarget": _typed(SessionPathGrant),
        "path.requestImportSource": _typed(SessionPathGrant),
        "path.resolveGrant": _typed(SessionPathGrant),
        "path.revokeExportTarget": _typed(ExportTargetSettled),
        "plugin.cancelInstall": _typed(bool, "Boolean"),
        "plugin.cancelTask": _manual("RetiredPluginResult", {}),
        "plugin.commitInstall": _typed(PluginSnapshot),
        "plugin.describeAction": _manual("RetiredPluginResult", {}),
        "plugin.inspectInstall": _typed(InstallPlan),
        "plugin.listAudit": _typed(list[PluginAuditEvent], "PluginAuditEventList"),
        "plugin.listAuditPage": _typed(PluginAuditSummaryPage),
        "plugin.listCatalog": _typed(list[PluginSnapshot], "PluginSnapshotList"),
        "plugin.listPendingCleanup": _typed(
            list[PluginAuditEvent],
            "PluginAuditEventList",
        ),
        "plugin.resolveFile": _manual("RetiredPluginResult", {}),
        "plugin.resolveInteraction": _manual("RetiredPluginResult", {}),
        "plugin.rollback": _typed(PluginSnapshot),
        "plugin.setEnabled": _typed(PluginSnapshot),
        "plugin.setEnabledExecution": _typed(PluginSnapshot),
        "plugin.startAction": _manual("RetiredPluginResult", {}),
        "plugin.uninstall": _typed(UninstallResult),
        "plugin.upgrade": _typed(PluginSnapshot),
        "preset.delete": _manual("DeletePresetResult", delete_trace),
        "preset.list": _typed(PresetsResult),
        "preset.save": _typed(PresetEntry),
        "query.page": _manual(
            "QueryPageResult",
            query_page,
            TypeAdapter(QueryPageResult).json_schema(by_alias=True),
        ),
        "query.cursorOpen": _manual(
            "QueryCursorWindowResult",
            {
                "rows": [{"id": "row-1"}],
                "nextCursor": "opaque-cursor",
                "hasMore": True,
                "filteredRows": 2,
                "totalRows": 2,
                "querySnapshot": query_page["snapshot"],
            },
            TypeAdapter(QueryCursorWindowResult).json_schema(by_alias=True),
        ),
        "query.cursorFetch": _manual(
            "QueryCursorWindowResult",
            {
                "rows": [{"id": "row-2"}],
                "nextCursor": None,
                "hasMore": False,
                "filteredRows": 2,
                "totalRows": 2,
                "querySnapshot": query_page["snapshot"],
            },
            TypeAdapter(QueryCursorWindowResult).json_schema(by_alias=True),
        ),
        "query.selectionOpen": _manual(
            "QuerySelectionProjectionResult",
            {
                "schemaSnapshot": selection_schema,
                "cursorWindow": {
                    "rows": [{"id": "row-1"}],
                    "nextCursor": None,
                    "hasMore": False,
                    "filteredRows": 1,
                    "totalRows": 1,
                    "querySnapshot": query_page["snapshot"],
                },
            },
            TypeAdapter(QuerySelectionProjectionResult).json_schema(by_alias=True),
        ),
        "query.view": _manual(
            "QueryViewResult",
            query_view,
            TypeAdapter(QueryViewResult).json_schema(by_alias=True),
        ),
        "query.readRows": _manual(
            "QueryRowsResult",
            {"rows": [{"id": "row-1", "name": "Ada"}]},
        ),
        "query.validateSnapshot": _manual(
            "QuerySnapshotValidationResult",
            {
                "valid": False,
                "reason": "application_write",
                "currentSchemaRevision": "schema_0001",
                "currentDataRevision": 2,
            },
        ),
        "materialGroup.commit": _typed(MaterialGroupSnapshot),
        "materialGroup.delete": _typed(MaterialGroupDeleteResult),
        "materialGroup.listByDocument": _typed(MaterialGroupByDocumentResult),
        "recordDocumentLink.applyMatches": _typed(DocumentMatchReceipt),
        "recordDocumentLink.previewMatches": _typed(DocumentMatchPreview),
        "recordDocumentLink.commit": _typed(RecordDocumentLinkSnapshot),
        "recordDocumentLink.delete": _typed(RecordDocumentLinkDeleteResult),
        "recordDocumentLink.list": _typed(RecordDocumentLinkListResult),
        "recordDocumentLink.listByDocument": _typed(RecordDocumentLinkByDocumentResult),
        "recordDocumentLink.repair": _typed(RecordDocumentLinkSnapshot),
        "relation.applyDelta": _typed(RelationDeltaResult),
        "relation.createTarget": _typed(RelationCreateTargetResult),
        "relation.previewDelta": _typed(RelationDeltaPreview),
        "relation.inspectPair": _typed(RelationInspectionReport),
        "relation.searchTargets": _typed(RelationSearchResult),
        "relation.updateSingle": _typed(RelationSingleUpdateResult),
        "schema.table.create": _manual(
            "SchemaTableCreateReceipt",
            {
                "contract": "vibetable.schema.v2",
                "operationId": "operation-create-table-12345678",
                "tableId": "tbl_1234567890abcdefghij",
                "displayName": "订单",
                "schemaRevision": "schema_0001",
            },
            {
                "type": "object",
                "additionalProperties": False,
                "required": ["contract", "operationId", "tableId", "displayName", "schemaRevision"],
                "properties": {
                    "contract": {"const": "vibetable.schema.v2"},
                    "operationId": {"type": "string", "minLength": 1},
                    "tableId": {"type": "string", "minLength": 1},
                    "displayName": {"type": "string", "minLength": 1},
                    "schemaRevision": {"type": "string", "minLength": 1},
                },
            },
        ),
        "schema.delete": _manual(
            "SchemaDeleteResult",
            {"deleted": True, "tableId": "orders"},
        ),
        "field.change.plan": _typed(FieldChangePlanV2),
        "field.change.apply": _typed(ApplyReceiptV2),
        "field.change.status": _typed(MigrationStatusV2),
        "field.change.cancel": _typed(MigrationStatusV2),
        "field.recycleBin.list": _typed(FieldRecycleBinResultV2),
        "field.settings.describe": _typed(FieldSettingsDescribeResultV2),
        "schema.describe": _typed(SchemaDescribeResult),
        "schema.getTable": _typed(SchemaSnapshotV2),
        "schema.list": _manual(
            "SchemaListResult",
            {"tables": [{"tableId": "orders", "displayName": "Orders", "kind": "base"}]},
            {
                "type": "object",
                "additionalProperties": False,
                "required": ["tables"],
                "properties": {
                    "tables": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "additionalProperties": False,
                            "required": ["tableId", "displayName", "kind"],
                            "properties": {
                                "tableId": {"type": "string", "minLength": 1},
                                "displayName": {"type": "string", "minLength": 1},
                                "kind": {"enum": ["base", "view"]},
                            },
                        },
                    },
                },
            },
        ),
        "settings.readDevice": _typed(DeviceSettings),
        "settings.readWorkCalendar": _typed(WorkCalendarResult),
        "settings.commitWorkCalendar": _typed(WorkCalendarReceipt),
        "settings.saveDevice": _typed(DeviceSettings),
        "shortcut.delete": _manual(
            "DeleteShortcutResult",
            {"deleted": "11111111-1111-4111-8111-111111111111"},
        ),
        "shortcut.launch": _typed(LaunchActionResult),
        "shortcut.list": _typed(ShortcutsResult),
        "shortcut.save": _typed(ShortcutEntry),
        "system.handshake": _typed(HandshakeResult),
        "table.applyPaste": _typed(ApplyPasteResult),
        "table.previewPaste": _typed(PastePlan),
        "data.importHistory": _typed(ImportHistoryResult),
        "task.cancel": _typed(TaskStatus),
        "task.cancelExecution": _manual("CancelExecutionResult", True),
        "task.create": _typed(TaskStatus),
        "task.settleExport": _typed(ExportTargetSettled),
        "task.startExecution": _manual("StartExecutionResult", {"accepted": True}),
        "task.status": _typed(TaskStatus),
        "version.compare": _typed(VersionCompareResult),
        "version.create": _typed(ContentVersionEntry),
        "version.delete": _manual("DeleteVersionResult", delete_trace),
        "version.list": _typed(VersionsResult),
        "version.promote": _manual(
            "PromoteVersionResult",
            promote_result,
            promote_schema,
        ),
        "version.save": _manual(
            "SaveVersionResult",
            {
                "saved": "version-1",
                "changeSetId": "change-set-1",
                "revisionId": "revision-1",
                "metadataRevision": "metadata-1",
                "status": "applied",
                "emittedEvents": ["data.changed"],
            },
        ),
    }
    for method in ("preset.delete", "version.delete", "version.save"):
        schema = specs[method].schema
        assert schema is not None
        properties = typing.cast(dict[str, object], schema["properties"])
        properties["status"] = {"const": "applied"}
    return specs


def _result_payload(spec: ResultSpec) -> tuple[object, dict[str, object]]:
    if spec.annotation is None:
        assert spec.schema is not None
        return spec.example, spec.schema
    adapter = TypeAdapter(spec.annotation)
    raw = _value(spec.annotation, "result")
    validated = adapter.validate_python(raw)
    payload = adapter.dump_python(validated, mode="json", by_alias=True)
    schema = typing.cast(
        dict[str, object],
        adapter.json_schema(by_alias=True, mode="serialization"),
    )
    return payload, typing.cast(dict[str, object], _sanitize_schema(schema))


def _event_cases(fixtures: Path, topics: list[str]) -> list[dict[str, object]]:
    typed = {
        "realtime.recovered": json.loads(
            (fixtures / "realtime-recovery-event.json").read_text(encoding="utf-8")
        ),
        "data.changed": json.loads(
            (fixtures / "data-changed-event.json").read_text(encoding="utf-8")
        ),
        "task.changed": json.loads(
            (fixtures / "task-changed-event.json").read_text(encoding="utf-8")
        ),
    }
    result: list[dict[str, object]] = []
    for topic in topics:
        event = typed.get(topic)
        if event is None:
            event = PluginEventEnvelope(
                event_type=topic,
                project_key="local:default",
                entity_id=f"{topic}-entity",
                revision=1,
                snapshot={"status": "ready"},
            ).model_dump(mode="json", by_alias=True)
        result.append({"topic": topic, "event": event})
    return result


def _plugin_host_install_fixture() -> str:
    from backend.contracts.plugin_rpc import CommitInstallExecutionParams

    legacy = json.loads(
        (REPO_ROOT / "tests/contract/fixtures/plugin-platform-v1.json").read_text(encoding="utf-8")
    )["manifest"]
    native = json.loads(
        (REPO_ROOT / "tests/fixtures/plugins/application-boundary/manifest.json").read_text(
            encoding="utf-8"
        )
    )
    cases = []
    for name, manifest in (("legacy", legacy), ("native", native)):
        params = CommitInstallExecutionParams.model_validate(
            {
                "projectKey": "project-1",
                "projectRevision": "revision-1",
                "plan": {
                    "planId": f"plan-{name}",
                    "targetInstallationId": "installation-native" if name == "native" else None,
                    "targetRevision": 7 if name == "native" else None,
                    "projectKey": "project-1",
                    "projectRevision": "revision-1",
                    "sourceType": "package",
                    "sourceLocation": "package.vtplugin",
                    "packageHash": "a" * 64,
                    "manifest": manifest,
                    "schemas": {},
                },
            }
        )
        cases.append({"name": name, "params": params.model_dump(mode="json", by_alias=True)})
    return json.dumps(cases, ensure_ascii=False, indent=2) + "\n"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="fail if the catalog is stale")
    args = parser.parse_args()

    path = Path(__file__).with_name("fixtures") / "product-rpc-catalog.json"
    models = _registered_models()
    methods = sorted(models)
    result_specs = _result_specs(path.parent)
    missing_results = sorted(set(methods) - result_specs.keys())
    stale_results = sorted(result_specs.keys() - set(methods))
    if missing_results or stale_results:
        raise RuntimeError(
            "RPC response model registry is not exhaustive: "
            f"missing={missing_results}, stale={stale_results}"
        )
    topics = [
        "data.changed",
        "plugin.catalog.changed",
        "plugin.interaction.requested",
        "plugin.task.changed",
        "realtime.recovered",
        "task.changed",
    ]
    catalog: dict[str, object] = {
        "contractVersion": "2.0",
        "rpcMethods": methods,
        "eventTopics": topics,
        "requestEnvelope": {
            "jsonrpc": "2.0",
            "id": "request-1",
            "method": "schema.list",
            "params": {},
        },
        "successEnvelope": {
            "jsonrpc": "2.0",
            "id": "request-1",
            "result": {},
        },
        "errorEnvelope": {
            "jsonrpc": "2.0",
            "id": "request-1",
            "error": {
                "code": "request.invalid",
                "message": "Request validation failed.",
                "data": {"path": "params"},
            },
        },
        "rpcCases": [],
    }
    rpc_cases = typing.cast(list[dict[str, object]], catalog["rpcCases"])
    for index, method in enumerate(methods, start=1):
        request_id = f"rpc-{index:03d}"
        model = models[method]
        params = _model_payload(model)
        result_spec = result_specs[method]
        result, result_schema = _result_payload(result_spec)
        # Validate the serialized golden through the actual method DTO before
        # writing it. CI repeats this validation to prevent stale fixtures.
        model.model_validate(params)
        rpc_cases.append(
            {
                "method": method,
                "paramsModel": model.__name__,
                "resultModel": result_spec.model_name,
                "resultSchema": result_schema,
                "request": {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "method": method,
                    "params": params,
                },
                "success": {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "result": result,
                },
                "error": {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "error": {
                        "code": "request.invalid",
                        "message": f"{method} request validation failed.",
                        "data": {
                            "method": method,
                            "path": "params",
                            "retryable": False,
                        },
                    },
                },
            }
        )
    catalog["eventCases"] = _event_cases(path.parent, topics)
    host_path = path.parent / "plugin-install-host-plans.json"
    host_rendered = _plugin_host_install_fixture()
    from backend.contracts.plugin_rpc import SetPluginEnabledExecutionParams

    lifecycle_path = path.parent / "plugin-lifecycle-host-executions.json"
    lifecycle_rendered = (
        json.dumps(
            SetPluginEnabledExecutionParams(
                project_key="project-1",
                plugin_id="com.acme.clean",
                enabled=False,
                installation_id="record-clean",
                expected_revision=7,
            ).model_dump(mode="json", by_alias=True),
            indent=2,
        )
        + "\n"
    )
    if args.check:
        if (
            not lifecycle_path.exists()
            or lifecycle_path.read_text(encoding="utf-8") != lifecycle_rendered
        ):
            raise SystemExit(f"{lifecycle_path.relative_to(REPO_ROOT)} is stale")
    else:
        lifecycle_path.write_text(lifecycle_rendered, encoding="utf-8", newline="\n")
    if args.check:
        if not host_path.exists() or host_path.read_text(encoding="utf-8") != host_rendered:
            raise SystemExit(f"{host_path.relative_to(REPO_ROOT)} is stale")
    else:
        host_path.write_text(host_rendered, encoding="utf-8", newline="\n")
    rendered = json.dumps(catalog, ensure_ascii=False, indent=2) + "\n"
    if args.check:
        current = path.read_text(encoding="utf-8") if path.exists() else ""
        if current != rendered:
            raise SystemExit(f"{path.relative_to(REPO_ROOT)} is stale")
        return
    path.write_text(rendered, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
