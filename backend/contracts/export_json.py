"""Preserve JSON field numbers between a product export page and its text cells."""

from __future__ import annotations

import json

from pydantic import JsonValue


class _DecimalToken(str):
    """Only produced by the standard JSON parser for a valid decimal or exponent."""


def decode_export_page(raw: bytes, json_columns: frozenset[str]) -> JsonValue:
    page: JsonValue = json.loads(raw, parse_float=_DecimalToken)
    if not isinstance(page, dict):
        return page  # The client validates the page shape.
    for name, value in page.items():
        if name != "rows" or not isinstance(value, list):
            page[name] = _ordinary_numbers(value)
            continue
        for row in value:
            if isinstance(row, dict):
                for column, cell in row.items():
                    if column not in json_columns:
                        row[column] = _ordinary_numbers(cell)
    return page


def _ordinary_numbers(value: JsonValue) -> JsonValue:
    """Keep the usual numeric types for metadata, ordinary fields and Lookup cells."""
    if isinstance(value, _DecimalToken):
        return float(value)
    if isinstance(value, list):
        return [_ordinary_numbers(item) for item in value]
    if isinstance(value, dict):
        return {key: _ordinary_numbers(item) for key, item in value.items()}
    return value


def render_json_cell(value: object) -> str:
    """Emit parser-owned decimals as numbers. Real strings always use JSON escaping."""
    if isinstance(value, _DecimalToken):
        return str(value)
    if isinstance(value, dict):
        pairs = (
            json.dumps(key, ensure_ascii=False) + ":" + render_json_cell(value[key])
            for key in sorted(value)
        )
        return "{" + ",".join(pairs) + "}"
    if isinstance(value, list):
        return "[" + ",".join(render_json_cell(item) for item in value) + "]"
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
