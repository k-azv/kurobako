//go:build !windows

package mediajob

import (
	"context"
	"errors"
	"os/exec"
	"syscall"
	"time"
)

// Unix 下通过独立进程组隔离 FFmpeg 及其子进程：仅用 exec.CommandContext 默认只会向直接父进程发 SIGKILL，
// 移除后取消或关机时派生子进程与忽略 SIGTERM 的孤儿后代会残留并持续占用 CPU 与文件，且无法先发 SIGTERM 让 FFmpeg 干净退出；
// 守卫测试：TestCancelQueuedAndRunningKillsProcessTree、TestCancelKillsOrphanDescendantIgnoringSIGTERM
func runCommandWithProcessTree(ctx context.Context, cmd *exec.Cmd, grace time.Duration) error {
	if grace <= 0 {
		grace = defaultTermGrace
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return err
	}
	pgid := cmd.Process.Pid
	done := make(chan struct{})
	monitorDone := make(chan struct{})
	go func() {
		defer close(monitorDone)
		select {
		case <-ctx.Done():
			_ = syscall.Kill(-pgid, syscall.SIGTERM)
			timer := time.NewTimer(grace)
			defer timer.Stop()
			select {
			case <-done:
			case <-timer.C:
			}
			// 无论 cmd.Wait 是否已先于宽限期返回，均须对进程组补发 SIGKILL 以清扫忽略 SIGTERM 且关闭管道的孤儿后代进程
			if err := syscall.Kill(-pgid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
				_ = err
			}
		case <-done:
		}
	}()
	waitErr := cmd.Wait()
	close(done)
	<-monitorDone
	if ctxErr := ctx.Err(); ctxErr != nil {
		return ctxErr
	}
	if errors.Is(waitErr, syscall.ESRCH) {
		return nil
	}
	return waitErr
}
