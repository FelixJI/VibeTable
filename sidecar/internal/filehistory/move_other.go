//go:build !windows && !linux

package filehistory

import "errors"

func moveExclusive(_, _ string) error { return errors.New("filehistory.exclusive_move_unavailable") }
