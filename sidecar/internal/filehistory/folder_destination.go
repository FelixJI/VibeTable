package filehistory

import (
	"context"
	"errors"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// Capture the nearest existing parent at preview. Older explicit folders
// may have been recorded only in the manifest.
type folderBase struct {
	relative string
	info     os.FileInfo
}

func (m *Materializer) folderInventory(parent string) (folderBase, map[string]string, error) {
	root, err := m.checkedRoot("")
	if err != nil {
		return folderBase{}, nil, err
	}
	defer root.Close()
	entries, err := m.moveDestinationEntries(parent)
	if err != nil {
		return folderBase{}, nil, err
	}
	children := make(map[string]string, len(entries))
	for _, entry := range entries {
		key := diskMoveKey(entry.Name())
		_, alias := children[key]
		if alias || !entry.IsDir() || pathHasReparsePoint(filepath.Join(m.filesRoot, filepath.FromSlash(parent), entry.Name())) {
			// Reserve files, ambiguous aliases and non-regular directories.
			children[key] = ""
		} else {
			children[key] = entry.Name()
		}
	}
	for relative := parent; relative != ""; relative = path.Dir(relative) {
		if relative == "." {
			break
		}
		info, err := openedFileInfo(filepath.Join(m.filesRoot, filepath.FromSlash(relative)))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil || !info.IsDir() {
			return folderBase{}, nil, errors.Join(ErrPathStale, err)
		}
		return folderBase{relative, info}, children, nil
	}
	return folderBase{"", m.openedRoot}, children, nil
}

// Open only the approved parent. Each missing component is created
// exclusively below an open directory, never by merging with a late arrival.
func (base folderBase) open(ctx context.Context, m *Materializer, parent string) (*os.Root, error) {
	dir, err := os.OpenRoot(filepath.Join(m.filesRoot, filepath.FromSlash(base.relative)))
	if err != nil {
		return nil, errors.Join(ErrPathStale, err)
	}
	info, err := dir.Stat(".")
	if err != nil || !os.SameFile(info, base.info) {
		return nil, errors.Join(ErrPathStale, err, dir.Close())
	}
	remainder := strings.TrimPrefix(parent, base.relative)
	for _, part := range strings.Split(strings.TrimPrefix(remainder, "/"), "/") {
		if part == "" {
			continue
		}
		if err := makeFolder(ctx, dir, part); err != nil {
			return nil, errors.Join(err, dir.Close())
		}
		child, err := dir.OpenRoot(part)
		dir.Close()
		if err != nil {
			return nil, err
		}
		dir = child
	}
	return dir, nil
}

func makeFolder(ctx context.Context, dir *os.Root, name string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	err := dir.Mkdir(name, 0700)
	if errors.Is(err, os.ErrExist) {
		return ErrPathConflict
	}
	return err
}

// Never remove directories on failure. Another application may already
// have put originals inside one of them. A fresh preview reports disk-only
// entries separately from folders present in both stores.
func (plan *folderBatch) materialize(ctx context.Context, m *Materializer) error {
	base, children, err := m.folderInventory(plan.parent)
	if err != nil {
		return err
	}
	if base.relative != plan.base.relative || !os.SameFile(base.info, plan.base.info) {
		return ErrPathStale
	}
	for _, name := range plan.names {
		if _, exists := children[diskMoveKey(name)]; exists {
			return ErrPathConflict
		}
	}
	dir, err := base.open(ctx, m, plan.parent)
	if err != nil {
		return err
	}
	defer dir.Close()
	for _, name := range plan.names {
		if err := makeFolder(ctx, dir, name); err != nil {
			return err
		}
	}
	final, children, err := m.folderInventory(plan.parent)
	if err != nil {
		return err
	}
	info, err := dir.Stat(".")
	if err != nil || final.relative != plan.parent || !os.SameFile(info, final.info) {
		return errors.Join(ErrPathStale, err)
	}
	for _, name := range plan.names {
		if children[diskMoveKey(name)] != name {
			return ErrPathStale
		}
	}
	return ctx.Err()
}
