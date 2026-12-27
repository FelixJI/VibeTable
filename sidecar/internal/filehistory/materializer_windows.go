//go:build windows

package filehistory

import (
	"fmt"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

func materializerRootID(root *os.File) (string, error) {
	// FILE_ID_INFO combines the volume serial number with the full 128-bit
	// file ID. A 64-bit file index can alias another directory on ReFS.
	// Match the native structure's alignment as well as its size.
	var id struct {
		VolumeSerialNumber uint64
		FileID             [16]byte
	}
	handle := windows.Handle(root.Fd())
	err := windows.GetFileInformationByHandleEx(
		handle, windows.FileIdInfo, (*byte)(unsafe.Pointer(&id)), uint32(unsafe.Sizeof(id)),
	)
	switch err {
	case nil:
		if id.FileID == [16]byte{} {
			return "", ErrUnsafeFilePath
		}
		return fmt.Sprintf("windows:%016x:%x", id.VolumeSerialNumber, id.FileID), nil
	case windows.ERROR_INVALID_PARAMETER, windows.ERROR_NOT_SUPPORTED, windows.ERROR_INVALID_FUNCTION:
		// Only NTFS has a stable 64-bit fallback here. In particular a FAT
		// index can change on rename. Never equate the two ID formats.
		var name [windows.MAX_PATH + 1]uint16
		if err := windows.GetVolumeInformationByHandle(handle, nil, 0, nil, nil, nil, &name[0], uint32(len(name))); err != nil {
			return "", err
		}
		if windows.UTF16ToString(name[:]) != "NTFS" {
			return "", err
		}
		var info windows.ByHandleFileInformation
		if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
			return "", err
		}
		if info.FileIndexHigh == 0 && info.FileIndexLow == 0 {
			return "", ErrUnsafeFilePath
		}
		return fmt.Sprintf("ntfs:%08x:%08x%08x", info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow), nil
	default:
		return "", err
	}
}

func replaceMaterializedFile(source string, destination string) error {
	return moveMaterializedFile(source, destination, windows.MOVEFILE_REPLACE_EXISTING)
}

func moveExclusive(source, destination string) error {
	return moveMaterializedFile(source, destination, 0)
}

func moveMaterializedFile(source, destination string, flags uint32) error {
	from, err := windows.UTF16PtrFromString(filepath.Clean(source))
	if err != nil {
		return err
	}
	to, err := windows.UTF16PtrFromString(filepath.Clean(destination))
	if err != nil {
		return err
	}
	return windows.MoveFileEx(
		from,
		to,
		flags|windows.MOVEFILE_WRITE_THROUGH,
	)
}

func syncDirectoryDurable(string) error {
	return nil
}

func pathHasReparsePoint(path string) bool {
	value, err := windows.UTF16PtrFromString(filepath.Clean(path))
	if err != nil {
		return true
	}
	attributes, err := windows.GetFileAttributes(value)
	return err != nil ||
		attributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
}
