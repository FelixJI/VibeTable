package workspacev2

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"reflect"
	"slices"
	"testing"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/metadata"
	"github.com/vibetable/vibetable/sidecar/internal/query"
	"github.com/vibetable/vibetable/sidecar/internal/queryschema"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemacore"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

type savedReferencePair struct {
	table, record, document string
	pinned, current         filehistory.Revision
	group                   workbench.MaterialGroupSnapshot
	extra                   []workbench.RecordDocumentLink
}

func seedReferencePair(t *testing.T, runtime *Runtime, table, record string) savedReferencePair {
	t.Helper()
	ctx := t.Context()
	token, _ := runtime.coordinator.Current()
	const document = "55555555-5555-4555-8555-555555555555"
	first, err := runtime.history.Save(ctx, filehistory.SaveRequest{Token: token, DocumentID: document, Path: "reference.txt", Kind: filehistory.RevisionFormal, Content: []byte("first evidence"), MimeType: "text/plain", CreatedBy: "restore-test", DeviceID: testClaimID})
	requireSnapshotRestore(t, err)
	source, err := queryschema.New(runtime.app.DataDir())
	requireSnapshotRestore(t, err)
	service := metadata.NewContentService(runtime.app, source, runtime.ValidateDocumentLink)
	for id, revision := range map[string]*string{"fixed": &first.Revision.RevisionID, "follow": nil} {
		link := workbench.RecordDocumentLink{ContractVersion: "1.0", LinkId: id, TableId: table, RecordId: record, DocumentId: document, RevisionId: revision, Role: "reference"}
		err := runtime.CoordinateBusinessWrite(ctx, metadata.ContentWriteKind("recordDocumentLink.commit"), id, func(writeCtx context.Context) error {
			_, err := service.CommitLink(writeCtx, workbench.RecordDocumentLinkCommitRequest{Link: link, IdempotencyKey: id})
			return err
		})
		requireSnapshotRestore(t, err)
	}
	second, err := runtime.history.Save(ctx, filehistory.SaveRequest{Token: token, DocumentID: document, ParentRevisionID: first.Revision.RevisionID, Kind: filehistory.RevisionFormal, Content: []byte("second evidence"), MimeType: "text/plain", CreatedBy: "restore-test", DeviceID: testClaimID})
	requireSnapshotRestore(t, err)
	pair := savedReferencePair{table: table, record: record, document: document, pinned: first.Revision, current: second.Revision}
	lifecycle, err := schemacore.NewTableLifecycle(runtime.app)
	requireSnapshotRestore(t, err)
	other, err := lifecycle.Create(ctx, v2.TableCreateIntent{
		DisplayName: "Service", OperationID: "service_table",
		Actor: v2.Actor{ID: "local-user", Kind: "user"},
	})
	requireSnapshotRestore(t, err)
	for _, target := range []struct{ table, role string }{{table, "source"}, {other.TableID, "supporting"}} {
		definition, err := schemaexecution.Describe(ctx, runtime.app, target.table)
		requireSnapshotRestore(t, err)
		collection, err := runtime.app.FindCollectionByNameOrId(definition.PhysicalName)
		requireSnapshotRestore(t, err)
		row := core.NewRecord(collection)
		requireSnapshotRestore(t, runtime.app.Save(row))
		link := workbench.RecordDocumentLink{ContractVersion: "1.0", LinkId: target.role,
			TableId: target.table, RecordId: row.Id, DocumentId: document, Role: target.role}
		requireSnapshotRestore(t, runtime.CoordinateBusinessWrite(ctx, metadata.ContentWriteKind("recordDocumentLink.commit"), link.LinkId, func(writeCtx context.Context) error {
			_, err := service.CommitLink(writeCtx, workbench.RecordDocumentLinkCommitRequest{Link: link, IdempotencyKey: link.LinkId})
			return err
		}))
		pair.extra = append(pair.extra, link)
	}
	requireSnapshotRestore(t, runtime.history.Organize(ctx, token, "archive", []filehistory.MoveEntry{{
		DocumentID: document, ExpectedRevisionID: second.Revision.RevisionID, ExpectedPath: "reference.txt",
	}}))
	group := workbench.MaterialGroup{ContractVersion: "1.0", GroupId: "77777777-7777-4777-8777-777777777777",
		Title: "Agreement", PairConfirmed: true, Members: []workbench.MaterialMember{{
			DocumentId: document, RevisionId: first.Revision.RevisionID, Purpose: "draft",
		}}}
	for purpose, id := range map[string]string{"publication": "88888888-8888-4888-8888-888888888888", "signed": "99999999-9999-4999-8999-999999999999"} {
		saved, err := runtime.history.Save(ctx, filehistory.SaveRequest{Token: token, DocumentID: id, Path: purpose + ".pdf", Kind: filehistory.RevisionFormal,
			Content: []byte("%PDF-1.4 " + purpose), MimeType: "application/pdf", CreatedBy: "restore-test", DeviceID: testClaimID})
		requireSnapshotRestore(t, err)
		group.Members = append(group.Members, workbench.MaterialMember{DocumentId: id, RevisionId: saved.Revision.RevisionID, Purpose: purpose, Representative: purpose == "publication"})
	}
	requireSnapshotRestore(t, runtime.CoordinateBusinessWrite(ctx, metadata.ContentWriteKind("materialGroup.commit"), "group-create", func(writeCtx context.Context) error {
		snapshot, err := service.CommitMaterialGroup(writeCtx, workbench.MaterialGroupCommitRequest{Group: group, IdempotencyKey: "group-create"})
		pair.group = snapshot
		return err
	}))
	return pair
}

func (pair savedReferencePair) verify(t *testing.T, runtime *Runtime) {
	t.Helper()
	ctx := t.Context()
	doc, err := runtime.history.Inspect(pair.document)
	requireSnapshotRestore(t, err)
	source, err := queryschema.New(runtime.app.DataDir())
	requireSnapshotRestore(t, err)
	service := metadata.NewContentService(runtime.app, source, runtime.ValidateDocumentLink)
	result, err := service.ListLinks(ctx, pair.table, pair.record)
	requireSnapshotRestore(t, err)
	if len(result.Items) != 2 {
		t.Fatalf("restored references: %#v", result)
	}
	seen := map[string]bool{}
	for _, item := range result.Items {
		link := item.Link
		if link.DocumentId != pair.document || seen[link.LinkId] {
			t.Fatalf("wrong restored reference: %#v", item)
		}
		seen[link.LinkId] = true
		revisionID, want := doc.EffectiveRevisionID, pair.current.ContentHash
		switch link.LinkId {
		case "fixed":
			if link.RevisionId == nil || *link.RevisionId != pair.pinned.RevisionID {
				t.Fatalf("lost pinned revision: %#v", link)
			}
			revisionID, want = *link.RevisionId, pair.pinned.ContentHash
		case "follow":
			if link.RevisionId != nil || revisionID == pair.pinned.RevisionID {
				t.Fatalf("follow no longer tracks effective: %#v", link)
			}
		default:
			t.Fatalf("unrecognized reference: %#v", link)
		}
		revision, reader, err := runtime.history.OpenRevision(ctx, link.DocumentId, revisionID)
		requireSnapshotRestore(t, err)
		data, err := io.ReadAll(reader)
		requireSnapshotRestore(t, reader.Close())
		requireSnapshotRestore(t, err)
		digest := sha256.Sum256(data)
		if revision.RevisionID != revisionID || "sha256:"+hex.EncodeToString(digest[:]) != want {
			t.Fatalf("restored %s resolved to incorrect revision or bytes: %s", link.LinkId, revision.RevisionID)
		}
	}
	if doc.RelativePath != "archive/reference.txt" {
		t.Fatalf("lost moved document: %s", doc.RelativePath)
	}
	pair.verifyArchive(t, runtime, service)
}

func (pair savedReferencePair) verifyArchive(t *testing.T, runtime *Runtime, service *metadata.ContentService) {
	t.Helper()
	ctx := t.Context()
	for _, member := range pair.group.Group.Members {
		groups, err := service.ListMaterialGroupsByDocument(ctx, workbench.MaterialGroupByDocumentRequest{DocumentId: member.DocumentId, Limit: 10})
		requireSnapshotRestore(t, err)
		if len(groups.Items) != 1 || !reflect.DeepEqual(groups.Items[0], pair.group) {
			t.Fatalf("restored material group for %s: %#v", member.Purpose, groups)
		}
		_, reader, err := runtime.history.OpenRevision(ctx, member.DocumentId, member.RevisionId)
		requireSnapshotRestore(t, err)
		data, err := io.ReadAll(reader)
		requireSnapshotRestore(t, reader.Close())
		requireSnapshotRestore(t, err)
		want := "%PDF-1.4 " + member.Purpose
		if member.Purpose == "draft" {
			want = "first evidence"
		}
		if string(data) != want {
			t.Fatalf("wrong %s content", member.Purpose)
		}
	}
	pair.verifyReferenceFilter(t, runtime)
	req := workbench.RecordDocumentLinkByDocumentRequest{DocumentId: pair.document, Limit: 10}
	refs, err := service.ListLinksByDocument(ctx, req)
	requireSnapshotRestore(t, err)
	if refs.Total != 4 {
		t.Fatalf("restored reverse references: %#v", refs)
	}
	for _, expected := range pair.extra {
		links, err := service.ListLinks(ctx, expected.TableId, expected.RecordId)
		requireSnapshotRestore(t, err)
		if len(links.Items) != 1 || !reflect.DeepEqual(links.Items[0].Link, expected) {
			t.Fatalf("restored record: %#v", links)
		}
		found := false
		for _, ref := range refs.Items {
			if ref.RecordAvailable && reflect.DeepEqual(ref.Link, expected) {
				found = true
			}
		}
		if !found {
			t.Fatalf("missing restored reverse reference: %#v", expected)
		}
	}
	victim := refs.Items[0]
	requireSnapshotRestore(t, runtime.CoordinateBusinessWrite(ctx, metadata.ContentWriteKind("recordDocumentLink.delete"), "unlink-restored", func(writeCtx context.Context) error {
		_, err := service.DeleteLink(writeCtx, workbench.RecordDocumentLinkDeleteRequest{LinkId: victim.Link.LinkId, ExpectedRevision: victim.Revision, IdempotencyKey: "unlink-restored"})
		return err
	}))
	refs, err = service.ListLinksByDocument(ctx, req)
	requireSnapshotRestore(t, err)
	if refs.Total != 3 {
		t.Fatalf("unlink changed other references: %#v", refs)
	}
	_, err = runtime.history.Inspect(pair.document)
	requireSnapshotRestore(t, err)
}

func TestRecordDocumentScopeUsesExactTableFilters(t *testing.T) {
	const tokens = `[9007199254740993,7,1.0000000000000001]`
	const filters = `[{"groupLogic":"OR","filters":[{"field":"detail.number","operator":"in","value":` + tokens + `}]}]`
	scope, err := metadata.DecodeRecordScope(json.RawMessage(`{"tableId":"album","keyword":"","filters":` + filters + `}`))
	if err != nil {
		t.Fatal(err)
	}
	var ordinary query.TableQuery
	if err := json.Unmarshal([]byte(`{"filters":`+filters+`}`), &ordinary); err != nil {
		t.Fatal(err)
	}
	group := *scope.Filters
	if len(group) != 1 || group[0].GroupLogic != "OR" || len(group[0].Filters) != 1 {
		t.Fatalf("document filter group changed: %+v", group)
	}
	if encoded, err := json.Marshal(group[0].Filters[0].Value); err != nil || string(encoded) != tokens {
		t.Fatalf("document predicate changed: %s (%v)", encoded, err)
	}
	runtime, _ := newPendingChangeRuntime(t)
	descriptor := query.TableDescriptor{
		TableID: scope.TableID, PhysicalName: "album", PrimaryKey: "id",
		Fields: map[string]query.FieldDescriptor{
			"id":     {PhysicalName: "id", Type: query.FieldTypeText},
			"detail": {PhysicalName: "detail", Type: query.FieldTypeJSON},
		},
	}
	// Two adjacent identifiers round to the same float. They name different receipts.
	const fixture = `WITH album(id,detail) AS (VALUES
		('receipt-A','{"number":9007199254740992}'),('receipt-B','{"number":9007199254740993}'))
	`
	for name, input := range map[string]query.TableQuery{
		"table": ordinary, "documents": {Keyword: *scope.Keyword, Filters: *scope.Filters},
	} {
		plan, err := query.Compile(descriptor, input)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		var ids []string
		stmt := runtime.app.DB().NewQuery(fixture + plan.MatchedKeysSQL).Bind(dbx.Params(plan.Params))
		if err := stmt.Column(&ids); err != nil || len(ids) != 1 || ids[0] != "receipt-B" {
			t.Errorf("%s matched %q, expected receipt-B: %v", name, ids, err)
		}
	}
}

func TestRecordDocumentScopeRejectsUnboundedOrAmbiguousRequests(t *testing.T) {
	runtime, _ := newPendingChangeRuntime(t)
	base := `{"logic":"and","limit":100`
	valid := `,"recordScope":{"tableId":"records","keyword":"","filters":[]}`
	for index, tc := range []struct{ method, params string }{
		{"fileHistory.queryDocuments", base + valid + "}"},
		{"fileHistory.readRecordSelectionVersion", `{"tableId":"records","keyword":"","filters":[],"limit":50}`},
		{"fileHistory.readRecordSelectionVersion", `{"tableId":"records","keyword":"","filters":null}`},
		{"fileHistory.readRecordSelectionVersion", `{"tableId":"records","keyword":"","filters":[],"tableId":"other"}`},
		{"fileHistory.queryUnlinkedRecords", `{"offset":0,"limit":50,"labelFields":[]}`},
		{"fileHistory.queryUnlinkedRecords", `{"offset":0,"limit":101,"labelFields":[]` + valid + "}"},
		{"fileHistory.queryRecordPins", `{"offset":0,"limit":101,"labelFields":[]` + valid + "}"},
		{"fileHistory.queryUnlinkedRecords", `{"offset":0,"limit":50,"labelFields":["same","same"]` + valid + "}"},
		{"fileHistory.queryUnlinkedRecords", `{"offset":0,"limit":50,"labelFields":["x"],"folder":null` + valid + "}"},
		{"fileHistory.queryUnlinkedRecords", `{"offset":0,"limit":50,"labelFields":[]` + valid + valid + "}"},
		{"fileHistory.queryUnlinkedRecords", `{"offset":0,"labelFields":[]` + valid + "}"},
		{"fileHistory.queryUnlinkedRecords", `{"limit":50,"labelFields":[]` + valid + "}"},
		{"fileHistory.queryUnlinkedRecords", `{"offset":0,"limit":50,"labelFields":null` + valid + "}"},
		{"fileHistory.queryRecordDocuments", base + "}"},
		{"fileHistory.queryRecordDocuments", base + `,"recordScope":null}`},
		{"fileHistory.queryRecordDocuments", base + `,"recordScope":{"tableId":"records","filters":[]}}`},
		{"fileHistory.queryRecordDocuments", base + `,"recordScope":{"tableId":"records","keyword":""}}`},
		{"fileHistory.queryRecordDocuments", base + `,"recordScope":{"tableId":"records","keyword":"","filters":null}}`},
		{"fileHistory.queryRecordDocuments", base + `,"recordScope":{"tableId":"records","keyword":"","filters":[],"offset":500}}`},
		{"fileHistory.queryRecordDocuments", base + `,"recordScope":{"tableId":"records","keyword":"","filters":[{"field":"x","operator":"eq","Value":5}]}}`},
		{"fileHistory.queryRecordDocuments", base + `,"recordScope":{"tableId":"records","keyword":"","filters":[{"field":"x","operator":"eq","value":5,"value":6}]}}`},
		{"fileHistory.queryRecordDocuments", base + valid + valid + "}"},
		{"fileHistory.queryRecordDocuments", base + valid + `,"referenceState":"unlinked"}`},
	} {
		req := requestJSON(t, uint64(index+1), 7, tc.method, tc.params)
		response := runtime.Dispatcher().DispatchEnvelope(t.Context(), req)
		if response.Error == nil || response.Error.Code != "file_history.query_invalid" {
			t.Errorf("accepted or misclassified %s %s: %+v", tc.method, tc.params, response.Error)
		}
	}
}

func (pair savedReferencePair) verifyReferenceFilter(t *testing.T, runtime *Runtime) {
	t.Helper()
	// Two records in this table share an original and one has two roles.
	// The third record in a different table and the other group members
	// cannot expand this table's scope.
	scope, err := json.Marshal(map[string]any{"tableId": pair.table, "keyword": "", "filters": []json.RawMessage{}})
	requireSnapshotRestore(t, err)
	raw, err := json.Marshal(map[string]any{
		"logic": "and", "limit": 10,
		"recordScope": json.RawMessage(scope),
	})
	requireSnapshotRestore(t, err)
	result, err := runtime.queryRecordDocuments(t.Context(), nil, raw)
	requireSnapshotRestore(t, err)
	scoped := result.(filehistory.DocumentQueryResult)
	if len(scoped.Documents) != 1 || scoped.Documents[0].DocumentID != pair.document {
		t.Fatalf("restored table's distinct originals: %+v", scoped)
	}
	gaps, err := json.Marshal(map[string]any{
		"labelFields": []string{}, "offset": 0, "limit": 50,
		"recordScope": json.RawMessage(scope),
	})
	requireSnapshotRestore(t, err)
	result, err = runtime.queryUnlinkedRecords(t.Context(), nil, gaps)
	requireSnapshotRestore(t, err)
	page := result.(metadata.UnlinkedRecords)
	if page.MatchedRecords != 2 || page.LinkedRecords != 2 || page.Items == nil || len(page.Items) != 0 || page.Version == "" {
		t.Fatalf("linked records shown as unlinked after restore: %+v", page)
	}
	expected := filehistory.RecordDocumentSummary{MatchedRecords: 2, LinkedRecords: 2, DocumentCount: 1, Version: page.Version}
	if scoped.RecordSummary == nil || *scoped.RecordSummary != expected {
		t.Fatalf("restored table summary: %+v", scoped.RecordSummary)
	}

	result, err = runtime.queryRecordPins(t.Context(), nil, gaps)
	requireSnapshotRestore(t, err)
	pins := result.(metadata.RecordPinPage)
	if pins.Version != page.Version || pins.TopologyRevision != scoped.TopologyRevision || pins.Total != 1 || len(pins.Items) != 1 {
		t.Fatalf("restored scope should contain one historical pin: %+v", pins)
	}
	// Installing a snapshot can create a new effective restore revision with
	// the captured bytes. Only the explicit pin retains its original ID.
	use := pins.Items[0]
	if use.LinkID != "fixed" || use.RecordID != pair.record || use.DocumentID != pair.document || use.Role != "reference" ||
		use.RevisionID != pair.pinned.RevisionID || use.Versions.Pinned == nil || use.Versions.Effective == nil ||
		use.Versions.Pinned.RevisionID != pair.pinned.RevisionID || use.Versions.Effective.RevisionID != scoped.Documents[0].EffectiveRevisionID ||
		use.Versions.Effective.RevisionID == pair.pinned.RevisionID || use.Versions.RelativePath == nil ||
		*use.Versions.RelativePath != "archive/reference.txt" ||
		(use.Versions.Effective.RevisionID != pair.current.RevisionID && use.Versions.Effective.Kind != filehistory.RevisionRestore) {
		t.Fatalf("restored pin no longer identifies the original revisions: %+v", use)
	}

	observed, err := runtime.readRecordSelectionVersion(t.Context(), nil, scope)
	requireSnapshotRestore(t, err)
	if version := observed.(map[string]string); len(version) != 2 || version["tableId"] != pair.table || version["version"] != page.Version {
		t.Fatalf("restored selection version: %+v", observed)
	}

	var ids []string
	for _, member := range pair.group.Group.Members {
		ids = append(ids, member.DocumentId)
	}
	for _, state := range []string{"linked", "unlinked"} {
		raw, err := json.Marshal(map[string]any{
			"logic": "and", "limit": 10, "referenceState": state,
			"filters": []filehistory.DocumentFilter{{Field: "documentId", Operator: "in", Value: ids}},
		})
		requireSnapshotRestore(t, err)
		result, err := runtime.queryFileDocuments(t.Context(), nil, raw)
		requireSnapshotRestore(t, err)
		page := result.(filehistory.DocumentQueryResult)
		var got []string
		for _, document := range page.Documents {
			got = append(got, document.DocumentID)
		}
		for _, id := range ids {
			want := (id == pair.document) == (state == "linked")
			if slices.Contains(got, id) != want {
				t.Fatalf("restored %s material set for %s: %v", state, id, got)
			}
		}
	}
}
