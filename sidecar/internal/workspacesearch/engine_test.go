package workspacesearch

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	contracts "github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
)

func TestSearchUsesLockedFTSNormalizesUnicodeAndSupportsCJK(t *testing.T) {
	engine := testEngine(t)
	ctx := context.Background()
	enabled, err := engine.FTS5Enabled(ctx)
	if err != nil || !enabled {
		t.Fatalf("FTS5Enabled() = %v, %v", enabled, err)
	}
	upsert(t, engine, source("record", "record-1", "rev-1", "ＦＵＳＳ", "Fuß quarterly report", true))
	upsert(t, engine, source("file", "doc-1", "rev-2", "项目报告", "离线数据工作台交付", true))

	latin := query(t, engine, request("fuss"))
	cjk := query(t, engine, request("数据工作台"))
	shortCJK := query(t, engine, request("数据"))

	if len(latin.Hits) != 1 || latin.Hits[0].CanonicalId != "record-1" {
		t.Fatalf("latin hits = %#v", latin.Hits)
	}
	if len(cjk.Hits) != 1 || cjk.Hits[0].CanonicalId != "doc-1" {
		t.Fatalf("CJK hits = %#v", cjk.Hits)
	}
	if len(shortCJK.Hits) != 1 || shortCJK.Hits[0].CanonicalId != "doc-1" {
		t.Fatalf("short CJK fallback hits = %#v", shortCJK.Hits)
	}
}

func TestSearchTreatsCanonicalUnicodeFormsAsEquivalentWithoutRewritingResults(
	t *testing.T,
) {
	engine := testEngine(t)
	originalTitles := map[string]string{
		"nfc": "Café 👩🏽‍💻",
		"nfd": "Cafe\u0301 👩🏽‍💻",
	}
	for canonicalID, title := range originalTitles {
		upsert(t, engine, source(
			"record",
			canonicalID,
			"rev-1",
			title,
			"body must not replace the matching title",
			true,
		))
	}

	for _, searchText := range []string{
		"Café 👩🏽‍💻",
		"Cafe\u0301 👩🏽‍💻",
	} {
		result := query(t, engine, request(searchText))
		if len(result.Hits) != len(originalTitles) {
			t.Fatalf("query %q hits = %#v", searchText, result.Hits)
		}
		hitsByID := make(map[string]contracts.SearchHit, len(result.Hits))
		for _, hit := range result.Hits {
			hitsByID[hit.CanonicalId] = hit
		}
		for canonicalID, originalTitle := range originalTitles {
			hit, found := hitsByID[canonicalID]
			if !found || hit.Title != originalTitle || hit.Snippet == nil ||
				*hit.Snippet != originalTitle {
				t.Fatalf(
					"query %q result %q = %#v",
					searchText,
					canonicalID,
					hit,
				)
			}
		}
	}
}

func TestSearchDistinguishesEmojiSequencesWithoutRewritingResults(t *testing.T) {
	engine := testEngine(t)
	originalTitles := map[string]string{
		"exact":      "Engineer 👩🏽‍💻",
		"other-tone": "Engineer 👩🏾‍💻",
		"no-joiner":  "Engineer 👩🏽💻",
	}
	for canonicalID, title := range originalTitles {
		upsert(t, engine, source(
			"record",
			canonicalID,
			"rev-1",
			title,
			"body must not replace the matching title",
			true,
		))
	}

	for canonicalID, searchText := range map[string]string{
		"exact":      "👩🏽‍💻",
		"other-tone": "👩🏾‍💻",
		"no-joiner":  "👩🏽💻",
	} {
		result := query(t, engine, request(searchText))
		if len(result.Hits) != 1 || result.Hits[0].CanonicalId != canonicalID {
			t.Fatalf("query %q hits = %#v", searchText, result.Hits)
		}
		hit := result.Hits[0]
		if hit.Title != originalTitles[canonicalID] || hit.Snippet == nil ||
			*hit.Snippet != originalTitles[canonicalID] {
			t.Fatalf("query %q result = %#v", searchText, hit)
		}
	}
}

func TestSearchMatchesAdjacentEmojiClustersWithoutMergingThem(t *testing.T) {
	engine := testEngine(t)
	for canonicalID, title := range map[string]string{
		"pair":      "Pair 😀😁",
		"zwj":       "Engineer 👩🏽‍💻",
		"no-joiner": "Engineer 👩🏽💻",
	} {
		upsert(t, engine, source("record", canonicalID, "rev-1", title, "body", true))
	}

	for searchText, canonicalID := range map[string]string{
		"😀":    "pair",
		"😁":    "pair",
		"😀😁":   "pair",
		"👩🏽‍💻": "zwj",
		"👩🏽💻":  "no-joiner",
	} {
		result := query(t, engine, request(searchText))
		if len(result.Hits) != 1 || result.Hits[0].CanonicalId != canonicalID {
			t.Fatalf("query %q hits = %#v", searchText, result.Hits)
		}
	}
}

func TestSearchDistinguishesAtomicSymbolsInEmojiOnlyAndMixedText(t *testing.T) {
	engine := testEngine(t)
	for canonicalID, title := range map[string]string{
		"mixed-exact":    "数据 Engineer 👩",
		"mixed-modified": "数据 Engineer 👩🏽",
		"emoji-only":     "👨🏻‍🚀",
		"literal-token":  "数据 vtsymf09f91a9",
	} {
		upsert(t, engine, source(
			"record", canonicalID, "rev-1", title,
			"body must not replace the matching title", true,
		))
	}

	for name, test := range map[string]struct {
		query, canonicalID, title string
	}{
		"mixed": {
			query: "数据 Engineer 👩", canonicalID: "mixed-exact",
			title: "数据 Engineer 👩",
		},
		"emoji-only": {
			query: "👨🏻‍🚀", canonicalID: "emoji-only", title: "👨🏻‍🚀",
		},
		"emoji reserved prefix": {
			query: "👩", canonicalID: "mixed-exact", title: "数据 Engineer 👩",
		},
		"literal reserved prefix": {
			query: "vtsymf09f91a9", canonicalID: "literal-token",
			title: "数据 vtsymf09f91a9",
		},
	} {
		t.Run(name, func(t *testing.T) {
			result := query(t, engine, request(test.query))
			if len(result.Hits) != 1 || result.Hits[0].CanonicalId != test.canonicalID {
				t.Fatalf("query %q hits = %#v", test.query, result.Hits)
			}
			hit := result.Hits[0]
			if hit.Title != test.title || hit.Snippet == nil || *hit.Snippet != test.title {
				t.Fatalf("query %q result = %#v", test.query, hit)
			}
		})
	}
}

func TestSearchPreservesEmojiCodepointsBeforeLexicalNormalization(t *testing.T) {
	engine := testEngine(t)
	const englandFlag = "🏴\U000e0067\U000e0062\U000e0065\U000e006e\U000e0067\U000e007f"
	for canonicalID, title := range map[string]string{
		"information-emoji": "Info ℹ️",
		"letter-with-vs":    "Info i️",
		"wavy-dash":         "Mark 〰️",
		"part-alternation":  "Mark 〽️",
		"emoji-heart":       "Heart ♥️",
		"text-heart":        "Heart ♥︎",
		"keycap":            "Count 1️⃣",
		"digit-with-vs":     "Count 1️",
		"regional-flag":     "Flag 🇨🇳",
		"regional-symbol":   "Flag 🇨",
		"tagged-flag":       "Flag " + englandFlag,
		"black-flag":        "Flag 🏴",
	} {
		upsert(t, engine, source("record", canonicalID, "rev-1", title, "body", true))
	}

	for canonicalID, searchText := range map[string]string{
		"information-emoji": "ℹ️",
		"letter-with-vs":    "i️",
		"wavy-dash":         "〰️",
		"part-alternation":  "〽️",
		"emoji-heart":       "♥️",
		"text-heart":        "♥︎",
		"keycap":            "1️⃣",
		"digit-with-vs":     "1️",
		"regional-flag":     "🇨🇳",
		"regional-symbol":   "🇨",
		"tagged-flag":       englandFlag,
		"black-flag":        "🏴",
	} {
		result := query(t, engine, request(searchText))
		if len(result.Hits) != 1 || result.Hits[0].CanonicalId != canonicalID {
			t.Fatalf("query %q hits = %#v", searchText, result.Hits)
		}
	}
}

func TestSearchFiltersHistoryPaginationAndStaleCursor(t *testing.T) {
	engine := testEngine(t)
	upsert(t, engine, source("file", "doc-1", "rev-1", "Report old", "alpha", true))
	upsert(t, engine, source("file", "doc-1", "rev-2", "Report current", "alpha", true))
	second := source("attachment", "att-1", "rev-3", "Attachment", "alpha", true)
	mime := "application/pdf"
	second.MIMEType = &mime
	upsert(t, engine, second)

	currentRequest := request("alpha")
	currentRequest.Limit = 1
	currentRequest.Filters = []contracts.SearchFilter{{
		Field: "kind", Operator: "eq", Value: "file",
	}}
	current := query(t, engine, currentRequest)
	if len(current.Hits) != 1 || current.Hits[0].SourceRevision != "rev-2" || current.NextCursor != nil {
		t.Fatalf("current result = %#v", current)
	}
	historyRequest := request("alpha")
	historyRequest.Scope = "history"
	historyRequest.Limit = 1
	history := query(t, engine, historyRequest)
	if history.NextCursor == nil {
		t.Fatal("history query did not return a cursor")
	}
	historyRequest.Cursor = history.NextCursor
	secondPage := query(t, engine, historyRequest)
	if len(secondPage.Hits) != 1 {
		t.Fatalf("second page = %#v", secondPage)
	}
	upsert(t, engine, source("record", "record-2", "rev-4", "New", "alpha", true))
	if _, err := engine.Query(context.Background(), historyRequest); err == nil || err.Error() != "workspace_search.cursor_stale" {
		t.Fatalf("stale cursor error = %v", err)
	}
}

func TestSearchRejectsMalformedAndTamperedCursorsWithoutOpeningAResult(t *testing.T) {
	engine := testEngine(t)
	upsert(t, engine, source("record", "one", "rev-1", "One", "alpha", true))
	upsert(t, engine, source("record", "two", "rev-1", "Two", "alpha", true))
	value := request("alpha")
	value.Limit = 1
	first := query(t, engine, value)
	if first.NextCursor == nil {
		t.Fatal("first page did not return a cursor")
	}
	valid := *first.NextCursor
	for _, cursor := range []string{"%", valid[:len(valid)-1] + "A"} {
		value.Cursor = &cursor
		if _, err := engine.Query(context.Background(), value); err == nil ||
			PublicErrorCode(err) != "workspace_search.cursor_stale" {
			t.Fatalf("cursor %q error = %v", cursor, err)
		}
	}
}

func TestSearchHandlesLongSnippetsHistoricalRowsAndClosedStorage(t *testing.T) {
	engine := testEngine(t)
	value := source(
		"record", "history", "rev-1", "Historical",
		strings.Repeat("prefix ", 45)+"needle", false,
	)
	upsert(t, engine, value)
	search := request("needle")
	search.Scope = "history"
	result := query(t, engine, search)
	if len(result.Hits) != 1 || result.Hits[0].Snippet == nil ||
		!strings.HasPrefix(*result.Hits[0].Snippet, "…") ||
		!strings.HasSuffix(*result.Hits[0].Snippet, "needle") {
		t.Fatalf("long snippet result = %#v", result)
	}

	if code := PublicErrorCode(errors.New("private storage detail")); code != "workspace_search.internal_failed" {
		t.Fatalf("generic public error code = %q", code)
	}
	if err := engine.Close(); err != nil {
		t.Fatal(err)
	}
	if err := engine.Upsert(context.Background(), value); err == nil {
		t.Fatal("upsert on closed storage unexpectedly succeeded")
	}
	if err := engine.Invalidate(context.Background()); err == nil {
		t.Fatal("invalidate on closed storage unexpectedly succeeded")
	}
	if _, err := engine.Status(context.Background()); err == nil {
		t.Fatal("status on closed storage unexpectedly succeeded")
	}
	if _, err := engine.Query(context.Background(), search); err == nil {
		t.Fatal("query on closed storage unexpectedly succeeded")
	}
}

func TestSearchSnippetKeepsOriginalMatchAndBoundsContext(t *testing.T) {
	prefix := strings.Repeat("背景材料 ", 100)
	suffix := strings.Repeat(" 后续说明", 100)
	for _, tc := range []struct{ body, term, match string }{
		{prefix + "实际命中" + suffix, "实际命中", "实际命中"},
		{prefix + "Quarterly Report" + suffix, "quarterly report", "Quarterly Report"},
		{prefix + "Ｆｕß" + suffix, "fuss", "Ｆｕß"},
		{prefix + "👩🏽‍💻" + suffix, "👩🏽‍💻", "👩🏽‍💻"},
		{prefix + "first\r\n  second" + suffix, "first second", "first second"},
	} {
		t.Run(tc.term, func(t *testing.T) {
			got := makeSnippet("Document", tc.body, tc.term)
			if !strings.Contains(got, tc.match) || !strings.HasPrefix(got, "…") ||
				!strings.HasSuffix(got, "…") || !utf8.ValidString(got) || utf8.RuneCountInString(got) > 242 {
				t.Fatalf("snippet lost its original match or context: %q", got)
			}
		})
	}
}

func TestSearchSnippetShowsOriginalContextForAlternativeFTSMatches(t *testing.T) {
	short := strings.Repeat("前", 60) + " Report\t summary "
	if got := makeSnippet("Cover", short, "report summary"); got != strings.TrimSpace(strings.Replace(short, "\t ", " ", 1)) {
		t.Fatalf("unexpected short snippet %q", got)
	}
	// The FTS tokenizer ignores punctuation. Fall back to a bounded readable
	// excerpt if the original phrase cannot be located in the source text.
	body := "Annual-report " + strings.Repeat("负", 600)
	if got := makeSnippet("Cover", body, "annual report"); got != string([]rune(body)[:240])+"…" {
		t.Fatalf("unexpected punctuation fallback %q", got)
	}
	if got := makeSnippet("Cover", strings.Repeat("a", 362)+" FOO", "foo"); !strings.HasSuffix(got, " FOO") {
		t.Fatalf("last partial window lost match %q", got)
	}
}

func BenchmarkSearchSnippet(b *testing.B) {
	body := strings.Repeat("项目说明 annual report ", 32000) + "needle"
	b.ReportAllocs()
	for b.Loop() {
		makeSnippet("Report", body, "needle")
	}
}

func TestSearchExtensionFiltersIncludeManagedAttachments(t *testing.T) {
	engine := testEngine(t)
	upsert(t, engine, source("attachment", "receipt", "v1", "invoice.V2.PDF", "receipt", true))
	upsert(t, engine, source("attachment", "note", "v1", "invoice.txt", "note", true))
	for _, operator := range []string{"eq", "contains"} {
		search := request("invoice")
		search.Filters = []contracts.SearchFilter{{Field: "extension", Operator: operator, Value: ".PDF"}}
		if hits := query(t, engine, search).Hits; len(hits) != 1 || hits[0].CanonicalId != "receipt" {
			t.Fatalf("%s extension hits = %#v", operator, hits)
		}
	}
}

func TestSearchRevisionFiltersAndSortUseInstants(t *testing.T) {
	engine := testEngine(t)
	for id, timestamp := range map[string]string{
		"first":  "2026-08-12T00:00:00Z",
		"second": "2026-08-12T00:00:00.000000001Z",
		"third":  "2026-08-12T00:00:00.12Z",
	} {
		doc := source("file", id, "rev-1", "Quarterly", "report", true)
		doc.RevisionTime = timestamp
		upsert(t, engine, doc)
	}
	search := request("report")
	search.Sorts = []contracts.SearchSort{{Field: "revisionTime", Direction: "asc"}}
	hits := query(t, engine, search).Hits
	if len(hits) != 3 || hits[0].CanonicalId != "first" || hits[1].CanonicalId != "second" ||
		hits[2].CanonicalId != "third" {
		t.Fatalf("revision order = %#v", hits)
	}
	for _, tc := range []struct{ operator, value, want string }{
		{"after", "2026-08-12T00:00:00.000000001Z", "third"},
		{"before", "2026-08-12T08:00:00.000000001+08:00", "first"},
		{"eq", "2026-08-12T00:00:00.000Z", "first"},
	} {
		search.Filters = []contracts.SearchFilter{{Field: "revisionTime", Operator: tc.operator, Value: tc.value}}
		hits := query(t, engine, search).Hits
		if len(hits) != 1 || hits[0].CanonicalId != tc.want {
			t.Fatalf("%s %s returned %#v", tc.operator, tc.value, hits)
		}
	}
}

func TestSearchCloseCheckpointsWALAndReleasesStorage(t *testing.T) {
	parent := t.TempDir()
	path := filepath.Join(parent, "workspace-search.db")
	engine, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	upsert(t, engine, source("record", "record-1", "rev-1", "Record", "alpha", true))

	for _, suffix := range []string{"-wal", "-shm"} {
		if _, err := os.Stat(path + suffix); err != nil {
			t.Fatalf("expected open WAL sidecar %q: %v", suffix, err)
		}
	}
	if err := engine.Close(); err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{"-wal", "-shm"} {
		if _, err := os.Stat(path + suffix); !os.IsNotExist(err) {
			t.Fatalf("WAL sidecar %q remains after close: %v", suffix, err)
		}
	}
	if err := engine.Close(); err != nil {
		t.Fatalf("repeated close: %v", err)
	}
	var nilEngine *Engine
	if err := nilEngine.Close(); err != nil {
		t.Fatalf("nil close: %v", err)
	}
	if err := os.RemoveAll(parent); err != nil {
		t.Fatalf("remove closed storage: %v", err)
	}
}

func TestSearchCloseReportsBusyCheckpointAndStillCloses(t *testing.T) {
	path := filepath.Join(t.TempDir(), "workspace-search.db")
	engine, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	upsert(t, engine, source("record", "before", "rev-1", "Before", "alpha", true))
	reader, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { reader.Close() })
	tx, err := reader.BeginTx(context.Background(), &sql.TxOptions{ReadOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { tx.Rollback() })
	var count int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM search_documents`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	upsert(t, engine, source("record", "after", "rev-1", "After", "beta", true))

	closeErr := engine.Close()
	if closeErr == nil || !strings.Contains(closeErr.Error(), "workspace_search.checkpoint_busy") {
		t.Fatalf("close error = %v", closeErr)
	}
	if _, err := engine.Status(context.Background()); err == nil {
		t.Fatal("status after busy checkpoint close unexpectedly succeeded")
	}
}

func TestSearchCloseIsConcurrentSafe(t *testing.T) {
	parent := t.TempDir()
	engine, err := Open(filepath.Join(parent, "workspace-search.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { engine.Close() })
	upsert(t, engine, source("record", "record-1", "rev-1", "Record", "alpha", true))
	start := make(chan struct{})
	var group sync.WaitGroup
	group.Add(3)
	var closeErr error
	for _, operation := range []func(){
		func() { closeErr = engine.Close() },
		func() { _, _ = engine.Status(context.Background()) },
		func() { _, _ = engine.Query(context.Background(), request("alpha")) },
	} {
		go func() {
			defer group.Done()
			<-start
			operation()
		}()
	}
	close(start)
	group.Wait()
	if repeated := engine.Close(); repeated != closeErr {
		t.Fatalf("repeated close error = %v, want cached %v", repeated, closeErr)
	}
	if err := os.RemoveAll(parent); err != nil {
		t.Fatalf("remove concurrently closed storage: %v", err)
	}
}

func TestSearchRejectsUnknownFilterAndDoesNotInterpretFTSSyntax(t *testing.T) {
	engine := testEngine(t)
	upsert(t, engine, source("record", "record-1", "rev-1", "Literal", "alpha OR beta", true))
	result := query(t, engine, request("alpha OR beta"))
	if len(result.Hits) != 1 {
		t.Fatalf("quoted query hits = %#v", result.Hits)
	}
	invalid := request("alpha")
	invalid.Filters = []contracts.SearchFilter{{Field: "rawSql", Operator: "eq", Value: "1"}}
	if _, err := engine.Query(context.Background(), invalid); err == nil || err.Error() != "workspace_search.filter_invalid" {
		t.Fatalf("invalid filter error = %v", err)
	}
}

func TestSearchRejectsFilterOperatorAndValueTypeMismatches(t *testing.T) {
	engine := testEngine(t)
	for _, filter := range []contracts.SearchFilter{
		{Field: "sizeBytes", Operator: "contains", Value: "10"},
		{Field: "sizeBytes", Operator: "gte", Value: "10"},
		{Field: "revisionTime", Operator: "after", Value: true},
		{Field: "revisionTime", Operator: "after", Value: "not-a-date"},
		{Field: "kind", Operator: "eq", Value: "unknown"},
		{Field: "tableId", Operator: "gt", Value: "table-1"},
		{Field: "status", Operator: "contains", Value: nil},
	} {
		request := request("alpha")
		request.Filters = []contracts.SearchFilter{filter}
		if _, err := engine.Query(context.Background(), request); err == nil ||
			err.Error() != "workspace_search.filter_invalid" {
			t.Fatalf("filter %#v error = %v", filter, err)
		}
	}
}

func TestSearchStorageFaultsMapToStablePublicCodes(t *testing.T) {
	t.Run("corrupt", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "corrupt.db")
		if err := os.WriteFile(path, []byte("not a sqlite database"), 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := Open(path)
		if err == nil || PublicErrorCode(err) != "workspace_search.corrupt" {
			t.Fatalf("error = %v, code = %s", err, PublicErrorCode(err))
		}
	})

	t.Run("busy", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "busy.db")
		engine, err := Open(path)
		if err != nil {
			t.Fatal(err)
		}
		defer engine.Close()
		locker, err := sql.Open("sqlite", path)
		if err != nil {
			t.Fatal(err)
		}
		locker.SetMaxOpenConns(1)
		defer locker.Close()
		if _, err := locker.Exec(`PRAGMA busy_timeout=10; BEGIN IMMEDIATE`); err != nil {
			t.Fatal(err)
		}
		defer locker.Exec(`ROLLBACK`)
		err = engine.Upsert(
			context.Background(),
			source("record", "record-1", "revision-1", "Busy", "alpha", true),
		)
		if err == nil || PublicErrorCode(err) != "workspace_search.busy" {
			t.Fatalf("error = %v, code = %s", err, PublicErrorCode(err))
		}
	})

	t.Run("full", func(t *testing.T) {
		engine := testEngine(t)
		var pages int
		if err := engine.db.QueryRow(`PRAGMA page_count`).Scan(&pages); err != nil {
			t.Fatal(err)
		}
		if _, err := engine.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
			t.Fatal(err)
		}
		if _, err := engine.db.Exec(`PRAGMA max_page_count=` + fmt.Sprint(pages)); err != nil {
			t.Fatal(err)
		}
		value := source("record", "record-large", "revision-1", "Full", strings.Repeat("x", 1<<20), true)
		err := engine.Upsert(context.Background(), value)
		if err == nil || PublicErrorCode(err) != "workspace_search.disk_full" {
			t.Fatalf("error = %v, code = %s", err, PublicErrorCode(err))
		}
	})
}

func TestOpenMigratesLegacySearchProjectionOnceAndPreservesCorpus(t *testing.T) {
	path := filepath.Join(t.TempDir(), "legacy.db")
	createLegacySearchDatabase(t, path, legacySearchDatabaseOptions{includeDisplayText: true})

	engine, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { engine.Close() })
	for canonicalID, searchText := range map[string]string{
		"legacy-zwj":       "👩🏽‍💻",
		"legacy-no-joiner": "👩🏽💻",
	} {
		result := query(t, engine, request(searchText))
		if result.Generation != 8 || len(result.Hits) != 1 ||
			result.Hits[0].CanonicalId != canonicalID {
			t.Fatalf("query %q result = %#v", searchText, result)
		}
		wantTitle := map[string]string{
			"legacy-zwj": "Legacy 👩🏽‍💻", "legacy-no-joiner": "Legacy 👩🏽💻",
		}[canonicalID]
		hit := result.Hits[0]
		if hit.Title != wantTitle || hit.Snippet == nil || *hit.Snippet != wantTitle {
			t.Fatalf("query %q hit = %#v", searchText, hit)
		}
	}
	bodyResult := query(t, engine, request("legacy body"))
	if len(bodyResult.Hits) != 2 {
		t.Fatalf("legacy body result = %#v", bodyResult)
	}
	for _, hit := range bodyResult.Hits {
		if hit.Snippet == nil || *hit.Snippet != "legacy body" {
			t.Fatalf("legacy body hit = %#v", hit)
		}
	}
	if err := engine.Close(); err != nil {
		t.Fatal(err)
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	result := query(t, reopened, request("👩🏽‍💻"))
	if result.Generation != 8 || len(result.Hits) != 1 ||
		result.Hits[0].CanonicalId != "legacy-zwj" {
		t.Fatalf("idempotent reopen result = %#v", result)
	}
}

func TestOpenMigratesLegacySearchSchemaWithoutDisplayText(t *testing.T) {
	path := filepath.Join(t.TempDir(), "legacy-without-display.db")
	createLegacySearchDatabase(t, path, legacySearchDatabaseOptions{})

	engine, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { engine.Close() })
	result := query(t, engine, request("👩🏽‍💻"))
	if result.Generation != 8 || len(result.Hits) != 1 ||
		result.Hits[0].CanonicalId != "legacy-zwj" {
		t.Fatalf("migrated result = %#v", result)
	}
	hit := result.Hits[0]
	if hit.Title != "Legacy 👩🏽‍💻" || hit.Snippet == nil ||
		*hit.Snippet != "Legacy 👩🏽‍💻" {
		t.Fatalf("migrated hit = %#v", hit)
	}
	if bodyResult := query(t, engine, request("legacy body")); len(bodyResult.Hits) != 0 {
		t.Fatalf("missing legacy display body was recovered from derived text: %#v", bodyResult)
	}
	if err := engine.Close(); err != nil {
		t.Fatal(err)
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	result = query(t, reopened, request("👩🏽‍💻"))
	if result.Generation != 8 || len(result.Hits) != 1 ||
		result.Hits[0].CanonicalId != "legacy-zwj" {
		t.Fatalf("idempotent reopen result = %#v", result)
	}
}

func TestOpenRollsBackFailedLegacySearchProjectionMigration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "legacy-blocked.db")
	createLegacySearchDatabase(t, path, legacySearchDatabaseOptions{
		includeDisplayText: true,
		blockMigration:     true,
	})

	if engine, err := Open(path); err == nil {
		engine.Close()
		t.Fatal("blocked legacy migration unexpectedly succeeded")
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	var projectedColumns int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM pragma_table_info('search_documents') WHERE name='projected_title'`,
	).Scan(&projectedColumns); err != nil {
		db.Close()
		t.Fatal(err)
	}
	var projectionVersions int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM search_meta WHERE key='projection_schema_version'`,
	).Scan(&projectionVersions); err != nil {
		db.Close()
		t.Fatal(err)
	}
	var generation string
	if err := db.QueryRow(
		`SELECT value FROM search_meta WHERE key='generation'`,
	).Scan(&generation); err != nil {
		db.Close()
		t.Fatal(err)
	}
	if projectedColumns != 0 || projectionVersions != 0 || generation != "7" {
		db.Close()
		t.Fatalf(
			"partial migration: projected columns=%d versions=%d generation=%q",
			projectedColumns, projectionVersions, generation,
		)
	}
	if _, err := db.Exec(`DROP TRIGGER block_projection_migration`); err != nil {
		db.Close()
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	engine, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer engine.Close()
	result := query(t, engine, request("👩🏽‍💻"))
	if result.Generation != 8 || len(result.Hits) != 1 ||
		result.Hits[0].CanonicalId != "legacy-zwj" {
		t.Fatalf("retried migration result = %#v", result)
	}
}

func TestOpenMigratesV2OnlyWhenAttachmentExtensionsAreMissing(t *testing.T) {
	for _, kind := range []string{"file", "attachment"} {
		t.Run(kind, func(t *testing.T) {
			dbPath := filepath.Join(t.TempDir(), "v2.db")
			engine, err := Open(dbPath)
			if err != nil {
				t.Fatal(err)
			}
			doc := source(kind, "receipt", "rev1", "receipt.PDF", "payment", true)
			upsert(t, engine, doc)
			if err := engine.Close(); err != nil {
				t.Fatal(err)
			}
			execSearchDatabaseStatements(t, dbPath,
				`UPDATE search_meta SET value='2' WHERE key='projection_schema_version'`,
				`UPDATE search_documents SET extension=NULL`,
			)
			migrated, err := Open(dbPath)
			if err != nil {
				t.Fatal(err)
			}
			defer migrated.Close()
			ctx := context.Background()
			state, err := migrated.ProjectionSnapshot(ctx)
			if err != nil || state.Generation != 1 || state.RebuildRequired != (kind == "attachment") {
				t.Fatalf("upgraded index state = %#v, %v", state, err)
			}
			if state.RebuildRequired {
				if err := migrated.Rebuild(ctx, []SourceDocument{doc}); err != nil {
					t.Fatal(err)
				}
				search := request("payment")
				search.Filters = []contracts.SearchFilter{{Field: "extension", Operator: "eq", Value: "pdf"}}
				if hits := query(t, migrated, search).Hits; len(hits) != 1 {
					t.Fatalf("attachment missing after migration: %#v", hits)
				}
			}
		})
	}
}

func TestOpenMigratesV1ExtractionCorpusToRebuildRequired(t *testing.T) {
	path := filepath.Join(t.TempDir(), "v1-extraction.db")
	engine, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := engine.Close(); err != nil {
		t.Fatal(err)
	}
	execSearchDatabaseStatements(t, path,
		`UPDATE search_meta SET value='1' WHERE key='projection_schema_version'`,
		`INSERT INTO search_documents(
			hit_id,kind,canonical_id,title,display_text,projected_title,normalized_text,
			source_revision,revision_time,status,is_current,metadata_json,open_target_json
		) VALUES (
			'file:doc-1:rev-1','file','doc-1','合同正文','合同 编 号 broken v1 text',
			'合同 编 号 broken v1 text','合同 编 号 broken v1 text',
			'rev-1','2026-08-12T00:00:00Z','indexed',1,'[]','{}')`,
	)

	migrated, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { migrated.Close() })
	status, err := migrated.Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if status.State != "degraded" || status.ErrorCode == nil ||
		*status.ErrorCode != RestoreRebuildRequiredCode {
		t.Fatalf("migrated status = %#v", status)
	}
	if _, err := migrated.Query(
		context.Background(), request("合同"),
	); err == nil || !strings.Contains(err.Error(), RestoreRebuildRequiredCode) {
		t.Fatalf("stale v1 body stayed queryable: %v", err)
	}

	// The projection worker clears the flag by promoting a full rebuild that
	// re-derives file bodies with the current extraction semantics.
	if err := migrated.Rebuild(context.Background(), []SourceDocument{
		{
			Kind: "file", CanonicalID: "doc-1", SourceRevision: "rev-2",
			Title: "合同正文", Body: "合同编号 VT-2026", RevisionTime: "2026-09-12T00:00:00Z",
			Status: "indexed", Current: true,
			Metadata: []contracts.SearchMetadataItem{}, OpenTarget: contracts.SearchOpenTarget{Kind: "file"},
		},
	}); err != nil {
		t.Fatal(err)
	}
	result := query(t, migrated, request("合同编号"))
	if len(result.Hits) != 1 || result.Hits[0].SourceRevision != "rev-2" {
		t.Fatalf("rebuilt corpus hits = %#v", result.Hits)
	}
	if broken := query(t, migrated, request("broken")); len(broken.Hits) != 0 {
		t.Fatalf("v1-era body survived the rebuild: %#v", broken.Hits)
	}

	// Idempotent reopen keeps the promoted schema without re-invalidating.
	if err := migrated.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	reopenedStatus, err := reopened.Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if reopenedStatus.State != "ready" {
		t.Fatalf("reopened status = %#v", reopenedStatus)
	}
}

func TestOpenRejectsIncompatibleProjectionSchemas(t *testing.T) {
	for name, test := range map[string]struct {
		statements []string
		want       string
	}{
		"malformed version": {
			statements: []string{
				`CREATE TABLE search_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
				`INSERT INTO search_meta(key,value) VALUES
					('generation','0'),('projection_schema_version','invalid')`,
			},
			want: "workspace_search.projection_schema_corrupt",
		},
		"unsupported version": {
			statements: []string{
				`CREATE TABLE search_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
				`INSERT INTO search_meta(key,value) VALUES
					('generation','0'),('projection_schema_version','` +
					strconv.Itoa(searchProjectionSchemaVersion+1) + `')`,
			},
			want: "workspace_search.projection_schema_unsupported",
		},
		"current version missing projection column": {
			statements: []string{
				`CREATE TABLE search_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
				`INSERT INTO search_meta(key,value) VALUES
					('generation','0'),('projection_schema_version','` +
					strconv.Itoa(searchProjectionSchemaVersion) + `')`,
				`CREATE TABLE search_documents (
					rowid INTEGER PRIMARY KEY,
					kind TEXT NOT NULL,
					canonical_id TEXT NOT NULL,
					display_text TEXT NOT NULL DEFAULT '',
					is_current INTEGER NOT NULL
				)`,
			},
			want: "workspace_search.projection_schema_corrupt",
		},
		"metadata missing value column": {
			statements: []string{`CREATE TABLE search_meta (key TEXT PRIMARY KEY)`},
		},
	} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "incompatible.db")
			execSearchDatabaseStatements(t, path, test.statements...)
			engine, err := Open(path)
			if engine != nil {
				engine.Close()
				t.Fatal("incompatible projection schema unexpectedly opened")
			}
			if err == nil {
				t.Fatal("incompatible projection schema did not return an error")
			}
			if test.want != "" && !strings.Contains(err.Error(), test.want) {
				t.Fatalf("Open() error = %v, want containing %q", err, test.want)
			}
		})
	}
}

func TestOpenRollsBackCorruptLegacyProjectionState(t *testing.T) {
	t.Run("legacy FTS name belongs to a view", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "wrong-fts-kind.db")
		createLegacySearchDatabase(t, path, legacySearchDatabaseOptions{includeDisplayText: true})
		execSearchDatabaseStatements(t, path,
			`DROP TABLE search_terms`,
			`CREATE VIEW search_terms AS SELECT 'legacy' AS title, 'legacy' AS normalized_text`,
		)
		if engine, err := Open(path); err == nil {
			engine.Close()
			t.Fatal("legacy FTS view unexpectedly migrated")
		}
		assertLegacyProjectionState(t, path, 0, 0, "7")
	})

	t.Run("generation cannot be invalidated", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "blocked-generation.db")
		createLegacySearchDatabase(t, path, legacySearchDatabaseOptions{includeDisplayText: true})
		execSearchDatabaseStatements(t, path, `CREATE TRIGGER block_generation_migration
			BEFORE UPDATE OF value ON search_meta
			WHEN old.key='generation' BEGIN
				SELECT RAISE(ABORT, 'blocked generation migration');
			END`)
		if engine, err := Open(path); err == nil {
			engine.Close()
			t.Fatal("migration without cursor invalidation unexpectedly succeeded")
		}
		assertLegacyProjectionState(t, path, 0, 0, "7")
	})

	t.Run("legacy row has null title", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "null-title.db")
		execSearchDatabaseStatements(t, path,
			`CREATE TABLE search_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
			`INSERT INTO search_meta(key,value) VALUES ('generation','7')`,
			`CREATE TABLE search_documents (
				rowid INTEGER PRIMARY KEY,
				kind TEXT NOT NULL,
				canonical_id TEXT NOT NULL,
				title TEXT,
				normalized_text TEXT NOT NULL,
				is_current INTEGER NOT NULL
			)`,
			`INSERT INTO search_documents(kind,canonical_id,title,normalized_text,is_current)
				VALUES ('record','corrupt',NULL,'corrupt',1)`,
		)
		if engine, err := Open(path); err == nil {
			engine.Close()
			t.Fatal("legacy row with null title unexpectedly migrated")
		}
		assertLegacyProjectionState(t, path, 0, 0, "7")
	})
}

func TestProjectionCheckpointPromotesAtomicallyWithCorpus(t *testing.T) {
	engine := testEngine(t)
	ctx := context.Background()
	first := ProjectionCheckpoint{
		BusinessOutboxRowID: 8, FileHeadRevision: 3, MutationRevision: 11,
	}
	if err := engine.RebuildProjection(
		ctx,
		[]SourceDocument{source("record", "record-1", "rev-1", "First", "alpha", true)},
		first,
		nil,
	); err != nil {
		t.Fatal(err)
	}
	if actual, err := engine.ProjectionCheckpoint(ctx); err != nil || actual != first {
		t.Fatalf("checkpoint = %#v, %v", actual, err)
	}

	invalid := source("record", "", "rev-2", "Invalid", "beta", true)
	second := ProjectionCheckpoint{
		BusinessOutboxRowID: 9, FileHeadRevision: 4, MutationRevision: 12,
	}
	if err := engine.RebuildProjection(ctx, []SourceDocument{invalid}, second, nil); err == nil {
		t.Fatal("invalid projection unexpectedly promoted")
	}
	if actual, err := engine.ProjectionCheckpoint(ctx); err != nil || actual != first {
		t.Fatalf("failed rebuild advanced checkpoint = %#v, %v", actual, err)
	}
	result := query(t, engine, request("alpha"))
	if len(result.Hits) != 1 || result.Hits[0].CanonicalId != "record-1" {
		t.Fatalf("failed rebuild replaced corpus = %#v", result.Hits)
	}
}

func TestFullRebuildOptimizesFTSIndexesBeforePublishingReady(t *testing.T) {
	engine := testEngine(t)
	ctx := context.Background()
	tables := []string{"search_terms", "search_cjk3"}
	disableFullTextAutomerge(t, engine)
	seedFullTextSegments(t, engine, 8)
	for _, table := range tables {
		if segments := fullTextSegmentCount(t, engine, table); segments <= 1 {
			t.Fatalf("%s test setup has %d segments, want more than 1", table, segments)
		}
	}

	checkpoint := ProjectionCheckpoint{MutationRevision: 9}
	if err := engine.RebuildProjection(
		ctx,
		[]SourceDocument{source(
			"record", "current", "rev-current", "Current", "current-token", true,
		)},
		checkpoint,
		nil,
	); err != nil {
		t.Fatal(err)
	}

	for _, table := range tables {
		segments := fullTextSegmentCount(t, engine, table)
		if segments != 1 {
			t.Fatalf("%s segments after full rebuild = %d, want 1", table, segments)
		}
	}
	if actual, err := engine.ProjectionCheckpoint(ctx); err != nil || actual != checkpoint {
		t.Fatalf("checkpoint after optimized rebuild = %#v, %v", actual, err)
	}
	result := query(t, engine, request("current-token"))
	if len(result.Hits) != 1 || result.Hits[0].CanonicalId != "current" {
		t.Fatalf("optimized rebuild result = %#v", result.Hits)
	}
}

func TestIncrementalMutationsDoNotOptimizeFullTextIndexes(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*testing.T, *Engine)
	}{
		{
			name: "upsert",
			mutate: func(t *testing.T, engine *Engine) {
				t.Helper()
				upsert(t, engine, source("record", "upsert", "rev-upsert", "Upsert", "upsert-token", true))
			},
		},
		{
			name: "projection changes",
			mutate: func(t *testing.T, engine *Engine) {
				t.Helper()
				base, err := engine.ProjectionSnapshot(context.Background())
				if err != nil {
					t.Fatal(err)
				}
				if err := engine.ApplyProjectionChanges(
					context.Background(),
					base.Generation,
					ProjectionChanges{Sources: []SourceDocument{
						source("record", "projection", "rev-projection", "Projection", "projection-token", true),
					}},
					ProjectionCheckpoint{MutationRevision: 1},
				); err != nil {
					t.Fatal(err)
				}
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			engine := testEngine(t)
			disableFullTextAutomerge(t, engine)
			seedFullTextSegments(t, engine, 8)
			for _, table := range []string{"search_terms", "search_cjk3"} {
				if segments := fullTextSegmentCount(t, engine, table); segments <= 1 {
					t.Fatalf("%s test setup has %d segments, want more than 1", table, segments)
				}
			}

			test.mutate(t, engine)

			for _, table := range []string{"search_terms", "search_cjk3"} {
				if segments := fullTextSegmentCount(t, engine, table); segments <= 1 {
					t.Fatalf("incremental mutation optimized %s to %d segment", table, segments)
				}
			}
		})
	}
}

func TestInvalidateClearsProjectionCheckpoint(t *testing.T) {
	engine := testEngine(t)
	ctx := context.Background()
	if err := engine.RebuildProjection(
		ctx,
		[]SourceDocument{source("file", "doc-1", "rev-1", "File", "alpha", true)},
		ProjectionCheckpoint{
			BusinessOutboxRowID: 12, FileHeadRevision: 5, MutationRevision: 16,
		},
		nil,
	); err != nil {
		t.Fatal(err)
	}
	if err := engine.Invalidate(ctx); err != nil {
		t.Fatal(err)
	}
	if actual, err := engine.ProjectionCheckpoint(ctx); err != nil || actual != (ProjectionCheckpoint{}) {
		t.Fatalf("checkpoint after invalidate = %#v, %v", actual, err)
	}
}

func TestInvalidatePersistsRebuildRequiredUntilSuccessfulPromotion(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "search.db")
	engine, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := engine.RebuildProjection(
		ctx,
		[]SourceDocument{source("record", "record-1", "rev-1", "Old", "stale", true)},
		ProjectionCheckpoint{MutationRevision: 7},
		nil,
	); err != nil {
		t.Fatal(err)
	}
	if err := engine.Invalidate(ctx); err != nil {
		t.Fatal(err)
	}
	if err := engine.Close(); err != nil {
		t.Fatal(err)
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	status, err := reopened.Status(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if status.State != "degraded" || status.ErrorCode == nil ||
		*status.ErrorCode != "workspace_search.restore_rebuild_required" {
		t.Fatalf("status after restart = %#v", status)
	}
	if _, err := reopened.Query(ctx, request("stale")); err == nil ||
		err.Error() != "workspace_search.restore_rebuild_required" {
		t.Fatalf("query while rebuild is required = %v", err)
	}

	invalid := source("record", "", "rev-2", "Invalid", "invalid", true)
	if err := reopened.RebuildProjection(
		ctx, []SourceDocument{invalid}, ProjectionCheckpoint{MutationRevision: 8}, nil,
	); err == nil {
		t.Fatal("invalid rebuild unexpectedly succeeded")
	}
	status, err = reopened.Status(ctx)
	if err != nil || status.State != "degraded" {
		t.Fatalf("failed rebuild cleared required state: %#v, %v", status, err)
	}

	if err := reopened.RebuildProjection(
		ctx,
		[]SourceDocument{source("record", "record-2", "rev-2", "Restored", "current", true)},
		ProjectionCheckpoint{MutationRevision: 8},
		nil,
	); err != nil {
		t.Fatal(err)
	}
	status, err = reopened.Status(ctx)
	if err != nil || status.State != "ready" || status.ErrorCode != nil {
		t.Fatalf("status after successful rebuild = %#v, %v", status, err)
	}
	result, err := reopened.Query(ctx, request("current"))
	if err != nil || len(result.Hits) != 1 || result.Hits[0].CanonicalId != "record-2" {
		t.Fatalf("rebuilt result = %#v, %v", result, err)
	}
}

func TestCorruptRebuildMarkerFailsClosedForStatusAndQuery(t *testing.T) {
	engine := testEngine(t)
	if _, err := engine.db.Exec(
		`UPDATE search_meta SET value='unknown' WHERE key='rebuild_required'`,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.Status(context.Background()); err == nil ||
		err.Error() != "workspace_search.rebuild_state_corrupt" {
		t.Fatalf("status with corrupt rebuild marker = %v", err)
	}
	if _, err := engine.Query(context.Background(), request("anything")); err == nil ||
		err.Error() != "workspace_search.rebuild_state_corrupt" {
		t.Fatalf("query with corrupt rebuild marker = %v", err)
	}
}

func TestApplyProjectionChangesUpsertsAndTombstonesAffectedSourcesAtomically(t *testing.T) {
	engine := testEngine(t)
	ctx := context.Background()
	table, firstRecord, secondRecord := "table-1", "record-1", "record-2"
	first := source("record", table+":"+firstRecord, "rev-1", "First", "alpha", true)
	first.TableID, first.RecordID = &table, &firstRecord
	second := source("record", table+":"+secondRecord, "rev-1", "Second", "beta", true)
	second.TableID, second.RecordID = &table, &secondRecord
	if err := engine.RebuildProjection(
		ctx, []SourceDocument{first, second}, ProjectionCheckpoint{MutationRevision: 1}, nil,
	); err != nil {
		t.Fatal(err)
	}
	updated := first
	updated.SourceRevision, updated.Body = "rev-2", "gamma"
	checkpoint := ProjectionCheckpoint{
		BusinessOutboxRowID: 2, MutationRevision: 2,
	}
	if err := engine.ApplyProjectionChanges(ctx, 1, ProjectionChanges{
		Records: []RecordProjectionKey{
			{TableID: table, RecordID: firstRecord},
			{TableID: table, RecordID: secondRecord},
		},
		Sources: []SourceDocument{updated},
	}, checkpoint); err != nil {
		t.Fatal(err)
	}
	if hits := query(t, engine, request("gamma")).Hits; len(hits) != 1 {
		t.Fatalf("updated hits = %#v", hits)
	}
	if hits := query(t, engine, request("beta")).Hits; len(hits) != 0 {
		t.Fatalf("tombstoned hits = %#v", hits)
	}
	if actual, err := engine.ProjectionCheckpoint(ctx); err != nil || actual != checkpoint {
		t.Fatalf("checkpoint = %#v, %v", actual, err)
	}
}

// TestProjectionRefreshWaitsForInFlightProjectionWrite reproduces the S18
// workspaceSearch.resolveHit failure shape: the 500ms projection worker and
// a resolveHit refresh both promote projection changes through their own
// pooled SQLite connections. Without single-writer coordination inside the
// engine, the refresh hits the file write lock held by the in-flight
// projection transaction and fails immediately, surfacing to the renderer as
// a workspaceSearch.resolveHit operation failure.
func TestProjectionRefreshWaitsForInFlightProjectionWrite(t *testing.T) {
	engine := testEngine(t)
	ctx := context.Background()
	base, err := engine.ProjectionSnapshot(ctx)
	if err != nil {
		t.Fatal(err)
	}
	corpus := make([]SourceDocument, 0, 4000)
	for index := 0; index < 4000; index++ {
		corpus = append(corpus, source(
			"file",
			fmt.Sprintf("document-%04d", index),
			fmt.Sprintf("rev-%04d", index),
			fmt.Sprintf("Document %04d", index),
			"projection rebuild corpus 离线数据工作台",
			index == 0,
		))
	}
	inFlight := make(chan struct{})
	var progressOnce sync.Once
	rebuildDone := make(chan error, 1)
	go func() {
		rebuildDone <- engine.RebuildProjection(
			ctx, corpus, ProjectionCheckpoint{BusinessOutboxRowID: 1},
			func(processed, total int) {
				progressOnce.Do(func() { close(inFlight) })
			},
		)
	}()
	select {
	case <-inFlight:
	case <-time.After(30 * time.Second):
		t.Fatal("projection write never reported progress")
	}
	table, record := "tbl_refresh", "record_refresh"
	refreshed := source(
		"record", table+":"+record, "rev-refresh",
		"Refreshed authority title", "refresh body", true,
	)
	refreshed.TableID, refreshed.RecordID = &table, &record
	refreshCheckpoint := ProjectionCheckpoint{
		BusinessOutboxRowID: 2, MutationRevision: 7,
	}
	changes := ProjectionChanges{
		Records: []RecordProjectionKey{{TableID: table, RecordID: record}},
		Sources: []SourceDocument{refreshed},
	}
	if err := engine.ApplyProjectionChanges(ctx, base.Generation, changes, base.Checkpoint); !errors.Is(err, ErrProjectionSuperseded) {
		t.Fatalf("refresh during in-flight projection write: %v", err)
	}
	if err := <-rebuildDone; err != nil {
		t.Fatalf("projection write: %v", err)
	}
	current, err := engine.ProjectionSnapshot(ctx)
	if err != nil || current.Checkpoint.BusinessOutboxRowID != 1 {
		t.Fatalf("rebuild checkpoint = %#v, %v", current, err)
	}
	if err := engine.ApplyProjectionChanges(ctx, current.Generation, changes, refreshCheckpoint); err != nil {
		t.Fatal(err)
	}
	if hits := query(t, engine, request("refreshed")).Hits; len(hits) != 1 {
		t.Fatalf("refreshed hits = %#v", hits)
	}
	if actual, err := engine.ProjectionCheckpoint(ctx); err != nil || actual != refreshCheckpoint {
		t.Fatalf("checkpoint = %#v, %v", actual, err)
	}
}

func TestRebuildReportsProgressPublishesStatusAndCanTombstone(t *testing.T) {
	engine := testEngine(t)
	ctx := context.Background()
	initial, err := engine.Status(ctx)
	if err != nil || initial.State != "idle" || initial.Generation != 0 || initial.Processed != 0 {
		t.Fatalf("initial status = %#v, %v", initial, err)
	}

	sources := make([]SourceDocument, 101)
	for index := range sources {
		sources[index] = source(
			"record",
			fmt.Sprintf("record-%03d", index),
			"rev-1",
			fmt.Sprintf("Record %03d", index),
			"rebuild corpus",
			true,
		)
	}
	var progress [][2]int
	if err := engine.RebuildWithProgress(ctx, sources, func(processed, total int) {
		progress = append(progress, [2]int{processed, total})
	}); err != nil {
		t.Fatal(err)
	}
	if len(progress) != 2 || progress[0] != [2]int{100, 101} || progress[1] != [2]int{101, 101} {
		t.Fatalf("progress = %#v", progress)
	}
	ready, err := engine.Status(ctx)
	if err != nil || ready.State != "ready" || ready.Generation != 1 || ready.Processed != 101 ||
		ready.Total == nil || *ready.Total != 101 {
		t.Fatalf("ready status = %#v, %v", ready, err)
	}

	if err := engine.Tombstone(ctx, "record", "record-000", "rev-2", "2026-08-12T01:00:00Z"); err != nil {
		t.Fatal(err)
	}
	if hits := query(t, engine, request("Record 000")).Hits; len(hits) != 0 {
		t.Fatalf("current tombstoned hits = %#v", hits)
	}
	history := request("Record 000")
	history.Scope = "history"
	if hits := query(t, engine, history).Hits; len(hits) != 2 {
		t.Fatalf("history tombstoned hits = %#v", hits)
	}

	if err := engine.Rebuild(ctx, sources[:1]); err != nil {
		t.Fatal(err)
	}
	if hits := query(t, engine, request("rebuild corpus")).Hits; len(hits) != 1 {
		t.Fatalf("rebuilt hits = %#v", hits)
	}
}

func TestCurrentFileProjectionStatesRoundTripsMetadataAndRejectsCorruption(t *testing.T) {
	engine := testEngine(t)
	ctx := context.Background()
	documentID, mime, extension := "document-1", "text/plain", "txt"
	size := int64(42)
	file := source("file", documentID, "rev-7", "Notes", "offline", true)
	file.DocumentID, file.MIMEType, file.Extension, file.SizeBytes = &documentID, &mime, &extension, &size
	file.Status = "indexed"
	file.Metadata = []contracts.SearchMetadataItem{
		{Key: "relativePath", Value: "notes/today.txt"},
		{Key: "documentStatus", Value: "available"},
	}
	if err := engine.Upsert(ctx, file); err != nil {
		t.Fatal(err)
	}
	states, err := engine.CurrentFileProjectionStates(ctx)
	if err != nil {
		t.Fatal(err)
	}
	want := FileProjectionState{
		SourceRevision: "rev-7", Title: "Notes", RelativePath: "notes/today.txt",
		DocumentStatus: "available", MIMEType: mime, Extension: extension,
		SizeBytes: size, Status: "indexed",
	}
	if states[documentID] != want {
		t.Fatalf("state = %#v", states[documentID])
	}

	if _, err := engine.db.Exec(`UPDATE search_documents SET metadata_json='{' WHERE document_id=?`, documentID); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.CurrentFileProjectionStates(ctx); err == nil || err.Error() != "workspace_search.index_corrupt" {
		t.Fatalf("corrupt metadata error = %v", err)
	}
}

func TestProjectionMutationRejectsInvalidKeysAndCheckpoint(t *testing.T) {
	engine := testEngine(t)
	ctx := context.Background()
	invalidCheckpoint := ProjectionCheckpoint{BusinessOutboxRowID: -1}
	if err := engine.RebuildProjection(ctx, nil, invalidCheckpoint, nil); err == nil ||
		err.Error() != "workspace_search.checkpoint_invalid" {
		t.Fatalf("rebuild checkpoint error = %v", err)
	}
	if err := engine.ApplyProjectionChanges(ctx, 0, ProjectionChanges{}, invalidCheckpoint); err == nil ||
		err.Error() != "workspace_search.checkpoint_invalid" {
		t.Fatalf("incremental checkpoint error = %v", err)
	}
	for _, changes := range []ProjectionChanges{
		{Records: []RecordProjectionKey{{TableID: "", RecordID: "record-1"}}},
		{Records: []RecordProjectionKey{{TableID: "table-1", RecordID: " "}}},
		{Documents: []string{" "}},
	} {
		if err := engine.ApplyProjectionChanges(ctx, 0, changes, ProjectionCheckpoint{}); err == nil ||
			err.Error() != "workspace_search.projection_key_invalid" {
			t.Fatalf("invalid projection key error = %v", err)
		}
	}
}

func TestLateSearchRefreshCannotOverwritePromotedOrInvalidatedData(t *testing.T) {
	engine := testEngine(t)
	ctx := context.Background()
	stale := source("file", "document", "old", "Old", "stale", true)
	stale.DocumentID = &stale.CanonicalID
	upsert(t, engine, stale)
	base, err := engine.ProjectionSnapshot(ctx)
	if err != nil {
		t.Fatal(err)
	}
	fresh := source("file", "document", "new", "Fresh", "promoted", true)
	fresh.DocumentID = &fresh.CanonicalID
	target := ProjectionCheckpoint{BusinessOutboxRowID: 14, MutationRevision: 11, FileHeadRevision: 7}
	if err := engine.RebuildProjection(ctx, []SourceDocument{fresh}, target, nil); err != nil {
		t.Fatal(err)
	}
	changes := ProjectionChanges{Documents: []string{"document"}, Sources: []SourceDocument{stale}}
	err = engine.ApplyProjectionChanges(ctx, base.Generation, changes, base.Checkpoint)
	if !errors.Is(err, ErrProjectionSuperseded) {
		t.Fatalf("late refresh = %v", err)
	}
	current, err := engine.ProjectionSnapshot(ctx)
	if err != nil || current.Checkpoint != target || current.Generation != base.Generation+1 ||
		len(query(t, engine, request("promoted")).Hits) != 1 || len(query(t, engine, request("stale")).Hits) != 0 {
		t.Fatalf("late refresh changed promoted corpus: %#v, %v", current, err)
	}
	if err = engine.Invalidate(ctx); err != nil {
		t.Fatal(err)
	}
	invalidated, err := engine.ProjectionSnapshot(ctx)
	if err != nil || !invalidated.RebuildRequired {
		t.Fatalf("invalidated state = %#v, %v", invalidated, err)
	}
	err = engine.ApplyProjectionChanges(ctx, invalidated.Generation, changes, target)
	if !errors.Is(err, ErrProjectionSuperseded) {
		t.Fatalf("partial repair after restore = %v", err)
	}
	if after, err := engine.ProjectionSnapshot(ctx); err != nil || after != invalidated {
		t.Fatalf("partial repair changed invalidated corpus: %#v, %v", after, err)
	}
}

func TestProjectionCheckpointRejectsMissingAndCorruptMetadata(t *testing.T) {
	for _, test := range []struct {
		name, key, value string
		remove           bool
	}{
		{"missing business tail", "business_outbox_rowid", "", true},
		{"invalid business tail", "business_outbox_rowid", "bad", false},
		{"negative business tail", "business_outbox_rowid", "-1", false},
		{"invalid file tail", "file_head_revision", "bad", false},
		{"invalid mutation tail", "mutation_revision", "bad", false},
		{"trailing garbage", "mutation_revision", "123 junk", false},
		{"invalid generation", "generation", "unknown", false},
		{"negative generation", "generation", "-1", false},
	} {
		t.Run(test.name, func(t *testing.T) {
			engine := testEngine(t)
			var err error
			if test.remove {
				_, err = engine.db.Exec(`DELETE FROM search_meta WHERE key=?`, test.key)
			} else {
				_, err = engine.db.Exec(`UPDATE search_meta SET value=? WHERE key=?`, test.value, test.key)
			}
			if err != nil {
				t.Fatal(err)
			}
			_, err = engine.ProjectionCheckpoint(context.Background())
			if err == nil {
				t.Fatal("corrupt checkpoint unexpectedly accepted")
			}
		})
	}
}

func TestSearchAcceptsEverySortAndNumericFilterRepresentation(t *testing.T) {
	engine := testEngine(t)
	ctx := context.Background()
	for index, numeric := range []any{int(12), int64(12), uint64(12), float64(12)} {
		value := source("file", fmt.Sprintf("doc-%d", index), "rev-1", fmt.Sprintf("Title %d", index), "alpha", true)
		size, documentID := int64(12), fmt.Sprintf("doc-%d", index)
		value.SizeBytes, value.DocumentID = &size, &documentID
		if err := engine.Upsert(ctx, value); err != nil {
			t.Fatal(err)
		}
		search := request("alpha")
		search.Filters = []contracts.SearchFilter{{Field: "sizeBytes", Operator: "eq", Value: numeric}}
		search.Sorts = []contracts.SearchSort{
			{Field: "score", Direction: "desc"},
			{Field: "revisionTime", Direction: "asc"},
			{Field: "title", Direction: "desc"},
		}
		if result, err := engine.Query(ctx, search); err != nil || len(result.Hits) == 0 {
			t.Fatalf("numeric %T result = %#v, %v", numeric, result, err)
		}
	}
	search := request("alpha")
	search.Sorts = []contracts.SearchSort{{Field: "sizeBytes", Direction: "asc"}}
	if _, err := engine.Query(ctx, search); err != nil {
		t.Fatal(err)
	}
}

func TestSearchRejectsEveryMalformedRequestDimension(t *testing.T) {
	tooManyFilters := make([]contracts.SearchFilter, 21)
	tooManySorts := make([]contracts.SearchSort, 4)
	for index := range tooManySorts {
		tooManySorts[index] = contracts.SearchSort{Field: "title", Direction: "asc"}
	}
	tests := []struct {
		name   string
		mutate func(*contracts.SearchRequest)
		code   string
	}{
		{"version", func(value *contracts.SearchRequest) { value.ContractVersion = "2.0" }, "workspace_search.request_invalid"},
		{"blank query", func(value *contracts.SearchRequest) { value.Query = " " }, "workspace_search.request_invalid"},
		{"logic", func(value *contracts.SearchRequest) { value.Logic = "xor" }, "workspace_search.request_invalid"},
		{"scope", func(value *contracts.SearchRequest) { value.Scope = "all" }, "workspace_search.request_invalid"},
		{"zero limit", func(value *contracts.SearchRequest) { value.Limit = 0 }, "workspace_search.request_invalid"},
		{"large limit", func(value *contracts.SearchRequest) { value.Limit = 201 }, "workspace_search.request_invalid"},
		{"many filters", func(value *contracts.SearchRequest) { value.Filters = tooManyFilters }, "workspace_search.request_invalid"},
		{"many sorts", func(value *contracts.SearchRequest) { value.Sorts = tooManySorts }, "workspace_search.request_invalid"},
		{"sort direction", func(value *contracts.SearchRequest) {
			value.Sorts = []contracts.SearchSort{{Field: "title", Direction: "up"}}
		}, "workspace_search.sort_invalid"},
		{"sort field", func(value *contracts.SearchRequest) {
			value.Sorts = []contracts.SearchSort{{Field: "raw", Direction: "asc"}}
		}, "workspace_search.sort_invalid"},
	}
	engine := testEngine(t)
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			value := request("alpha")
			test.mutate(&value)
			_, err := engine.Query(context.Background(), value)
			if err == nil || PublicErrorCode(err) != test.code {
				t.Fatalf("error = %v, code = %s", err, PublicErrorCode(err))
			}
		})
	}
}

func TestSearchAcceptsAllFilterOperatorsWithOrLogic(t *testing.T) {
	engine := testEngine(t)
	tableID, fieldID, documentID := "table-1", "field-1", "document-1"
	mime, extension, size := "application/pdf", "pdf", int64(42)
	value := source("attachment", "attachment-1", "rev-1", "Filtered", "alpha", true)
	value.TableID, value.FieldID, value.DocumentID = &tableID, &fieldID, &documentID
	value.MIMEType, value.Extension, value.SizeBytes = &mime, &extension, &size
	upsert(t, engine, value)

	search := request("alpha")
	search.Logic = "or"
	search.Filters = []contracts.SearchFilter{
		{Field: "kind", Operator: "ne", Value: "file"},
		{Field: "tableId", Operator: "contains", Value: "table"},
		{Field: "fieldId", Operator: "eq", Value: fieldID},
		{Field: "mimeType", Operator: "ne", Value: "text/plain"},
		{Field: "extension", Operator: "contains", Value: "pd"},
		{Field: "status", Operator: "eq", Value: "active"},
		{Field: "sizeBytes", Operator: "gt", Value: 1},
		{Field: "sizeBytes", Operator: "gte", Value: 42},
		{Field: "sizeBytes", Operator: "lt", Value: 100},
		{Field: "sizeBytes", Operator: "lte", Value: 42},
		{Field: "revisionTime", Operator: "before", Value: "2026-08-13T00:00:00Z"},
		{Field: "revisionTime", Operator: "after", Value: "2026-08-11T00:00:00Z"},
	}
	if result, err := engine.Query(context.Background(), search); err != nil || len(result.Hits) != 1 {
		t.Fatalf("filtered result = %#v, %v", result, err)
	}
}

func TestRebuildCancellationRollsBackThePreviousGeneration(t *testing.T) {
	engine := testEngine(t)
	previous := ProjectionCheckpoint{MutationRevision: 1}
	if err := engine.RebuildProjection(
		context.Background(),
		[]SourceDocument{source("record", "previous", "rev-1", "Previous", "stable corpus", true)},
		previous,
		nil,
	); err != nil {
		t.Fatal(err)
	}
	previousStatus, err := engine.Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	err = engine.RebuildProjection(
		ctx,
		[]SourceDocument{source("record", "next", "rev-2", "Next", "next corpus", true)},
		ProjectionCheckpoint{MutationRevision: 2},
		func(processed, total int) {
			if processed == total {
				cancel()
			}
		},
	)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("rebuild error = %v", err)
	}
	if hits := query(t, engine, request("stable corpus")).Hits; len(hits) != 1 {
		t.Fatalf("rolled back hits = %#v", hits)
	}
	if actual, checkpointErr := engine.ProjectionCheckpoint(context.Background()); checkpointErr != nil || actual != previous {
		t.Fatalf("rolled back checkpoint = %#v, %v", actual, checkpointErr)
	}
	if actual, generationErr := engine.Status(context.Background()); generationErr != nil || actual.Generation != previousStatus.Generation {
		t.Fatalf("rolled back generation = %d, %v", actual.Generation, generationErr)
	}
}

func TestSourceValidationRejectsUnknownKindAndIncompleteIdentity(t *testing.T) {
	engine := testEngine(t)
	for _, value := range []SourceDocument{
		source("unknown", "record-1", "rev-1", "Unknown", "alpha", true),
		source("record", "", "rev-1", "No id", "alpha", true),
		source("record", "record-1", "", "No revision", "alpha", true),
		source("record", "record-1", "rev-1", "No time", "alpha", true),
	} {
		if value.Title == "No time" {
			value.RevisionTime = ""
		}
		err := engine.Upsert(context.Background(), value)
		if err == nil || PublicErrorCode(err) != "workspace_search.source_invalid" {
			t.Fatalf("source %#v error = %v", value, err)
		}
	}
}

func disableFullTextAutomerge(t *testing.T, engine *Engine) {
	t.Helper()
	for _, table := range []string{"search_terms", "search_cjk3"} {
		if _, err := engine.db.ExecContext(
			context.Background(),
			fmt.Sprintf("INSERT INTO %s(%s, rank) VALUES('automerge', 0)", table, table),
		); err != nil {
			t.Fatalf("disable %s automerge: %v", table, err)
		}
	}
}

func seedFullTextSegments(t *testing.T, engine *Engine, count int) {
	t.Helper()
	ctx := context.Background()
	for index := range count {
		tx, err := engine.db.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		value := source(
			"record",
			fmt.Sprintf("stale-%d", index),
			fmt.Sprintf("rev-%d", index),
			fmt.Sprintf("Stale %d", index),
			fmt.Sprintf("stale-token-%d", index),
			true,
		)
		if err := insertSource(ctx, tx, value); err != nil {
			tx.Rollback()
			t.Fatal(err)
		}
		if err := bumpGeneration(ctx, tx); err != nil {
			tx.Rollback()
			t.Fatal(err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
	}
}

func fullTextSegmentCount(t *testing.T, engine *Engine, table string) int {
	t.Helper()
	var segments int
	if err := engine.db.QueryRowContext(
		context.Background(),
		fmt.Sprintf("SELECT COUNT(DISTINCT segid) FROM %s_idx", table),
	).Scan(&segments); err != nil {
		t.Fatalf("count %s segments: %v", table, err)
	}
	return segments
}

func testEngine(t *testing.T) *Engine {
	t.Helper()
	engine, err := Open(filepath.Join(t.TempDir(), "search.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := engine.Close(); err != nil {
			t.Errorf("close search engine: %v", err)
		}
	})
	return engine
}

type legacySearchDatabaseOptions struct {
	includeDisplayText bool
	blockMigration     bool
}

func createLegacySearchDatabase(
	t *testing.T,
	path string,
	options legacySearchDatabaseOptions,
) {
	t.Helper()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	displayTextDefinition := ""
	if options.includeDisplayText {
		displayTextDefinition = "\n\t\t\tdisplay_text TEXT NOT NULL DEFAULT '',"
	}
	statements := []string{
		`CREATE TABLE search_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
		`INSERT INTO search_meta(key,value) VALUES
			('generation','7'),
			('business_outbox_rowid','0'),
			('file_head_revision','0'),
			('mutation_revision','0'),
			('rebuild_required','0')`,
		`CREATE TABLE search_documents (
			rowid INTEGER PRIMARY KEY,
			hit_id TEXT NOT NULL UNIQUE,
			kind TEXT NOT NULL,
			canonical_id TEXT NOT NULL,
			title TEXT NOT NULL,` + displayTextDefinition + `
			normalized_text TEXT NOT NULL,
			source_revision TEXT NOT NULL,
			revision_time TEXT NOT NULL,
			table_id TEXT,
			record_id TEXT,
			field_id TEXT,
			document_id TEXT,
			mime_type TEXT,
			extension TEXT,
			size_bytes INTEGER,
			status TEXT NOT NULL,
			is_current INTEGER NOT NULL CHECK(is_current IN (0,1)),
			metadata_json TEXT NOT NULL,
			open_target_json TEXT NOT NULL
		)`,
		`CREATE VIRTUAL TABLE search_terms USING fts5(
			title, normalized_text,
			content='search_documents', content_rowid='rowid',
			tokenize='unicode61 remove_diacritics 2', detail=full
		)`,
		`CREATE VIRTUAL TABLE search_cjk3 USING fts5(
			title, normalized_text,
			content='search_documents', content_rowid='rowid',
			tokenize='trigram case_sensitive 0', detail=full
		)`,
		`CREATE TRIGGER search_documents_ai AFTER INSERT ON search_documents BEGIN
			INSERT INTO search_terms(rowid,title,normalized_text)
			VALUES (new.rowid,new.title,new.normalized_text);
			INSERT INTO search_cjk3(rowid,title,normalized_text)
			VALUES (new.rowid,new.title,new.normalized_text);
		END`,
		`CREATE TRIGGER search_documents_ad AFTER DELETE ON search_documents BEGIN
			INSERT INTO search_terms(search_terms,rowid,title,normalized_text)
			VALUES ('delete',old.rowid,old.title,old.normalized_text);
			INSERT INTO search_cjk3(search_cjk3,rowid,title,normalized_text)
			VALUES ('delete',old.rowid,old.title,old.normalized_text);
		END`,
		`CREATE TRIGGER search_documents_au AFTER UPDATE ON search_documents BEGIN
			INSERT INTO search_terms(search_terms,rowid,title,normalized_text)
			VALUES ('delete',old.rowid,old.title,old.normalized_text);
			INSERT INTO search_terms(rowid,title,normalized_text)
			VALUES (new.rowid,new.title,new.normalized_text);
			INSERT INTO search_cjk3(search_cjk3,rowid,title,normalized_text)
			VALUES ('delete',old.rowid,old.title,old.normalized_text);
			INSERT INTO search_cjk3(rowid,title,normalized_text)
			VALUES (new.rowid,new.title,new.normalized_text);
		END`,
	}
	for _, statement := range statements {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	for canonicalID, title := range map[string]string{
		"legacy-zwj": "Legacy 👩🏽‍💻", "legacy-no-joiner": "Legacy 👩🏽💻",
	} {
		columns := []string{"hit_id", "kind", "canonical_id", "title"}
		arguments := []any{"record:" + canonicalID + ":rev-1", "record", canonicalID, title}
		if options.includeDisplayText {
			columns = append(columns, "display_text")
			arguments = append(arguments, "legacy body")
		}
		columns = append(columns,
			"normalized_text", "source_revision", "revision_time", "status",
			"is_current", "metadata_json", "open_target_json",
		)
		arguments = append(arguments,
			Normalize(title+"\nlegacy body"), "rev-1", "2026-08-12T00:00:00Z",
			"active", 1, "[]", `{"kind":"record"}`,
		)
		placeholders := strings.TrimSuffix(strings.Repeat("?,", len(columns)), ",")
		statement := `INSERT INTO search_documents(` + strings.Join(columns, ",") +
			`) VALUES(` + placeholders + `)`
		if _, err := db.Exec(statement, arguments...); err != nil {
			t.Fatal(err)
		}
	}
	if options.blockMigration {
		if _, err := db.Exec(`CREATE TRIGGER block_projection_migration
			BEFORE UPDATE OF normalized_text ON search_documents BEGIN
				SELECT RAISE(ABORT, 'blocked projection migration');
			END`); err != nil {
			t.Fatal(err)
		}
	}
}

func execSearchDatabaseStatements(t *testing.T, path string, statements ...string) {
	t.Helper()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, statement := range statements {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
}

func assertLegacyProjectionState(
	t *testing.T,
	path string,
	wantProjectedColumns int,
	wantProjectionVersions int,
	wantGeneration string,
) {
	t.Helper()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var projectedColumns int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM pragma_table_info('search_documents') WHERE name='projected_title'`,
	).Scan(&projectedColumns); err != nil {
		t.Fatal(err)
	}
	var projectionVersions int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM search_meta WHERE key='projection_schema_version'`,
	).Scan(&projectionVersions); err != nil {
		t.Fatal(err)
	}
	var generation string
	if err := db.QueryRow(
		`SELECT value FROM search_meta WHERE key='generation'`,
	).Scan(&generation); err != nil {
		t.Fatal(err)
	}
	if projectedColumns != wantProjectedColumns ||
		projectionVersions != wantProjectionVersions || generation != wantGeneration {
		t.Fatalf(
			"projection state: columns=%d versions=%d generation=%q",
			projectedColumns, projectionVersions, generation,
		)
	}
}

func source(kind, id, revision, title, body string, current bool) SourceDocument {
	return SourceDocument{
		Kind: kind, CanonicalID: id, SourceRevision: revision,
		Title: title, Body: body, RevisionTime: "2026-08-12T00:00:00Z",
		Status: "active", Current: current,
		Metadata:   []contracts.SearchMetadataItem{},
		OpenTarget: contracts.SearchOpenTarget{Kind: kind},
	}
}

func request(text string) contracts.SearchRequest {
	return contracts.SearchRequest{
		ContractVersion: "1.0", Query: text, Logic: "and",
		Filters: []contracts.SearchFilter{}, Sorts: []contracts.SearchSort{},
		Scope: "current", Limit: 20,
	}
}

func upsert(t *testing.T, engine *Engine, value SourceDocument) {
	t.Helper()
	if err := engine.Upsert(context.Background(), value); err != nil {
		t.Fatal(err)
	}
}

func query(t *testing.T, engine *Engine, value contracts.SearchRequest) Result {
	t.Helper()
	result, err := engine.Query(context.Background(), value)
	if err != nil {
		t.Fatal(err)
	}
	return result
}
