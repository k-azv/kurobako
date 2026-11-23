package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/platform"
)

func runWithTimeout(ctx context.Context, name string, args ...string) ([]byte, error) {
	command := timedCommand(ctx, name, args...)
	return runCommandWithTimeout(ctx, command)
}

func runCommandWithTimeout(ctx context.Context, command *exec.Cmd) ([]byte, error) {
	var output bytes.Buffer
	if err := startCommand(command, &output); err != nil {
		return output.Bytes(), err
	}
	var cleanup sync.Once
	return waitCommand(ctx, command, &output, &cleanup)
}

func startCommand(command *exec.Cmd, output *bytes.Buffer) error {
	command.Stdout = output
	command.Stderr = output
	return command.Start()
}

func waitCommand(ctx context.Context, command *exec.Cmd, output *bytes.Buffer, cleanup *sync.Once) ([]byte, error) {
	err := command.Wait()
	cleanup.Do(func() {
		if command.Process == nil {
			return
		}
		cleanupErr := syscall.Kill(-command.Process.Pid, syscall.SIGKILL)
		if cleanupErr != nil && !errors.Is(cleanupErr, syscall.ESRCH) {
			err = errors.Join(err, fmt.Errorf("kill process group: %w", cleanupErr))
		}
	})
	if ctx.Err() != nil {
		return output.Bytes(), errors.Join(err, ctx.Err())
	}
	return output.Bytes(), err
}

func timedCommand(ctx context.Context, name string, args ...string) *exec.Cmd {
	command := exec.CommandContext(ctx, name, args...)
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	command.Cancel = func() error {
		if command.Process == nil {
			return nil
		}
		err := syscall.Kill(-command.Process.Pid, syscall.SIGKILL)
		if errors.Is(err, syscall.ESRCH) {
			return nil
		}
		return err
	}
	command.WaitDelay = 500 * time.Millisecond
	return command
}

func TestRunWithTimeoutKillsBlockedProcessGroup(test *testing.T) {
	if runtime.GOOS != "linux" {
		test.Skip("process group inspection uses /proc")
	}
	dir := test.TempDir()
	directMarker := filepath.Join(dir, "direct.pid")
	childMarker := filepath.Join(dir, "child.pid")
	script := filepath.Join(dir, "blocked.sh")
	contents := `#!/bin/sh
echo "direct-start"
echo $$ > "$DIRECT_MARKER"
( echo "descendant-start"; sleep 30 ) &
echo $! > "$CHILD_MARKER"
wait
`
	if err := os.WriteFile(script, []byte(contents), 0o700); err != nil {
		test.Fatal(err)
	}
	test.Setenv("DIRECT_MARKER", directMarker)
	test.Setenv("CHILD_MARKER", childMarker)
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	type result struct {
		output []byte
		err    error
	}
	finished := make(chan result, 1)
	go func() {
		output, err := runWithTimeout(ctx, script)
		finished <- result{output: output, err: err}
	}()
	directPID := waitPIDFile(test, directMarker)
	childPID := waitPIDFile(test, childMarker)
	pgid, err := syscall.Getpgid(childPID)
	if err != nil {
		test.Fatal(err)
	}
	if pgid != directPID {
		test.Fatalf("child pgid = %d, want %d", pgid, directPID)
	}
	test.Cleanup(func() { _ = syscall.Kill(-pgid, syscall.SIGKILL) })
	select {
	case result := <-finished:
		if !errors.Is(result.err, context.DeadlineExceeded) {
			test.Fatalf("timeout error = %v", result.err)
		}
		if !strings.Contains(string(result.output), "direct-start") ||
			!strings.Contains(string(result.output), "descendant-start") {
			test.Fatalf("process output = %s", result.output)
		}
	case <-time.After(3 * time.Second):
		test.Fatal("blocked process group did not stop")
	}
	waitProcessStopped(test, directPID)
	waitProcessStopped(test, childPID)
}

func TestRunWithTimeoutReportsWaitDelayAndKillsDescendant(test *testing.T) {
	if runtime.GOOS != "linux" {
		test.Skip("process group inspection uses /proc")
	}
	dir := test.TempDir()
	directMarker := filepath.Join(dir, "direct.pid")
	childMarker := filepath.Join(dir, "child.pid")
	gate := filepath.Join(dir, "gate")
	script := filepath.Join(dir, "wait-delay.sh")
	contents := `#!/bin/sh
echo "direct-start"
echo $$ > "$DIRECT_MARKER"
( echo "descendant-start"; sleep 30 ) &
echo $! > "$CHILD_MARKER"
while [ ! -f "$GATE" ]; do sleep 0.01; done
exit 0
`
	if err := os.WriteFile(script, []byte(contents), 0o700); err != nil {
		test.Fatal(err)
	}
	test.Setenv("DIRECT_MARKER", directMarker)
	test.Setenv("CHILD_MARKER", childMarker)
	test.Setenv("GATE", gate)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	command := timedCommand(ctx, script)
	var output bytes.Buffer
	if err := startCommand(command, &output); err != nil {
		test.Fatal(err)
	}
	var waitOnce sync.Once
	test.Cleanup(func() {
		waitOnce.Do(func() {
			if command.Process != nil {
				_ = syscall.Kill(-command.Process.Pid, syscall.SIGKILL)
			}
			_ = command.Wait()
		})
	})
	childPID := waitPIDFile(test, directMarker)
	descendantPID := waitPIDFile(test, childMarker)
	if command.Process == nil || command.Process.Pid != childPID {
		test.Fatalf("direct process pid = %v, want %d", command.Process, childPID)
	}
	childGroup, childErr := syscall.Getpgid(childPID)
	if childErr != nil {
		test.Fatalf("read direct process group: %v", childErr)
	}
	descendantGroup, descendantErr := syscall.Getpgid(descendantPID)
	if descendantErr != nil {
		test.Fatalf("read descendant process group: %v", descendantErr)
	}
	if childGroup != childPID || descendantGroup != childPID {
		test.Fatalf("process groups = %d/%d, want both %d",
			childGroup, descendantGroup, childPID)
	}
	test.Cleanup(func() { _ = syscall.Kill(-childPID, syscall.SIGKILL) })
	if err := os.WriteFile(gate, []byte("release"), 0o600); err != nil {
		test.Fatal(err)
	}
	data, err := waitCommand(ctx, command, &output, &waitOnce)
	if ctx.Err() != nil {
		test.Fatalf("WaitDelay branch hit the external deadline: %v", ctx.Err())
	}
	if !errors.Is(err, exec.ErrWaitDelay) {
		test.Fatalf("combined output error = %v, want ErrWaitDelay", err)
	}
	if !strings.Contains(string(data), "direct-start") ||
		!strings.Contains(string(data), "descendant-start") {
		test.Fatalf("process output = %s", data)
	}
	waitProcessStopped(test, descendantPID)
}

func waitPIDFile(test *testing.T, path string) int {
	test.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		if pid := readPIDFileIfPresent(path); pid > 0 {
			return pid
		}
		if time.Now().After(deadline) {
			test.Fatalf("timed out waiting for pid file %s", path)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func readPIDFile(test *testing.T, path string) int {
	test.Helper()
	pid := readPIDFileIfPresent(path)
	if pid <= 0 {
		test.Fatalf("invalid pid file %s", path)
	}
	return pid
}

func readPIDFileIfPresent(path string) int {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || pid <= 0 {
		return 0
	}
	return pid
}

func waitProcessStopped(test *testing.T, pid int) {
	test.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		state, err := processState(pid)
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ESRCH) || state == 'Z' {
			return
		}
		if err != nil {
			test.Fatal(err)
		}
		if time.Now().After(deadline) {
			test.Fatalf("process %d still running in state %c", pid, state)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func processState(pid int) (byte, error) {
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return 0, err
	}
	closeParen := strings.LastIndexByte(string(data), ')')
	if closeParen < 0 || closeParen+2 >= len(data) {
		return 0, fmt.Errorf("invalid proc stat for %d", pid)
	}
	return data[closeParen+2], nil
}

func newShortE2ERoot(test *testing.T) string {
	test.Helper()
	root, err := os.MkdirTemp("/tmp", "kb-e2e-")
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() {
		if err := os.RemoveAll(root); err != nil {
			test.Errorf("remove short E2E root %s: %v", root, err)
		}
	})
	return root
}

func TestShortE2ERootCleansUpAfterProcessGroupTimeout(test *testing.T) {
	if runtime.GOOS != "linux" {
		test.Skip("process group inspection uses /proc")
	}
	var shortRoot string
	test.Run("subtest scope", func(test *testing.T) {
		shortRoot = newShortE2ERoot(test)
		residual := filepath.Join(shortRoot, "residual", "started")
		pidPath := filepath.Join(shortRoot, "process.pid")
		script := filepath.Join(test.TempDir(), "blocked-short-root.sh")
		contents := `#!/bin/sh
mkdir -p "$(dirname "$RESIDUAL")"
echo $$ > "$PID_PATH"
printf started > "$RESIDUAL"
sleep 30
`
		if err := os.WriteFile(script, []byte(contents), 0o700); err != nil {
			test.Fatal(err)
		}
		test.Setenv("SHORT_ROOT", shortRoot)
		test.Setenv("RESIDUAL", residual)
		test.Setenv("PID_PATH", pidPath)
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		command := timedCommand(ctx, script)
		var output bytes.Buffer
		if err := startCommand(command, &output); err != nil {
			test.Fatal(err)
		}
		var waitOnce sync.Once
		test.Cleanup(func() {
			waitOnce.Do(func() {
				if command.Process != nil {
					_ = syscall.Kill(-command.Process.Pid, syscall.SIGKILL)
				}
				_ = command.Wait()
			})
		})
		test.Cleanup(func() { _ = os.Remove(residual) })
		childPID := waitPIDFile(test, pidPath)
		waitForPath(test, residual)
		if _, err := waitCommand(ctx, command, &output, &waitOnce); !errors.Is(err, context.DeadlineExceeded) {
			test.Fatalf("timeout error = %v, output = %s", err, output.String())
		}
		status, ok := command.ProcessState.Sys().(syscall.WaitStatus)
		if !ok {
			test.Fatalf("process state has type %T", command.ProcessState.Sys())
		}
		if signal := status.Signal(); signal != syscall.SIGKILL {
			test.Fatalf("process exit signal = %v, want %v", signal, syscall.SIGKILL)
		}
		if _, err := os.Stat(residual); err != nil {
			test.Fatalf("residual was not created before cleanup: %v", err)
		}
		if _, err := os.Stat(shortRoot); err != nil {
			test.Fatalf("short root disappeared before subtest cleanup: %v", err)
		}
		if childPID != command.Process.Pid {
			test.Fatalf("child pid = %d, want %d", childPID, command.Process.Pid)
		}
	})
	if _, err := os.Stat(shortRoot); !errors.Is(err, os.ErrNotExist) {
		test.Fatalf("short E2E root survived subtest cleanup: %v", err)
	}
}

func waitForPath(test *testing.T, path string) {
	test.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		if _, err := os.Stat(path); err == nil {
			return
		}
		if time.Now().After(deadline) {
			test.Fatalf("timed out waiting for %s", path)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestSingleInstanceDesktopProcesses(test *testing.T) {
	if runtime.GOOS != "linux" {
		test.Skip("single-instance desktop E2E uses headless mutter on Linux")
	}
	for _, command := range []string{"mutter", "dbus-daemon", "python3"} {
		if _, err := exec.LookPath(command); err != nil {
			test.Skipf("single-instance desktop E2E requires %s", command)
		}
	}
	if err := exec.Command("python3", "-c", "import dbus, gi").Run(); err != nil {
		test.Skip("single-instance desktop E2E requires Python dbus and gi")
	}
	root, err := os.Getwd()
	if err != nil {
		test.Fatal(err)
	}
	output := filepath.Join(test.TempDir(), "build")
	buildCtx, cancelBuild := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancelBuild()
	build := timedCommand(buildCtx, filepath.Join(root, "node_modules", ".bin", "mygo"),
		"build", "-debug", "-skip-installer", "-o", output)
	build.Dir = root
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	result, err := runCommandWithTimeout(buildCtx, build)
	if err != nil {
		test.Fatalf("build desktop app: %v\n%s", err, result)
	}
	app := filepath.Join(output, "linux-"+runtime.GOARCH, "kurobako")
	if _, err := os.Stat(app); err != nil {
		test.Fatalf("desktop binary: %v", err)
	}
	shortRoot := newShortE2ERoot(test)
	longTempRoot, err := os.MkdirTemp("/tmp", "kurobako-long-tmpdir-")
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = os.RemoveAll(longTempRoot) })
	longTemp := filepath.Join(longTempRoot, strings.Repeat("nested-", 12))
	if err := os.MkdirAll(longTemp, 0o700); err != nil {
		test.Fatal(err)
	}
	legacySocket := filepath.Join(longTemp, "kurobako-single-instance-XXXXXXXX", "activation-first.sock")
	if len([]byte(legacySocket))+1 <= 108 {
		test.Fatalf("long TMPDIR fixture does not exceed the Unix socket budget: %s", legacySocket)
	}
	runCtx, cancelRun := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancelRun()
	script := timedCommand(runCtx, "python3",
		filepath.Join(root, "scripts", "e2e-single-instance.py"), app,
		"--temp-root", shortRoot)
	script.Dir = root
	script.Env = append(os.Environ(), "TMPDIR="+longTemp)
	result, err = runCommandWithTimeout(runCtx, script)
	if err != nil {
		test.Fatalf("single-instance E2E: %v\n%s", err, result)
	}
	entries, err := os.ReadDir(shortRoot)
	if err != nil {
		test.Fatal(err)
	}
	if len(entries) != 0 {
		test.Fatalf("single-instance E2E left temporary roots: %v", entries)
	}
}

func TestSecondInstanceBinaryExitsBeforeOpeningDatabase(test *testing.T) {
	if runtime.GOOS != "linux" {
		test.Skip("XDG_CONFIG_HOME data directory override targets Linux")
	}
	root, err := os.Getwd()
	if err != nil {
		test.Fatal(err)
	}
	binary := filepath.Join(test.TempDir(), "kurobako")
	ldflags := "-X github.com/egoist/mygo.packageIdentifier=com.example.kurobako.dev"
	buildCtx, cancelBuild := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancelBuild()
	build := timedCommand(buildCtx, "go", "build", "-ldflags", ldflags, "-o", binary, ".")
	build.Dir = root
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	output, err := runCommandWithTimeout(buildCtx, build)
	if err != nil {
		test.Fatalf("build app: %v\n%s", err, output)
	}

	configHome := test.TempDir()
	dataDir := filepath.Join(configHome, "Kurobako")
	activated := make(chan struct{}, 1)
	instance, acquired, err := platform.AcquireSingleInstance(dataDir, func() {
		select {
		case activated <- struct{}{}:
		default:
		}
	})
	if err != nil {
		test.Fatal(err)
	}
	if !acquired {
		test.Fatal("expected initial instance lock acquisition")
	}
	defer func() {
		if err := instance.Close(); err != nil {
			test.Fatalf("close instance lock: %v", err)
		}
	}()

	test.Setenv("XDG_CONFIG_HOME", configHome)
	test.Setenv("MYGO_NATIVE_SQLITECORE", "")
	runCtx, cancelRun := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelRun()
	second := timedCommand(runCtx, binary)
	second.Dir = root
	output, err = runCommandWithTimeout(runCtx, second)
	if err != nil {
		test.Fatalf("second instance exited with error: %v\n%s", err, output)
	}
	select {
	case <-activated:
	case <-time.After(3 * time.Second):
		test.Fatal("timed out waiting for second-instance activation")
	}
	dbPath := filepath.Join(dataDir, "kurobako.db")
	if _, err := os.Stat(dbPath); !errors.Is(err, os.ErrNotExist) {
		test.Fatalf("second instance touched database %s: err=%v", dbPath, err)
	}
}
