package filehistory

import (
	"context"
	"path"
	"slices"
	"strings"
	"unicode/utf16"

	"github.com/google/uuid"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

// FolderPreview reports only the requested siblings. The receipt of a failed
// creation can be checked by previewing the same names again.
type FolderPreview struct {
	PreviewID     string         `json:"previewId"`
	MissingParent bool           `json:"missingParent"`
	Targets       []FolderTarget `json:"targets"`
}

type FolderTarget struct {
	Name  string `json:"name"`
	State string `json:"state"`
}

// Retain one bounded, disposable preview per open history. A stale dialog
// cannot submit new names, switch parents or reuse a consumed plan.
type folderBatch struct {
	id       string
	revision uint64
	parent   string
	names    []string
	base     folderBase
}

func validateFolderBatch(parent string, names []string) error {
	if len(names) > 500 {
		return ErrResourceLimit
	}
	if len(names) == 0 {
		return ErrPathInvalid
	}
	if parent != "" {
		if _, err := normalizePath(parent); err != nil {
			return err
		}
	}
	stored, disk := make(map[string]bool), make(map[string]bool)
	for _, name := range names {
		if strings.TrimSpace(name) == "" || strings.ContainsAny(name, "/\\") || !validWindowsPathComponent(name) ||
			len(utf16.Encode([]rune(name))) > 255 || len(path.Join(parent, name)) > 1024 {
			return ErrPathInvalid
		}
		key, alias := strings.ToUpper(name), diskMoveKey(name)
		if stored[key] || disk[alias] {
			return ErrPathConflict
		}
		stored[key], disk[alias] = true, true
	}
	return nil
}

func (s *Service) PreviewFolders(parent string, names []string) (FolderPreview, error) {
	if err := validateFolderBatch(parent, names); err != nil {
		return FolderPreview{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	visible := visibleFolderPaths(s.folders, s.documents)
	if parent != "" && !slices.Contains(visible, parent) {
		return FolderPreview{}, ErrPathStale
	}
	base, children, err := s.materializer.folderInventory(parent)
	if err != nil {
		return FolderPreview{}, err
	}
	id := uuid.NewString()
	plan := &folderBatch{id: id, parent: parent, base: base, revision: s.headRevision}
	result := FolderPreview{PreviewID: id, MissingParent: parent != base.relative}
	listed, busy := map[string]bool{}, map[string]bool{}
	for _, folder := range visible {
		listed[folder] = true
		busy[strings.ToUpper(folder)] = true
		busy[diskMoveKey(folder)] = true
	}
	for _, doc := range s.documents {
		busy[strings.ToUpper(doc.RelativePath)] = true
		busy[diskMoveKey(doc.RelativePath)] = true
	}
	for _, name := range names {
		relative := path.Join(parent, name)
		actual, exists := children[diskMoveKey(name)]
		state := "available"
		switch {
		case exists && actual != name:
			state = "occupied"
		case listed[relative] && exists:
			state = "ready"
		case listed[relative]:
			state = "listed"
		case busy[strings.ToUpper(relative)] || busy[diskMoveKey(relative)]:
			state = "occupied"
		case exists:
			state = "disk"
		default:
			plan.names = append(plan.names, name)
		}
		result.Targets = append(result.Targets, FolderTarget{Name: name, State: state})
	}
	s.folderPreview = plan
	return result, nil
}

func (s *Service) CreateFolders(ctx context.Context, token writecoordinator.Token, id, parent string, names []string) error {
	if err := validateFolderBatch(parent, names); err != nil {
		return err
	}
	var locked bool
	var head CurrentHead
	var folders []string
	_, err := s.coordinator.Write(ctx, token, func(ctx context.Context, intent writecoordinator.WriteIntent) error {
		s.mu.Lock()
		locked = true
		plan := s.folderPreview
		if plan == nil || id != plan.id || parent != plan.parent || !slices.Equal(names, plan.names) ||
			s.headRevision != plan.revision || s.materializer == nil {
			return ErrPathStale
		}
		s.folderPreview = nil
		folders = slices.Clone(s.folders)
		for _, name := range plan.names {
			folders = append(folders, path.Join(parent, name))
		}
		slices.Sort(folders)
		var err error
		head, err = s.commitTopology(ctx, intent, s.documents, folders, nil, publicationFiles{mode: createDirectories, batch: plan})
		return err
	})
	if locked {
		defer s.mu.Unlock()
	}
	if err != nil {
		return err
	}
	s.folders = folders
	s.installHeadLocked(head)
	return nil
}
