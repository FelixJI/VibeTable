package filehistory

import (
	"context"
	"errors"
	"path"
	"sort"
	"strings"
	"unicode"
	"unicode/utf16"

	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

type MoveEntry struct {
	DocumentID         string `json:"documentId"`
	ExpectedRevisionID string `json:"expectedRevisionId"`
	ExpectedPath       string `json:"expectedPath"`
	// The wire source is shared with rename, which must never accept this field.
	TargetName string `json:"-"`
}

// Explicit folders remain visible when empty. Ancestors of imported files are implicit.
func (service *Service) Folders() []string {
	service.mu.RLock()
	defer service.mu.RUnlock()
	return visibleFolderPaths(service.folders, service.documents)
}

func visibleFolderPaths(explicit []string, documents map[string]Document) []string {
	folders := map[string]string{}
	add := func(folder string) {
		for ; folder != "."; folder = path.Dir(folder) {
			key := strings.ToUpper(folder)
			if old, ok := folders[key]; !ok || folder < old {
				folders[key] = folder
			}
		}
	}
	for _, folder := range explicit {
		add(folder)
	}
	for _, doc := range documents {
		if doc.Status == DocumentActive {
			add(path.Dir(doc.RelativePath))
		}
	}
	result := make([]string, 0, len(folders))
	for _, folder := range folders {
		result = append(result, folder)
	}
	sort.Strings(result)
	return result
}

func validateFolderPaths(folders []string, documents []Document) error {
	if len(folders) == 0 {
		return nil
	}
	files := make(map[string]bool, len(documents))
	for _, doc := range documents {
		if doc.Status == DocumentActive {
			files[strings.ToUpper(doc.RelativePath)] = true
		}
	}
	seen := map[string]bool{}
	for _, folder := range folders {
		key, err := windowsPathKey(folder)
		if err != nil || len(folder) > 1024 || seen[key] {
			return ErrPathInvalid
		}
		seen[key] = true
		for cursor := key; cursor != "."; cursor = path.Dir(cursor) {
			if files[cursor] {
				return ErrPathConflict
			}
		}
	}
	return nil
}

// Organize validates the entire selection and publishes one topology head.
// File identities, effective pointers and revision objects are never replaced.
func (service *Service) Organize(ctx context.Context, token writecoordinator.Token, folder string, entries []MoveEntry) error {
	return service.organize(ctx, token, folder, entries, false)
}

// RenameWorkingFile stages the on-disk move with the topology update.
// Rename handles an external change that already happened on disk.
func (service *Service) RenameWorkingFile(ctx context.Context, token writecoordinator.Token, entry MoveEntry, name string) error {
	if _, err := normalizePath(entry.ExpectedPath); err != nil {
		return err
	}
	folder := path.Dir(entry.ExpectedPath)
	if folder == "." {
		folder = ""
	}
	entry.TargetName = name
	return service.organize(ctx, token, folder, []MoveEntry{entry}, true)
}

func validateMoveName(source, name string) error {
	base := path.Base(source)
	suffix := path.Ext(base)
	// Apply the Windows component limit to the proposed name including
	// its extension, without changing the validation of stored paths.
	if len(utf16.Encode([]rune(name))) > 255 || !validWindowsPathComponent(name) || strings.ContainsAny(name, `/\`) ||
		strings.TrimSpace(strings.TrimSuffix(name, suffix)) == "" || name == base || path.Ext(name) != suffix {
		return ErrPathInvalid
	}
	if strings.EqualFold(name, base) {
		return ErrPathConflict
	}
	return nil
}

// MoveTarget describes only a submitted source. It neither reserves a path
// nor returns unrelated files from the destination.
type MoveTarget struct {
	DocumentID string `json:"documentId"`
	Duplicate  bool   `json:"duplicate"`
	Occupied   bool   `json:"occupied"`
}

// The materializer compares disk entries with strings.EqualFold, which is
// distinct from the uppercase key used for stored paths (e.g. K and K).
// Map each fold cycle to its smallest rune for a single directory scan.
func diskMoveKey(name string) string {
	return strings.Map(func(r rune) rune {
		for {
			next := unicode.SimpleFold(r)
			if next <= r {
				return next
			}
			r = next
		}
	}, name)
}

// PreviewMoves uses a single inventory for the whole batch. Organize still
// validates the sources under its write lock and stages exclusive moves.
func (service *Service) PreviewMoves(folder string, entries []MoveEntry) ([]MoveTarget, error) {
	if len(entries) == 0 {
		return nil, ErrPathInvalid
	}
	if err := validateOrganization(folder, entries, false); err != nil {
		return nil, err
	}
	service.mu.RLock()
	defer service.mu.RUnlock()
	seen := make(map[string]bool, len(entries))
	names := make(map[string]int, len(entries))
	diskNames := make(map[string]int, len(entries))
	for _, entry := range entries {
		if _, err := checkedMoveSource(service.documents, seen, entry); err != nil {
			return nil, err
		}
		name := entry.destinationName()
		names[strings.ToUpper(name)]++
		if service.materializer != nil {
			diskNames[diskMoveKey(name)]++
		}
	}
	// Only keep names in this request. A working file may not have reached
	// the repository yet, while a deleted document can still reserve a path.
	busy := make(map[string]bool, len(names))
	prefix := ""
	if folder != "" {
		prefix = strings.ToUpper(folder) + "/"
	}
	reserve := func(relative string, includeParents bool) {
		relative, ok := strings.CutPrefix(strings.ToUpper(relative), prefix)
		if !ok {
			return
		}
		name, _, nested := strings.Cut(relative, "/")
		if (!nested || includeParents) && names[name] != 0 {
			busy[name] = true
		}
	}
	for _, doc := range service.documents {
		reserve(doc.RelativePath, doc.Status == DocumentActive)
	}
	for _, stored := range service.folders {
		reserve(stored, true)
	}
	onDisk := make(map[string]bool, len(diskNames))
	if service.materializer != nil {
		children, err := service.materializer.moveDestinationEntries(folder)
		if err != nil {
			return nil, err
		}
		for _, child := range children {
			key := diskMoveKey(child.Name())
			if diskNames[key] != 0 {
				onDisk[key] = true
			}
		}
	}
	targets := make([]MoveTarget, len(entries))
	for i, entry := range entries {
		name := entry.destinationName()
		key, diskKey := strings.ToUpper(name), diskMoveKey(name)
		targets[i] = MoveTarget{
			DocumentID: entry.DocumentID,
			Duplicate:  names[key] > 1 || diskNames[diskKey] > 1,
			Occupied:   (busy[key] || onDisk[diskKey]) && path.Join(folder, name) != entry.ExpectedPath,
		}
	}
	return targets, nil
}

func (entry MoveEntry) destinationName() string {
	if entry.TargetName != "" {
		return entry.TargetName
	}
	return path.Base(entry.ExpectedPath)
}

func checkedMoveSource(documents map[string]Document, seen map[string]bool, entry MoveEntry) (Document, error) {
	if seen[entry.DocumentID] || !validUUID(entry.DocumentID) || !validUUID(entry.ExpectedRevisionID) {
		return Document{}, ErrRevisionConflict
	}
	seen[entry.DocumentID] = true
	doc, found := documents[entry.DocumentID]
	if !found || doc.Status != DocumentActive {
		return Document{}, ErrDocumentNotFound
	}
	if doc.RelativePath != entry.ExpectedPath {
		return Document{}, ErrPathStale
	}
	return doc, requireExpected(doc, &entry.ExpectedRevisionID)
}

func validateOrganization(folder string, entries []MoveEntry, renameOnly bool) error {
	if folder != "" {
		if _, err := normalizePath(folder); err != nil || len(folder) > 1024 {
			return ErrPathInvalid
		}
	} else if len(entries) == 0 {
		return ErrPathInvalid
	}
	if len(entries) > 500 {
		return ErrResourceLimit
	}
	for _, entry := range entries {
		if renameOnly || entry.TargetName != "" {
			if err := validateMoveName(entry.ExpectedPath, entry.TargetName); err != nil {
				return err
			}
		}
	}
	return nil
}

func (service *Service) organize(ctx context.Context, token writecoordinator.Token, folder string, entries []MoveEntry, renameOnly bool) error {
	if err := validateOrganization(folder, entries, renameOnly); err != nil {
		return err
	}
	var locked bool
	var head CurrentHead
	var documents map[string]Document
	var folders []string
	receipt, err := service.coordinator.Write(ctx, token, func(ctx context.Context, intent writecoordinator.WriteIntent) error {
		service.mu.Lock()
		locked = true
		if service.materializer != nil && folder != "" {
			if err := service.materializer.checkMoveDestination(folder, true); err != nil {
				return err
			}
		}
		documents = cloneDocuments(service.documents)
		folders = append([]string(nil), service.folders...)
		changed := false
		known := make(map[string]bool, len(folders))
		for _, name := range folders {
			known[strings.ToUpper(name)] = true
		}
		remember := func(name string) {
			key := strings.ToUpper(name)
			if name != "" && name != "." && !known[key] {
				known[key] = true
				folders = append(folders, name)
				changed = true
			}
		}
		if !renameOnly {
			remember(folder)
		}
		seen := map[string]bool{}
		for _, entry := range entries {

			doc, err := checkedMoveSource(documents, seen, entry)
			if err != nil {
				return err
			}
			target := path.Join(folder, entry.destinationName())
			if target != doc.RelativePath {
				if !renameOnly {
					remember(path.Dir(doc.RelativePath))
				}
				doc.RelativePath = target
				doc.TopologyRevision++
				documents[doc.DocumentID] = doc
				changed = true
			} else if service.materializer != nil && !renameOnly {
				if err := service.materializer.verifyStationarySource(doc); err != nil {
					return err
				}
			}
		}
		if !changed {
			return errNoOp
		}
		var err error
		sort.Strings(folders)
		// A document may not replace an implicit parent directory.
		occupied := make(map[string]bool, len(documents))
		for _, doc := range documents {
			if doc.Status == DocumentActive {
				occupied[strings.ToUpper(doc.RelativePath)] = true
			}
		}
		for _, doc := range documents {
			if doc.Status != DocumentActive {
				continue
			}
			for parent := path.Dir(strings.ToUpper(doc.RelativePath)); parent != "."; parent = path.Dir(parent) {
				if occupied[parent] {
					return ErrPathConflict
				}
			}
		}
		head, err = service.commitTopology(ctx, intent, documents, folders, nil, publicationFiles{mode: moveFiles})
		return err
	})
	if locked {
		defer service.mu.Unlock()
	}
	if errors.Is(err, errNoOp) {
		return nil
	}
	if err != nil {
		return err
	}
	service.folders, service.documents = folders, documents
	service.installHeadLocked(head)
	if service.materializer != nil {
		_ = service.materializer.Finalize(receipt.MutationRevision)
	}
	return nil
}

func missingFolderPaths(names, existing []string) []string {
	known := make(map[string]bool, len(existing))
	for _, name := range existing {
		known[strings.ToUpper(name)] = true
	}
	var missing []string
	for _, name := range names {
		if !known[strings.ToUpper(name)] {
			missing = append(missing, name)
		}
	}
	return missing
}
