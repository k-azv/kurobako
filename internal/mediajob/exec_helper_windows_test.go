//go:build windows

package mediajob_test

import (
	"errors"
	"os"
	"os/exec"
)

// Windows 无 execve 原位替换，透传标准流并等待真实 ffmpeg 退出，进程树清理由 production Job Object 接管；
// 守卫检查：GOOS=windows CGO_ENABLED=0 go test -c ./internal/mediajob
func execOrRunFFmpeg(path string, args []string) int {
	cmd := exec.Command(path, args...)
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	err := cmd.Run()
	if err == nil {
		return 0
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return exitErr.ExitCode()
	}
	_, _ = os.Stderr.WriteString("run ffmpeg: " + err.Error() + "\n")
	return 127
}
