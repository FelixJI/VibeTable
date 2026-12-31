from __future__ import annotations

import copy
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pytest

from tests.contract.test_product_contracts import SchemaMismatchError, _validate

ROOT = Path(__file__).parents[2]
CONTRACT_ROOT = ROOT / "contracts" / "v2"
SCHEMA_PATH = CONTRACT_ROOT / "contracts.schema.json"
FIXTURES = CONTRACT_ROOT / "fixtures"
CATALOG_GENERATOR = CONTRACT_ROOT / "generate_rpc_catalog.py"


def _load_catalog_generator():
    spec = importlib.util.spec_from_file_location("generate_rpc_catalog", CATALOG_GENERATOR)
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def test_rpc_catalog_generator_rejects_non_finite_json_examples() -> None:
    generator = _load_catalog_generator()

    with pytest.raises(ValueError, match="finite JSON number"):
        generator.json_value(float("nan"))


def test_v2_is_the_only_language_neutral_contract_seam() -> None:
    assert not (ROOT / "contracts" / "v1").exists()
    assert (CONTRACT_ROOT / "product-contracts.schema.json").is_file()
    assert (FIXTURES / "product-rpc-catalog.json").is_file()


FIXTURE_DEFINITIONS = {
    "workspace-manifest-current.json": "WorkspaceManifest",
    "workspace-registry-entry.json": "WorkspaceRegistryEntry",
    "workspace-session.json": "WorkspaceSession",
    "file-document.json": "FileDocument",
    "file-revision.json": "FileRevision",
    "snapshot-manifest.json": "SnapshotManifest",
    "snapshot-seal.json": "SnapshotSeal",
    "snapshot-catalog-entry.json": "SnapshotCatalogEntry",
    "lease-claim.json": "LeaseClaim",
    "retention-policy.json": "RetentionPolicy",
    "workspace-event.json": "WorkspaceEvent",
    "rpc-catalog.json": "RpcContractCatalog",
}


def _load(path: Path) -> object:
    return json.loads(path.read_text(encoding="utf-8"))


def test_v2_fixtures_validate_against_closed_schema() -> None:
    schema = _load(SCHEMA_PATH)
    assert isinstance(schema, dict)
    assert set(FIXTURE_DEFINITIONS) <= {path.name for path in FIXTURES.glob("*.json")}
    for filename, definition in FIXTURE_DEFINITIONS.items():
        payload = _load(FIXTURES / filename)
        _validate(payload, schema["$defs"][definition], schema)
        _validate(payload, schema, schema)


def test_v2_negative_shapes_fail_closed() -> None:
    schema = _load(SCHEMA_PATH)
    assert isinstance(schema, dict)
    payload = _load(FIXTURES / "snapshot-manifest.json")
    assert isinstance(payload, dict)
    payload["unknown"] = True
    try:
        _validate(payload, schema["$defs"]["SnapshotManifest"], schema)
    except SchemaMismatchError:
        pass
    else:
        raise AssertionError("unknown snapshot field was accepted")

    payload.pop("unknown")
    payload["trigger"] = "backup"
    try:
        _validate(payload, schema["$defs"]["SnapshotManifest"], schema)
    except SchemaMismatchError:
        pass
    else:
        raise AssertionError("retired backup trigger was accepted")


def test_shared_v2_negative_fixture_corpus_fails_closed() -> None:
    schema = _load(SCHEMA_PATH)
    corpus = _load(CONTRACT_ROOT / "negative-fixtures.json")
    assert isinstance(schema, dict)
    assert isinstance(corpus, dict)
    for case in corpus["cases"]:
        raw = (FIXTURES / case["fixture"]).read_text(encoding="utf-8")
        if case["operation"] == "appendRaw":
            try:
                json.loads(raw + case["value"])
            except json.JSONDecodeError:
                continue
            raise AssertionError(f"{case['name']} was accepted")
        payload = json.loads(raw)
        target = payload
        for segment in case["path"][:-1]:
            target = target[segment]
        key = case["path"][-1]
        if case["operation"] == "remove":
            target.pop(key)
        else:
            target[key] = case["value"]
        definition = FIXTURE_DEFINITIONS[case["fixture"]]
        try:
            _validate(payload, schema["$defs"][definition], schema)
        except SchemaMismatchError:
            continue
        raise AssertionError(f"{case['name']} was accepted")


def test_v2_catalog_is_generated_and_workspace_scopes_are_complete() -> None:
    subprocess.run(
        [sys.executable, str(CONTRACT_ROOT / "generate_rpc_catalog.py"), "--check"],
        cwd=ROOT,
        check=True,
    )
    catalog = _load(FIXTURES / "rpc-catalog.json")
    assert isinstance(catalog, dict)
    assert [case["method"] for case in catalog["rpcCases"]] == catalog["rpcMethods"]
    for case in catalog["rpcCases"]:
        wire = case["request"]["wire"]
        assert case["success"]["wire"] == wire == case["error"]["wire"]
        assert case["request"]["method"] == case["method"]
        _validate(
            case["request"]["params"],
            case["paramsSchema"],
            case["paramsSchema"],
        )
        _validate(
            case["success"]["result"],
            case["resultSchema"],
            case["resultSchema"],
        )
        if case["scope"] == "workspace":
            assert set(wire) == {
                "scope",
                "workspaceId",
                "sessionEpoch",
                "operationId",
                "sequence",
            }
        else:
            assert set(wire) == {"scope", "operationId", "sequence"}
    assert {case["topic"] for case in catalog["eventCases"]} == set(catalog["eventTopics"])


def test_record_document_scope_cannot_degrade_to_an_unscoped_file_query() -> None:
    catalog = _load(FIXTURES / "rpc-catalog.json")
    assert isinstance(catalog, dict)
    cases = {case["method"]: case for case in catalog["rpcCases"]}
    current = cases["fileHistory.queryRecordDocuments"]
    regular = cases["fileHistory.queryDocuments"]
    params = current["request"]["params"]
    schema = current["paramsSchema"]
    predicate = {"field": "status", "operator": "eq", "value": "active"}
    group = {"filters": [predicate, {"field": "end", "operator": "is_null"}], "groupLogic": "OR"}
    scoped = {**params, "recordScope": {**params["recordScope"], "filters": [group]}}
    _validate(scoped, schema, schema)
    for candidate in [
        regular["request"]["params"],
        {**params, "recordScope": None},
        {**params, "referenceState": "unlinked"},
        {**params, "recordScope": {**params["recordScope"], "filters": [dict(group, extra=1)]}},
    ]:
        with pytest.raises(SchemaMismatchError):
            _validate(candidate, schema, schema)
    old_schema = regular["paramsSchema"]
    with pytest.raises(SchemaMismatchError):
        _validate(params, old_schema, old_schema)
    result_schema = current["resultSchema"]
    with pytest.raises(SchemaMismatchError):
        _validate(regular["success"]["result"], result_schema, result_schema)


def test_diff_materialization_rpcs_are_closed_host_contracts() -> None:
    catalog = _load(FIXTURES / "rpc-catalog.json")
    assert isinstance(catalog, dict)
    cases = {case["method"]: case for case in catalog["rpcCases"]}
    materialize = cases["fileHistory.materializeDiffPair"]
    assert set(materialize["paramsSchema"]["properties"]) == {
        "documentId",
        "historicalRevisionId",
        "expectedEffectiveRevisionId",
        "pathGrant",
        "historicalOnly",
    }
    assert "historicalOnly" in materialize["paramsSchema"]["required"]
    assert materialize["paramsSchema"]["properties"]["historicalOnly"] == {"type": "boolean"}
    assert set(materialize["resultSchema"]["properties"]) == {
        "documentId",
        "historicalRevisionId",
        "effectiveRevisionId",
        "historicalContentHash",
        "effectiveContentHash",
        "historicalMimeType",
        "historicalRevisionOrdinal",
        "historicalFormalVersion",
        "effectiveMimeType",
    }
    assertion = cases["fileHistory.assertEffectiveRevision"]
    assert set(assertion["paramsSchema"]["properties"]) == {
        "documentId",
        "historicalRevisionId",
        "expectedHistoricalContentHash",
        "expectedEffectiveRevisionId",
        "expectedEffectiveContentHash",
    }
    assert set(assertion["resultSchema"]["properties"]) == {
        "documentId",
        "historicalRevisionId",
        "effectiveRevisionId",
        "historicalContentHash",
        "effectiveContentHash",
        "stable",
    }


def test_workspace_create_location_policy_is_strict_and_grant_is_explicit() -> None:
    catalog = _load(FIXTURES / "rpc-catalog.json")
    create = next(case for case in catalog["rpcCases"] if case["method"] == "workspace.create")
    params = create["request"]["params"]
    schema = create["paramsSchema"]
    assert params["locationPolicy"] == "managedDefault"
    assert params["selectedRootGrant"] is None
    assert params["storageMode"] == "direct"
    assert params["userMarkedSync"] is False
    assert schema["properties"]["locationPolicy"]["enum"] == [
        "managedDefault",
        "other",
    ]
    assert schema["properties"]["storageMode"]["enum"] == ["direct", "mirrored"]
    for invalid in (
        {**params, "locationPolicy": "remote"},
        {**params, "storageMode": "mirrored"},
        {**params, "userMarkedSync": True},
        {key: value for key, value in params.items() if key != "selectedRootGrant"},
        {key: value for key, value in params.items() if key != "userMarkedSync"},
        {**params, "userMarkedSync": "false"},
        {**params, "unexpected": True},
    ):
        try:
            _validate(invalid, schema, schema)
        except SchemaMismatchError:
            continue
        raise AssertionError(f"invalid workspace.create params were accepted: {invalid}")


def test_file_revision_rpc_schemas_enforce_provisional_combinations() -> None:
    catalog = _load(FIXTURES / "rpc-catalog.json")
    restore = next(case for case in catalog["rpcCases"] if case["method"] == "fileHistory.restore")
    schema = restore["resultSchema"]
    canonical = restore["success"]["result"]
    _validate(canonical, schema, schema)
    _validate(
        {
            **canonical,
            "revisionOrdinal": 0,
            "localSequence": 7,
            "formalVersion": None,
        },
        schema,
        schema,
    )
    for invalid in (
        {**canonical, "revisionOrdinal": 0, "localSequence": None, "formalVersion": None},
        {**canonical, "revisionOrdinal": 0, "localSequence": 7},
        {**canonical, "formalVersion": None},
        {**canonical, "localSequence": 0},
    ):
        try:
            _validate(invalid, schema, schema)
        except SchemaMismatchError:
            continue
        raise AssertionError(f"invalid file revision result was accepted: {invalid}")


def test_v2_catalog_nonempty_array_items_fail_closed() -> None:
    catalog = _load(FIXTURES / "rpc-catalog.json")
    assert isinstance(catalog, dict)
    case = next(item for item in catalog["rpcCases"] if item["method"] == "conflict.inspect")
    assert case["success"]["result"]["items"]
    schema = case["resultSchema"]
    for mutate in ("unknown", "enum", "required"):
        result = copy.deepcopy(case["success"]["result"])
        item = result["items"][0]
        if mutate == "unknown":
            item["unexpected"] = True
        elif mutate == "enum":
            item["kind"] = "row"
        else:
            item.pop("itemId")
        try:
            _validate(result, schema, schema)
        except SchemaMismatchError:
            continue
        raise AssertionError(f"nested conflict item {mutate} was accepted")

    def assert_typed_items(node: object) -> None:
        if not isinstance(node, dict):
            return
        if node.get("type") == "array":
            assert node.get("items"), "array schema has untyped items"
        for value in node.values():
            assert_typed_items(value)

    for rpc_case in catalog["rpcCases"]:
        assert_typed_items(rpc_case["paramsSchema"])
        assert_typed_items(rpc_case["resultSchema"])
