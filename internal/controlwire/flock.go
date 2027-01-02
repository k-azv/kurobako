package controlwire

import (
	"errors"
	"os"
	"path/filepath"
)

var ErrLockUnavailable = errors.New("controlwire: instance lock unavailable")

// ProbeLockHeld 以非阻塞方式探测 kurobako.lock 是否正被桌面实例持有；不创建锁文件也不触发窗口激活
func ProbeLockHeld(dataDir string) (bool, error) {
	lockPath := filepath.Join(dataDir, LockFileName)
	file, err := os.OpenFile(lockPath, os.O_RDWR, 0)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	defer file.Close()
	if err := LockFile(file); err != nil {
		if errors.Is(err, ErrLockUnavailable) {
			return true, nil
		}
		return false, err
	}
	_ = UnlockFile(file)
	return false, nil
}
