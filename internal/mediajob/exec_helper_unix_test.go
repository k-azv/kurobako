//go:build !windows

package mediajob_test

import (
	"os"
	"syscall"
)

// Unix 下通过 execve 原位替换测试辅助进程，保持 PID 与进程组不变以便 Cancel 信号直达真实 ffmpeg；
// 守卫测试：TestVideoSpeedRealFFmpegCases、TestVideoOverlayWatermark/cancel_running_job_cleans_temp_dir
func execOrRunFFmpeg(path string, args []string) int {
	argv := make([]string, 0, len(args)+1)
	argv = append(argv, path)
	argv = append(argv, args...)
	if err := syscall.Exec(path, argv, os.Environ()); err != nil {
		_, _ = os.Stderr.WriteString("exec ffmpeg: " + err.Error() + "\n")
		return 127
	}
	return 0
}
