//go:build !windows

package filehistory

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

func materializerRootID(root *os.File) (string, error) {
	info, err := root.Stat()
	if err != nil {
		return "", err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Ino == 0 {
		return "", ErrUnsafeFilePath
	}
	return fmt.Sprintf("unix:%x:%x", stat.Dev, stat.Ino), nil
}

func replaceMaterializedFile(source string, destination string) error {
	if err := os.Rename(source, destination); err != nil {
		return err
	}
	return syncDirectoryDurable(filepath.Dir(destination))
}

func syncDirectoryDurable(directory string) error {
	handle, err := os.Open(directory)
	if err != nil {
		return err
	}
	defer handle.Close()
	return handle.Sync()
}

func pathHasReparsePoint(path string) bool {
	info, err := os.Lstat(path)
	return err != nil || info.Mode()&os.ModeSymlink != 0
}
