"""Frozen, literal values for the Host's new-table preview."""

from datetime import date
from pathlib import Path

import pytest
from openpyxl import Workbook

from backend.application.import_service import ImportFlowError, SourceFile
from backend.application.table_source import read_table_source
from backend.contracts.data_io import MAX_ATOMIC_IMPORT_ROWS
from backend.rpc.framing import MAX_FRAME_BYTES
from tests.backend.host_files_fixture import FormatFiles


async def test_csv_keeps_identifiers_and_quoted_fields_without_executing_text(tmp_path: Path):
    path = tmp_path / "合同.csv"
    original = (
        '\ufeff编号,备注,金额,空列\r\n00123,"东区, ""一组""\r\n交接",0,\r\n'
        '00004,=1+1,000.50,"  甲  "\r\n'
    ).encode()
    path.write_bytes(original)
    result = await read_table_source(FormatFiles(path), "selected")
    path.write_text("姓名\nchanged\n", encoding="utf-8")
    assert result.sheet is None
    assert result.headers == ["编号", "备注", "金额", "空列"]
    assert result.rows == [
        ["00123", '东区, "一组"\r\n交接', "0", None],
        ["00004", "=1+1", "000.50", "  甲  "],
    ]


async def test_excel_uses_the_named_active_sheet_and_preserves_sparse_cells(tmp_path: Path):
    path = tmp_path / "账册.xlsx"
    book = Workbook()
    book.active.append(["不要合并"])
    sheet = book.create_sheet("已签收")
    book.active = sheet
    sheet.append(["凭证", "金额", "完成", "日期", "说明"])
    sheet.append(["0007", 0, False, date(2026, 11, 2)])
    sheet.append(["0088", 12.25, True, None, "中文"])
    book.save(path)
    result = await read_table_source(FormatFiles(path), "chosen")
    assert result.sheet == "已签收"
    assert result.headers == ["凭证", "金额", "完成", "日期", "说明"]
    assert result.rows == [
        ["0007", "0", "false", "2026-11-02", None],
        ["0088", "12.25", "true", None, "中文"],
    ]


@pytest.mark.parametrize("cell", ["=A2+1", "#VALUE!"])
async def test_formula_or_error_cannot_silently_appear_blank(tmp_path: Path, cell: str):
    path = tmp_path / "values.xlsx"
    book = Workbook()
    book.active.append(["序号", "结果"])
    book.active.append([55, cell])
    book.save(path)
    with pytest.raises(ImportFlowError) as problem:
        await read_table_source(FormatFiles(path), "grant")
    assert problem.value.code == "import_sheet_literal"
    assert problem.value.data == {"row": 2, "column": 2}
    # Existing-table previews retain their cached-value contract.
    if cell.startswith("="):
        with path.open("rb") as stream:
            assert SourceFile(stream, path.name).read_header_and_rows()[1] == [[55, None]]


@pytest.mark.parametrize(
    ("source", "code"),
    [
        ("", "import_sheet_header"),
        ("编号,,金额\n1,2,3\n", "import_sheet_header"),
        ("Name, name \n1,2\n", "import_sheet_header"),
        ("编号,金额\n1,2,3\n", "import_sheet_width"),
        ("编号,金额\n1\n", "import_sheet_width"),
        ("编号\n" + "行\n" * (MAX_ATOMIC_IMPORT_ROWS + 1), "import_row_limit"),
        ("a\n" + "界" * (MAX_FRAME_BYTES // 3), "import_preview_oversize"),
    ],
)
async def test_invalid_input_does_not_return_a_partial_sample(
    tmp_path: Path, source: str, code: str
):
    path = tmp_path / "source.csv"
    path.write_bytes(source.encode())
    with pytest.raises(ImportFlowError) as problem:
        await read_table_source(FormatFiles(path), "selected")
    assert problem.value.code == code


async def test_excel_rejects_extra_cells_without_headers_and_broken_archives(tmp_path: Path):
    path = tmp_path / "values.xlsm"
    book = Workbook()
    book.active.append(["序号"])
    book.active.append(["0001", "cannot drop this"])
    book.save(path)
    with pytest.raises(ImportFlowError) as problem:
        await read_table_source(FormatFiles(path), "grant")
    assert problem.value.code == "import_sheet_width"
    path.write_bytes(b"not-an-excel-archive")
    with pytest.raises(ImportFlowError) as problem:
        await read_table_source(FormatFiles(path), "grant")
    assert problem.value.code == "import_sheet_invalid"


async def test_excel_value_budget_stops_before_later_cells(tmp_path: Path):
    path = tmp_path / "shared.xlsx"
    book = Workbook()
    book.active.append(["长文本"])
    for _ in range(44):
        book.active.append(["界" * 32767])
    # Even when a worksheet reuses a single shared string, count every use.
    book.active.append(["=1+1"])
    book.save(path)
    with pytest.raises(ImportFlowError) as problem:
        await read_table_source(FormatFiles(path), "grant")
    assert problem.value.code == "import_preview_oversize"


async def test_excel_ignores_styled_tail_but_not_populated_extra_column(tmp_path: Path):
    path = tmp_path / "styled.xlsx"
    book = Workbook()
    book.active.append(["编号", "说明"])
    book.active["D1"].number_format = "@"
    book.active.append(["0001"])
    book.active["D2"].number_format = "@"
    book.save(path)
    result = await read_table_source(FormatFiles(path), "grant")
    assert result.headers == ["编号", "说明"]
    assert result.rows == [["0001", None]]
    book.active["D2"] = "cannot drop this"
    book.save(path)
    with pytest.raises(ImportFlowError) as problem:
        await read_table_source(FormatFiles(path), "grant")
    assert problem.value.code == "import_sheet_width"
