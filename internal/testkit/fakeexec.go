package testkit

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

// FakeCommandSpec 描述跨平台假可执行命令（如假 ffmpeg / ffprobe）的行为契约，
// 由 WriteFakeCommand 写入同名 .fake.json 供编译好的 Go 桩程序读取
type FakeCommandSpec struct {
	// 任意参数等于 EarlyExitArg 时立即以退出码 0 返回（如 ffmpeg -f null 探测）
	EarlyExitArg string `json:"early_exit_arg,omitempty"`
	// 非空时仅在最后一个参数带该后缀时执行 TouchFile / AppendLastArg* / WaitForFile
	GateLastArgSuffix string `json:"gate_last_arg_suffix,omitempty"`

	PreStdout           string `json:"pre_stdout,omitempty"`
	PreStderr           string `json:"pre_stderr,omitempty"`
	TouchFile           string `json:"touch_file,omitempty"`
	AppendLastArgTo     string `json:"append_last_arg_to,omitempty"`
	AppendLastArgBaseTo string `json:"append_last_arg_base_to,omitempty"`
	WaitForFile         string `json:"wait_for_file,omitempty"`

	// 仅 Unix 使用：触发 SIGTERM 自终止以验证信号退出分类
	SelfSignalTerm bool `json:"self_signal_term,omitempty"`

	WriteLastArgText string `json:"write_last_arg_text,omitempty"`
	CopyToLastArg    string `json:"copy_to_last_arg,omitempty"`
	ExecReal         string `json:"exec_real,omitempty"`

	PostStdout string `json:"post_stdout,omitempty"`
	PostStderr string `json:"post_stderr,omitempty"`
	ExitCode   int    `json:"exit_code,omitempty"`
}

const fakeCommandMainSource = `package main

import (
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

type spec struct {
	EarlyExitArg        string ` + "`json:\"early_exit_arg,omitempty\"`" + `
	GateLastArgSuffix   string ` + "`json:\"gate_last_arg_suffix,omitempty\"`" + `
	PreStdout           string ` + "`json:\"pre_stdout,omitempty\"`" + `
	PreStderr           string ` + "`json:\"pre_stderr,omitempty\"`" + `
	TouchFile           string ` + "`json:\"touch_file,omitempty\"`" + `
	AppendLastArgTo     string ` + "`json:\"append_last_arg_to,omitempty\"`" + `
	AppendLastArgBaseTo string ` + "`json:\"append_last_arg_base_to,omitempty\"`" + `
	WaitForFile         string ` + "`json:\"wait_for_file,omitempty\"`" + `
	SelfSignalTerm      bool   ` + "`json:\"self_signal_term,omitempty\"`" + `
	WriteLastArgText    string ` + "`json:\"write_last_arg_text,omitempty\"`" + `
	CopyToLastArg       string ` + "`json:\"copy_to_last_arg,omitempty\"`" + `
	ExecReal            string ` + "`json:\"exec_real,omitempty\"`" + `
	PostStdout          string ` + "`json:\"post_stdout,omitempty\"`" + `
	PostStderr          string ` + "`json:\"post_stderr,omitempty\"`" + `
	ExitCode            int    ` + "`json:\"exit_code,omitempty\"`" + `
}

func appendLine(path, line string) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		os.Exit(2)
	}
	_, _ = io.WriteString(f, line+"\n")
	_ = f.Close()
}

func copyFile(src, dst string) {
	in, err := os.Open(src)
	if err != nil {
		os.Exit(2)
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		os.Exit(2)
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		os.Exit(2)
	}
	if err := out.Close(); err != nil {
		os.Exit(2)
	}
}

func main() {
	exe, err := os.Executable()
	if err != nil {
		os.Exit(2)
	}
	raw, err := os.ReadFile(exe + ".fake.json")
	if err != nil {
		os.Exit(2)
	}
	var cfg spec
	if err := json.Unmarshal(raw, &cfg); err != nil {
		os.Exit(2)
	}
	args := os.Args[1:]
	if cfg.EarlyExitArg != "" {
		for _, a := range args {
			if a == cfg.EarlyExitArg {
				os.Exit(0)
			}
		}
	}
	lastArg := ""
	if len(args) > 0 {
		lastArg = args[len(args)-1]
	}
	if cfg.PreStdout != "" {
		_, _ = os.Stdout.WriteString(cfg.PreStdout)
	}
	if cfg.PreStderr != "" {
		_, _ = os.Stderr.WriteString(cfg.PreStderr)
	}
	if cfg.SelfSignalTerm {
		if p, err := os.FindProcess(os.Getpid()); err == nil {
			_ = p.Signal(syscall.SIGTERM)
			time.Sleep(time.Second)
		}
		os.Exit(1)
	}
	shouldGate := cfg.GateLastArgSuffix == "" || strings.HasSuffix(lastArg, cfg.GateLastArgSuffix)
	if shouldGate {
		if cfg.TouchFile != "" {
			if err := os.WriteFile(cfg.TouchFile, nil, 0o600); err != nil {
				os.Exit(2)
			}
		}
		if cfg.AppendLastArgTo != "" {
			appendLine(cfg.AppendLastArgTo, lastArg)
		}
		if cfg.AppendLastArgBaseTo != "" {
			appendLine(cfg.AppendLastArgBaseTo, filepath.Base(lastArg))
		}
		if cfg.WaitForFile != "" {
			for {
				if _, err := os.Stat(cfg.WaitForFile); err == nil {
					break
				}
				time.Sleep(20 * time.Millisecond)
			}
		}
	}
	if cfg.WriteLastArgText != "" && lastArg != "" {
		if err := os.WriteFile(lastArg, []byte(cfg.WriteLastArgText), 0o600); err != nil {
			os.Exit(2)
		}
	}
	if cfg.CopyToLastArg != "" && lastArg != "" {
		copyFile(cfg.CopyToLastArg, lastArg)
	}
	if cfg.ExecReal != "" {
		cmd := exec.Command(cfg.ExecReal, args...)
		cmd.Stdin = os.Stdin
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		if err := cmd.Run(); err != nil {
			if exitErr, ok := err.(*exec.ExitError); ok {
				os.Exit(exitErr.ExitCode())
			}
			os.Exit(1)
		}
	}
	if cfg.PostStdout != "" {
		_, _ = os.Stdout.WriteString(cfg.PostStdout)
	}
	if cfg.PostStderr != "" {
		_, _ = os.Stderr.WriteString(cfg.PostStderr)
	}
	os.Exit(cfg.ExitCode)
}
`

var (
	fakeCommandOnce    sync.Once
	fakeCommandBinPath string
	fakeCommandBinErr  error
	fakeCommandGoBin   string
)

// 在测试修改 PATH 之前锁定 go 可执行文件路径，避免 t.Setenv("PATH", ...) 后找不到编译器
func init() {
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	if goroot := runtime.GOROOT(); goroot != "" {
		candidate := filepath.Join(goroot, "bin", "go"+ext)
		if _, err := os.Stat(candidate); err == nil {
			fakeCommandGoBin = candidate
			return
		}
	}
	if found, err := exec.LookPath("go"); err == nil {
		fakeCommandGoBin = found
	}
}

func ensureFakeCommandBinary() (string, error) {
	fakeCommandOnce.Do(func() {
		ext := ""
		if runtime.GOOS == "windows" {
			ext = ".exe"
		}
		sum := sha256.Sum256([]byte(runtime.GOOS + "|" + runtime.GOARCH + "|" + runtime.Version() + "|" + fakeCommandMainSource))
		target := filepath.Join(os.TempDir(), "kurobako-fakeexec-"+hex.EncodeToString(sum[:8])+ext)
		if info, err := os.Stat(target); err == nil && !info.IsDir() {
			fakeCommandBinPath = target
			return
		}
		if fakeCommandGoBin == "" {
			fakeCommandBinErr = fmt.Errorf("testkit: go binary not found")
			return
		}
		buildDir, err := os.MkdirTemp("", "kurobako-fakeexec-src-*")
		if err != nil {
			fakeCommandBinErr = err
			return
		}
		defer os.RemoveAll(buildDir)
		if err := os.WriteFile(filepath.Join(buildDir, "go.mod"), []byte("module fakeexec\n\ngo 1.24\n"), 0o600); err != nil {
			fakeCommandBinErr = err
			return
		}
		if err := os.WriteFile(filepath.Join(buildDir, "main.go"), []byte(fakeCommandMainSource), 0o600); err != nil {
			fakeCommandBinErr = err
			return
		}
		tmpOut := fmt.Sprintf("%s.%d.tmp%s", target, os.Getpid(), ext)
		cmd := exec.Command(fakeCommandGoBin, "build", "-ldflags=-s -w", "-o", tmpOut, "main.go")
		cmd.Dir = buildDir
		cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
		if out, err := cmd.CombinedOutput(); err != nil {
			_ = os.Remove(tmpOut)
			fakeCommandBinErr = fmt.Errorf("testkit: build fake command: %w\n%s", err, out)
			return
		}
		if err := os.Rename(tmpOut, target); err != nil {
			_ = os.Remove(tmpOut)
			if info, statErr := os.Stat(target); statErr != nil || info.IsDir() {
				fakeCommandBinErr = fmt.Errorf("testkit: install fake command: %w", err)
				return
			}
		}
		fakeCommandBinPath = target
	})
	return fakeCommandBinPath, fakeCommandBinErr
}

// WriteFakeCommand 在 dir（为空则新建 t.TempDir()）下安装跨平台假可执行命令并返回其完整路径
// Windows 下会自动补齐 .exe 后缀以兼容 exec.LookPath，行为配置写入同名 .fake.json 旁路文件
func WriteFakeCommand(t *testing.T, dir, name string, spec FakeCommandSpec) string {
	t.Helper()
	binPath, err := ensureFakeCommandBinary()
	if err != nil {
		t.Fatal(err)
	}
	if dir == "" {
		dir = t.TempDir()
	}
	if runtime.GOOS == "windows" && !strings.HasSuffix(strings.ToLower(name), ".exe") {
		name += ".exe"
	}
	target := filepath.Join(dir, name)
	if err := os.Link(binPath, target); err != nil {
		if copyErr := copyExecutable(binPath, target); copyErr != nil {
			t.Fatalf("install fake command %s: link=%v copy=%v", target, err, copyErr)
		}
	}
	raw, err := json.Marshal(spec)
	if err != nil {
		t.Fatalf("marshal fake command spec: %v", err)
	}
	if err := os.WriteFile(target+".fake.json", raw, 0o600); err != nil {
		t.Fatalf("write fake command spec: %v", err)
	}
	return target
}

func copyExecutable(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o700)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}
