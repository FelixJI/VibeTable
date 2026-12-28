"""Byte-only, single-sheet reads for a native new-table preview."""

from __future__ import annotations

import math
from pathlib import Path
from xml.etree.ElementTree import ParseError
from zipfile import BadZipFile

from openpyxl.utils.exceptions import InvalidFileException

from backend.application.file_work import Check, Report, run_file_work
from backend.application.host_files import FileBuffer, HostFiles
from backend.application.import_service import MAX_SHEET_COLUMNS, ImportFlowError, SourceFile
from backend.contracts.data_io import MAX_ATOMIC_IMPORT_ROWS, SheetData
from backend.rpc.framing import MAX_FRAME_BYTES

# Same workbook expansion budget as the local file migration wizard. The
# value rows must also fit a single Worker reply and the Go field limit.
_MAX_EXPANDED = 64 * 1024 * 1024
_ENVELOPE_RESERVE = 8192


def _text(value: object) -> str | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int) or (isinstance(value, float) and math.isfinite(value)):
        return str(value)
    if isinstance(value, str) and "\x00" not in value:
        return value
    raise ImportFlowError("单元格无法转换为文本。", code="import_sheet_invalid")


def _check_size(name: str, size: int) -> None:
    limit = MAX_FRAME_BYTES if Path(name).suffix.lower() == ".csv" else 32 << 20
    if size > limit:
        raise ImportFlowError("来源文件过大。", code="import_preview_oversize")


def _parse(source: FileBuffer, check: Check, report: Report) -> SheetData:
    try:
        headers, rows, sheet = SourceFile(
            source.stream,
            source.display_name,
            check=check,
            report=report,
            maximum_expanded_bytes=_MAX_EXPANDED,
        ).read_cells(max_rows=MAX_ATOMIC_IMPORT_ROWS, literals_only=True)
    except (
        BadZipFile,
        InvalidFileException,
        ParseError,
        KeyError,
        ValueError,
        OSError,
        OverflowError,
    ) as exc:
        raise ImportFlowError("文件格式无效，请重新导出。", code="import_sheet_invalid") from exc

    names = [name.strip() for name in headers]
    if (
        not 1 <= len(names) <= MAX_SHEET_COLUMNS
        or any(not name or any(char in name for char in "\x00\r\n") for name in names)
        or len({name.casefold() for name in names}) != len(names)
    ):
        raise ImportFlowError("首行需要不重复的列名。", code="import_sheet_header")

    values: list[list[str | None]] = []
    for number, row in enumerate(rows, 2):
        check()
        if sheet is not None:
            # Workbook rows may omit trailing empty cells.
            row = row + [None] * (len(names) - len(row))
        elif len(row) != len(names):
            raise ImportFlowError(
                "CSV 数据列数与首行不一致。", code="import_sheet_width", data={"row": number}
            )
        values.append([_text(value) for value in row])

    result = SheetData(sheet=sheet, headers=names, rows=values)
    if len(result.model_dump_json(by_alias=True).encode()) > MAX_FRAME_BYTES - _ENVELOPE_RESERVE:
        raise ImportFlowError("解析结果过大，请拆分文件。", code="import_preview_oversize")
    return result


async def read_table_source(files: HostFiles, grant_id: str) -> SheetData:
    async with files.read(grant_id, check_size=_check_size) as source:
        return await run_file_work(lambda check, report: _parse(source, check, report))
