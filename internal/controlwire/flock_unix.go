//go:build !windows

package controlwire

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

func LockFile(file *os.File) error {
	for {
		err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		switch {
		case err == nil:
			return nil
		case errors.Is(err, syscall.EINTR):
			continue
		case errors.Is(err, syscall.EWOULDBLOCK), errors.Is(err, syscall.EAGAIN):
			return ErrLockUnavailable
		default:
			return fmt.Errorf("controlwire: acquire instance lock: %w", err)
		}
	}
}

func UnlockFile(file *os.File) error {
	for {
		err := syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
		switch {
		case err == nil:
			return nil
		case errors.Is(err, syscall.EINTR):
			continue
		default:
			return fmt.Errorf("controlwire: release instance lock: %w", err)
		}
	}
}
