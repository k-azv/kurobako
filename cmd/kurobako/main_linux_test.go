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
	"github.com/k-azv/kurobako/internal/testkit"
)

func timedCommand(ctx context.Context, dir, name string, args ...string) *exec.Cmd {
	command := exec.CommandContext(ctx, name, args...)
	command.Dir = dir
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	command.Cancel = func() error {
		if command.Process == nil {
			return nil
		}
		if err := syscall.Kill(-command.Process.Pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
			return err
		}
		return nil
	}
	command.WaitDelay = 500 * time.Millisecond
	return command
}

func runCommandWithTimeout(ctx context.Context, command *exec.Cmd) ([]byte, error) {
	var output bytes.Buffer
	command.Stdout, command.Stderr = &output, &output
	if err := command.Start(); err != nil {
		return output.Bytes(), err
	}
	var once sync.Once
	return waitCommand(ctx, command, &output, &once)
}

func waitCommand(ctx context.Context, command *exec.Cmd, output *bytes.Buffer, once *sync.Once) ([]byte, error) {
	err := command.Wait()
	once.Do(func() {
		if command.Process != nil {
			if kErr := syscall.Kill(-command.Process.Pid, syscall.SIGKILL); kErr != nil && !errors.Is(kErr, syscall.ESRCH) {
				err = errors.Join(err, kErr)
			}
		}
	})
	if ctx.Err() != nil {
		return output.Bytes(), errors.Join(err, ctx.Err())
	}
	return output.Bytes(), err
}

func TestRunWithTimeoutProcessGroups(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("process group inspection uses /proc")
	}
	t.Parallel()
	for _, tc := range []struct {
		name      string
		timeout   time.Duration
		waitDelay bool
		wantErr   error
	}{
		{"kills blocked process group", 400 * time.Millisecond, false, context.DeadlineExceeded},
		{"reports WaitDelay and cleans short root", 5 * time.Second, true, exec.ErrWaitDelay},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var shortRoot string
			t.Run("scoped", func(t *testing.T) {
				shortRoot = newShortE2ERoot(t)
				dirPID, childPIDFile, gate := filepath.Join(shortRoot, "d.pid"), filepath.Join(shortRoot, "c.pid"), filepath.Join(shortRoot, "gate")
				tail := "wait"
				if tc.waitDelay {
					tail = fmt.Sprintf("while [ ! -f %q ]; do sleep 0.01; done; exit 0", gate)
				}
				scriptText := fmt.Sprintf("echo $$ > %q\n( echo descendant-start; sleep 30 ) &\necho $! > %q\n%s\n", dirPID, childPIDFile, tail)
				ctx, cancel := context.WithTimeout(context.Background(), tc.timeout)
				defer cancel()
				cmd := timedCommand(ctx, "", "sh", "-c", scriptText)
				var out bytes.Buffer
				cmd.Stdout, cmd.Stderr = &out, &out
				mustOK(t, cmd.Start())
				var once sync.Once
				t.Cleanup(func() { once.Do(func() { _ = cmd.Cancel(); _ = cmd.Wait() }) })
				directPID, childPID := waitPIDFile(t, dirPID), waitPIDFile(t, childPIDFile)
				if pgid, err := syscall.Getpgid(childPID); err != nil || pgid != directPID {
					t.Fatalf("child pgid = %d (err=%v), want %d", pgid, err, directPID)
				}
				if tc.waitDelay {
					mustOK(t, os.WriteFile(gate, []byte("go"), 0o600))
				}
				if data, err := waitCommand(ctx, cmd, &out, &once); !errors.Is(err, tc.wantErr) || !strings.Contains(string(data), "descendant-start") {
					t.Fatalf("waitCommand = %v (want %v), out=%s", err, tc.wantErr, data)
				}
				for _, pid := range []int{directPID, childPID} {
					testkit.Eventually(t, 2*time.Second, fmt.Sprintf("pid %d exit", pid), func() bool {
						data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
						if errors.Is(err, os.ErrNotExist) {
							return true
						}
						idx := strings.LastIndexByte(string(data), ')')
						return err == nil && idx >= 0 && idx+2 < len(data) && data[idx+2] == 'Z'
					})
				}
			})
			if _, err := os.Stat(shortRoot); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("short E2E root survived subtest cleanup: %v", err)
			}
		})
	}
}

func waitPIDFile(t *testing.T, path string) int {
	t.Helper()
	var pid int
	testkit.Eventually(t, 2*time.Second, "pid file "+path, func() bool {
		data, err := os.ReadFile(path)
		v, convErr := strconv.Atoi(strings.TrimSpace(string(data)))
		if err != nil || convErr != nil || v <= 0 {
			return false
		}
		pid = v
		return true
	})
	return pid
}

func newShortE2ERoot(t *testing.T) string {
	t.Helper()
	root := must(os.MkdirTemp("/tmp", "kb-e2e-"))(t)
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	return root
}

func runChecked(t *testing.T, timeout time.Duration, dir, name string, env []string, args ...string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := timedCommand(ctx, dir, name, args...)
	if env != nil {
		cmd.Env = env
	}
	if out, err := runCommandWithTimeout(ctx, cmd); err != nil {
		t.Fatalf("%s %v failed: %v\n%s", name, args, err, out)
	}
}

// serial: 启动隔离无头桌面单实例多进程验收
func TestSingleInstanceDesktopProcesses(test *testing.T) {
	if testing.Short() {
		test.Skip("skipping desktop E2E in -short mode")
	}
	if runtime.GOOS != "linux" {
		test.Skip("single-instance desktop E2E uses headless mutter on Linux")
	}
	for _, cmd := range []string{"mutter", "dbus-daemon", "python3"} {
		if _, err := exec.LookPath(cmd); err != nil {
			test.Skipf("requires %s", cmd)
		}
	}
	if err := exec.Command("python3", "-c", "import dbus, gi").Run(); err != nil {
		test.Skip("requires Python dbus and gi")
	}
	root, output := repoRoot(test), filepath.Join(test.TempDir(), "build")
	// 剥离外层 go test -trimpath 注入的 MYGO_NATIVE_SQLITECORE，避免绕过打包产物的原生 SQLite 资源完整性校验
	runChecked(test, 5*time.Minute, root, filepath.Join(root, "node_modules", ".bin", "mygo"), append(envWithout(os.Environ(), "MYGO_NATIVE_SQLITECORE"), "CGO_ENABLED=0"), "build", "-debug", "-skip-installer", "-o", output)
	shortRoot, longTempRoot := newShortE2ERoot(test), must(os.MkdirTemp("/tmp", "kurobako-long-tmpdir-"))(test)
	test.Cleanup(func() { _ = os.RemoveAll(longTempRoot) })
	longTemp := filepath.Join(longTempRoot, strings.Repeat("nested-", 12))
	mustOK(test, os.MkdirAll(longTemp, 0o700))
	runChecked(test, 5*time.Minute, root, "python3", append(envWithout(os.Environ(), "MYGO_NATIVE_SQLITECORE"), "TMPDIR="+longTemp), filepath.Join(root, "scripts", "run_e2e.py"), "single-instance", "--app", filepath.Join(output, "linux-"+runtime.GOARCH, "kurobako"), "--temp-root", shortRoot)
	if entries := must(os.ReadDir(shortRoot))(test); len(entries) != 0 {
		test.Fatalf("left temporary roots: %v", entries)
	}
}

// serial: 修改环境变量 XDG_CONFIG_HOME 与 KUROBAKO_DATA_DIR，不启用 t.Parallel()
func TestSecondInstanceBinaryExitsBeforeOpeningDatabase(test *testing.T) {
	if runtime.GOOS != "linux" {
		test.Skip("XDG_CONFIG_HOME data directory override targets Linux")
	}
	root := repoRoot(test)
	devBinary := cachedDevBinary(test, root)
	prodBinary := cachedProdBinary(test, root)
	configHome := test.TempDir()
	devDir := filepath.Join(configHome, "Kurobako Dev")
	prodDir := filepath.Join(configHome, "Kurobako")
	overrideDir := filepath.Join(configHome, "Custom Data")
	legacyDir := filepath.Join(configHome, "Legacy Data")

	acquire := func(dir string) chan struct{} {
		test.Helper()
		activated := make(chan struct{}, 1)
		instance, acquired, err := platform.AcquireSingleInstance(dir, func() {
			select {
			case activated <- struct{}{}:
			default:
			}
		})
		if err != nil || !acquired {
			test.Fatalf("acquire instance for %s: acquired=%v err=%v", dir, acquired, err)
		}
		test.Cleanup(func() { mustOK(test, instance.Close()) })
		return activated
	}

	expectActivated := func(label string, ch <-chan struct{}) {
		test.Helper()
		select {
		case <-ch:
		case <-time.After(3 * time.Second):
			test.Fatalf("timed out waiting for %s activation", label)
		}
	}

	devActivated := acquire(devDir)
	prodActivated := acquire(prodDir)
	overrideActivated := acquire(overrideDir)
	legacyActivated := acquire(legacyDir)

	test.Setenv("XDG_CONFIG_HOME", configHome)
	test.Setenv("KUROBAKO_DATA_DIR", "")
	test.Setenv("KUROBAKO_USER_DATA_DIR", legacyDir)
	test.Setenv("MYGO_NATIVE_SQLITECORE", "")

	runChecked(test, 10*time.Second, root, devBinary, nil)
	expectActivated("dev default", devActivated)

	runChecked(test, 10*time.Second, root, prodBinary, nil)
	expectActivated("prod default", prodActivated)

	select {
	case <-legacyActivated:
		test.Fatal("legacy KUROBAKO_USER_DATA_DIR was unexpectedly honored")
	default:
	}

	test.Setenv("KUROBAKO_DATA_DIR", overrideDir)
	runChecked(test, 10*time.Second, root, prodBinary, nil)
	expectActivated("KUROBAKO_DATA_DIR override", overrideActivated)

	for _, dir := range []string{devDir, prodDir, overrideDir, legacyDir} {
		if _, err := os.Stat(filepath.Join(dir, "kurobako.db")); !errors.Is(err, os.ErrNotExist) {
			test.Fatalf("second instance touched database in %s: err=%v", dir, err)
		}
	}
}
