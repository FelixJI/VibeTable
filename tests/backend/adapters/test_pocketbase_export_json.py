"""Verify the sidecar wire numbers against the delivered JSON cells."""

from __future__ import annotations

import json
from decimal import Decimal
from pathlib import Path
from typing import Literal

import httpx
import pytest

from backend.adapters.pocketbase.client import (
    LOOKUP_DESCRIBE_PATH,
    LOOKUP_QUERY_PATH,
    QUERY_PATH,
    SCHEMA_TABLE_PATH,
    PocketBaseClient,
)
from backend.adapters.pocketbase.data_io import ProductDataIoRuntime
from backend.adapters.pocketbase.transport import PocketBaseConfig, StdlibPocketBaseTransport
from backend.application.export_service import ExportError
from backend.application.import_service import SourceFile
from backend.application.task_service import build_task_service
from backend.contracts.data_io import ExportParams
from tests.backend.host_files_fixture import FormatFiles
from tests.backend.schema_v2_fixtures import field_v2, snapshot_v2


def _client(values: list[str], *, lookup: bool) -> PocketBaseClient:
    schema = snapshot_v2(
        "orders",
        [field_v2("payload", "json"), field_v2("amount", "number"), field_v2("title")],
        revision="schema_7",
    )

    def respond(request: httpx.Request) -> httpx.Response:
        if request.url.path == f"{SCHEMA_TABLE_PATH}/orders":
            return httpx.Response(200, json=schema)
        if lookup and request.url.path == LOOKUP_DESCRIBE_PATH:
            return httpx.Response(
                200,
                json={
                    "schemaRevision": "schema_7",
                    "lookups": [{"lookupId": "price", "physicalName": "price_lookup"}],
                },
            )
        assert request.url.path == (LOOKUP_QUERY_PATH if lookup else QUERY_PATH)
        # Inject the numeric lexemes as actually returned by the sidecar, before any float cast.
        price = ',"price_lookup":{"state":"ok","provenance":[],"value":4.75}' if lookup else ""
        rows = [
            f'{{"id":"row-{i}","f_amount00":8.25,"f_title000":"=1+2","f_payload0":{value}{price}}}'
            for i, value in enumerate(values)
        ]
        page = (
            '{"offset":0,"limit":100,"querySnapshot":{"schemaRevision":"schema_7","dataRevision":7},'
            f'"filteredRows":{len(rows)},"totalRows":{len(rows)},"rows":[{",".join(rows)}]}}'
        )
        return httpx.Response(200, content=page.encode())

    config = PocketBaseConfig(base_url="http://127.0.0.1:8090", session_secret="a" * 64)
    return PocketBaseClient(
        transport=StdlibPocketBaseTransport(config, http_transport=httpx.MockTransport(respond)),
        session_secret=config.session_secret,
    )


@pytest.mark.parametrize("lookup", [False, True])
@pytest.mark.parametrize("fmt", ["csv", "xlsx"])
async def test_json_numbers_survive_wire_to_file(
    tmp_path: Path, fmt: Literal["csv", "xlsx"], lookup: bool
) -> None:
    values = [
        '{"编号":92233720368547758081,"金额":[1.0000000000000001,6.781234567890123456e-20,'
        '"1.0000000000000001",true,null]}',
        "1e-900",
        "1.05500000000000000009e+900",
        r'{"line\n\"key":{"escaped":"1.0\n\\end","ratio":-0.000000000000000000015}}',
        '"9007199254740993"',
        "null",
    ]
    target = tmp_path / f"orders.{fmt}"
    client = _client(values, lookup=lookup)
    runtime = ProductDataIoRuntime(
        client=client, task_service=build_task_service(files=FormatFiles(target))
    )
    result = await runtime.export(
        ExportParams(
            grant_id="g1",
            collection="orders",
            format=fmt,
            lookup_ids=["price"] if lookup else [],
            lookup_revision="schema_7" if lookup else None,
        )
    )

    assert result.rows_written == len(values)
    with target.open("rb") as stream:
        header, rows, _ = SourceFile(stream, target.name).read_header_and_rows()
    for i, (source, row) in enumerate(zip(values, rows, strict=True)):
        assert row[header.index("id")] == f"row-{i}"
        assert row[header.index("f_amount00")] == ("8.25" if fmt == "csv" else 8.25)
        assert row[header.index("f_title000")] == "=1+2"
        if lookup:
            assert row[header.index("price_lookup")] == ("4.75" if fmt == "csv" else 4.75)
        cell = row[header.index("f_payload0")]
        if source == "null":
            assert cell in ("", None)
        else:
            assert isinstance(cell, str)
            assert json.loads(cell, parse_float=Decimal) == json.loads(source, parse_float=Decimal)


async def test_exact_decimal_cannot_be_shortened_to_fit_xlsx(tmp_path: Path) -> None:
    target = tmp_path / "existing.xlsx"
    target.write_bytes(b"previous delivery")
    client = _client(["5.125", "1." + "0" * 32_767 + "1"], lookup=False)
    runtime = ProductDataIoRuntime(
        client=client, task_service=build_task_service(files=FormatFiles(target))
    )

    with pytest.raises(ExportError) as caught:
        await runtime.export(ExportParams(grant_id="g1", collection="orders", format="xlsx"))
    assert caught.value.code == "export_xlsx_cell_too_long"
    assert target.read_bytes() == b"previous delivery"

    # A failed export must not change numeric decoding on the shared client.
    regular = await client.query_page(table_id="orders", query={})
    assert regular.rows[0]["f_payload0"] == 5.125
