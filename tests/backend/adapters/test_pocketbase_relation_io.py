"""PocketBase adapter tests for relation import and Lookup export."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

import pytest

from backend.adapters.pocketbase.client import QueryPageResult
from backend.adapters.pocketbase.relation_io import (
    PocketBaseLookupExportProvider,
    PocketBaseRelationImportProvider,
    RelationIoError,
)
from backend.application.paste_service import ApplyPasteResult
from backend.contracts.data_io import ImportPlanRow, ImportRelationResolution
from backend.contracts.data_profile import CollectionProfile
from tests.backend.schema_v2_fixtures import field_v2, snapshot_v2


def _page(rows: list[dict[str, Any]], *, clock_period: str | None = None) -> QueryPageResult:
    snapshot: dict[str, Any] = {
        "snapshotId": "0" * 32,
        "digest": "a" * 64,
        "databaseId": "local",
        "table": "orders",
        "schemaRevision": "schema-1",
        "dataRevision": 7,
        "normalizedQuery": {"offset": 0, "limit": 100},
    }
    if clock_period is not None:
        snapshot["clockPeriod"] = clock_period
    return QueryPageResult(
        rows=rows,
        offset=0,
        limit=2,
        filtered_rows=len(rows),
        total_rows=len(rows),
        snapshot=snapshot,
    )


class FakeProductClient:
    def __init__(self) -> None:
        self.query_calls: list[dict[str, Any]] = []
        self.query_rows: list[dict[str, str]] = [{"id": "contract-1"}]
        self.lookup_calls: list[dict[str, Any]] = []
        self.schema_revision = "schema-1"

    async def describe_relations(self, table_id: str) -> dict[str, Any]:
        assert table_id == "orders"
        return {
            "schemaRevision": self.schema_revision,
            "relations": [
                {
                    "relationId": "orders_contract",
                    "sourceTableId": "orders",
                    "targetTableId": "contracts",
                    "physicalName": "contract",
                    "cardinality": "m2o",
                }
            ],
        }

    async def describe_table(self, table_id: str) -> dict[str, Any]:
        assert table_id == "contracts"
        return snapshot_v2(
            "contracts",
            [field_v2("numberkey", unique=True), field_v2("namekey")],
            revision="schema-1",
        )

    async def query_page(
        self,
        *,
        table_id: str,
        query: dict[str, Any],
    ) -> QueryPageResult:
        self.query_calls.append({"table_id": table_id, "query": query})
        return _page(self.query_rows)

    async def describe_lookups(self, table_id: str) -> dict[str, Any]:
        assert table_id == "orders"
        return {
            "schemaRevision": self.schema_revision,
            "lookups": [
                {
                    "lookupId": "lookup_price",
                    "physicalName": "contract_price",
                }
            ],
        }

    async def query_lookups(
        self,
        *,
        table_id: str,
        schema_revision: str,
        query: Mapping[str, Any],
    ) -> QueryPageResult:
        self.lookup_calls.append(
            {
                "table_id": table_id,
                "schema_revision": schema_revision,
                "query": dict(query),
            }
        )
        return _page(
            [
                {
                    "rowKey": "order-1",
                    "id": "order-1",
                    "contract_price": {
                        "state": "ok",
                        "value": "12.50",
                        "provenance": [
                            {
                                "collection": "contracts",
                                "collectionLabel": "合同",
                                "itemId": "contract-1",
                                "recordLabel": "CT-001",
                                "fieldId": "fld_amount",
                                "fieldLabel": "金额",
                                "value": "12.50",
                            }
                        ],
                    },
                }
            ]
        )


class FakeBulk:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    async def apply(self, **kwargs: Any) -> ApplyPasteResult:
        self.calls.append(kwargs)
        rows = kwargs["rows"]
        return ApplyPasteResult(
            collection=kwargs["collection"],
            outcome="committed",
            created_row_keys=["order-new"] if rows[0].kind == "insert" else [],
            updated_row_keys=["order-1"] if rows[0].kind == "update" else [],
            request_id=kwargs["idempotency_key"],
        )


@pytest.mark.asyncio
async def test_relation_import_requires_unique_product_field_and_exact_query() -> None:
    client = FakeProductClient()
    provider = PocketBaseRelationImportProvider(client=client, bulk=FakeBulk())

    target = await provider.inspect_mapping(
        collection="orders",
        target_field="contract",
        relation_id="orders_contract",
        match_field="fld_numberke",
    )
    matches = await provider.find_exact(target, "C-001")

    assert target.target_collection == "contracts"
    assert target.match_field == "f_numberke"
    assert matches == ["contract-1"]
    assert client.query_calls == [
        {
            "table_id": "contracts",
            "query": {
                "filters": [
                    {
                        "field": "f_numberke",
                        "operator": "eq",
                        "value": "C-001",
                        "logic": "AND",
                    }
                ],
                "sorts": [],
                "offset": 0,
                "limit": 2,
            },
        }
    ]

    with pytest.raises(RelationIoError) as error:
        await provider.inspect_mapping(
            collection="orders",
            target_field="contract",
            relation_id="orders_contract",
            match_field="fld_namekey0",
        )
    assert error.value.code == "relation_match_field_not_unique"


@pytest.mark.asyncio
async def test_relation_import_rejects_wrong_stable_relation_identity() -> None:
    provider = PocketBaseRelationImportProvider(client=FakeProductClient(), bulk=FakeBulk())

    with pytest.raises(RelationIoError) as error:
        await provider.inspect_mapping(
            collection="orders",
            target_field="contract",
            relation_id="different_relation",
            match_field="contract_number",
        )

    assert error.value.code == "relation_id_mismatch"


@pytest.mark.asyncio
async def test_relation_apply_submits_one_atomic_source_table_batch() -> None:
    bulk = FakeBulk()
    provider = PocketBaseRelationImportProvider(client=FakeProductClient(), bulk=bulk)
    result = await provider.apply_chunk(
        collection="orders",
        profile=CollectionProfile(
            collection="orders",
            schema_revision="schema-1",
            fields=["id", "contract"],
            create_fields=["id", "contract"],
            update_fields=["contract"],
            archive_field=None,
            date_updated_field=None,
        ),
        rows=[ImportPlanRow(source_row=2, values={"contract": "contract-1"})],
        mode="create_only",
        upsert_key=None,
        idempotency_key="import-1",
    )

    assert result.created_row_keys == ["order-new"]
    assert len(bulk.calls) == 1
    assert bulk.calls[0]["rows"][0].changes["contract"]["after"] == "contract-1"


@pytest.mark.asyncio
async def test_lookup_export_uses_stable_id_and_product_physical_field() -> None:
    client = FakeProductClient()
    provider = PocketBaseLookupExportProvider(client=client)

    page = await provider.query_page(
        collection="orders",
        fields=["id"],
        lookup_ids=["lookup_price"],
        lookup_revision="schema-1",
        query={"filters": []},
        offset=10,
        limit=25,
    )

    assert [(column.lookup_id, column.field_key) for column in page.columns] == [
        ("lookup_price", "contract_price")
    ]
    assert page.rows[0]["contract_price"] == "12.50"
    assert page.lookup_revision == "schema-1"
    assert page.snapshot == _page([]).snapshot
    assert client.lookup_calls[0] == {
        "table_id": "orders",
        "schema_revision": "schema-1",
        "query": {"filters": [], "offset": 10, "limit": 25},
    }


@pytest.mark.asyncio
async def test_lookup_export_rejects_catalog_revision_drift() -> None:
    client = FakeProductClient()
    client.schema_revision = "schema-2"
    provider = PocketBaseLookupExportProvider(client=client)

    with pytest.raises(RelationIoError) as error:
        await provider.query_page(
            collection="orders",
            fields=["id"],
            lookup_ids=["lookup_price"],
            lookup_revision="schema-1",
            query={},
            offset=0,
            limit=100,
        )

    assert error.value.code == "lookup_revision_mismatch"
    assert client.lookup_calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize("ambiguous", [False, True])
async def test_relation_upsert_requires_one_revision_guarded_target(ambiguous: bool) -> None:
    bulk = FakeBulk()
    client = FakeProductClient()
    client.query_rows = [{"id": "order-1", "__vibetableRevision": "rev-7"}]
    if ambiguous:
        client.query_rows.append({"id": "order-2"})
    provider = PocketBaseRelationImportProvider(client=client, bulk=bulk)
    row = ImportPlanRow(
        source_row=2,
        values={"number": "SO-12", "contract": "CT-4"},
        relation_resolutions=[
            ImportRelationResolution(
                target_field="contract",
                relation_id="orders_contract",
                match_field="number",
                source_value="CT-4",
                state="matched",
                matched_primary_key="contract-4",
            )
        ],
    )
    attempt = provider.apply_chunk(
        collection="orders",
        profile=CollectionProfile(
            collection="orders",
            fields=["id", "number", "contract"],
            archive_field=None,
            date_updated_field=None,
        ),
        rows=[row],
        mode="upsert",
        upsert_key="number",
        idempotency_key="import-1",
    )
    if ambiguous:
        with pytest.raises(RelationIoError) as error:
            await attempt
        assert error.value.code == "import_upsert_key_not_unique"
        assert not bulk.calls
    else:
        result = await attempt
        assert result.updated_row_keys == ["order-1"]
        (request,) = bulk.calls
        assert request["row_revisions"] == {"order-1": "rev-7"}
        (change,) = request["rows"]
        assert change.target_row_key == "order-1"
        assert change.changes["contract"]["after"] == "contract-4"
        assert row.values["contract"] == "CT-4"
