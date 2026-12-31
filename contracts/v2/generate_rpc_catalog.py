"""Generate the workspace protocol/catalog v2 golden fixture.

The registry in this module is the source of truth for workspace-scoped RPC and
event names, independently from the product contract module.
"""

from __future__ import annotations

import argparse
import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

ROOT = Path(__file__).parents[2]
OUTPUT = ROOT / "contracts" / "v2" / "fixtures" / "rpc-catalog.json"

WORKSPACE_ID = "11111111-1111-4111-8111-111111111111"
OPERATION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"

type JsonScalar = str | int | float | bool | None
type JsonValue = JsonScalar | list["JsonValue"] | dict[str, "JsonValue"]
type JsonObject = dict[str, JsonValue]


@dataclass(frozen=True)
class ContractValue:
    """Example wire value paired with a schema not inferable from the example."""

    example: CatalogValue
    schema: JsonValue


type CatalogValue = JsonScalar | ContractValue | list["CatalogValue"] | dict[str, "CatalogValue"]
type CatalogObject = dict[str, CatalogValue]


@dataclass(frozen=True)
class Rpc:
    method: str
    scope: Literal["global", "workspace"]
    params_model: str
    result_model: str
    params: CatalogValue
    result: CatalogValue


def nullable_string(example: str | None = None) -> ContractValue:
    return ContractValue(example, {"type": ["string", "null"]})


def nullable_integer(example: int | None = None) -> ContractValue:
    return ContractValue(example, {"type": ["integer", "null"]})


def nonnegative_integer(example: int = 0) -> ContractValue:
    return ContractValue(example, {"type": "integer", "minimum": 0})


def positive_integer(example: int = 1) -> ContractValue:
    return ContractValue(example, {"type": "integer", "minimum": 1})


def nullable_positive_integer(example: int | None = None) -> ContractValue:
    return ContractValue(
        example,
        {"type": ["integer", "null"], "minimum": 1},
    )


def enum_string(example: str, *values: str) -> ContractValue:
    return ContractValue(example, {"type": "string", "enum": list(values)})


def nullable_enum_string(example: str | None, *values: str) -> ContractValue:
    return ContractValue(
        example,
        {"type": ["string", "null"], "enum": [*values, None]},
    )


def _schema_from_example(value: CatalogValue) -> JsonValue:
    if isinstance(value, ContractValue):
        return value.schema
    if isinstance(value, dict):
        return {
            "type": "object",
            "additionalProperties": False,
            "required": list(value),
            "properties": {key: _schema_from_example(item) for key, item in value.items()},
        }
    if isinstance(value, list):
        if not value:
            raise ValueError("empty arrays require typed_array()/string_array()")
        return {
            "type": "array",
            "items": _schema_from_example(value[0]),
        }
    if value is None:
        return {"type": "null"}
    if isinstance(value, bool):
        return {"type": "boolean"}
    if isinstance(value, int):
        return {"type": "integer"}
    if isinstance(value, float):
        return {"type": "number"}
    return {"type": "string"}


def typed_array(item_example: CatalogValue) -> ContractValue:
    return ContractValue(
        [item_example],
        {"type": "array", "items": _schema_from_example(item_example)},
    )


def string_array() -> ContractValue:
    return typed_array("value")


def string_map(example: dict[str, str] | None = None) -> ContractValue:
    return ContractValue(
        _catalog_value(example or {}),
        {
            "type": "object",
            "additionalProperties": {"type": "string"},
        },
    )


def _require_json_value(value: object) -> JsonValue:
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("catalog examples require a finite JSON number")
        return value
    if isinstance(value, list):
        return [_require_json_value(item) for item in value]
    if isinstance(value, dict):
        if not all(isinstance(key, str) for key in value):
            raise ValueError("catalog example JSON object keys must be strings")
        return {key: _require_json_value(item) for key, item in value.items()}
    raise ValueError("catalog examples must contain only JSON values")


def _require_json_object(value: object) -> JsonObject:
    closed = _require_json_value(value)
    if not isinstance(closed, dict):
        raise ValueError("catalog value must be a JSON object")
    return closed


def _catalog_value(value: object) -> CatalogValue:
    if isinstance(value, ContractValue):
        return value
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("catalog examples require a finite JSON number")
        return value
    if isinstance(value, list):
        return [_catalog_value(item) for item in value]
    if isinstance(value, dict):
        if not all(isinstance(key, str) for key in value):
            raise ValueError("catalog example object keys must be strings")
        return {key: _catalog_value(item) for key, item in value.items()}
    raise ValueError("catalog examples contain an unsupported value")


def json_value(example: JsonValue = None) -> ContractValue:
    # JSON Schema's boolean true schema is the closed catalog's explicit
    # spelling for a field whose value may be any JSON value.
    return ContractValue(_catalog_value(_require_json_value(example)), True)


def constrained_object(
    example: CatalogObject,
    *constraints: JsonObject,
) -> ContractValue:
    schema = _schema_from_example(example)
    if not isinstance(schema, dict):
        raise ValueError("constrained object schema must be a JSON object")
    schema["allOf"] = list(constraints)
    return ContractValue(example, schema)


def file_document_query() -> CatalogObject:
    return {
        "folder": nullable_string(),
        "referenceState": nullable_enum_string(None, "linked", "unlinked"),
        "logic": enum_string("and", "and", "or"),
        "filters": file_document_filter_array(),
        "sort": file_document_sort_array(),
        "limit": ContractValue(100, {"type": "integer", "minimum": 1, "maximum": 500}),
        "cursor": nullable_string(),
    }


def file_document_page() -> CatalogObject:
    return {
        "documents": typed_array(
            {
                "contractVersion": "2.0",
                "documentId": "22222222-2222-4222-8222-222222222222",
                "relativePath": "季度规划.docx",
                "displayName": "季度规划.docx",
                "extension": "docx",
                "mimeType": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                "sizeBytes": nonnegative_integer(4096),
                "effectiveRevisionId": "33333333-3333-4333-8333-333333333333",
                "effectiveRevisionCreatedAt": "2026-07-28T09:00:00Z",
                "formalVersion": nullable_positive_integer(3),
                "status": enum_string("active", "active", "deleted"),
                "revisionOrdinal": nonnegative_integer(1),
                "localSequence": nullable_positive_integer(),
            }
        ),
        "nextCursor": nullable_string(),
        "topologyRevision": nonnegative_integer(42),
    }


def record_scope() -> CatalogObject:
    return {
        "tableId": ContractValue("projects", {"type": "string", "minLength": 1}),
        "keyword": "",
        "filters": ContractValue(
            [{"field": "status", "operator": "eq", "value": "active"}],
            record_filters(),
        ),
    }


def record_window() -> CatalogObject:
    return {
        "recordScope": record_scope(),
        "labelFields": ContractValue(
            ["owner", "project"],
            {
                "type": "array",
                "items": {"type": "string", "minLength": 1},
                "maxItems": 2,
            },
        ),
        "offset": ContractValue(0, {"type": "integer", "minimum": 0, "maximum": 2147483647}),
        "limit": ContractValue(50, {"type": "integer", "minimum": 1, "maximum": 100}),
    }


def pin_version(revision_id: str, version: int) -> ContractValue:
    example: CatalogObject = {
        "revisionId": revision_id,
        "kind": enum_string("formal", "formal", "restore", "autosave"),
        "revisionOrdinal": nonnegative_integer(version),
        "localSequence": nullable_positive_integer(),
        "formalVersion": nullable_positive_integer(version),
    }
    schema = _require_json_object(_schema_from_example(example))
    schema["allOf"] = [provisional_identity_constraint()]
    return ContractValue(example, {"oneOf": [schema, {"type": "null"}]})


def record_filters(depth: int = 0) -> JsonObject:
    # The table compiler accepts a root predicate and up to three nested groups.
    logic: JsonObject = {"type": "string", "enum": ["AND", "OR"]}
    leaf: JsonObject = {
        "type": "object",
        "additionalProperties": False,
        "required": ["field", "operator"],
        "properties": {
            "field": {"type": "string", "minLength": 1},
            "operator": {"type": "string", "minLength": 1},
            "logic": logic,
            "groupLogic": logic,
            "value": True,
        },
    }
    branches: list[JsonValue] = [leaf]
    if depth < 3:
        branches.append(
            {
                "type": "object",
                "additionalProperties": False,
                "required": ["filters"],
                "properties": {
                    "filters": record_filters(depth + 1),
                    "logic": logic,
                    "groupLogic": logic,
                },
            }
        )
    return {"type": "array", "maxItems": 50, "items": {"oneOf": branches}}


def file_document_filter_array() -> ContractValue:
    example = [{"field": "extension", "operator": "eq", "value": "docx"}]
    return ContractValue(
        _catalog_value(example),
        {
            "type": "array",
            "maxItems": 20,
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["field", "operator", "value"],
                "properties": {
                    "field": {
                        "type": "string",
                        "enum": [
                            "documentId",
                            "displayName",
                            "relativePath",
                            "extension",
                            "mimeType",
                            "sizeBytes",
                            "effectiveRevisionCreatedAt",
                            "status",
                        ],
                    },
                    "operator": {
                        "type": "string",
                        "enum": [
                            "eq",
                            "contains",
                            "in",
                            "gt",
                            "gte",
                            "lt",
                            "lte",
                            "between",
                            "before",
                            "after",
                        ],
                    },
                    "value": True,
                },
            },
        },
    )


def workspace_search_filter_array() -> ContractValue:
    example = [{"field": "kind", "operator": "eq", "value": "file"}]
    return ContractValue(
        _catalog_value(example),
        {
            "type": "array",
            "maxItems": 20,
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["field", "operator", "value"],
                "properties": {
                    "field": {
                        "enum": [
                            "kind",
                            "tableId",
                            "fieldId",
                            "mimeType",
                            "extension",
                            "sizeBytes",
                            "revisionTime",
                            "status",
                        ]
                    },
                    "operator": {
                        "enum": [
                            "eq",
                            "ne",
                            "contains",
                            "gt",
                            "gte",
                            "lt",
                            "lte",
                            "before",
                            "after",
                        ]
                    },
                    "value": True,
                },
            },
        },
    )


def workspace_search_sort_array() -> ContractValue:
    example = [{"field": "score", "direction": "desc"}]
    return ContractValue(
        _catalog_value(example),
        {
            "type": "array",
            "maxItems": 3,
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["field", "direction"],
                "properties": {
                    "field": {"enum": ["score", "revisionTime", "title", "sizeBytes"]},
                    "direction": {"enum": ["asc", "desc"]},
                },
            },
        },
    )


def workspace_search_hit() -> CatalogObject:
    return {
        "contractVersion": "1.0",
        "hitId": "file:22222222-2222-4222-8222-222222222222:33333333-3333-4333-8333-333333333333",
        "kind": enum_string("file", "record", "attachment", "file"),
        "canonicalId": "22222222-2222-4222-8222-222222222222",
        "title": "Quarterly report",
        "snippet": nullable_string("Quarterly report"),
        "highlights": string_array(),
        "sourceRevision": "33333333-3333-4333-8333-333333333333",
        "score": 1.25,
        "revisionTime": "2026-08-12T00:00:00Z",
        "metadata": typed_array({"key": "relativePath", "value": json_value("reports/q1.md")}),
        "openTarget": {
            "kind": enum_string("file", "record", "attachment", "file"),
            "tableId": nullable_string(),
            "recordId": nullable_string(),
            "fieldId": nullable_string(),
            "documentId": nullable_string("22222222-2222-4222-8222-222222222222"),
        },
    }


def file_document_sort_array() -> ContractValue:
    example = [{"field": "effectiveRevisionCreatedAt", "direction": "desc"}]
    return ContractValue(
        _catalog_value(example),
        {
            "type": "array",
            "maxItems": 3,
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["field", "direction"],
                "properties": {
                    "field": {
                        "type": "string",
                        "enum": [
                            "displayName",
                            "relativePath",
                            "extension",
                            "mimeType",
                            "sizeBytes",
                            "effectiveRevisionCreatedAt",
                            "formalVersion",
                            "status",
                        ],
                    },
                    "direction": {"type": "string", "enum": ["asc", "desc"]},
                },
            },
        },
    )


def provisional_identity_constraint() -> JsonObject:
    return {
        "oneOf": [
            {
                "type": "object",
                "properties": {
                    "revisionOrdinal": {"const": 0},
                    "localSequence": {"type": "integer", "minimum": 1},
                    "formalVersion": {"type": "null"},
                },
            },
            {
                "type": "object",
                "properties": {
                    "revisionOrdinal": {"type": "integer", "minimum": 1},
                },
            },
        ]
    }


def file_revision_kind_constraint() -> JsonObject:
    uuid = {
        "type": "string",
        "pattern": ("^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"),
    }
    return _require_json_object(
        {
            "oneOf": [
                {
                    "type": "object",
                    "properties": {
                        "kind": {"const": "autosave"},
                        "formalVersion": {"type": "null"},
                        "restoredFromRevisionId": {"type": "null"},
                    },
                },
                {
                    "type": "object",
                    "properties": {
                        "revisionOrdinal": {"type": "integer", "minimum": 1},
                        "kind": {"const": "formal"},
                        "formalVersion": {"type": "integer", "minimum": 1},
                        "restoredFromRevisionId": {"type": "null"},
                    },
                },
                {
                    "type": "object",
                    "properties": {
                        "revisionOrdinal": {"const": 0},
                        "kind": {"const": "formal"},
                        "formalVersion": {"type": "null"},
                        "restoredFromRevisionId": {"type": "null"},
                    },
                },
                {
                    "type": "object",
                    "properties": {
                        "revisionOrdinal": {"type": "integer", "minimum": 1},
                        "kind": {"const": "restore"},
                        "formalVersion": {"type": "integer", "minimum": 1},
                        "restoredFromRevisionId": uuid,
                    },
                },
                {
                    "type": "object",
                    "properties": {
                        "revisionOrdinal": {"const": 0},
                        "kind": {"const": "restore"},
                        "formalVersion": {"type": "null"},
                        "restoredFromRevisionId": uuid,
                    },
                },
            ]
        }
    )


def formal_revision_result(
    revision_id: str,
    revision_ordinal: int,
) -> ContractValue:
    example: CatalogObject = {
        "revisionId": revision_id,
        "revisionOrdinal": nonnegative_integer(revision_ordinal),
        "localSequence": nullable_positive_integer(),
        "formalVersion": nullable_positive_integer(revision_ordinal),
    }
    return constrained_object(
        example,
        {
            "oneOf": [
                {
                    "type": "object",
                    "properties": {
                        "revisionOrdinal": {"const": 0},
                        "localSequence": {
                            "type": "integer",
                            "minimum": 1,
                        },
                        "formalVersion": {"type": "null"},
                    },
                },
                {
                    "type": "object",
                    "properties": {
                        "revisionOrdinal": {
                            "type": "integer",
                            "minimum": 1,
                        },
                        "localSequence": {
                            "type": ["integer", "null"],
                            "minimum": 1,
                        },
                        "formalVersion": {
                            "type": "integer",
                            "minimum": 1,
                        },
                    },
                },
            ]
        },
    )


def file_move_entry() -> CatalogObject:
    return {
        "documentId": "22222222-2222-4222-8222-222222222222",
        "expectedRevisionId": "33333333-3333-4333-8333-333333333333",
        "expectedPath": "季度规划.docx",
    }


def file_organization_entry() -> ContractValue:
    source = file_move_entry()
    named: CatalogObject = {
        **source,
        "targetName": ContractValue("东岸.docx", {"type": "string", "minLength": 1}),
    }
    return ContractValue(
        source,
        {"oneOf": [_schema_from_example(source), _schema_from_example(named)]},
    )


RPC_REGISTRY: tuple[Rpc, ...] = (
    Rpc(
        "workspace.list",
        "global",
        "ListWorkspacesParams",
        "WorkspaceListResult",
        {},
        {
            "workspaces": typed_array(
                {
                    "contractVersion": "2.0",
                    "workspaceId": WORKSPACE_ID,
                    "displayName": "季度规划",
                    "selectedRoot": "E:\\Workspaces\\Quarter",
                    "activityRoot": nullable_string(),
                    "storageKind": enum_string(
                        "fixed",
                        "fixed",
                        "network",
                        "removable",
                        "registeredCloud",
                        "userMarkedSync",
                    ),
                    "coordinationStrength": enum_string("strong", "strong", "advisory"),
                    "lastOpenedAt": nullable_string(),
                    "lastKnownHealth": enum_string(
                        "healthy",
                        "healthy",
                        "offline",
                        "degraded",
                        "corrupt",
                        "unknown",
                    ),
                    "lastSnapshotAt": nullable_string(),
                    "lastSyncAt": nullable_string(),
                    "pendingSync": False,
                }
            )
        },
    ),
    Rpc(
        "workspace.create",
        "global",
        "CreateWorkspaceParams",
        "WorkspaceOperationResult",
        constrained_object(
            {
                "displayName": "季度规划",
                "locationPolicy": enum_string(
                    "managedDefault",
                    "managedDefault",
                    "other",
                ),
                "selectedRootGrant": nullable_string(),
                "storageMode": enum_string(
                    "direct",
                    "direct",
                    "mirrored",
                ),
                "encryptionMode": enum_string(
                    "convenient",
                    "none",
                    "convenient",
                    "protected",
                ),
                "userMarkedSync": False,
            },
            {
                "oneOf": [
                    {
                        "type": "object",
                        "properties": {
                            "locationPolicy": {
                                "const": "managedDefault",
                            },
                            "selectedRootGrant": {"type": "null"},
                            "storageMode": {"const": "direct"},
                            "userMarkedSync": {"const": False},
                        },
                    },
                    {
                        "type": "object",
                        "properties": {
                            "locationPolicy": {"const": "other"},
                            "selectedRootGrant": {
                                "type": "string",
                                "minLength": 1,
                            },
                        },
                    },
                ]
            },
        ),
        {"workspaceId": WORKSPACE_ID, "status": "created"},
    ),
    Rpc(
        "workspace.register",
        "global",
        "RegisterWorkspaceParams",
        "WorkspaceOperationResult",
        {"selectedRootGrant": "grant_register_1"},
        {"workspaceId": WORKSPACE_ID, "status": "registered"},
    ),
    Rpc(
        "workspace.relink",
        "global",
        "RelinkWorkspaceParams",
        "WorkspaceOperationResult",
        {
            "workspaceId": WORKSPACE_ID,
            "selectedRootGrant": "grant_relink_workspace_1",
        },
        {"workspaceId": WORKSPACE_ID, "status": "relinked"},
    ),
    Rpc(
        "workspace.open",
        "global",
        "OpenWorkspaceParams",
        "WorkspaceSessionResult",
        {"workspaceId": WORKSPACE_ID, "openMode": "writable"},
        {"workspaceId": WORKSPACE_ID, "sessionEpoch": 7, "state": "openedWritable"},
    ),
    Rpc(
        "workspace.switch",
        "workspace",
        "SwitchWorkspaceParams",
        "WorkspaceSessionResult",
        {"targetWorkspaceId": "99999999-9999-4999-8999-999999999999", "openMode": "writable"},
        {
            "workspaceId": "99999999-9999-4999-8999-999999999999",
            "sessionEpoch": 8,
            "state": "openedWritable",
        },
    ),
    Rpc(
        "workspace.close",
        "workspace",
        "CloseWorkspaceParams",
        "WorkspaceSessionResult",
        {"reason": "user"},
        {"workspaceId": nullable_string(), "sessionEpoch": 8, "state": "closed"},
    ),
    Rpc(
        "workspace.remove",
        "global",
        "RemoveWorkspaceParams",
        "WorkspaceOperationResult",
        {"workspaceId": WORKSPACE_ID},
        {"workspaceId": WORKSPACE_ID, "status": "removed"},
    ),
    Rpc(
        "workspace.planDelete",
        "global",
        "PlanWorkspaceDeleteParams",
        "WorkspaceDeletePlan",
        {"workspaceId": WORKSPACE_ID},
        {"planId": OPERATION_ID, "displayName": "季度规划", "requiresTypedName": True},
    ),
    Rpc(
        "workspace.applyDelete",
        "global",
        "ApplyWorkspaceDeleteParams",
        "WorkspaceOperationResult",
        {"planId": OPERATION_ID, "confirmation": "季度规划"},
        {"workspaceId": WORKSPACE_ID, "status": "deleted"},
    ),
    Rpc(
        "workspace.storage.preview",
        "global",
        "PreviewWorkspaceStorageParams",
        "WorkspaceStoragePlan",
        {
            "workspaceId": WORKSPACE_ID,
            "action": enum_string(
                "relocate",
                "relocate",
                "convertTopology",
                "releaseActivityCache",
            ),
            "targetMode": nullable_enum_string(
                "direct",
                "direct",
                "mirrored",
            ),
            "selectedRootGrant": nullable_string("grant_storage_target_1"),
        },
        {
            "planId": OPERATION_ID,
            "workspaceId": WORKSPACE_ID,
            "action": enum_string(
                "relocate",
                "relocate",
                "convertTopology",
                "releaseActivityCache",
            ),
            "source": {
                "selectedRoot": "D:\\Workspaces\\Quarter",
                "activityRoot": nullable_string(),
                "mode": "direct",
            },
            "target": {
                "selectedRoot": "E:\\Workspaces\\Quarter",
                "activityRoot": nullable_string(),
                "mode": "direct",
            },
            "bytesToCopy": 4096,
            "requiresClosedSession": True,
            "warnings": ["The verified source copy is retained after relocation."],
            "expiresAt": "2026-07-28T10:10:00Z",
            "verificationReceiptId": nullable_string(),
        },
    ),
    Rpc(
        "workspace.storage.apply",
        "global",
        "ApplyWorkspaceStorageParams",
        "WorkspaceStorageResult",
        {"planId": OPERATION_ID, "confirmation": "季度规划"},
        {
            "workspaceId": WORKSPACE_ID,
            "status": "applied",
            "storage": {
                "location": "E:\\Workspaces\\Quarter",
                "activityRoot": "E:\\Workspaces\\Quarter",
                "mode": "direct",
                "provider": "fixed",
                "health": "healthy",
                "logicalSize": 4096,
                "physicalSize": 2048,
                "reclaimableSize": 0,
                "encryption": "convenient",
                "keyVersion": 1,
                "pendingSync": False,
                "replicaVerified": True,
            },
        },
    ),
    Rpc(
        "snapshot.request",
        "workspace",
        "RequestSnapshotParams",
        "SnapshotOperationResult",
        {"trigger": "manual", "urgency": "foreground"},
        {
            "operationId": OPERATION_ID,
            "state": "ready",
            "snapshotId": "77777777-7777-4777-8777-777777777777",
            "mutationRevision": 42,
        },
    ),
    Rpc(
        "snapshot.list",
        "workspace",
        "ListSnapshotsParams",
        "SnapshotListResult",
        {"cursor": nullable_string(), "limit": 50},
        {
            "snapshots": typed_array(
                {
                    "snapshotId": "77777777-7777-4777-8777-777777777777",
                    "createdAt": "2026-07-28T10:00:00Z",
                    "state": enum_string(
                        "ready",
                        "queued",
                        "barrier",
                        "captured",
                        "chunking",
                        "verifying",
                        "published",
                        "syncing",
                        "ready",
                        "failed",
                        "corrupt",
                        "repairing",
                    ),
                    "trigger": enum_string(
                        "manual",
                        "automatic",
                        "manual",
                        "protection",
                        "import",
                        "restore",
                    ),
                    "integrity": enum_string(
                        "verified",
                        "pending",
                        "verified",
                        "corrupt",
                        "repairing",
                    ),
                    "syncState": enum_string(
                        "replicated",
                        "localOnly",
                        "pending",
                        "syncing",
                        "replicated",
                        "failed",
                    ),
                    "pinned": False,
                    "retentionReasons": string_array(),
                    "logicalSize": 4096,
                    "physicalSize": 2048,
                    "note": nullable_string(),
                    "catalogRevision": 1,
                }
            ),
            "nextCursor": nullable_string(),
        },
    ),
    Rpc(
        "snapshot.inspect",
        "workspace",
        "InspectSnapshotParams",
        "SnapshotDetails",
        {"snapshotId": "77777777-7777-4777-8777-777777777777"},
        {
            "snapshotId": "77777777-7777-4777-8777-777777777777",
            "state": "ready",
            "integrity": "verified",
        },
    ),
    Rpc(
        "snapshot.update",
        "workspace",
        "UpdateSnapshotParams",
        "SnapshotDetails",
        {
            "snapshotId": "77777777-7777-4777-8777-777777777777",
            "action": "pin",
            "expectedCatalogRevision": 3,
        },
        {
            "snapshotId": "77777777-7777-4777-8777-777777777777",
            "state": "ready",
            "integrity": "verified",
        },
    ),
    Rpc(
        "snapshot.previewRestore",
        "workspace",
        "PreviewSnapshotRestoreParams",
        "RestorePlanResult",
        {"snapshotId": "77777777-7777-4777-8777-777777777777", "targetMode": "currentWorkspace"},
        {
            "planId": OPERATION_ID,
            "protectionRequired": True,
            "changes": string_array(),
        },
    ),
    Rpc(
        "snapshot.applyRestore",
        "workspace",
        "ApplySnapshotRestoreParams",
        "RestoreOperationResult",
        {"planId": OPERATION_ID, "confirmed": True},
        {"operationId": OPERATION_ID, "state": "prepared"},
    ),
    Rpc(
        "snapshot.openAsNewWorkspace",
        "workspace",
        "OpenSnapshotAsNewWorkspaceParams",
        "WorkspaceSessionResult",
        {"snapshotId": "77777777-7777-4777-8777-777777777777"},
        {
            "workspaceId": "99999999-9999-4999-8999-999999999999",
            "sessionEpoch": 8,
            "state": "openedWritable",
        },
    ),
    Rpc(
        "snapshot.previewExtract",
        "workspace",
        "PreviewSnapshotExtractParams",
        "SnapshotExtractPlan",
        {
            "snapshotId": "77777777-7777-4777-8777-777777777777",
            "documentId": "22222222-2222-4222-8222-222222222222",
        },
        {
            "planId": OPERATION_ID,
            "displayName": "季度规划.docx",
            "size": 1024,
            "expiresAt": "2026-07-28T10:10:00Z",
        },
    ),
    Rpc(
        "snapshot.applyExtract",
        "workspace",
        "ApplySnapshotExtractParams",
        "SnapshotOperationResult",
        {"planId": OPERATION_ID, "pathGrant": "grant_extract_1"},
        {"operationId": OPERATION_ID, "state": "completed"},
    ),
    Rpc(
        "snapshot.export",
        "workspace",
        "ExportSnapshotParams",
        "SnapshotPackageReceipt",
        {
            "snapshotId": "77777777-7777-4777-8777-777777777777",
            "pathGrant": "grant_export_1",
            "encryption": "age",
            "recipients": ["age1examplepublicrecipient"],
            "credential": nullable_string(),
        },
        {
            "displayName": "季度规划.vtsnapshot.age",
            "sha256": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
        },
    ),
    Rpc(
        "snapshot.inspectPackage",
        "global",
        "InspectSnapshotPackageParams",
        "SnapshotPackageInfo",
        {"pathGrant": "grant_import_1", "credential": nullable_string()},
        {
            "planId": OPERATION_ID,
            "trusted": False,
            "workspaceId": WORKSPACE_ID,
            "sourceSnapshotId": "77777777-7777-4777-8777-777777777777",
            "snapshotCount": 1,
            "encrypted": False,
            "verified": True,
            "expiresAt": "2026-07-28T10:10:00Z",
        },
    ),
    Rpc(
        "snapshot.import",
        "global",
        "ImportSnapshotPackageParams",
        "SnapshotImportResult",
        {
            "planId": OPERATION_ID,
            "credential": nullable_string(),
            "targetMode": "newWorkspace",
            "targetWorkspaceId": nullable_string(),
        },
        {
            "operationId": OPERATION_ID,
            "snapshotId": "77777777-7777-4777-8777-777777777777",
            "sourceWorkspaceId": WORKSPACE_ID,
            "sourceSnapshotId": "88888888-8888-4888-8888-888888888888",
            "state": "restoreRequired",
        },
    ),
    Rpc(
        "history.query",
        "workspace",
        "QueryHistoryParams",
        "HistoryPage",
        {
            "collection": "orders",
            "scope": enum_string("row", "table", "row", "cell", "archived"),
            "itemId": nullable_string("row-1"),
            "field": nullable_string(),
            "search": "",
            "dateFrom": nullable_string(),
            "dateTo": nullable_string(),
            "actorId": nullable_string(),
            "actions": string_array(),
            "recordId": nullable_string("row-1"),
            "limit": positive_integer(50),
            "offset": nonnegative_integer(),
        },
        {
            "collection": "orders",
            "itemId": nullable_string("row-1"),
            "changeSets": typed_array(
                {
                    "rootRevisionId": "revision-1",
                    "changeSetId": "change-set-1",
                    "activityId": nullable_string("change-set-1"),
                    "action": "update",
                    "timestamp": "2026-07-29T10:00:00Z",
                    "actor": {
                        "userId": nullable_string("user-1"),
                        "displayName": nullable_string("用户 A"),
                    },
                    "scalarChanges": typed_array(
                        {
                            "field": "status",
                            "before": json_value("new"),
                            "after": json_value("done"),
                        }
                    ),
                    "relationChanges": typed_array(
                        {
                            "field": "customer",
                            "kind": enum_string(
                                "m2o",
                                "m2o",
                                "o2m",
                                "m2m",
                                "file",
                            ),
                            "relatedCollection": nullable_string("customers"),
                            "relatedItemId": nullable_string("customer-1"),
                            "displayValue": nullable_string("客户 A"),
                            "beforeItemId": nullable_string("customer-2"),
                            "afterItemId": nullable_string("customer-1"),
                            "beforeDisplayValue": nullable_string("客户 B"),
                            "afterDisplayValue": nullable_string("客户 A"),
                            "targetAvailable": True,
                        }
                    ),
                    "itemId": nullable_string("row-1"),
                    "recordLabel": nullable_string("订单 1"),
                    "revisionIds": string_array(),
                    "affectedRecords": nonnegative_integer(1),
                    "recordChanges": typed_array(
                        {
                            "revisionId": "revision-1",
                            "itemId": "row-1",
                            "recordLabel": nullable_string("订单 1"),
                            "action": "update",
                            "scalarChanges": typed_array(
                                {
                                    "field": "status",
                                    "before": json_value("new"),
                                    "after": json_value("done"),
                                }
                            ),
                            "relationChanges": typed_array(
                                {
                                    "field": "customer",
                                    "kind": "m2o",
                                    "relatedCollection": nullable_string("customers"),
                                    "relatedItemId": nullable_string("customer-1"),
                                    "displayValue": nullable_string("客户 A"),
                                    "beforeItemId": nullable_string("customer-2"),
                                    "afterItemId": nullable_string("customer-1"),
                                    "beforeDisplayValue": nullable_string("客户 B"),
                                    "afterDisplayValue": nullable_string("客户 A"),
                                    "targetAvailable": True,
                                }
                            ),
                        }
                    ),
                }
            ),
            "total": nonnegative_integer(1),
            "capabilityHash": "sha256:capability",
            "schemaRevision": "schema:1",
            "scope": enum_string("row", "table", "row", "cell", "archived"),
            "field": nullable_string(),
            "hasMore": False,
            "archivedDefaultRevisionIds": string_map(),
        },
    ),
    Rpc(
        "history.previewRestore",
        "workspace",
        "PreviewHistoryRestoreParams",
        "HistoryRestorePreview",
        {
            "collection": "orders",
            "itemId": "row-1",
            "targetRevision": "revision-1",
            "scope": enum_string("cell", "row", "cell", "archived"),
            "field": nullable_string("status"),
        },
        {
            "collection": "orders",
            "itemId": "row-1",
            "targetRevision": "revision-1",
            "currentHash": "sha256:current",
            "schemaRevision": "schema-1",
            "scalarChanges": typed_array(
                {
                    "field": "status",
                    "before": "done",
                    "after": "new",
                }
            ),
            "relationChanges": typed_array(
                {
                    "field": "customer",
                    "kind": enum_string(
                        "m2o",
                        "m2o",
                        "o2m",
                        "m2m",
                        "file",
                    ),
                    "relatedCollection": nullable_string("customers"),
                    "relatedItemId": nullable_string("customer-1"),
                    "displayValue": nullable_string("客户 A"),
                    "beforeItemId": nullable_string("customer-2"),
                    "afterItemId": nullable_string("customer-1"),
                    "beforeDisplayValue": nullable_string("客户 B"),
                    "afterDisplayValue": nullable_string("客户 A"),
                    "targetAvailable": True,
                }
            ),
            "diagnostics": typed_array(
                {
                    "field": "created",
                    "classification": enum_string(
                        "derived",
                        "recoverable",
                        "readonly_system",
                        "derived",
                        "sensitive",
                        "schema_retired",
                        "permission_denied",
                        "incompatible",
                        "relation_unsafe",
                    ),
                    "severity": enum_string("warning", "warning", "error"),
                    "code": "field_generated",
                    "message": "Computed and system fields cannot be restored directly.",
                }
            ),
            "token": "restore-token",
            "expiresAt": "2026-07-29T10:00:00Z",
            "scope": enum_string("cell", "row", "cell", "archived"),
            "field": nullable_string("status"),
            "canApply": True,
            "restorableFields": ["status"],
        },
    ),
    Rpc(
        "history.applyRestore",
        "workspace",
        "ApplyHistoryRestoreParams",
        "HistoryRestoreResult",
        {
            "collection": "orders",
            "itemId": "row-1",
            "token": "restore-token",
        },
        {
            "collection": "orders",
            "itemId": "row-1",
            "restoredToRevision": "revision-1",
            "newRevisionId": nullable_string("revision-2"),
            "item": {"id": "row-1", "status": "new"},
            "mutationRevision": positive_integer(42),
        },
    ),
    Rpc(
        "repository.verify",
        "workspace",
        "VerifyRepositoryParams",
        "RepositoryVerificationResult",
        {},
        {
            "state": "verified",
            "snapshotCount": 1,
            "objectCount": 7,
            "corruptSnapshotIds": string_array(),
        },
    ),
    Rpc(
        "repository.previewKeyRotation",
        "workspace",
        "PreviewRepositoryKeyRotationParams",
        "RepositoryKeyRotationPlan",
        {},
        {
            "planId": OPERATION_ID,
            "expiresAt": "2026-07-28T10:10:00Z",
            "protectionRequired": True,
        },
    ),
    Rpc(
        "repository.applyKeyRotation",
        "workspace",
        "ApplyRepositoryKeyRotationParams",
        "RepositoryKeyRotationResult",
        {
            "planId": OPERATION_ID,
            "confirmed": True,
            "targetMode": enum_string("protected", "protected", "convenient"),
        },
        {
            "operationId": OPERATION_ID,
            "state": "hostRestartRequired",
            "newRecoveryKeyAvailable": False,
        },
    ),
    Rpc(
        "fileHistory.import",
        "workspace",
        "ImportFileDocumentParams",
        "FileDocumentResult",
        {
            "pathGrant": "grant_document_import_1",
            "relativePath": "季度规划.docx",
            "mimeType": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        },
        {
            "contractVersion": "2.0",
            "documentId": "22222222-2222-4222-8222-222222222222",
            "workspaceId": WORKSPACE_ID,
            "relativePath": "季度规划.docx",
            "status": "active",
            "effectiveRevisionId": nullable_string("33333333-3333-4333-8333-333333333333"),
            "nextRevisionOrdinal": 2,
            "nextFormalVersion": 2,
        },
    ),
    Rpc(
        "fileHistory.queryDocuments",
        "workspace",
        "QueryFileDocumentsParams",
        "FileDocumentQueryResult",
        file_document_query(),
        file_document_page(),
    ),
    Rpc(
        "fileHistory.listPendingChanges",
        "workspace",
        "ListPendingFileChangesParams",
        "PendingFileChangeListResult",
        {},
        {
            "changes": [
                {
                    "changeId": OPERATION_ID,
                    "relativePath": "季度规划.docx",
                    "missing": False,
                    "observedHash": "sha256:" + "ab" * 32,
                    "observedSize": 1024,
                    "reason": "same content may be a copy, rename, or move",
                    "candidateDocumentIds": ["22222222-2222-4222-8222-222222222222"],
                    "createdAt": "2026-07-28T09:00:00Z",
                    "updatedAt": "2026-07-28T09:00:00Z",
                }
            ]
        },
    ),
    Rpc(
        "workspaceSearch.query",
        "workspace",
        "WorkspaceSearchParams",
        "WorkspaceSearchResult",
        {
            "contractVersion": "1.0",
            "query": "quarterly report",
            "logic": enum_string("and", "and", "or"),
            "filters": workspace_search_filter_array(),
            "sorts": workspace_search_sort_array(),
            "scope": enum_string("current", "current", "history"),
            "cursor": nullable_string(),
            "limit": ContractValue(50, {"type": "integer", "minimum": 1, "maximum": 200}),
        },
        {
            "hits": typed_array(
                {
                    "contractVersion": "1.0",
                    "hitId": "file:22222222-2222-4222-8222-222222222222:33333333-3333-4333-8333-333333333333",
                    "kind": enum_string("file", "record", "attachment", "file"),
                    "canonicalId": "22222222-2222-4222-8222-222222222222",
                    "title": "Quarterly report",
                    "snippet": nullable_string("Quarterly report"),
                    "highlights": string_array(),
                    "sourceRevision": "33333333-3333-4333-8333-333333333333",
                    "score": 1.25,
                    "revisionTime": "2026-08-12T00:00:00Z",
                    "metadata": typed_array(
                        {"key": "relativePath", "value": json_value("reports/q1.md")}
                    ),
                    "openTarget": {
                        "kind": enum_string("file", "record", "attachment", "file"),
                        "tableId": nullable_string(),
                        "recordId": nullable_string(),
                        "fieldId": nullable_string(),
                        "documentId": nullable_string("22222222-2222-4222-8222-222222222222"),
                    },
                }
            ),
            "nextCursor": nullable_string(),
            "generation": nonnegative_integer(2),
        },
    ),
    Rpc(
        "workspaceSearch.resolveHit",
        "workspace",
        "WorkspaceSearchResolveHitParams",
        "WorkspaceSearchResolveHitResult",
        {
            "contractVersion": "1.0",
            "scope": enum_string("current", "current", "history"),
            "hit": workspace_search_hit(),
        },
        {
            "status": enum_string("stale", "current", "stale"),
            "hit": workspace_search_hit(),
        },
    ),
    Rpc(
        "workspaceSearch.status",
        "workspace",
        "WorkspaceSearchStatusParams",
        "WorkspaceSearchStatus",
        {},
        {
            "state": enum_string("ready", "idle", "building", "ready", "degraded", "failed"),
            "generation": nonnegative_integer(2),
            "checkpoint": nullable_string(),
            "processed": nonnegative_integer(42),
            "total": nullable_integer(42),
            "errorCode": nullable_string(),
        },
    ),
    Rpc(
        "workspaceSearch.rebuild",
        "workspace",
        "WorkspaceSearchRebuildParams",
        "WorkspaceSearchStatus",
        {},
        {
            "state": enum_string("ready", "idle", "building", "ready", "degraded", "failed"),
            "generation": nonnegative_integer(3),
            "checkpoint": nullable_string(),
            "processed": nonnegative_integer(42),
            "total": nullable_integer(42),
            "errorCode": nullable_string(),
        },
    ),
    Rpc(
        "workspaceSearch.cancel",
        "workspace",
        "WorkspaceSearchCancelParams",
        "WorkspaceSearchStatus",
        {},
        {
            "state": enum_string("degraded", "idle", "building", "ready", "degraded", "failed"),
            "generation": nonnegative_integer(2),
            "checkpoint": nullable_string("cancelling"),
            "processed": nonnegative_integer(20),
            "total": nullable_integer(42),
            "errorCode": nullable_string(),
        },
    ),
    Rpc(
        "fileHistory.applyPendingChange",
        "workspace",
        "ApplyPendingFileChangeParams",
        "PendingFileChangeResult",
        {
            "changeId": OPERATION_ID,
            "action": "move",
            "documentId": nullable_string("22222222-2222-4222-8222-222222222222"),
            "expectedEffectiveRevisionId": nullable_string("33333333-3333-4333-8333-333333333333"),
        },
        {
            "changeId": OPERATION_ID,
            "state": "applied",
            "document": {
                "contractVersion": "2.0",
                "documentId": "22222222-2222-4222-8222-222222222222",
                "workspaceId": WORKSPACE_ID,
                "relativePath": "季度规划.docx",
                "status": "active",
                "effectiveRevisionId": nullable_string("33333333-3333-4333-8333-333333333333"),
                "nextRevisionOrdinal": 4,
                "nextFormalVersion": 4,
            },
        },
    ),
    Rpc(
        "fileHistory.folders",
        "workspace",
        "ListFileFoldersParams",
        "FileFoldersResult",
        {},
        {"folders": ["文档"]},
    ),
    Rpc(
        "fileHistory.organize",
        "workspace",
        "OrganizeFilesParams",
        "OrganizeFilesResult",
        {
            "folder": "文档",
            "entries": typed_array(file_organization_entry()),
        },
        {"count": 1},
    ),
    Rpc(
        "fileHistory.unlink",
        "workspace",
        "UnlinkFileDocumentParams",
        "FileDocumentResult",
        {
            "documentId": "22222222-2222-4222-8222-222222222222",
            "expectedEffectiveRevisionId": "33333333-3333-4333-8333-333333333333",
        },
        {
            "contractVersion": "2.0",
            "documentId": "22222222-2222-4222-8222-222222222222",
            "workspaceId": WORKSPACE_ID,
            "relativePath": "季度规划.docx",
            "status": "deleted",
            "effectiveRevisionId": nullable_string("33333333-3333-4333-8333-333333333333"),
            "nextRevisionOrdinal": 4,
            "nextFormalVersion": 4,
        },
    ),
    Rpc(
        "fileHistory.relink",
        "workspace",
        "RelinkFileDocumentParams",
        "FileDocumentResult",
        {
            "documentId": "22222222-2222-4222-8222-222222222222",
            "expectedEffectiveRevisionId": "33333333-3333-4333-8333-333333333333",
            "pathGrant": "grant_relink_1",
        },
        {
            "contractVersion": "2.0",
            "documentId": "22222222-2222-4222-8222-222222222222",
            "workspaceId": WORKSPACE_ID,
            "relativePath": "季度规划.docx",
            "status": "active",
            "effectiveRevisionId": nullable_string("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"),
            "nextRevisionOrdinal": 5,
            "nextFormalVersion": 5,
        },
    ),
    Rpc(
        "fileHistory.pathChanges",
        "workspace",
        "QueryFilePathChangesParams",
        "FilePathChangesResult",
        {"documentId": "", "keyword": "东岸", "cursor": ""},
        {
            "items": typed_array(
                {
                    "documentId": "22222222-2222-4222-8222-222222222222",
                    "effectiveRevisionId": "33333333-3333-4333-8333-333333333333",
                    "currentPath": "已归档/观测读数.txt",
                    "previousPath": "东岸/水位.txt",
                    "nextPath": "交接/观测读数.txt",
                    "changeKind": "change",
                    "changedAt": "2026-09-03T08:20:00Z",
                }
            ),
            "nextCursor": "",
            "incomplete": False,
        },
    ),
    Rpc(
        "fileHistory.readTree",
        "workspace",
        "ReadFileTreeParams",
        "FileRevisionTreeResult",
        {"documentId": "22222222-2222-4222-8222-222222222222"},
        {
            "documentId": "22222222-2222-4222-8222-222222222222",
            "effectiveRevisionId": nullable_string("33333333-3333-4333-8333-333333333333"),
            "revisions": typed_array(
                constrained_object(
                    {
                        "contractVersion": "2.0",
                        "revisionId": "88888888-8888-4888-8888-888888888888",
                        "documentId": "99999999-9999-4999-8999-999999999999",
                        "parentRevisionId": nullable_string(),
                        "revisionOrdinal": positive_integer(),
                        "localSequence": nullable_positive_integer(),
                        "formalVersion": nullable_positive_integer(),
                        "kind": enum_string(
                            "autosave",
                            "autosave",
                            "formal",
                            "restore",
                        ),
                        "objectId": "obj_" + "a" * 64,
                        "contentHash": "sha256:" + "b" * 64,
                        "size": nonnegative_integer(128),
                        "mimeType": "text/csv",
                        "createdAt": "2026-07-28T10:00:00Z",
                        "createdBy": "user",
                        "deviceId": "66666666-6666-4666-8666-666666666666",
                        "comment": nullable_string(),
                        "restoredFromRevisionId": nullable_string(),
                    },
                    provisional_identity_constraint(),
                    file_revision_kind_constraint(),
                )
            ),
        },
    ),
    Rpc(
        "fileHistory.materializeDiffPair",
        "workspace",
        "MaterializeFileDiffPairParams",
        "FileDiffPairMaterializationResult",
        {
            "documentId": "22222222-2222-4222-8222-222222222222",
            "historicalRevisionId": "66666666-6666-4666-8666-666666666666",
            "expectedEffectiveRevisionId": "33333333-3333-4333-8333-333333333333",
            "pathGrant": "host-path-grant://aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            "historicalOnly": False,
        },
        {
            "documentId": "22222222-2222-4222-8222-222222222222",
            "historicalRevisionId": "66666666-6666-4666-8666-666666666666",
            "effectiveRevisionId": "33333333-3333-4333-8333-333333333333",
            "historicalContentHash": "sha256:" + "a" * 64,
            "effectiveContentHash": "sha256:" + "b" * 64,
            "historicalMimeType": "text/plain",
            "historicalRevisionOrdinal": nonnegative_integer(2),
            "historicalFormalVersion": nullable_positive_integer(1),
            "effectiveMimeType": "text/plain",
        },
    ),
    Rpc(
        "fileHistory.assertEffectiveRevision",
        "workspace",
        "AssertEffectiveRevisionParams",
        "EffectiveRevisionAssertionResult",
        {
            "documentId": "22222222-2222-4222-8222-222222222222",
            "historicalRevisionId": "66666666-6666-4666-8666-666666666666",
            "expectedHistoricalContentHash": "sha256:" + "a" * 64,
            "expectedEffectiveRevisionId": "33333333-3333-4333-8333-333333333333",
            "expectedEffectiveContentHash": "sha256:" + "b" * 64,
        },
        {
            "documentId": "22222222-2222-4222-8222-222222222222",
            "historicalRevisionId": "66666666-6666-4666-8666-666666666666",
            "effectiveRevisionId": "33333333-3333-4333-8333-333333333333",
            "historicalContentHash": "sha256:" + "a" * 64,
            "effectiveContentHash": "sha256:" + "b" * 64,
            "stable": True,
        },
    ),
    Rpc(
        "fileHistory.restore",
        "workspace",
        "RestoreFileRevisionParams",
        "FileRevisionResult",
        {
            "documentId": "22222222-2222-4222-8222-222222222222",
            "expectedEffectiveRevisionId": "33333333-3333-4333-8333-333333333333",
            "historicalRevisionId": "66666666-6666-4666-8666-666666666666",
        },
        formal_revision_result(
            "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            4,
        ),
    ),
    Rpc(
        "fileHistory.upgrade",
        "workspace",
        "UpgradeFileRevisionParams",
        "FileRevisionResult",
        {
            "documentId": "22222222-2222-4222-8222-222222222222",
            "revisionId": "66666666-6666-4666-8666-666666666666",
            "pathGrant": "grant_upgrade_1",
        },
        formal_revision_result(
            "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            4,
        ),
    ),
    Rpc(
        "fileHistory.activateLeaf",
        "workspace",
        "ActivateFileLeafParams",
        "FileActivationResult",
        {
            "documentId": "22222222-2222-4222-8222-222222222222",
            "expectedEffectiveRevisionId": "33333333-3333-4333-8333-333333333333",
            "targetLeafRevisionId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        },
        {"revisionId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "effective": True},
    ),
    Rpc(
        "retention.get",
        "workspace",
        "GetRetentionParams",
        "RetentionPolicyResult",
        {},
        {
            "contractVersion": "2.0",
            "policyRevision": 1,
            "snapshotDays": 30,
            "snapshotCount": 50,
            "snapshotBuckets": ["hourly", "daily", "weekly", "monthly"],
            "fileRevisionDays": 30,
            "fileRevisionCount": 100,
            "fileRevisionBuckets": ["daily", "weekly", "monthly"],
            "trashMonths": 3,
            "repositoryLimitBytes": nullable_integer(),
        },
    ),
    Rpc(
        "retention.status",
        "workspace",
        "GetRetentionStatusParams",
        "RetentionStatusResult",
        {},
        {
            "repositoryUsageBytes": 1048576,
            "repositoryLimitBytes": nullable_integer(1048576),
            "automaticSnapshotsPaused": True,
            "warningCode": nullable_string("snapshot.repository_limit_reached"),
            "integrityStatus": enum_string(
                "verified",
                "unknown",
                "verified",
                "corrupt",
            ),
            "integrityFailure": nullable_string(),
            "lastIncrementalCheckAt": nullable_string("2026-07-28T00:00:00Z"),
            "lastFullCheckAt": nullable_string("2026-07-01T00:00:00Z"),
            "maintenanceFailure": nullable_string(),
            "maintenanceFailureStage": nullable_enum_string(
                None,
                "integrity",
                "sweep",
            ),
            "lastMaintenanceFailureAt": nullable_string(),
        },
    ),
    Rpc(
        "retention.update",
        "workspace",
        "UpdateRetentionParams",
        "RetentionPolicyResult",
        {
            "expectedRevision": 1,
            "snapshotDays": 30,
            "snapshotCount": 50,
            "snapshotBuckets": ["hourly", "daily", "weekly", "monthly"],
            "fileRevisionDays": 30,
            "fileRevisionCount": 100,
            "fileRevisionBuckets": ["daily", "weekly", "monthly"],
            "repositoryLimitBytes": nullable_integer(),
        },
        {
            "contractVersion": "2.0",
            "policyRevision": 2,
            "snapshotDays": 30,
            "snapshotCount": 50,
            "snapshotBuckets": ["hourly", "daily", "weekly", "monthly"],
            "fileRevisionDays": 30,
            "fileRevisionCount": 100,
            "fileRevisionBuckets": ["daily", "weekly", "monthly"],
            "trashMonths": 3,
            "repositoryLimitBytes": nullable_integer(),
        },
    ),
    Rpc(
        "retention.plan",
        "workspace",
        "PlanRetentionParams",
        "CleanupPlanResult",
        {},
        {
            "planId": OPERATION_ID,
            "reclaimableBytes": 0,
            "blockedReasons": string_array(),
        },
    ),
    Rpc(
        "retention.apply",
        "workspace",
        "ApplyRetentionParams",
        "CleanupResult",
        {"planId": OPERATION_ID},
        {"deletedObjects": 0, "reclaimedBytes": 0},
    ),
    Rpc(
        "replica.status",
        "workspace",
        "ReplicaStatusParams",
        "ReplicaStatusResult",
        {},
        {"coordinationStrength": "strong", "syncState": "localOnly", "pendingSync": False},
    ),
    Rpc(
        "replica.synchronize",
        "workspace",
        "SynchronizeReplicaParams",
        "ReplicaOperationResult",
        {},
        {"operationId": OPERATION_ID, "state": "queued"},
    ),
    Rpc(
        "replica.forceTakeover",
        "workspace",
        "ForceTakeoverParams",
        "LeaseResult",
        {"mode": "provisional"},
        {"fenceEpoch": 2, "claimId": "88888888-8888-4888-8888-888888888888", "mode": "provisional"},
    ),
    Rpc(
        "conflict.list",
        "workspace",
        "ListConflictsParams",
        "ConflictListResult",
        {"cursor": nullable_string(), "limit": 50},
        {
            "conflicts": typed_array(
                {
                    "conflictId": OPERATION_ID,
                    "state": enum_string(
                        "pending",
                        "pending",
                        "validating",
                        "ready",
                        "failed",
                    ),
                    "createdAt": "2026-07-28T10:00:00Z",
                    "itemCount": 2,
                }
            ),
            "nextCursor": nullable_string(),
        },
    ),
    Rpc(
        "conflict.inspect",
        "workspace",
        "InspectConflictParams",
        "ConflictSetResult",
        {"conflictId": OPERATION_ID},
        {
            "conflictId": OPERATION_ID,
            "state": enum_string("pending", "pending", "validating", "ready", "failed"),
            "items": typed_array(
                {
                    "conflictId": OPERATION_ID,
                    "itemId": "document:99999999-9999-4999-8999-999999999999",
                    "path": "files/report.csv",
                    "kind": enum_string("file", "file", "table", "settings"),
                    "state": enum_string(
                        "pending",
                        "pending",
                        "validating",
                        "ready",
                        "failed",
                    ),
                    "localSummary": "local",
                    "replicaSummary": "replica",
                    "baseSummary": "base",
                    "dependencies": string_array(),
                    "selected": nullable_enum_string(None, "local", "replica", "both"),
                }
            ),
        },
    ),
    Rpc(
        "conflict.preview",
        "workspace",
        "PreviewConflictParams",
        "ConflictPlanResult",
        {
            "conflictId": OPERATION_ID,
            "choices": typed_array(
                {
                    "itemId": "document:99999999-9999-4999-8999-999999999999",
                    "kind": enum_string("file", "file", "table", "settings"),
                    "side": enum_string("local", "local", "replica", "both"),
                }
            ),
        },
        {
            "planId": OPERATION_ID,
            "diagnostics": string_array(),
            "valid": True,
        },
    ),
    Rpc(
        "conflict.apply",
        "workspace",
        "ApplyConflictParams",
        "ConflictResolutionResult",
        {"planId": OPERATION_ID},
        {
            "operationId": OPERATION_ID,
            "state": "applied",
            "recoverySnapshotIds": string_array(),
        },
    ),
    Rpc(
        "fileHistory.rename",
        "workspace",
        "RenameFileParams",
        "OrganizeFilesResult",
        {"renameTo": "季度规划.更新.docx", "entry": file_move_entry()},
        {"count": 1},
    ),
    Rpc(
        "fileHistory.previewMoves",
        "workspace",
        "OrganizeFilesParams",
        "PreviewMovesResult",
        {"folder": "文档", "entries": typed_array(file_organization_entry())},
        {
            "targets": typed_array(
                {
                    "documentId": "22222222-2222-4222-8222-222222222222",
                    "duplicate": False,
                    "occupied": True,
                }
            ),
        },
    ),
    Rpc(
        "fileHistory.queryRecordDocuments",
        "workspace",
        "QueryRecordDocumentsParams",
        "RecordDocumentQueryResult",
        {
            **file_document_query(),
            "referenceState": None,
            "recordScope": record_scope(),
        },
        {
            **file_document_page(),
            "recordSummary": {
                "matchedRecords": nonnegative_integer(4),
                "linkedRecords": nonnegative_integer(3),
                "documentCount": nonnegative_integer(1),
                "version": ContractValue("view-1", {"type": "string", "minLength": 1}),
            },
        },
    ),
    Rpc(
        "fileHistory.queryUnlinkedRecords",
        "workspace",
        "QueryUnlinkedRecordsParams",
        "UnlinkedRecordsResult",
        record_window(),
        {
            "tableId": "projects",
            "offset": nonnegative_integer(),
            "matchedRecords": nonnegative_integer(4),
            "linkedRecords": nonnegative_integer(3),
            "version": ContractValue("view-1", {"type": "string", "minLength": 1}),
            "items": typed_array(
                {
                    "recordId": "record-4",
                    "title": nullable_string("Li"),
                    "summary": nullable_string("Handover"),
                }
            ),
        },
    ),
    Rpc(
        "fileHistory.readRecordSelectionVersion",
        "workspace",
        "RecordDocumentScope",
        "RecordSelectionVersionResult",
        record_scope(),
        {
            "tableId": ContractValue("projects", {"type": "string", "minLength": 1}),
            "version": ContractValue("view-1", {"type": "string", "minLength": 1}),
        },
    ),
    Rpc(
        "fileHistory.queryRecordPins",
        "workspace",
        "QueryRecordPinsParams",
        "RecordPinPage",
        record_window(),
        {
            "tableId": "projects",
            "offset": nonnegative_integer(),
            "total": nonnegative_integer(1),
            "version": ContractValue("view-1", {"type": "string", "minLength": 1}),
            "topologyRevision": nonnegative_integer(2),
            "items": typed_array(
                {
                    "linkId": "receipt-source",
                    "recordId": "record-1",
                    "title": nullable_string("Project A"),
                    "summary": nullable_string("Signed contract"),
                    "role": enum_string("source", "source", "reference", "supporting", "output"),
                    "documentId": "22222222-2222-4222-8222-222222222222",
                    "revisionId": "33333333-3333-4333-8333-333333333333",
                    "versions": {
                        "relativePath": nullable_string("contracts/signed.json"),
                        "pinned": pin_version("33333333-3333-4333-8333-333333333333", 1),
                        "effective": pin_version("44444444-4444-4444-8444-444444444444", 2),
                    },
                }
            ),
        },
    ),
    Rpc(
        "fileHistory.previewFolders",
        "workspace",
        "PreviewFoldersParams",
        "PreviewFoldersResult",
        {"folder": "文档", "names": typed_array("HT-001")},
        {
            "previewId": "22222222-2222-4222-8222-222222222222",
            "missingParent": False,
            "targets": typed_array(
                {
                    "name": "HT-001",
                    "state": enum_string(
                        "available", "available", "ready", "listed", "disk", "occupied"
                    ),
                }
            ),
        },
    ),
    Rpc(
        "fileHistory.createFolders",
        "workspace",
        "CreateFoldersParams",
        "OrganizeFilesResult",
        {
            "folder": "文档",
            "names": typed_array("HT-001"),
            "previewId": "22222222-2222-4222-8222-222222222222",
        },
        {"count": 1},
    ),
)

EVENT_REGISTRY: tuple[tuple[str, str, CatalogObject], ...] = (
    (
        "workspace.session.changed",
        "WorkspaceSessionChangedEvent",
        {"state": "openedWritable", "phase": "idle"},
    ),
    (
        "snapshot.changed",
        "SnapshotChangedEvent",
        {
            "snapshotId": "77777777-7777-4777-8777-777777777777",
            "state": "ready",
            "integrity": "verified",
        },
    ),
    ("replica.changed", "ReplicaChangedEvent", {"syncState": "replicated", "pendingSync": False}),
    ("lease.changed", "LeaseChangedEvent", {"mode": "writable", "coordinationStrength": "strong"}),
    ("conflict.changed", "ConflictChangedEvent", {"conflictId": OPERATION_ID, "state": "pending"}),
)
EVENT_TOPICS = tuple(item[0] for item in EVENT_REGISTRY)


def _wire(scope: str, sequence: int) -> JsonObject:
    wire: JsonObject = {
        "scope": scope,
        "operationId": OPERATION_ID,
        "sequence": sequence,
    }
    if scope == "workspace":
        wire["workspaceId"] = WORKSPACE_ID
        wire["sessionEpoch"] = 7
    return wire


def _error_code(method: str) -> str:
    prefix = method.split(".", 1)[0]
    if prefix == "fileHistory":
        prefix = "file_history"
    elif prefix == "workspaceSearch":
        prefix = "workspace_search"
    return f"{prefix}.request_invalid"


def _closed_schema(value: CatalogValue) -> JsonValue:
    return _schema_from_example(value)


def _example(value: CatalogValue) -> JsonValue:
    if isinstance(value, ContractValue):
        return _example(value.example)
    if isinstance(value, dict):
        return {key: _example(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_example(item) for item in value]
    return value


def build_catalog() -> JsonObject:
    rpc_cases: list[JsonObject] = []
    for sequence, rpc in enumerate(RPC_REGISTRY, start=1):
        wire = _wire(rpc.scope, sequence)
        request_id = f"v2-{sequence:03d}"
        params = _example(rpc.params)
        rpc_result = _example(rpc.result)
        rpc_case_source: dict[str, object] = {
            "method": rpc.method,
            "scope": rpc.scope,
            "paramsModel": rpc.params_model,
            "resultModel": rpc.result_model,
            "paramsSchema": _closed_schema(rpc.params),
            "resultSchema": _closed_schema(rpc.result),
            "request": {
                "jsonrpc": "2.0",
                "id": request_id,
                "method": rpc.method,
                "wire": wire,
                "params": params,
            },
            "success": {
                "jsonrpc": "2.0",
                "id": request_id,
                "wire": wire,
                "result": rpc_result,
            },
            "error": {
                "jsonrpc": "2.0",
                "id": request_id,
                "wire": wire,
                "error": {
                    "code": _error_code(rpc.method),
                    "message": "request is invalid",
                    "details": {"path": "params"},
                    "retryable": False,
                },
            },
        }
        rpc_case = _require_json_object(rpc_case_source)
        rpc_cases.append(rpc_case)

    event_cases: list[JsonObject] = []
    for index, (topic, payload_model, payload) in enumerate(EVENT_REGISTRY):
        event_cases.append(
            _require_json_object(
                {
                    "contractVersion": "2.0",
                    "topic": topic,
                    "wire": _wire("workspace", 100 + index),
                    "payloadModel": payload_model,
                    "payloadSchema": _closed_schema(payload),
                    "payload": _example(payload),
                }
            )
        )
    catalog = _require_json_object(
        {
            "contractVersion": "2.0",
            "rpcMethods": [rpc.method for rpc in RPC_REGISTRY],
            "eventTopics": list(EVENT_TOPICS),
            "rpcCases": rpc_cases,
            "eventCases": event_cases,
        }
    )
    return catalog


def _encoded() -> str:
    return json.dumps(build_catalog(), ensure_ascii=False, indent=2) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    expected = _encoded()
    if args.check:
        actual = OUTPUT.read_text(encoding="utf-8") if OUTPUT.exists() else ""
        if actual != expected:
            raise SystemExit("contracts/v2/fixtures/rpc-catalog.json is stale")
        return 0
    OUTPUT.write_text(expected, encoding="utf-8", newline="\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
