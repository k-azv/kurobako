//go:build windows

package mediajob

import (
	"context"
	"errors"
	"os/exec"
	"strconv"
	"syscall"
	"time"
	"unsafe"
)

const (
	windowsCreateNewProcessGroup    = 0x00000200
	jobObjectExtendedLimitInfoClass = 9
	jobObjectLimitKillOnJobClose    = 0x00002000
	processSetQuota                 = 0x0100
	processTerminate                = 0x0001
)

var (
	kernel32                     = syscall.NewLazyDLL("kernel32.dll")
	procCreateJobObjectW         = kernel32.NewProc("CreateJobObjectW")
	procSetInformationJobObject  = kernel32.NewProc("SetInformationJobObject")
	procAssignProcessToJobObject = kernel32.NewProc("AssignProcessToJobObject")
	procTerminateJobObject       = kernel32.NewProc("TerminateJobObject")
	procOpenProcess              = kernel32.NewProc("OpenProcess")
	procCloseHandle              = kernel32.NewProc("CloseHandle")
)

type ioCounters struct {
	ReadOperationCount  uint64
	WriteOperationCount uint64
	OtherOperationCount uint64
	ReadTransferCount   uint64
	WriteTransferCount  uint64
	OtherTransferCount  uint64
}

type jobObjectBasicLimitInformation struct {
	PerProcessUserTimeLimit int64
	PerJobUserTimeLimit     int64
	LimitFlags              uint32
	MinimumWorkingSetSize   uintptr
	MaximumWorkingSetSize   uintptr
	ActiveProcessLimit      uint32
	Affinity                uintptr
	PriorityClass           uint32
	SchedulingClass         uint32
}

type jobObjectExtendedLimitInformation struct {
	BasicLimitInformation jobObjectBasicLimitInformation
	IoInfo                ioCounters
	ProcessMemoryLimit    uintptr
	JobMemoryLimit        uintptr
	PeakProcessMemoryUsed uintptr
	PeakJobMemoryUsed     uintptr
}

// Windows 下使用 Job Object 并启用 KILL_ON_JOB_CLOSE：移除后若仅依赖 cmd.Process.Kill，
// 取消或宿主进程异常终止时派生的 FFmpeg 子进程会残留并持续占用源/临时文件与 CPU；
// 守卫检查：GOOS=windows CGO_ENABLED=0 go test -c ./internal/mediajob/...
func runCommandWithProcessTree(ctx context.Context, cmd *exec.Cmd, _ time.Duration) error {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windowsCreateNewProcessGroup}
	if err := cmd.Start(); err != nil {
		return err
	}

	jobHandle := assignProcessToKillOnCloseJob(uint32(cmd.Process.Pid))
	defer func() {
		if jobHandle != 0 {
			_, _, _ = procCloseHandle.Call(jobHandle)
		}
	}()

	done := make(chan struct{})
	monitorDone := make(chan struct{})
	go func() {
		defer close(monitorDone)
		select {
		case <-ctx.Done():
			if jobHandle != 0 {
				_, _, _ = procTerminateJobObject.Call(jobHandle, 1)
			} else if cmd.Process != nil {
				// Job Object 绑定失败的极端降级路径：移除 taskkill /T /F 后仅调 cmd.Process.Kill 会遗留派生子进程并持续占用文件与 CPU；
				// 守卫检查：GOOS=windows CGO_ENABLED=0 go test -c ./internal/mediajob/...
				killCmd := exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(cmd.Process.Pid))
				killCmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
				_ = killCmd.Run()
				_ = cmd.Process.Kill()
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
	if waitErr != nil && errors.Is(ctx.Err(), context.Canceled) {
		return ctx.Err()
	}
	return waitErr
}

func assignProcessToKillOnCloseJob(pid uint32) uintptr {
	job, _, _ := procCreateJobObjectW.Call(0, 0)
	if job == 0 {
		return 0
	}
	var info jobObjectExtendedLimitInformation
	info.BasicLimitInformation.LimitFlags = jobObjectLimitKillOnJobClose
	ok, _, _ := procSetInformationJobObject.Call(
		job,
		jobObjectExtendedLimitInfoClass,
		uintptr(unsafe.Pointer(&info)),
		uintptr(unsafe.Sizeof(info)),
	)
	if ok == 0 {
		_, _, _ = procCloseHandle.Call(job)
		return 0
	}
	procHandle, _, _ := procOpenProcess.Call(processSetQuota|processTerminate, 0, uintptr(pid))
	if procHandle == 0 {
		_, _, _ = procCloseHandle.Call(job)
		return 0
	}
	defer func() { _, _, _ = procCloseHandle.Call(procHandle) }()
	assigned, _, _ := procAssignProcessToJobObject.Call(job, procHandle)
	if assigned == 0 {
		_, _, _ = procCloseHandle.Call(job)
		return 0
	}
	return job
}
