package filehistory

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"reflect"
	"testing"
	"time"

	"github.com/vibetable/vibetable/sidecar/internal/auditledger"
	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

// Count only the reads made by a history lookup, independently of the live
// store. A path investigation never needs any historical file bodies.
type pathHistoryRepository struct {
	objectrepo.Repository
	reads   int
	opens   int
	missing objectrepo.ManifestID
	onRead  func()
	alter   func(*objectrepo.ManifestRecord)
	failure error
}

func (r *pathHistoryRepository) Open(ctx context.Context, id objectrepo.ObjectID) (io.ReadCloser, error) {
	r.opens++
	return r.Repository.Open(ctx, id)
}

func (r *pathHistoryRepository) GetManifest(ctx context.Context, id objectrepo.ManifestID) (objectrepo.ManifestRecord, error) {
	r.reads++
	if r.onRead != nil {
		run := r.onRead
		r.onRead = nil
		run()
	}
	if id == r.missing {
		return objectrepo.ManifestRecord{}, objectrepo.ErrNotFound
	}
	if r.failure != nil {
		return objectrepo.ManifestRecord{}, r.failure
	}
	record, err := r.Repository.GetManifest(ctx, id)
	if err == nil && r.alter != nil {
		r.alter(&record)
	}
	return record, err
}

type pathHistoryFixture struct {
	historyFixture
	store  *SQLiteHeadStore
	ledger *auditledger.Ledger
	probe  *pathHistoryRepository
}

func newPathHistory(t *testing.T) pathHistoryFixture {
	t.Helper()
	service, repository, store, token := newPersistentConflictFixture(t)
	t.Cleanup(func() { _ = store.Close() })
	ledger, err := auditledger.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ledger.Close() })
	WithAuditLedger(ledger)(service)
	probe := &pathHistoryRepository{Repository: repository}
	service.repository = probe
	return pathHistoryFixture{historyFixture{repository, service.coordinator, service, token}, store, ledger, probe}
}

func (f pathHistoryFixture) publish(t *testing.T) {
	t.Helper()
	drainer, err := auditledger.NewDrainer(f.ledger, 32)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = drainer.Drain(t.Context(), f.store); err != nil {
		t.Fatal(err)
	}
}
func (f pathHistoryFixture) add(t *testing.T, id, name string) SaveResult {
	t.Helper()
	r, err := f.save(t.Context(), SaveRequest{Token: f.token, DocumentID: id, Path: name, CreateOnly: true, Kind: RevisionFormal, Content: []byte("identical")})
	if err != nil {
		t.Fatal(err)
	}
	return r
}
func (f pathHistoryFixture) move(t *testing.T, doc SaveResult, to string) {
	t.Helper()
	if _, err := f.service.Rename(t.Context(), f.token, doc.Document.DocumentID, to, &doc.Revision.RevisionID); err != nil {
		t.Fatal(err)
	}
}

func TestPathHistoryReusedNameDoesNotConveyIdentity(t *testing.T) {
	f := newPathHistory(t)
	const from = "东岸/读数.JSON"
	a := f.add(t, testDocumentOne, from)
	f.move(t, a, "待交/第一次.JSON")
	f.move(t, a, "交接/观测.JSON")
	b := f.add(t, testDocumentTwo, from)
	revised, err := f.save(t.Context(), SaveRequest{Token: f.token, DocumentID: testDocumentOne, ExpectedEffectiveRevision: &a.Revision.RevisionID, Kind: RevisionFormal, Content: []byte("new")})
	if err != nil {
		t.Fatal(err)
	}
	f.publish(t)
	before, root, anchor := f.service.List(), f.service.Root(), f.ledger.Anchor()
	f.probe.reads = 0
	current, err := f.service.QueryDocuments(DocumentQueryRequest{Logic: "and", Filters: []DocumentFilter{{Field: "displayName", Operator: "contains", Value: "读数"}}, Limit: 10})
	if err != nil || len(current.Documents) != 1 || current.Documents[0].DocumentID != b.Document.DocumentID || f.probe.reads != 0 {
		t.Fatal("ordinary search", current, err, f.probe.reads)
	}
	byOld, err := f.service.PathHistory(t.Context(), PathHistoryRequest{Keyword: "东岸\\读数.json"})
	if err != nil || byOld.Incomplete || len(byOld.Items) != 1 {
		t.Fatal("former path", byOld, err)
	}
	change := byOld.Items[0]
	if change.ChangeKind != "change" || change.DocumentID != testDocumentOne || change.PreviousPath != from || change.NextPath != "待交/第一次.JSON" || change.CurrentPath != "交接/观测.JSON" || change.EffectiveRevisionID != revised.Revision.RevisionID || change.ChangedAt.IsZero() {
		t.Fatal(change)
	}
	byDoc, err := f.service.PathHistory(t.Context(), PathHistoryRequest{DocumentID: testDocumentOne})
	if err != nil || byDoc.Incomplete || byDoc.NextCursor != "" || len(byDoc.Items) != 2 || byDoc.Items[0].PreviousPath != "待交/第一次.JSON" || !reflect.DeepEqual(byDoc.Items[1], change) {
		t.Fatal(byDoc, err)
	}
	none, err := f.service.PathHistory(t.Context(), PathHistoryRequest{DocumentID: testDocumentTwo})
	if err != nil || none.Incomplete || len(none.Items) != 0 {
		t.Fatal(none, err)
	}
	if !reflect.DeepEqual(before, f.service.List()) || root != f.service.Root() || anchor != f.ledger.Anchor() {
		t.Fatal("path query mutated data")
	}
	f.move(t, b, "留档/新件.JSON")
	f.publish(t)
	both, err := f.service.PathHistory(t.Context(), PathHistoryRequest{Keyword: "读数"})
	if err != nil || len(both.Items) != 2 || both.Items[0].DocumentID != testDocumentTwo || both.Items[1].DocumentID != testDocumentOne {
		t.Fatal(both, err)
	}
}

func TestPathHistoryObservesOnlyVerifiedPublications(t *testing.T) {
	f := newPathHistory(t)
	a := f.add(t, testDocumentOne, "旧址.txt")
	before := f.service.Root()
	f.publish(t)
	f.move(t, a, "现在.txt")
	query := PathHistoryRequest{Keyword: "旧址"}
	// A pending publication may not be reported as an empty history.
	if got, err := f.service.PathHistory(t.Context(), query); err == nil && !got.Incomplete {
		t.Fatal(got)
	}
	f.publish(t)
	f.probe.missing = before
	got, err := f.service.PathHistory(t.Context(), query)
	if err != nil || !got.Incomplete || len(got.Items) != 0 || got.NextCursor != "" {
		t.Fatal(got, err)
	}
	f.probe.missing = ""
	f.probe.onRead = func() { f.move(t, a, "再次移动.txt") }
	if _, err := f.service.PathHistory(t.Context(), query); !errors.Is(err, ErrDocumentCursorStale) {
		t.Fatal("stale reply", err)
	}
	f.publish(t)
	cancelCtx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := f.service.PathHistory(cancelCtx, query); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if _, err := f.service.Delete(t.Context(), f.token, testDocumentOne, &a.Revision.RevisionID); err != nil {
		t.Fatal(err)
	}
	f.publish(t)
	if res, err := f.service.PathHistory(t.Context(), query); err != nil || len(res.Items) != 0 || res.Incomplete {
		t.Fatal("retired document", res, err)
	}
	if _, err := f.service.PathHistory(t.Context(), PathHistoryRequest{DocumentID: testDocumentOne}); !errors.Is(err, ErrDocumentNotFound) {
		t.Fatal(err)
	}
}

func TestPathHistorySkipsContentOnlyPublications(t *testing.T) {
	f := newPathHistory(t)
	a := f.add(t, testDocumentOne, "旧称.txt")
	f.move(t, a, "新称.txt")
	other := f.add(t, testDocumentTwo, "补充.txt")
	for i := range 80 {
		next, err := f.save(t.Context(), SaveRequest{Token: f.token, DocumentID: testDocumentTwo, ExpectedEffectiveRevision: &other.Revision.RevisionID, Kind: RevisionFormal, Content: []byte(fmt.Sprint(i))})
		if err != nil {
			t.Fatal(err)
		}
		other = next
	}
	f.publish(t)
	f.probe.reads = 0
	result, err := f.service.PathHistory(t.Context(), PathHistoryRequest{Keyword: "旧称"})
	if err != nil || result.Incomplete || len(result.Items) != 1 || result.Items[0].PreviousPath != "旧称.txt" || result.NextCursor != "" {
		t.Fatal(result, err)
	}
	t.Logf("manifest reads for one move and 81 subsequent content publications: %d", f.probe.reads)
	if f.probe.reads > 18 {
		t.Fatal("unrelated newer content must not require walking every document tree", f.probe.reads)
	}
}

func TestPathHistoryPagingWithIdenticalNameAndChanges(t *testing.T) {
	f := newPathHistory(t)
	a := f.add(t, testDocumentOne, "交接0.txt")
	for n := 1; n <= 67; n++ {
		f.move(t, a, fmt.Sprintf("交接%d.txt", n))
	}
	f.publish(t)
	req := PathHistoryRequest{Keyword: "交接"}
	var count int
	var continuation string
	for pages := 0; pages < 10; pages++ {
		f.probe.reads = 0
		res, err := f.service.PathHistory(t.Context(), req)
		if err != nil || res.Incomplete || f.probe.reads > 32 {
			t.Fatal(res, err, f.probe.reads)
		}
		for _, v := range res.Items {
			if v.CurrentPath != "交接67.txt" || v.PreviousPath != fmt.Sprintf("交接%d.txt", 66-count) {
				t.Fatal("wrong page", count, v)
			}
			count++
		}
		if res.NextCursor == "" {
			break
		}
		if req.Cursor == res.NextCursor {
			t.Fatal("no progress")
		}
		req.Cursor = res.NextCursor
		continuation = req.Cursor
	}
	if count != 67 || continuation == "" {
		t.Fatal(count, continuation)
	}
	for _, q := range []PathHistoryRequest{{}, {DocumentID: "not-a-uuid"}, {DocumentID: testDocumentOne, Keyword: "?"}, {Keyword: "交接", Cursor: "?"}, {Keyword: "new", Cursor: continuation}} {
		if _, err := f.service.PathHistory(t.Context(), q); err == nil {
			t.Fatal("accepted", q)
		}
	}
	f.move(t, a, "最后.txt")
	f.publish(t)
	if _, err := f.service.PathHistory(t.Context(), req); !errors.Is(err, ErrDocumentCursorStale) {
		t.Fatal(err)
	}
}

func TestPathHistorySplitsOneMoveWithoutDroppingOrRepeatingDocuments(t *testing.T) {
	f := newPathHistory(t)
	var entries []MoveEntry
	for i := range 54 {
		id := fmt.Sprintf("22222222-2222-4222-8222-%012d", i)
		name := fmt.Sprintf("收件/%02d.json", i)
		doc := f.add(t, id, name)
		entries = append(entries, MoveEntry{DocumentID: id, ExpectedRevisionID: doc.Revision.RevisionID, ExpectedPath: name})
	}
	if err := f.service.Organize(t.Context(), f.token, "归档", entries); err != nil {
		t.Fatal(err)
	}
	f.publish(t)
	f.probe.opens = 0
	req := PathHistoryRequest{Keyword: "收件"}
	for page, size := range []int{50, 4} {
		result, err := f.service.PathHistory(t.Context(), req)
		if err != nil || result.Incomplete || len(result.Items) != size || (result.NextCursor == "") != (page == 1) {
			t.Fatal(page, len(result.Items), result.Incomplete, err)
		}
		for j, row := range result.Items {
			item := entries[50*page+j]
			if row.DocumentID != item.DocumentID || row.PreviousPath != item.ExpectedPath || row.CurrentPath != row.NextPath || row.EffectiveRevisionID != item.ExpectedRevisionID {
				t.Fatal(page, j, item, row)
			}
		}
		if page == 0 {
			checkDamagedBatchBoundary(t, f.service, "收件", result.NextCursor, entries[len(entries)-1].DocumentID, entries[3].DocumentID)
		}
		req.Cursor = result.NextCursor
	}
	if f.probe.opens != 0 {
		t.Fatal("path lookup opened file bodies", f.probe.opens)
	}
}

func checkDamagedBatchBoundary(t *testing.T, service *Service, keyword, cursor, last, wrong string) {
	t.Helper()
	data, err := base64.RawURLEncoding.DecodeString(cursor)
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		name string
		last any
	}{
		{"missing", nil}, {"null", nil}, {"empty", ""},
		{"outside batch", "22222222-2222-4222-8222-000000000059"},
		{"already at end", last},
		{"different matching item", wrong},
		{"invalid count", -1}, {"past the batch", 60},
	} {
		t.Run(test.name, func(t *testing.T) {
			var damaged map[string]any
			if err := json.Unmarshal(data, &damaged); err != nil {
				t.Fatal(err)
			}
			if offset, ok := test.last.(int); ok {
				damaged["BatchOffset"] = offset
			} else if test.name == "missing" {
				delete(damaged, "LastID")
			} else {
				damaged["LastID"] = test.last
			}
			raw, err := json.Marshal(damaged)
			if err != nil {
				t.Fatal(err)
			}
			req := PathHistoryRequest{Keyword: keyword, Cursor: base64.RawURLEncoding.EncodeToString(raw)}
			got, err := service.PathHistory(t.Context(), req)
			if !errors.Is(err, ErrDocumentQueryInvalid) {
				t.Fatalf("unexpected continuation: %d items, more=%v, incomplete=%v, err=%v", len(got.Items), got.NextCursor != "", got.Incomplete, err)
			}
		})
	}
}

func TestPathHistoryContinuesAcrossAuditWindowWithoutRepeatingTheBoundary(t *testing.T) {
	f := newPathHistory(t)
	a := f.add(t, testDocumentOne, "初稿.json")
	f.move(t, a, "发表.json")
	boundary := f.service.Root()
	f.move(t, a, "归档.json")
	for i := range 126 {
		if err := f.service.Organize(t.Context(), f.token, fmt.Sprintf("无关/%03d", i), nil); err != nil {
			t.Fatal(err)
		}
	}
	f.publish(t)
	request := PathHistoryRequest{DocumentID: testDocumentOne}
	page, err := f.service.PathHistory(t.Context(), request)
	if err != nil || page.Incomplete || len(page.Items) != 1 || page.Items[0].PreviousPath != "发表.json" || page.NextCursor == "" {
		t.Fatal("expected just the newer move and a continuation", page, err)
	}
	request.Cursor = page.NextCursor
	f.probe.missing = boundary
	if lost, err := f.service.PathHistory(t.Context(), request); err != nil || !lost.Incomplete || len(lost.Items) > 0 || lost.NextCursor != "" {
		t.Fatal(lost, err)
	}
	f.probe.missing = ""
	f.probe.failure = io.ErrUnexpectedEOF
	if _, err := f.service.PathHistory(t.Context(), request); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatal(err)
	}
	f.probe.failure = nil
	last, err := f.service.PathHistory(t.Context(), request)
	if err != nil || last.Incomplete || len(last.Items) != 1 || last.Items[0].PreviousPath != "初稿.json" || last.NextCursor != "" {
		t.Fatal(last, err)
	}
}

func TestPathHistoryRejectsWrongOrUnreadableRoot(t *testing.T) {
	f := newPathHistory(t)
	a := f.add(t, testDocumentOne, "旧/副本.txt")
	f.move(t, a, "收件/正本.txt")
	f.publish(t)
	query := PathHistoryRequest{Keyword: "副本"}
	for _, alter := range []func(*objectrepo.ManifestRecord){
		func(record *objectrepo.ManifestRecord) { record.Name = "snapshot-root" },
		func(record *objectrepo.ManifestRecord) { record.Payload = []byte("{}") },
		func(record *objectrepo.ManifestRecord) {
			var root rootPayload
			if err := json.Unmarshal(record.Payload, &root); err != nil {
				t.Fatal(err)
			}
			// A changed path cannot be substantiated by the same topology revision.
			root.Documents[0].TopologyRevision++
			raw, err := json.Marshal(root)
			if err != nil {
				t.Fatal(err)
			}
			record.Payload = raw
		},
	} {
		f.probe.alter = alter
		if out, err := f.service.PathHistory(t.Context(), query); !errors.Is(err, ErrStateCorrupt) || len(out.Items) != 0 {
			t.Fatal(out, err)
		}
	}
	f.probe.alter = nil
	f.probe.failure = io.ErrUnexpectedEOF
	if _, err := f.service.PathHistory(t.Context(), query); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatal(err)
	}
	f.probe.failure = nil
	if err := f.ledger.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.PathHistory(t.Context(), query); err == nil {
		t.Fatal("closed audit reported an empty history")
	}
	WithAuditLedger(nil)(f.service)
	if out, err := f.service.PathHistory(t.Context(), query); err != nil || !out.Incomplete || len(out.Items) > 0 {
		t.Fatal(out, err)
	}
}

func TestPathHistoryLegacyConflictEpochRequiresAContinuousPublication(t *testing.T) {
	for _, evidence := range []string{"committed", "no previous root", "different workspace", "unknown publication", "different head revision"} {
		t.Run(evidence, func(t *testing.T) {
			f := newPathHistory(t)
			a := f.add(t, testDocumentOne, "档案.json")
			previous := f.service.Root()
			f.move(t, a, "移交/档案.json")
			work := f.token.WorkspaceID
			// Legacy workspaces initially published under conflict:<workspace>.
			first := map[string]any{"type": "conflict.resolved", "workspaceId": work, "root": previous}
			second := map[string]any{"type": "fileHistory.headPublished", "workspaceId": work, "root": f.service.Root(), "previousRoot": previous, "headRevision": 2}
			switch evidence {
			case "no previous root":
				delete(second, "previousRoot")
			case "different workspace":
				first["workspaceId"] = "another workspace"
			case "unknown publication":
				second["type"] = "unknown"
			case "different head revision":
				second["headRevision"] = 1
			}
			for i, values := range []map[string]any{first, second} {
				raw, err := json.Marshal(values)
				if err != nil {
					t.Fatal(err)
				}
				id := fmt.Sprintf("synthetic-publication-%d", i)
				envelope, err := auditledger.NewEnvelope(id, "conflict:"+work, uint64(i+1), id, raw, time.Now().UTC())
				if err != nil {
					t.Fatal(err)
				}
				if _, err := f.ledger.Append(t.Context(), envelope); err != nil {
					t.Fatal(err)
				}
			}
			out, err := f.service.PathHistory(t.Context(), PathHistoryRequest{Keyword: "档案"})
			if err != nil {
				t.Fatal(err)
			}
			if evidence == "committed" {
				if out.Incomplete || len(out.Items) != 1 || out.Items[0].PreviousPath != "档案.json" {
					t.Fatal(out)
				}
			} else if !out.Incomplete || len(out.Items) != 0 || out.NextCursor != "" {
				t.Fatal(out)
			}
		})
	}
}

func TestPathHistoryAfterPublishedSnapshotRestore(t *testing.T) {
	for _, mode := range []string{"active", "deleted"} {
		t.Run(mode, func(t *testing.T) { verifyPathRestore(t, mode == "deleted") })
	}
}

func verifyPathRestore(t *testing.T, deleted bool) {
	f := newPathHistory(t)
	ctx := t.Context()
	a := f.add(t, testDocumentOne, "保修/收据.txt")
	root := f.service.Root()
	f.move(t, a, "电器/票据.txt")
	if deleted {
		if _, err := f.service.Delete(ctx, f.token, testDocumentOne, &a.Revision.RevisionID); err != nil {
			t.Fatal(err)
		}
	}
	f.publish(t)
	_, counters := f.coordinator.Current()
	staged, err := f.service.StageSnapshotRestore(ctx, writecoordinator.WriteIntent{
		Token: f.token, MutationRevision: counters.MutationRevision + 1,
	}, root)
	if err != nil {
		t.Fatal(err)
	}
	req := PathHistoryRequest{DocumentID: testDocumentOne}
	// Merely staging the candidate must never make its paths searchable.
	if deleted {
		if _, err := f.service.PathHistory(ctx, req); !errors.Is(err, ErrDocumentNotFound) {
			t.Fatal(err)
		}
	} else if res, err := f.service.PathHistory(ctx, req); err != nil || res.Incomplete || len(res.Items) != 1 || res.Items[0].CurrentPath != "电器/票据.txt" {
		t.Fatal(res, err)
	}
	if _, err := f.store.CompareAndSwapWithAudit(ctx, staged.PreviousHead, staged.NextHead, staged.Audit); err != nil {
		t.Fatal(err)
	}
	f.publish(t)
	reopened, err := OpenCurrent(ctx, f.probe, f.coordinator, f.store, WithAuditLedger(f.ledger))
	if err != nil {
		t.Fatal(err)
	}
	f.probe.opens = 0
	res, err := reopened.PathHistory(ctx, req)
	if err != nil || res.Incomplete || len(res.Items) != 2 || res.Items[0].CurrentPath != "保修/收据.txt" ||
		res.Items[0].PreviousPath != "电器/票据.txt" || res.Items[1].PreviousPath != "保修/收据.txt" ||
		res.Items[0].EffectiveRevisionID == a.Revision.RevisionID || f.probe.opens != 0 {
		t.Fatal(res, err, f.probe.opens)
	}
	kind := "snapshotRestore"
	if deleted {
		kind = "reactivation"
	}
	if res.Items[0].ChangeKind != kind || res.Items[1].ChangeKind != "change" {
		t.Fatal(res.Items)
	}
	found, err := reopened.PathHistory(ctx, PathHistoryRequest{Keyword: "电器/票据"})
	if err != nil || found.Incomplete || len(found.Items) != 1 || found.Items[0].DocumentID != testDocumentOne {
		t.Fatal(found, err)
	}
}

// Publish through the same head and audit boundary as a snapshot installer,
// then reopen so subsequent changes use the restored effective revision.
func (f *pathHistoryFixture) installSnapshot(t *testing.T, root objectrepo.ManifestID) time.Time {
	t.Helper()
	var publishedAt time.Time
	_, err := f.coordinator.Write(t.Context(), f.token, func(ctx context.Context, intent writecoordinator.WriteIntent) error {
		staged, err := f.service.StageSnapshotRestore(ctx, intent, root)
		if err != nil {
			return err
		}
		publishedAt = staged.Audit.OccurredAt
		_, err = f.store.CompareAndSwapWithAudit(ctx, staged.PreviousHead, staged.NextHead, staged.Audit)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	f.publish(t)
	f.service, err = OpenCurrent(t.Context(), f.probe, f.coordinator, f.store, WithAuditLedger(f.ledger))
	if err != nil {
		t.Fatal(err)
	}
	return publishedAt
}

func TestPathHistoryRestoringTombstoneKeepsLastActivePath(t *testing.T) {
	f := newPathHistory(t)
	ctx := t.Context()
	a := f.add(t, testDocumentOne, "原址.txt")
	deleted, err := f.service.Delete(ctx, f.token, testDocumentOne, &a.Revision.RevisionID)
	if err != nil {
		t.Fatal(err)
	}
	f.installSnapshot(t, a.Root)
	active, err := f.service.Inspect(testDocumentOne)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.Rename(ctx, f.token, testDocumentOne, "迁入.txt", &active.EffectiveRevisionID); err != nil {
		t.Fatal(err)
	}
	removedAt := f.installSnapshot(t, deleted.Root)
	f.installSnapshot(t, a.Root)
	current, err := f.service.Inspect(testDocumentOne)
	if err != nil {
		t.Fatal(err)
	}
	f.add(t, testDocumentTwo, "迁入.txt")
	f.publish(t)
	f.probe.opens = 0
	found, err := f.service.PathHistory(ctx, PathHistoryRequest{Keyword: "迁入"})
	if err != nil || found.Incomplete || len(found.Items) != 1 || found.NextCursor != "" {
		t.Fatal("last active path", found, err)
	}
	change := found.Items[0]
	if change.DocumentID != testDocumentOne || change.EffectiveRevisionID != current.EffectiveRevisionID ||
		change.PreviousPath != "迁入.txt" || change.NextPath != "原址.txt" || change.CurrentPath != "原址.txt" ||
		change.ChangeKind != "reactivation" || !change.ChangedAt.Equal(removedAt) {
		t.Fatal(change)
	}
	// The first removal and same-path restoration are distinct from the rename.
	all, err := f.service.PathHistory(ctx, PathHistoryRequest{DocumentID: testDocumentOne})
	if err != nil || all.Incomplete || len(all.Items) != 3 || !reflect.DeepEqual(all.Items[0], change) ||
		all.Items[1].ChangeKind != "change" || all.Items[1].PreviousPath != "原址.txt" || all.Items[1].NextPath != "迁入.txt" ||
		all.Items[2].ChangeKind != "reactivation" || all.Items[2].PreviousPath != "原址.txt" || all.Items[2].NextPath != "原址.txt" ||
		f.probe.opens != 0 {
		t.Fatal(all, err, f.probe.opens)
	}
}

func TestPathHistoryDoesNotPromoteTombstonePathAcrossPages(t *testing.T) {
	f := newPathHistory(t)
	ctx := t.Context()
	c := f.add(t, testDocumentOne, "登记.txt")
	// Only the other branch ever had this file active at the tombstone path.
	branch, err := Open(ctx, f.repository, f.coordinator, c.Root)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := branch.Rename(ctx, f.token, testDocumentOne, "仅墓碑.txt", &c.Revision.RevisionID); err != nil {
		t.Fatal(err)
	}
	deleted, err := branch.Delete(ctx, f.token, testDocumentOne, &c.Revision.RevisionID)
	if err != nil {
		t.Fatal(err)
	}
	f.move(t, c, "归档.txt")
	removedAt := f.installSnapshot(t, deleted.Root)
	f.installSnapshot(t, deleted.Root)
	// Put the active-to-deleted boundary just beyond the first audit window.
	for i := range 124 {
		if err := f.service.Organize(ctx, f.token, fmt.Sprintf("其他/%03d", i), nil); err != nil {
			t.Fatal(err)
		}
	}
	f.installSnapshot(t, c.Root)
	unproven, err := f.service.PathHistory(ctx, PathHistoryRequest{Keyword: "仅墓碑"})
	if err != nil || unproven.Incomplete || len(unproven.Items) != 0 {
		t.Fatal("invented former path", unproven, err)
	}
	found, err := f.service.PathHistory(ctx, PathHistoryRequest{Keyword: "归档"})
	if err != nil || found.Incomplete || len(found.Items) != 1 || !found.Items[0].ChangedAt.Equal(removedAt) ||
		found.Items[0].PreviousPath != "归档.txt" || found.Items[0].NextPath != "登记.txt" || found.Items[0].CurrentPath != "登记.txt" {
		t.Fatal("last active path before restoration at a third location", found, err)
	}
	restored, err := f.service.Inspect(testDocumentOne)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.Rename(ctx, f.token, testDocumentOne, "归档.txt", &restored.EffectiveRevisionID); err != nil {
		t.Fatal(err)
	}
	f.publish(t)
	f.probe.opens = 0
	f.probe.reads = 0
	req := PathHistoryRequest{DocumentID: testDocumentOne}
	page, err := f.service.PathHistory(ctx, req)
	if err != nil || page.Incomplete || page.NextCursor == "" || len(page.Items) != 1 ||
		page.Items[0].PreviousPath != "登记.txt" || page.Items[0].ChangeKind != "change" || f.probe.reads > 32 {
		t.Fatal("newer rename", page, err, f.probe.reads)
	}
	req.Cursor = page.NextCursor
	f.probe.reads = 0
	last, err := f.service.PathHistory(ctx, req)
	if err != nil || last.Incomplete || last.NextCursor != "" || len(last.Items) != 2 ||
		last.Items[0].ChangeKind != "reactivation" || !last.Items[0].ChangedAt.Equal(removedAt) ||
		last.Items[0].PreviousPath != "归档.txt" || last.Items[0].NextPath != "归档.txt" || last.Items[0].CurrentPath != "归档.txt" ||
		last.Items[1].ChangeKind != "change" || last.Items[1].PreviousPath != "登记.txt" || last.Items[1].NextPath != "归档.txt" ||
		f.probe.reads > 32 || f.probe.opens != 0 {
		t.Fatal("removal and original rename", last, err, f.probe.reads, f.probe.opens)
	}
}

func TestPathHistorySplitsSamePathReactivationsByDocument(t *testing.T) {
	f := newPathHistory(t)
	var ids []string
	for i := range 52 {
		id := fmt.Sprintf("22222222-2222-4222-8222-%012d", i)
		f.add(t, id, fmt.Sprintf("退回/%02d.txt", i))
		ids = append(ids, id)
	}
	active := f.service.Root()
	removedAt := f.installSnapshot(t, "")
	f.installSnapshot(t, active)
	f.probe.opens = 0
	req := PathHistoryRequest{Keyword: "退回"}
	for page, size := range []int{50, 2} {
		f.probe.reads = 0
		res, err := f.service.PathHistory(t.Context(), req)
		if err != nil || res.Incomplete || len(res.Items) != size || (res.NextCursor == "") != (page == 1) ||
			f.probe.reads > 32 || f.probe.opens != 0 {
			t.Fatal(page, res, err, f.probe.reads, f.probe.opens)
		}
		for i, item := range res.Items {
			if item.DocumentID != ids[50*page+i] || item.ChangeKind != "reactivation" || !item.ChangedAt.Equal(removedAt) ||
				item.PreviousPath != item.CurrentPath || item.NextPath != item.CurrentPath {
				t.Fatal(page, i, item)
			}
		}
		if page == 0 {
			checkDamagedBatchBoundary(t, f.service, "退回", res.NextCursor, ids[51], ids[50])
		}
		req.Cursor = res.NextCursor
	}

	// A more recent move contributes the first row of this page. Only 49
	// removals now fit. The resume point is within the older publication.
	doc, err := f.service.Inspect(ids[0])
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.Rename(t.Context(), f.token, ids[0], "已收/00.txt", &doc.EffectiveRevisionID); err != nil {
		t.Fatal(err)
	}
	f.publish(t)
	req.Cursor = ""
	mixed, err := f.service.PathHistory(t.Context(), req)
	if err != nil || mixed.Incomplete || len(mixed.Items) != 50 || mixed.Items[0].ChangeKind != "change" ||
		mixed.Items[49].DocumentID != ids[48] || mixed.NextCursor == "" {
		t.Fatalf("mixed page: %d rows, %v", len(mixed.Items), err)
	}
	checkDamagedBatchBoundary(t, f.service, "退回", mixed.NextCursor, ids[51], ids[49])
	req.Cursor = mixed.NextCursor
	f.probe.reads = 0
	last, err := f.service.PathHistory(t.Context(), req)
	if err != nil || last.Incomplete || len(last.Items) != 3 || last.NextCursor != "" || f.probe.reads > 32 || f.probe.opens != 0 {
		t.Fatal("mixed continuation", last, err, f.probe.reads, f.probe.opens)
	}
	for i, item := range last.Items {
		if item.DocumentID != ids[49+i] || item.ChangeKind != "reactivation" {
			t.Fatal("mixed order", i, item)
		}
	}
}

func TestPathHistoryKeepsMissingProbeIncompleteAfterNarrowing(t *testing.T) {
	f := newPathHistory(t)
	a := f.add(t, testDocumentOne, "草案.txt")
	f.move(t, a, "发布.txt")
	for i := range 4 {
		if err := f.service.Organize(t.Context(), f.token, fmt.Sprintf("目录/%d", i), nil); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			f.probe.missing = f.service.Root()
		}
	}
	f.publish(t)
	// R3 is missing, but R4 and R2 agree, and R1 -> R2 still proves the rename.
	res, err := f.service.PathHistory(t.Context(), PathHistoryRequest{Keyword: "草案"})
	if err != nil || !res.Incomplete || res.NextCursor != "" || len(res.Items) != 1 ||
		res.Items[0].PreviousPath != "草案.txt" || res.Items[0].NextPath != "发布.txt" {
		t.Fatal(res, err)
	}
}
