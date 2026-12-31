package metadata

import (
	"strings"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
)

func TestDocumentMatchesRequireAnExactUniqueUnlinkedPair(t *testing.T) {
	long := strings.Repeat("长", 161)
	var files []filehistory.FileDocumentSummary
	add := func(id, name string, status filehistory.DocumentStatus) {
		files = append(files, filehistory.FileDocumentSummary{
			DocumentID: id, DisplayName: name, RelativePath: id + "/" + name, Status: status,
			EffectiveRevisionID: "revision-" + id, RevisionOrdinal: 3, MimeType: "application/json",
		})
	}
	add("1", "HT-001.json", filehistory.DocumentActive)
	add("2", "HT-002.json", filehistory.DocumentActive)
	add("3", "HT-002.json", filehistory.DocumentActive)
	add("4", "HT-0031.json", filehistory.DocumentActive)
	add("5", "HT-004.json", filehistory.DocumentActive)
	add("6", "HT-005.json", filehistory.DocumentActive)
	add("7", "001.json", filehistory.DocumentActive)
	add("8", "HT-001.json", filehistory.DocumentDeleted)
	add("9", "A.001.json", filehistory.DocumentActive)
	add("10", "存档", filehistory.DocumentActive)
	add("11", long+"甲.json", filehistory.DocumentActive)
	add("12", "撤回.json", filehistory.DocumentDeleted)
	add("13", "旧单.json", filehistory.DocumentActive)
	cases := []struct {
		key, state, file string
		linked           bool
	}{
		{"HT-001", "ready", "1", false},
		{"HT-002", "multipleFiles", "", false},
		{"HT-003", "missing", "", false},
		{"HT-004", "ready", "5", false},
		{"HT-005", "duplicateKey", "", false},
		{"HT-005", "duplicateKey", "", false},
		{"001", "ready", "7", false},
		{"1", "missing", "", false},
		{"ht-001", "missing", "", false},
		{"HT-001 ", "missing", "", false},
		{"", "blank", "", false},
		{"  ", "blank", "", false},
		{"A.001", "ready", "9", false},
		{"存档", "ready", "10", false},
		{long + "乙", "missing", "", false},
		{long + "甲", "ready", "11", false},
		{"撤回", "unavailable", "", false},
		{"旧单", "linked", "", true},
		{"旧单", "duplicateKey", "", false},
	}
	var records []matchRecord
	for i, c := range cases {
		records = append(records, matchRecord{recordID: string(rune('a' + i)), key: c.key, linked: c.linked})
	}
	items, active := matchDocumentNames(records, files)
	if active != 11 || len(items) != len(cases) {
		t.Fatalf("active files=%d, records=%d", active, len(items))
	}
	for i, c := range cases {
		item := items[i]
		if item.RecordID != records[i].recordID || item.Key != c.key || item.State != c.state ||
			(item.Document != nil) != (c.file != "") {
			t.Errorf("row %d: %+v", i, item)
		}
		if doc := item.Document; doc != nil && (doc.DocumentID != c.file || doc.RevisionID != "revision-"+c.file ||
			doc.RevisionOrdinal != 3 || !strings.HasPrefix(doc.RelativePath, c.file+"/") || doc.Pinnable != (c.file != "10")) {
			t.Errorf("row %d: %+v", i, doc)
		}
	}
	if items[1].FileCount != 2 || len(items[1].ExamplePaths) != 2 {
		t.Fatalf("ambiguous file evidence: %+v", items[1])
	}
}
