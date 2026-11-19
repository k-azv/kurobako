//go:build windows

package platform

import (
	"errors"
	"fmt"
	"os"
	"syscall"
	"unsafe"
)

const (
	lockFileFailImmediately = 0x00000001
	lockFileExclusiveLock   = 0x00000002
	lockRangeOffset         = 0x40000000
	errorLockViolation      = syscall.Errno(33)
)

var (
	kernel32         = syscall.NewLazyDLL("kernel32.dll")
	procLockFileEx   = kernel32.NewProc("LockFileEx")
	procUnlockFileEx = kernel32.NewProc("UnlockFileEx")
)

func lockFile(file *os.File) error {
	var overlapped syscall.Overlapped
	overlapped.OffsetHigh = lockRangeOffset
	result, _, callErr := procLockFileEx.Call(
		file.Fd(),
		lockFileFailImmediately|lockFileExclusiveLock,
		0,
		1,
		0,
		uintptr(unsafe.Pointer(&overlapped)),
	)
	if result != 0 {
		return nil
	}
	if errors.Is(callErr, errorLockViolation) {
		return errLockUnavailable
	}
	if callErr == syscall.Errno(0) {
		callErr = errors.New("LockFileEx returned no error code")
	}
	return fmt.Errorf("platform: acquire instance lock: %w", callErr)
}

func unlockFile(file *os.File) error {
	var overlapped syscall.Overlapped
	overlapped.OffsetHigh = lockRangeOffset
	result, _, callErr := procUnlockFileEx.Call(
		file.Fd(),
		0,
		1,
		0,
		uintptr(unsafe.Pointer(&overlapped)),
	)
	if result != 0 {
		return nil
	}
	if callErr == syscall.Errno(0) {
		callErr = errors.New("UnlockFileEx returned no error code")
	}
	return fmt.Errorf("platform: release instance lock: %w", callErr)
}
