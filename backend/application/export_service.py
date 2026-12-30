"""Export service: stream a full product query result to CSV/XLSX.

Covers the C1 Task 4 requirements:

* Reuses the product query contract (``filter/sort/search/fields``) and covers
  all matching rows via stable paging.
* Streams rows to CSV/XLSX so memory stays roughly constant regardless of result
  size. Reports progress via the task runtime.
* Honours field/row permissions through the product query port.
* Templates: :meth:`generate_template` writes a schema-derived template (writable columns
  for CSV, annotated headers for XLSX) to an export-target grant.

Cancellation is cooperative between pages and during byte transfer. Output is written to a sibling
temporary file and atomically replaces the selected target only on success;
cancelled/failed exports never expose a partial artifact.
"""

from __future__ import annotations

import asyncio
import csv
import json
from collections.abc import Awaitable, Callable, Mapping
from contextlib import ExitStack
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any, BinaryIO, Protocol, cast
from zipfile import ZIP_DEFLATED, ZipFile

if TYPE_CHECKING:
    from openpyxl import Workbook
    from openpyxl.cell.cell import Cell
    from openpyxl.worksheet._write_only import WriteOnlyWorksheet

from backend.application.file_work import Check, CheckedStream, Report, run_file_work
from backend.application.host_files import HostFiles, text_stream
from backend.contracts.data_io import ExportFormat, ExportParams, ExportResult, TemplateResult
from backend.contracts.data_profile import CollectionProfile
from backend.contracts.export_json import render_json_cell
from backend.contracts.query import TableQuery

#: Page size for the export paging loop.
EXPORT_PAGE_SIZE: int = 100

# openpyxl silently truncates strings beyond the XLSX cell limit.
_XLSX_CELL_TEXT_LIMIT = 32_767


class ExportError(Exception):
    """An export error carrying an RPC-friendly ``code``."""

    def __init__(self, message: str, *, code: str) -> None:
        super().__init__(message)
        self.code = code

    @property
    def rpc_error_data(self) -> dict[str, Any]:
        return {"code": self.code}


@dataclass(frozen=True)
class AuthoritativeLookupColumn:
    lookup_id: str
    field_key: str


@dataclass(frozen=True)
class AuthoritativeLookupExportPage:
    """One full-dataset page returned by the Lookup query data plane."""

    rows: list[dict[str, Any]]
    columns: list[AuthoritativeLookupColumn]
    filtered_rows: int
    lookup_revision: str
    #: QueryPort snapshot of the page's logical view. Providers that predate
    #: snapshot binding may leave it unset; once a page carries one, every
    #: following page must carry an identical revision identity.
    snapshot: dict[str, Any] | None = None
    computed_pending: bool = False


class AuthoritativeLookupExportProvider(Protocol):
    """Adapter over the authoritative Lookup query endpoint.

    Implementations must execute the supplied full query under the current
    Product-session accountability. They must not derive Lookup cells from rows already
    loaded in the Web grid.
    """

    async def query_page(
        self,
        *,
        collection: str,
        fields: list[str],
        lookup_ids: list[str],
        lookup_revision: str,
        query: dict[str, object],
        offset: int,
        limit: int,
    ) -> AuthoritativeLookupExportPage: ...


class QueryPage(Protocol):
    rows: list[dict[str, Any]]
    filtered_rows: int
    total_rows: int
    #: The QueryPort ``querySnapshot`` dict every production page carries.
    snapshot: dict[str, Any]
    computed_pending: bool


def _more_record_rows(page: QueryPage, written: int) -> bool:
    # Cursor pages can end early at the byte budget. The count covers the
    # entire filtered view. Keep the final permission check after a full page.
    if written > page.filtered_rows or (not page.rows and written < page.filtered_rows):
        raise ExportError("invalid export page count", code="export_snapshot_invalid")
    return written < page.filtered_rows or len(page.rows) == EXPORT_PAGE_SIZE


class QueryPagePort(Protocol):
    async def query_page(
        self,
        *,
        table_id: str,
        query: dict[str, object],
    ) -> QueryPage: ...


class ExportService:
    """C1 query-based export + template generation."""

    def __init__(
        self,
        *,
        query_port: QueryPagePort,
        profiles: dict[str, CollectionProfile],
        files: HostFiles,
        lookup_provider: AuthoritativeLookupExportProvider | None = None,
        output_columns: list[str] | None = None,
    ) -> None:
        self._query_port = query_port
        self._profiles = profiles
        self._files = files
        self._lookup_provider = lookup_provider
        self._output_columns = output_columns

    async def export(
        self,
        params: ExportParams,
        *,
        progress: Callable[[int, int, str], Awaitable[None]] | None = None,
        cancelled: Callable[[], bool] | None = None,
    ) -> ExportResult:
        profile = self._profile(params.collection)
        output_columns = list(
            self._output_columns if self._output_columns is not None else profile.fields
        )
        if not output_columns or not set(output_columns) <= set(profile.fields):
            raise ExportError("export columns are not authorized", code="plugin_read_denied")
        if params.include_relations:
            for relation in profile.relations:
                for display in relation.display_fields:
                    col = f"{relation.field}.{display}"
                    if col not in output_columns:
                        output_columns.append(col)
        rows_written = 0
        fmt = params.format
        async with self._files.write(params.grant_id, cancelled=cancelled) as target:
            if params.lookup_ids:
                if self._lookup_provider is None:
                    raise ExportError(
                        "authoritative Lookup export is not configured",
                        code="lookup_export_provider_missing",
                    )
                assert params.lookup_revision is not None
                rows_written = await self._export_with_lookups(
                    target.stream,
                    profile,
                    params,
                    output_columns,
                    progress,
                    cancelled,
                )
            else:
                query = TableQuery.model_validate(params.query)
                if fmt == "csv":
                    rows_written = await self._export_csv(
                        target.stream,
                        profile,
                        query,
                        output_columns,
                        progress,
                        cancelled,
                    )
                else:
                    rows_written = await self._export_xlsx(
                        target.stream,
                        profile,
                        query,
                        output_columns,
                        progress,
                        cancelled,
                    )
            if cancelled and cancelled():
                raise asyncio.CancelledError
            if progress:
                await progress(rows_written, 0, f"写出 {fmt.upper()}：{rows_written} 行")
            # Construct and validate the typed result before the native commit: a
            # result-shape failure (for example a schema revision that satisfies
            # CollectionProfile but exceeds the frozen ExportResult limit) must
            # abort on the finishWrite(commit=False) path and never replace the
            # target file first, so the not-committed receipt stays honest.
            result = ExportResult(
                collection=params.collection,
                format=fmt,
                rows_written=rows_written,
                schema_revision=profile.capability_hash,
                capability_hash=profile.capability_hash,
                output_display_name=target.display_name,
            )
        return result

    async def generate_template(
        self,
        collection: str,
        grant_id: str,
        fmt: ExportFormat = "xlsx",
    ) -> TemplateResult:
        profile = self._profile(collection)
        create_fields = set(profile.create_fields)
        headers = [field for field in profile.fields if field in create_fields]
        async with self._files.write(grant_id) as target:
            if fmt == "csv":
                if headers:
                    with text_stream(target.stream) as output:
                        csv.writer(output).writerow(headers)
            else:
                await run_file_work(
                    lambda check, _: _write_xlsx_template(profile, headers, target.stream, check)
                )
            result = TemplateResult(
                collection=collection, grant_id=grant_id, display_name=target.display_name
            )
        return result

    # ------------------------------------------------------------------
    # Paging + streaming
    # ------------------------------------------------------------------

    async def _export_with_lookups(
        self,
        stream: BinaryIO,
        profile: CollectionProfile,
        params: ExportParams,
        base_columns: list[str],
        progress: Callable[[int, int, str], Awaitable[None]] | None,
        cancelled: Callable[[], bool] | None,
    ) -> int:
        assert self._lookup_provider is not None
        assert params.lookup_revision is not None
        offset = 0
        written = 0
        binding: SnapshotIdentity | None = None
        first = await self._lookup_provider.query_page(
            collection=profile.collection,
            fields=base_columns,
            lookup_ids=params.lookup_ids,
            lookup_revision=params.lookup_revision,
            query=params.query,
            offset=0,
            limit=EXPORT_PAGE_SIZE,
        )
        requested = set(params.lookup_ids)
        returned = {column.lookup_id for column in first.columns}
        if returned != requested:
            raise ExportError(
                "authoritative Lookup response did not describe every requested Lookup",
                code="lookup_export_columns_mismatch",
            )
        if first.lookup_revision != params.lookup_revision:
            raise ExportError(
                "Lookup definitions changed before export",
                code="lookup_revision_mismatch",
            )
        binding = _bind_snapshot(
            binding,
            first.snapshot,
            expected_schema_revision=profile.schema_revision,
            plane="Lookup",
            computed_pending=first.computed_pending,
        )
        lookup_columns = [column.field_key for column in first.columns]
        if len(lookup_columns) != len(set(lookup_columns)):
            raise ExportError(
                "authoritative Lookup response contains duplicate field keys",
                code="lookup_export_columns_invalid",
            )
        columns = [*base_columns, *[col for col in lookup_columns if col not in base_columns]]
        page = first

        with ExitStack() as resources:
            if params.format == "csv":
                sink = resources.enter_context(text_stream(stream))
                writer: Any = csv.writer(sink)
                writer.writerow(columns)
                workbook = None
            else:
                from openpyxl import Workbook

                workbook = Workbook(write_only=True)
                resources.callback(_close_workbook, workbook)
                writer = workbook.create_sheet(title=profile.collection[:31])
                writer.append(columns)
            while True:

                def encode(
                    check: Check, report: Report, rows: list[dict[str, Any]] = page.rows
                ) -> int:
                    def append(values: list[Any]) -> None:
                        if params.format == "csv":
                            writer.writerow(values)
                        else:
                            writer.append(_xlsx_row(writer, values))

                    return _write_rows(rows, columns, profile, append, check, report)

                if progress:
                    await progress(written, page.filtered_rows, f"编码导出数据：{written} 行")
                written += await run_file_work(encode, cancelled=cancelled)
                if progress:
                    await progress(written, page.filtered_rows, f"编码导出数据：{written} 行")
                if len(page.rows) < EXPORT_PAGE_SIZE or (cancelled and cancelled()):
                    break
                offset += EXPORT_PAGE_SIZE
                page = await self._lookup_provider.query_page(
                    collection=profile.collection,
                    fields=base_columns,
                    lookup_ids=params.lookup_ids,
                    lookup_revision=params.lookup_revision,
                    query=params.query,
                    offset=offset,
                    limit=EXPORT_PAGE_SIZE,
                )
                if page.lookup_revision != params.lookup_revision:
                    raise ExportError(
                        "Lookup definitions changed during export",
                        code="lookup_revision_mismatch",
                    )
                binding = _bind_snapshot(
                    binding,
                    page.snapshot,
                    expected_schema_revision=profile.schema_revision,
                    plane="Lookup",
                    computed_pending=page.computed_pending,
                )
            if workbook is not None:
                if progress:
                    await progress(written, 0, f"写出 XLSX：{written} 行")
                await run_file_work(
                    lambda check, _: _save_workbook(workbook, stream, check),
                    cancelled=cancelled,
                )
        return written

    async def _export_csv(
        self,
        stream: BinaryIO,
        profile: CollectionProfile,
        query: TableQuery,
        columns: list[str],
        progress: Callable[[int, int, str], Awaitable[None]] | None,
        cancelled: Callable[[], bool] | None,
    ) -> int:
        total_estimate = 0
        written = 0
        binding: SnapshotIdentity | None = None
        with text_stream(stream) as fh:
            writer = csv.writer(fh)
            writer.writerow(columns)
            offset = 0
            while True:
                if cancelled and cancelled():
                    break
                page_query = query.model_copy(update={"offset": offset, "limit": EXPORT_PAGE_SIZE})
                page = await self._query_port.query_page(
                    table_id=profile.collection,
                    query=page_query.model_dump(mode="json", by_alias=True, exclude_none=True),
                )
                binding = _bind_snapshot(
                    binding,
                    page.snapshot,
                    expected_schema_revision=profile.schema_revision,
                    plane="record",
                    computed_pending=page.computed_pending,
                )
                if offset == 0:
                    total_estimate = page.filtered_rows
                if progress:
                    await progress(written, page.filtered_rows, f"编码导出数据：{written} 行")
                written += await run_file_work(
                    partial(_write_rows, page.rows, columns, profile, writer.writerow),
                    cancelled=cancelled,
                )
                if progress:
                    await progress(written, total_estimate, f"编码导出数据：{written} 行")
                if not _more_record_rows(page, written):
                    break
                offset = written
        return written

    async def _export_xlsx(
        self,
        stream: BinaryIO,
        profile: CollectionProfile,
        query: TableQuery,
        columns: list[str],
        progress: Callable[[int, int, str], Awaitable[None]] | None,
        cancelled: Callable[[], bool] | None,
    ) -> int:
        from openpyxl import Workbook

        wb = Workbook(write_only=True)
        try:
            ws = wb.create_sheet(title=profile.collection[:31])
            ws.append(columns)
            written = 0
            total_estimate = 0
            binding: SnapshotIdentity | None = None
            offset = 0
            while True:
                if cancelled and cancelled():
                    break
                page_query = query.model_copy(update={"offset": offset, "limit": EXPORT_PAGE_SIZE})
                page = await self._query_port.query_page(
                    table_id=profile.collection,
                    query=page_query.model_dump(mode="json", by_alias=True, exclude_none=True),
                )
                binding = _bind_snapshot(
                    binding,
                    page.snapshot,
                    expected_schema_revision=profile.schema_revision,
                    plane="record",
                    computed_pending=page.computed_pending,
                )
                if offset == 0:
                    total_estimate = page.filtered_rows
                if progress:
                    await progress(written, page.filtered_rows, f"编码导出数据：{written} 行")
                written += await run_file_work(
                    partial(
                        _write_rows,
                        page.rows,
                        columns,
                        profile,
                        lambda values: ws.append(_xlsx_row(ws, values)),
                    ),
                    cancelled=cancelled,
                )
                if progress:
                    await progress(written, total_estimate, f"编码导出数据：{written} 行")
                if not _more_record_rows(page, written):
                    break
                offset = written
            if progress:
                await progress(written, 0, f"写出 XLSX：{written} 行")
            await run_file_work(
                lambda check, _: _save_workbook(wb, stream, check),
                cancelled=cancelled,
            )
            return written
        finally:
            _close_workbook(wb)

    def _profile(self, collection: str) -> CollectionProfile:
        profile = self._profiles.get(collection)
        if profile is None:
            raise ExportError(
                f"collection {collection!r} is not in the product schema",
                code="schema_unknown",
            )
        return profile


def _write_xlsx_template(
    profile: CollectionProfile, headers: list[str], stream: BinaryIO, check: Check
) -> None:
    from openpyxl import Workbook
    from openpyxl.comments import Comment

    wb = Workbook()
    try:
        ws = wb.active
        if ws is None:
            raise ExportError("workbook has no active worksheet", code="export_template_invalid")
        ws.title = profile.collection[:31]
        relations = {r.field: r for r in profile.relations}
        for column, field in enumerate(headers, start=1):
            check()
            cell = ws.cell(row=1, column=column, value=field)
            schema = profile.field_schemas.get(field, {})
            nullable = schema.get("nullable")
            hints = []
            if isinstance(nullable, bool):
                hints.append("optional" if nullable else "required")
            if rel := relations.get(field):
                match = ", ".join(rel.display_fields) or "primary key"
                hints.append(f"(relation → {rel.related_collection}, match by {match})")
            lines = [" ".join(hints)] if hints else []
            options = schema.get("activeOptions")
            if options:
                if schema["dataType"] == "multiSelect":
                    lines.append("Enter option IDs separated by commas")
                else:
                    lines.append("Enter an option ID")
                lines.extend(f"{option_id} — {label}" for option_id, label in options.items())
            elif options is not None:
                lines.append("No active options")
            if lines:
                cell.comment = Comment("\n".join(lines), "VibeTable")
        _save_workbook(wb, stream, check)
    finally:
        wb.close()


def _save_workbook(wb: Workbook, stream: BinaryIO, check: Check) -> None:
    from openpyxl.writer.excel import ExcelWriter

    # Workbook.save leaves its ZIP open on an interrupted write; own it explicitly.
    with ZipFile(CheckedStream(stream, check), "w", ZIP_DEFLATED, allowZip64=True) as archive:
        wb.properties.modified = datetime.now(UTC).replace(tzinfo=None)
        ExcelWriter(wb, archive).write_data()


def _close_workbook(wb: Workbook) -> None:
    from openpyxl.worksheet._writer import WorksheetWriter

    # Unsaved streaming sheets still own openpyxl temporary files.
    for worksheet in wb.worksheets:
        sheet = cast("WriteOnlyWorksheet", worksheet)
        if not sheet.closed:
            sheet.close()
        writer = getattr(sheet, "_writer", None)
        if writer is not None:
            if not isinstance(writer, WorksheetWriter) or not isinstance(writer.out, str):
                raise RuntimeError("Unexpected streaming worksheet resource.")
            if Path(writer.out).exists():
                writer.cleanup()
    wb.close()


def _write_rows(
    rows: list[dict[str, Any]],
    columns: list[str],
    profile: CollectionProfile,
    append: Callable[[list[Any]], object],
    check: Check,
    _report: Report,
) -> int:
    json_columns = {
        name for name, schema in profile.field_schemas.items() if schema.get("dataType") == "json"
    }
    for row in rows:
        check()
        append([_render_cell(row, column, as_json=column in json_columns) for column in columns])
    return len(rows)


def _render_cell(row: dict[str, Any], column: str, *, as_json: bool = False) -> Any:
    """Render a cell value, flattening nested relation fields (``a.b``)."""
    if "." in column:
        first, rest = column.split(".", 1)
        nested = row.get(first)
        if isinstance(nested, dict):
            return _render_cell(nested, rest)
        return nested if nested is not None else ""
    value = row.get(column)
    if value is None:
        return ""
    if isinstance(value, (bytes, bytearray, memoryview)):
        # QueryPort exposes attachment manifests. Binary material is never
        # embedded into ordinary CSV/XLSX exports; a future ZIP exporter can
        # consume the manifest through a separate capability.
        return '{"kind":"binary_omitted"}'
    if as_json:
        return render_json_cell(value)
    if isinstance(value, (dict, list)):
        return json.dumps(
            value,
            ensure_ascii=False,
            allow_nan=False,
            sort_keys=True,
            separators=(",", ":"),
        )
    return value


def _xlsx_row[T](worksheet: WriteOnlyWorksheet, values: list[T]) -> list[T | Cell]:
    from openpyxl.cell import WriteOnlyCell
    from openpyxl.cell.cell import ERROR_CODES

    cells: list[T | Cell] = []
    for value in values:
        if isinstance(value, str) and len(value) > _XLSX_CELL_TEXT_LIMIT:
            raise ExportError(
                "单元格文本超过 XLSX 的 32,767 字符上限，请改用 CSV 导出。",
                code="export_xlsx_cell_too_long",
            )
        if isinstance(value, str) and (value.startswith("=") or value in ERROR_CODES):
            cell = WriteOnlyCell(worksheet, value=value)
            cell.data_type = "s"
            cells.append(cell)
        else:
            cells.append(value)
    return cells


def _safe_int(value: Any) -> int | None:
    return value if isinstance(value, int) else None


SnapshotIdentity = tuple[str, int, str | None]


def _snapshot_identity(snapshot: Mapping[str, Any]) -> SnapshotIdentity:
    """Extract the logical-view identity a paging export must stay bound to.

    Covers ordinary snapshots (no ``clockPeriod``) and volatile ones alike;
    presence is part of the identity so a page can never silently cross a
    schema/data revision or drop in and out of a fixed clock period.
    """

    schema_revision = snapshot.get("schemaRevision")
    data_revision = snapshot.get("dataRevision")
    clock_period = snapshot.get("clockPeriod")
    if (
        not isinstance(schema_revision, str)
        or isinstance(data_revision, bool)
        or not isinstance(data_revision, int)
        or (clock_period is not None and not isinstance(clock_period, str))
    ):
        raise ExportError(
            "query page snapshot does not carry a revision identity",
            code="export_snapshot_invalid",
        )
    return schema_revision, data_revision, clock_period


def _bind_snapshot(
    binding: SnapshotIdentity | None,
    snapshot: Mapping[str, Any] | None,
    *,
    plane: str,
    expected_schema_revision: str | None,
    computed_pending: bool,
) -> SnapshotIdentity | None:
    """Keep a paging export bound to one logical view.

    ``snapshot`` is ``None`` only on Lookup planes that predate snapshot
    binding; once a plane has reported a snapshot, later pages may not drop it.
    """

    if computed_pending:
        raise ExportError(
            "query includes computed cells waiting for recalculation",
            code="export_computed_cell_not_ready",
        )
    if snapshot is None:
        if binding is not None:
            raise ExportError(
                f"the {plane} query snapshot disappeared during export",
                code="export_snapshot_changed",
            )
        return None
    identity = _snapshot_identity(snapshot)
    if (expected_schema_revision is not None and identity[0] != expected_schema_revision) or (
        binding is not None and identity != binding
    ):
        raise ExportError(
            f"the {plane} query snapshot changed during export",
            code="export_snapshot_changed",
        )
    return identity


__all__ = [
    "EXPORT_PAGE_SIZE",
    "AuthoritativeLookupColumn",
    "AuthoritativeLookupExportPage",
    "AuthoritativeLookupExportProvider",
    "ExportError",
    "ExportService",
    "QueryPagePort",
]
