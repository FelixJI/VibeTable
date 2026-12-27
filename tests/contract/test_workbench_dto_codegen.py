from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest
from pydantic import ValidationError

from backend.contracts import generated_workbench
from contracts.workbench import generate_dtos

ROOT = Path(__file__).parents[2]
FIXTURES = ROOT / "contracts" / "workbench" / "fixtures"


def test_workbench_generator_rejects_non_finite_schema_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    schema_path = tmp_path / "schema.json"
    schema_path.write_text(
        '{"x-vibetable-generate":["Bad"],"$defs":{"Bad":{"type":"object",'
        '"additionalProperties":false,"properties":{"value":{"const":NaN}},'
        '"required":["value"]}}}',
        encoding="utf-8",
    )
    monkeypatch.setattr(generate_dtos, "SCHEMA_PATH", schema_path)

    with pytest.raises(ValueError, match="finite JSON number"):
        generate_dtos.generated_contents()


def test_generated_dtos_are_current_and_schema_subset_is_closed() -> None:
    result = subprocess.run(
        [sys.executable, str(generate_dtos.SCHEMA_PATH.with_name("generate_dtos.py")), "--check"],
        cwd=ROOT,
        text=True,
        capture_output=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr

    schema = json.loads(generate_dtos.SCHEMA_PATH.read_text(encoding="utf-8"))
    selected = generate_dtos._validate_schema(schema)
    assert {name for name, _ in selected} >= {
        "ViewQuery",
        "DataBinding",
        "SearchRequest",
        "SearchHit",
        "SearchStatus",
        "FormulaTextPosition",
        "FormulaTextRange",
        "FormulaAuthorToken",
        "FormulaAuthorDocument",
        "ComputedCellEnvelope",
        "SchemaAuditEvent",
    }


@pytest.mark.parametrize(
    ("model_name", "payload"),
    json.loads((FIXTURES / "positive.json").read_text(encoding="utf-8")).items(),
)
def test_shared_positive_fixtures_match_generated_closed_models(
    model_name: str,
    payload: dict[str, object],
) -> None:
    model = getattr(generated_workbench, model_name)
    parsed = model.model_validate(payload)
    assert parsed.model_dump(mode="json", by_alias=True) == payload


def test_formula_author_fixture_uses_zero_based_utf16_ranges() -> None:
    document = json.loads((FIXTURES / "positive.json").read_text(encoding="utf-8"))[
        "FormulaAuthorDocument"
    ]
    source = document["displaySource"]
    encoded = source.encode("utf-16-le")
    fragments: list[str] = []

    for token in document["tokens"]:
        start = token["range"]["start"]
        end = token["range"]["end"]
        assert start["line"] == end["line"] == 0
        fragments.append(encoded[start["character"] * 2 : end["character"] * 2].decode("utf-16-le"))

    assert fragments == ["{数量}", "{客户😀}", "{明细}.{金额}"]


@pytest.mark.parametrize(
    "case",
    json.loads((FIXTURES / "negative.json").read_text(encoding="utf-8")),
    ids=lambda case: case["name"],
)
def test_shared_negative_fixtures_fail_closed(case: dict[str, object]) -> None:
    model_name = case["model"]
    payload = case["payload"]
    assert isinstance(model_name, str)
    assert isinstance(payload, dict)
    model = getattr(generated_workbench, model_name)
    with pytest.raises(ValidationError):
        model.model_validate(payload)


@pytest.mark.parametrize(
    "state",
    ["ready", "updating", "failed", "cancelled", "invalid", "too_expensive"],
)
def test_computed_cell_envelope_accepts_only_public_states(state: str) -> None:
    parsed = generated_workbench.ComputedCellEnvelope.model_validate(
        {
            "state": state,
            "value": None,
            "definitionVersion": 1,
            "sourceDataRevision": 0,
            "dependencyWatermark": 0,
            "diagnostic": None,
        }
    )

    assert parsed.state == state


def test_version_scope_preserves_old_requests_and_rejects_unknown_scopes() -> None:
    request = generated_workbench.RecordDocumentLinkByDocumentRequest
    payload = {"documentId": "file", "offset": 0, "limit": 20}
    for version in (None, "all", "follow", "pinned"):
        decoded = request.model_validate({**payload, "versionScope": version})
        wire = payload if version is None else {**payload, "versionScope": version}
        assert decoded.model_dump(by_alias=True) == wire
    assert request.model_validate(payload).version_scope is None
    detail = {**payload, "detailTableId": "cases", "detailFieldId": "subject"}
    assert request.model_validate(detail).model_dump(by_alias=True) == detail
    assert (
        request.model_validate(
            {**payload, "detailTableId": None, "detailFieldId": None}
        ).model_dump(by_alias=True)
        == payload
    )
    with pytest.raises(ValidationError):
        request.model_validate({**payload, "versionScope": "current"})
    result = generated_workbench.RecordDocumentLinkByDocumentResult
    assert result.model_validate({"total": 0, "items": []}).follow_count is None
    with pytest.raises(ValidationError):
        result.model_validate({"total": 0, "items": [], "followCount": -1})


def test_generator_rejects_open_or_partially_optional_models() -> None:
    schema = json.loads(generate_dtos.SCHEMA_PATH.read_text(encoding="utf-8"))
    schema["$defs"]["ViewQuery"]["additionalProperties"] = True
    with pytest.raises(ValueError, match="closed with required or nullable defaulted fields"):
        generate_dtos._validate_schema(schema)


def test_generator_emits_valid_python_for_closed_empty_request() -> None:
    generated = generate_dtos._generate_python(
        [
            (
                "EmptyRequest",
                {
                    "type": "object",
                    "additionalProperties": False,
                    "properties": {},
                },
            )
        ]
    )

    assert "class EmptyRequest(V2Model):\n    pass" in generated
    compile(generated, "generated_empty_request.py", "exec")


def test_generator_carries_schema_bounds_into_python_fields() -> None:
    annotation = generate_dtos._python_type(
        {
            "type": "array",
            "minItems": 1,
            "maxItems": 5,
            "items": {"type": "string", "minLength": 2},
        }
    )

    assert annotation == (
        "Annotated[list[Annotated[str, Field(min_length=2)]], Field(min_length=1, max_length=5)]"
    )


def test_table_token_optional_identity_round_trip() -> None:
    payload = {
        "range": {"start": {"line": 0, "character": 6}, "end": {"line": 0, "character": 10}},
        "kind": "table",
        "fieldId": None,
        "tableId": "tbl_shipments",
        "relationFieldId": None,
        "targetFieldId": None,
    }
    parsed = generated_workbench.FormulaAuthorToken.model_validate(payload)
    assert parsed.model_dump(mode="json", by_alias=True) == payload


@pytest.mark.parametrize("value", [[0, None, 2.5], [False, None, True], ["", None, "A"]])
def test_computed_cell_accepts_scalar_collections(value: list[object]) -> None:
    payload = json.loads((FIXTURES / "positive.json").read_text(encoding="utf-8"))[
        "ComputedCellEnvelope"
    ]
    payload["value"] = value
    parsed = generated_workbench.ComputedCellEnvelope.model_validate(payload)
    assert parsed.model_dump(mode="json", by_alias=True)["value"] == value
    payload["value"] = [value]
    with pytest.raises(ValidationError):
        generated_workbench.ComputedCellEnvelope.model_validate(payload)


def test_generator_rejects_optional_fields_without_nullable_default() -> None:
    schema = json.loads(generate_dtos.SCHEMA_PATH.read_text(encoding="utf-8"))
    schema["$defs"]["FormulaAuthorToken"]["properties"]["tableId"].pop("default")
    with pytest.raises(ValueError, match="nullable defaulted fields"):
        generate_dtos._validate_schema(schema)
