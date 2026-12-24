package filehistory

import (
	"context"
	"errors"
	"path"
	"sort"
	"strings"

	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

type MoveEntry struct {
	DocumentID         string `json:"documentId"`
	ExpectedRevisionID string `json:"expectedRevisionId"`
	ExpectedPath       string `json:"expectedPath"`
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
	return service.organize(ctx, token, folder, entries, "")
}

// RenameWorkingFile stages the on-disk move with the topology update.
// Rename handles an external change that already happened on disk.
func (service *Service) RenameWorkingFile(ctx context.Context, token writecoordinator.Token, entry MoveEntry, name string) error {
	if _, err := normalizePath(entry.ExpectedPath); err != nil {
		return err
	}
	base := path.Base(entry.ExpectedPath)
	suffix := fileSuffix(base)
	if !validWindowsPathComponent(name) || strings.ContainsAny(name, `/\`) ||
		strings.TrimSpace(strings.TrimSuffix(name, suffix)) == "" || name == base || fileSuffix(name) != suffix {
		return ErrPathInvalid
	}
	if strings.EqualFold(name, base) {
		return ErrPathConflict
	}
	folder := path.Dir(entry.ExpectedPath)
	if folder == "." {
		folder = ""
	}
	return service.organize(ctx, token, folder, []MoveEntry{entry}, name)
}

func fileSuffix(name string) string {
	if dot := strings.LastIndexByte(name, '.'); dot > 0 {
		return name[dot:]
	}
	return ""
}

func (service *Service) organize(ctx context.Context, token writecoordinator.Token, folder string, entries []MoveEntry, renameTo string) error {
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
		if renameTo == "" {
			remember(folder)
		}
		seen := map[string]bool{}
		for _, entry := range entries {
			if seen[entry.DocumentID] || !validUUID(entry.DocumentID) || !validUUID(entry.ExpectedRevisionID) {
				return ErrRevisionConflict
			}
			seen[entry.DocumentID] = true
			doc, found := documents[entry.DocumentID]
			if !found || doc.Status != DocumentActive {
				return ErrDocumentNotFound
			}
			if doc.RelativePath != entry.ExpectedPath {
				return ErrPathStale
			}
			if err := requireExpected(doc, &entry.ExpectedRevisionID); err != nil {
				return err
			}
			target := path.Join(folder, path.Base(doc.RelativePath))
			if renameTo != "" {
				target = path.Join(folder, renameTo)
			}
			if target != doc.RelativePath {
				if renameTo == "" {
					remember(path.Dir(doc.RelativePath))
				}
				doc.RelativePath = target
				doc.TopologyRevision++
				documents[doc.DocumentID] = doc
				changed = true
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
		head, err = service.commitTopology(ctx, intent, documents, folders, nil, moveFiles)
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
