from __future__ import annotations

import csv
import json
import os
import subprocess
import tempfile
from collections import Counter
from collections.abc import Iterable, Iterator, Mapping
from datetime import date, datetime
from pathlib import Path

import pytest
from openpyxl import Workbook, load_workbook

from backend.adapters.pocketbase.client import PocketBaseClient
from backend.adapters.pocketbase.data_io import ProductDataIoRuntime
from backend.adapters.pocketbase.transport import PocketBaseConfig, StdlibPocketBaseTransport
from backend.contracts.data_io import ApplyImportParams, ExportParams, PreviewImportParams
from backend.contracts.task import HostExportTargetParams, HostImportSourceParams
from scripts.build_next import RepoPaths, build_sidecar_command
from tests.backend.host_files_fixture import file_task_fixture as build_task_service
from tests.integration.packaged_sidecar_matrix import (
    CLAIM_ID,
    FENCE_EPOCH,
    SESSION_EPOCH,
    WORKSPACE_ID,
    Sidecar,
    _create_field,
    _create_table,
    _create_v2_workspace,
    _recommended_field_draft,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
INTEROP_CORPUS_PATH = REPO_ROOT / "tests" / "fixtures" / "data-io" / "a5-interop-matrix-corpus.json"
EXPECTED_VALUES = {
    "nfc": "Caf\u00e9 \U0001f469\U0001f3fd\u200d\U0001f4bb",
    "nfd": "Cafe\u0301 \U0001f469\U0001f3fd\u200d\U0001f4bb",
    "cjk": "\u4e2d\u6587 \U00020000",
    "rtl": "\u200f\u0639\u0631\u0628\u064a 123",
    "locale_case": "I i \u0130 \u0131 \u00df SS",
}
EXPECTED_CODE_POINTS = {
    "nfc": (0x43, 0x61, 0x66, 0xE9, 0x20, 0x1F469, 0x1F3FD, 0x200D, 0x1F4BB),
    "nfd": (0x43, 0x61, 0x66, 0x65, 0x301, 0x20, 0x1F469, 0x1F3FD, 0x200D, 0x1F4BB),
    "cjk": (0x4E2D, 0x6587, 0x20, 0x20000),
    "rtl": (0x200F, 0x639, 0x631, 0x628, 0x64A, 0x20, 0x31, 0x32, 0x33),
    "locale_case": (0x49, 0x20, 0x69, 0x20, 0x130, 0x20, 0x131, 0x20, 0xDF, 0x20, 0x53, 0x53),
}


def _build_source_sidecar(output_dir: Path) -> Path:
    output = output_dir / ("vibetable-pb.exe" if os.name == "nt" else "vibetable-pb")
    paths = RepoPaths.default(REPO_ROOT)
    subprocess.run(
        build_sidecar_command(
            paths,
            output=output,
            commit="unicode-data-io-roundtrip",
            build_time="2026-08-28T00:00:00Z",
        ),
        cwd=paths.sidecar_source_dir,
        check=True,
    )
    return output


@pytest.fixture(scope="module")
def source_sidecar_binary() -> Iterator[Path]:
    build_root = REPO_ROOT / "build" / "qa"
    build_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(
        prefix="unicode-data-io-roundtrip-",
        dir=build_root,
    ) as run_root:
        yield _build_source_sidecar(Path(run_root))


def _physical_name(definition: Mapping[str, object]) -> str:
    identity = definition.get("identity")
    assert isinstance(identity, dict)
    physical_name = identity.get("physicalName")
    assert isinstance(physical_name, str)
    return physical_name


def _load_interop_corpus() -> dict[str, object]:
    payload = json.loads(INTEROP_CORPUS_PATH.read_text(encoding="utf-8"))
    assert isinstance(payload, dict)
    return payload


def _corpus_date_case(key: str) -> dict[str, object]:
    cases = _load_interop_corpus()["dateCases"]
    assert isinstance(cases, list)
    case = next(item for item in cases if isinstance(item, dict) and item["key"] == key)
    return case


@pytest.mark.integration
async def test_interop_matrix_corpus_matches_frozen_oracles() -> None:
    """The declarative corpus is the independent oracle for this slice.

    It reuses the exact Unicode code points frozen above and the locked XLSX
    producer versions, so a drift in either direction fails here before any
    product surface is invoked.
    """
    corpus = _load_interop_corpus()
    representatives = corpus["unicodeRepresentatives"]
    assert isinstance(representatives, list)
    assert {item["key"]: item["value"] for item in representatives} == EXPECTED_VALUES
    for item in representatives:
        assert [ord(character) for character in item["value"]] == item["codePoints"]
    import et_xmlfile
    import openpyxl

    producers = corpus["producers"]
    assert isinstance(producers, dict)
    assert f"openpyxl {openpyxl.__version__}" in str(producers["xlsxWriter"])
    assert f"et-xmlfile {et_xmlfile.__version__}" in str(producers["xlsxWriter"])
    for case in corpus["dateCases"]:
        assert isinstance(case, dict)
        assert case["exportText"] == case["queryWire"]
    rejections = corpus["rejections"]
    assert isinstance(rejections, list)
    assert {item["code"] for item in rejections} == {
        "import_ambiguous_excel_date",
        "import_unsupported_excel_time",
    }


@pytest.mark.integration
@pytest.mark.asyncio
async def test_xlsx_native_dates_reach_go_authority_without_timezone_guessing(
    tmp_path: Path, source_sidecar_binary: Path
) -> None:
    sidecar = Sidecar(
        source_sidecar_binary,
        _create_v2_workspace(tmp_path / "workspace"),
        workspace_identity={
            "VIBETABLE_WORKSPACE_ID": WORKSPACE_ID,
            "VIBETABLE_WORKSPACE_SESSION_EPOCH": str(SESSION_EPOCH),
            "VIBETABLE_WORKSPACE_FENCE_EPOCH": str(FENCE_EPOCH),
            "VIBETABLE_WORKSPACE_CLAIM_ID": CLAIM_ID,
        },
    )
    try:
        sidecar.start()
        table = _create_table(sidecar, "native_dates", "create-native-dates")
        fields: list[str] = []
        for logical_type in ("date", "dateTime"):
            definition = _create_field(
                sidecar,
                table,
                _recommended_field_draft(sidecar, table["tableId"], logical_type, logical_type),
                f"create-native-{logical_type}",
            )["definition"]
            assert isinstance(definition, dict)
            fields.append(_physical_name(definition))
        date_field, datetime_field = fields
        native_date = _corpus_date_case("xlsx_native_date")
        native_datetime = _corpus_date_case("xlsx_native_datetime_milliseconds")
        iso_1900 = _corpus_date_case("iso_1900_date_text")
        iso_offset = _corpus_date_case("iso_offset_text")
        source = tmp_path / "native-dates.xlsx"
        workbook = Workbook()
        sheet = workbook.active
        assert sheet is not None
        sheet.append(fields)
        sheet.append([date(2026, 8, 29), datetime(2026, 8, 29, 14, 5, 6, 123000)])
        sheet.append([iso_1900["source"]["cell"], iso_offset["source"]["cell"]])
        workbook.save(source)
        workbook.close()

        config = PocketBaseConfig(
            base_url=f"http://{sidecar.address}", session_secret=sidecar.secret
        )
        client = PocketBaseClient(
            transport=StdlibPocketBaseTransport(config), session_secret=sidecar.secret
        )
        tasks = build_task_service()
        runtime = ProductDataIoRuntime(client=client, task_service=tasks)
        grant = await tasks.register_host_import_source(
            HostImportSourceParams(
                path=str(source.resolve()),
                size_bytes=source.stat().st_size,
                mime_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
        )
        plan = await runtime.preview_import(
            PreviewImportParams(
                grant_id=grant.grant_id,
                collection=table["tableId"],
                schema_revision=table["schemaRevision"],
            )
        )
        assert plan.summary.total_rows == plan.summary.valid_rows == 2
        assert plan.summary.error_count == 0
        expected_preview = {
            native_date["preview"]: native_datetime["preview"],
            iso_1900["preview"]: iso_offset["preview"],
        }
        assert {row.values[date_field]: row.values[datetime_field] for row in plan.rows} == (
            expected_preview
        )
        query = {"filters": [], "sorts": [], "offset": 0, "limit": 100}
        assert (await client.query_page(table_id=table["tableId"], query=query)).rows == []
        applied = await runtime.apply_import(
            ApplyImportParams(
                grant_id=grant.grant_id,
                collection=table["tableId"],
                token=plan.token.token,
                idempotency_prefix="native-xlsx-dates",
            )
        )
        assert applied.created_count == 2
        assert applied.failed_rows == []
        page = await client.query_page(table_id=table["tableId"], query=query)
        # The query port exposes PocketBase's UTC date wire format, not preview DTOs.
        expected_wire = {
            native_date["queryWire"]: native_datetime["queryWire"],
            iso_1900["queryWire"]: iso_offset["queryWire"],
        }
        assert {row[date_field]: row[datetime_field] for row in page.rows} == expected_wire

        # Exports keep the query wire text verbatim in both formats; the XLSX
        # writer emits text cells, never native dates or formulas.
        for export_format in ("csv", "xlsx"):
            target = tmp_path / f"native-dates-export.{export_format}"
            export_grant = await tasks.register_host_export_target(
                HostExportTargetParams(path=str(target.resolve()))
            )
            result = await runtime.export(
                ExportParams(
                    grant_id=export_grant.grant_id,
                    collection=table["tableId"],
                    query=query,
                    format=export_format,
                )
            )
            assert result.rows_written == 2
            if export_format == "csv":
                with target.open("r", encoding="utf-8-sig", newline="") as stream:
                    exported = [
                        (row[date_field], row[datetime_field]) for row in csv.DictReader(stream)
                    ]
            else:
                export_book = load_workbook(target, read_only=True, data_only=False)
                try:
                    export_sheet = export_book.active
                    assert export_sheet is not None
                    export_rows = export_sheet.iter_rows()
                    header_names = [cell.value for cell in next(export_rows)]
                    exported = []
                    for cells in export_rows:
                        row = dict(zip(header_names, (cell.value for cell in cells), strict=True))
                        for cell in cells:
                            if cell.value is not None:
                                assert cell.data_type == "s"
                        exported.append((row[date_field], row[datetime_field]))
                finally:
                    export_book.close()
            assert Counter(exported) == Counter(expected_wire.items())

            source_grant = await tasks.register_host_import_source(
                HostImportSourceParams(
                    path=str(target.resolve()),
                    size_bytes=target.stat().st_size,
                )
            )
            reimported = await runtime.preview_import(
                PreviewImportParams(
                    grant_id=source_grant.grant_id,
                    collection=table["tableId"],
                    schema_revision=table["schemaRevision"],
                )
            )
            assert reimported.summary.valid_rows == 2, (export_format, reimported.rows)
            assert {
                row.values[date_field]: row.values[datetime_field] for row in reimported.rows
            } == expected_preview
    finally:
        sidecar.stop()


def _assert_unicode_values(values: Mapping[str, str]) -> None:
    assert values == EXPECTED_VALUES
    assert {
        label: tuple(ord(character) for character in value) for label, value in values.items()
    } == EXPECTED_CODE_POINTS


def _labeled_values(
    rows: Iterable[Mapping[str, object]],
    *,
    label_field: str,
    value_field: str,
) -> dict[str, str]:
    values: dict[str, str] = {}
    for row in rows:
        label = row.get(label_field)
        value = row.get(value_field)
        assert isinstance(label, str)
        assert isinstance(value, str)
        values[label] = value
    return values


@pytest.mark.integration
@pytest.mark.asyncio
@pytest.mark.parametrize("source_format", ["csv", "csv-bom", "xlsx"])
async def test_unicode_code_points_survive_import_authority_read_and_exports(
    tmp_path: Path,
    source_format: str,
    source_sidecar_binary: Path,
) -> None:
    data_dir = _create_v2_workspace(tmp_path / "workspace")
    sidecar = Sidecar(
        source_sidecar_binary,
        data_dir,
        workspace_identity={
            "VIBETABLE_WORKSPACE_ID": WORKSPACE_ID,
            "VIBETABLE_WORKSPACE_SESSION_EPOCH": str(SESSION_EPOCH),
            "VIBETABLE_WORKSPACE_FENCE_EPOCH": str(FENCE_EPOCH),
            "VIBETABLE_WORKSPACE_CLAIM_ID": CLAIM_ID,
        },
    )
    try:
        sidecar.start()
        table = _create_table(sidecar, "unicode_roundtrip", "create-unicode-roundtrip")
        label_definition = _create_field(
            sidecar,
            table,
            _recommended_field_draft(sidecar, table["tableId"], "label", "text"),
            "create-unicode-label",
        )["definition"]
        value_definition = _create_field(
            sidecar,
            table,
            _recommended_field_draft(sidecar, table["tableId"], "value", "text"),
            "create-unicode-value",
        )["definition"]
        assert isinstance(label_definition, dict)
        assert isinstance(value_definition, dict)
        label_field = _physical_name(label_definition)
        value_field = _physical_name(value_definition)

        source = tmp_path / (
            "unicode-source.xlsx" if source_format == "xlsx" else "unicode-source.csv"
        )
        if source_format == "xlsx":
            workbook = Workbook()
            worksheet = workbook.active
            assert worksheet is not None
            worksheet.append([label_field, value_field])
            for label, value in EXPECTED_VALUES.items():
                worksheet.append([label, value])
            workbook.save(source)
            workbook.close()
            source_mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        else:
            encoding = "utf-8-sig" if source_format == "csv-bom" else "utf-8"
            with source.open("w", encoding=encoding, newline="") as stream:
                writer = csv.writer(stream, lineterminator="\n")
                writer.writerow([label_field, value_field])
                writer.writerows(EXPECTED_VALUES.items())
            source_mime = "text/csv"

        config = PocketBaseConfig(
            base_url=f"http://{sidecar.address}",
            session_secret=sidecar.secret,
        )
        client = PocketBaseClient(
            transport=StdlibPocketBaseTransport(config),
            session_secret=sidecar.secret,
        )
        tasks = build_task_service()
        runtime = ProductDataIoRuntime(client=client, task_service=tasks)
        import_grant = await tasks.register_host_import_source(
            HostImportSourceParams(
                path=str(source.resolve()),
                size_bytes=source.stat().st_size,
                mime_type=source_mime,
            )
        )
        plan = await runtime.preview_import(
            PreviewImportParams(
                grant_id=import_grant.grant_id,
                collection=table["tableId"],
                schema_revision=table["schemaRevision"],
                mode="create_only",
            )
        )
        assert plan.summary.total_rows == len(EXPECTED_VALUES)
        assert plan.summary.valid_rows == len(EXPECTED_VALUES)
        assert plan.summary.error_count == 0
        assert plan.unmatched_columns == []
        _assert_unicode_values(
            _labeled_values(
                (row.values for row in plan.rows),
                label_field=label_field,
                value_field=value_field,
            )
        )
        applied = await runtime.apply_import(
            ApplyImportParams(
                grant_id=import_grant.grant_id,
                collection=table["tableId"],
                token=plan.token.token,
                mode="create_only",
                idempotency_prefix="unicode-data-io-roundtrip",
            )
        )
        assert applied.created_count == len(EXPECTED_VALUES)
        assert applied.failed_rows == []

        query = {"filters": [], "sorts": [], "offset": 0, "limit": 100}
        authority_page = await client.query_page(table_id=table["tableId"], query=query)
        _assert_unicode_values(
            _labeled_values(
                authority_page.rows,
                label_field=label_field,
                value_field=value_field,
            )
        )

        csv_target = tmp_path / "unicode-export.csv"
        csv_grant = await tasks.register_host_export_target(
            HostExportTargetParams(path=str(csv_target.resolve()))
        )
        csv_result = await runtime.export(
            ExportParams(
                grant_id=csv_grant.grant_id,
                collection=table["tableId"],
                query=query,
                format="csv",
            )
        )
        assert csv_result.rows_written == len(EXPECTED_VALUES)
        with csv_target.open("r", encoding="utf-8-sig", newline="") as stream:
            csv_values = _labeled_values(
                csv.DictReader(stream),
                label_field=label_field,
                value_field=value_field,
            )
        _assert_unicode_values(csv_values)

        xlsx_target = tmp_path / "unicode-export.xlsx"
        xlsx_grant = await tasks.register_host_export_target(
            HostExportTargetParams(path=str(xlsx_target.resolve()))
        )
        xlsx_result = await runtime.export(
            ExportParams(
                grant_id=xlsx_grant.grant_id,
                collection=table["tableId"],
                query=query,
                format="xlsx",
            )
        )
        assert xlsx_result.rows_written == len(EXPECTED_VALUES)
        workbook = load_workbook(xlsx_target, read_only=True, data_only=True)
        try:
            worksheet = workbook.active
            assert worksheet is not None
            rows = worksheet.iter_rows(values_only=True)
            headers = next(rows)
            header_names: list[str] = []
            for header in headers:
                assert isinstance(header, str)
                header_names.append(header)
            xlsx_values = _labeled_values(
                (dict(zip(header_names, row, strict=True)) for row in rows),
                label_field=label_field,
                value_field=value_field,
            )
        finally:
            workbook.close()
        _assert_unicode_values(xlsx_values)
    finally:
        sidecar.stop()
