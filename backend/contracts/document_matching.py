"""Wire models for matching a table query to workspace originals in Go."""

from typing import Literal

from pydantic import Field

from backend.contracts.query import CamelModel, FilterExpression


class DocumentMatchScope(CamelModel):
    table_id: str = Field(min_length=1)
    keyword: str
    filters: list[FilterExpression]


class DocumentMatchRequest(CamelModel):
    record_scope: DocumentMatchScope
    field_id: str = Field(min_length=1)
    record_version: str = Field(min_length=1)


class DocumentMatchFile(CamelModel):
    document_id: str = Field(min_length=1)
    revision_id: str = Field(min_length=1)
    relative_path: str = Field(min_length=1)
    revision_ordinal: int = Field(ge=0)
    local_sequence: int | None = Field(default=None, ge=1)
    formal_version: int | None = Field(default=None, ge=1)
    pinnable: bool


class DocumentMatchItem(CamelModel):
    record_id: str = Field(min_length=1)
    key: str
    state: Literal[
        "ready", "linked", "blank", "duplicateKey", "missing", "unavailable", "multipleFiles"
    ]
    document: DocumentMatchFile | None = None
    file_count: int | None = Field(default=None, ge=2)
    example_paths: list[str] | None = None


class DocumentMatchPreview(CamelModel):
    table_id: str
    field_id: str
    record_version: str
    file_version: str
    active_documents: int = Field(ge=0)
    items: list[DocumentMatchItem] = Field(max_length=500)


class DocumentMatchPick(CamelModel):
    record_id: str = Field(min_length=1)
    document_id: str = Field(min_length=1)
    revision_id: str = Field(min_length=1)


class ApplyDocumentMatchesRequest(CamelModel):
    preview: DocumentMatchRequest
    file_version: str = Field(min_length=1)
    role: Literal["source", "reference", "supporting", "output"]
    version_mode: Literal["follow", "pinned"]
    items: list[DocumentMatchPick] = Field(min_length=1, max_length=100)
    idempotency_key: str = Field(min_length=1)


class DocumentMatchReceipt(CamelModel):
    status: Literal["applied", "replayed"]
    change_set_id: str = Field(min_length=1)
    emitted_events: list[str]
    applied: int = Field(ge=1, le=100)
