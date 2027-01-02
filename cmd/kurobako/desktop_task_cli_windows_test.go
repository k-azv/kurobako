//go:build windows

package main

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/testkit"
)

const (
	createNewConsole = 0x00000010
	ctrlCEvent       = 0
)

var (
	winKernel32                  = syscall.NewLazyDLL("kernel32.dll")
	procSetConsoleCtrlHandler    = winKernel32.NewProc("SetConsoleCtrlHandler")
	procGenerateConsoleCtrlEvent = winKernel32.NewProc("GenerateConsoleCtrlEvent")
)

// serial: 独立控制台子进程入口（通过 CREATE_NEW_CONSOLE 隔离运行），不应与宿主并发
func TestHelperConsoleCtrlC(t *testing.T) {
	if os.Getenv("KUROBAKO_WIN_CTRL_C_HELPER") != "1" {
		return
	}
	binPath := os.Getenv("KUROBAKO_WIN_HELPER_BIN")
	startedPath := os.Getenv("KUROBAKO_WIN_HELPER_STARTED")
	goPath := os.Getenv("KUROBAKO_WIN_HELPER_GO")
	stdoutPath := os.Getenv("KUROBAKO_WIN_HELPER_STDOUT")
	stderrPath := os.Getenv("KUROBAKO_WIN_HELPER_STDERR")
	codePath := os.Getenv("KUROBAKO_WIN_HELPER_CODE")

	var args []string
	if err := json.Unmarshal([]byte(os.Getenv("KUROBAKO_WIN_HELPER_ARGS_JSON")), &args); err != nil {
		t.Fatalf("unmarshal helper args: %v", err)
	}
	stdoutFile, err := os.Create(stdoutPath)
	if err != nil {
		t.Fatalf("create stdout file: %v", err)
	}
	defer stdoutFile.Close()
	stderrFile, err := os.Create(stderrPath)
	if err != nil {
		t.Fatalf("create stderr file: %v", err)
	}
	defer stderrFile.Close()

	// Do not pass CREATE_NEW_PROCESS_GROUP: Windows disables CTRL_C_EVENT in new process groups.
	child := exec.Command(binPath, args...)
	child.Stdout = stdoutFile
	child.Stderr = stderrFile
	if err := child.Start(); err != nil {
		t.Fatalf("start companion cli: %v", err)
	}
	if err := os.WriteFile(startedPath, []byte("started"), 0o600); err != nil {
		_ = child.Process.Kill()
		t.Fatalf("write started marker: %v", err)
	}

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if _, statErr := os.Stat(goPath); statErr == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, statErr := os.Stat(goPath); statErr != nil {
		_ = child.Process.Kill()
		t.Fatalf("timed out waiting for CTRL_C_EVENT trigger: %v", statErr)
	}

	// Ignore CTRL_C_EVENT only after spawning the child so the child keeps default Ctrl+C delivery.
	r1, _, callErr := procSetConsoleCtrlHandler.Call(0, 1)
	if r1 == 0 {
		_ = child.Process.Kill()
		t.Fatalf("SetConsoleCtrlHandler(NULL, TRUE): %v", callErr)
	}
	r2, _, genErr := procGenerateConsoleCtrlEvent.Call(ctrlCEvent, 0)
	if r2 == 0 {
		_ = child.Process.Kill()
		t.Fatalf("GenerateConsoleCtrlEvent: %v", genErr)
	}

	waitErr := child.Wait()
	code := 0
	if child.ProcessState != nil {
		code = child.ProcessState.ExitCode()
	} else if waitErr != nil {
		t.Fatalf("child wait failed without state: %v", waitErr)
	}
	if err := os.WriteFile(codePath, []byte(strconv.Itoa(code)), 0o600); err != nil {
		t.Fatalf("write exit code: %v", err)
	}
}

func TestWindowsCompanionCLICtrlC(t *testing.T) {
	t.Parallel()
	root := repoRoot(t)
	binDir := filepath.Join(t.TempDir(), "bin")
	mustOK(t, os.MkdirAll(binDir, 0o755))
	cliBin := filepath.Join(binDir, "kurobako.exe")
	buildCmd := exec.Command("go", "build", "-o", cliBin, "./cmd/cli")
	buildCmd.Dir = root
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("build cmd/cli: %v\n%s", err, out)
	}

	selfExe, err := os.Executable()
	mustOK(t, err)

	ctx := context.Background()
	dataDir := t.TempDir()
	s := openDesktopServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), withFastDesktopEngine)
	startTaskControl(t, s, dataDir)

	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	mediaProv := createDesktopMediaProvider(t, s, "Windows信号媒体", fake.URL())
	proj := must(s.Projects.CreateProject(ctx, "Windows信号中断项目"))(t)

	runCtrlC := func(t *testing.T, args []string, waitReady func()) (int, string, string) {
		t.Helper()
		workDir := t.TempDir()
		startedPath := filepath.Join(workDir, "started")
		goPath := filepath.Join(workDir, "go")
		stdoutPath := filepath.Join(workDir, "stdout.json")
		stderrPath := filepath.Join(workDir, "stderr.txt")
		codePath := filepath.Join(workDir, "exit-code.txt")

		fullArgs := append([]string{"--data-dir", dataDir}, args...)
		argsJSON, err := json.Marshal(fullArgs)
		mustOK(t, err)
		helper := exec.Command(selfExe, "-test.run=^TestHelperConsoleCtrlC$")
		helper.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNewConsole}
		helper.Env = append(os.Environ(),
			"KUROBAKO_WIN_CTRL_C_HELPER=1",
			"KUROBAKO_WIN_HELPER_BIN="+cliBin,
			"KUROBAKO_WIN_HELPER_STARTED="+startedPath,
			"KUROBAKO_WIN_HELPER_GO="+goPath,
			"KUROBAKO_WIN_HELPER_STDOUT="+stdoutPath,
			"KUROBAKO_WIN_HELPER_STDERR="+stderrPath,
			"KUROBAKO_WIN_HELPER_CODE="+codePath,
			"KUROBAKO_WIN_HELPER_ARGS_JSON="+string(argsJSON),
		)
		done := make(chan struct {
			out []byte
			err error
		}, 1)
		go func() {
			out, runErr := helper.CombinedOutput()
			done <- struct {
				out []byte
				err error
			}{out, runErr}
		}()

		testkit.Eventually(t, 10*time.Second, "helper started companion cli", func() bool {
			_, statErr := os.Stat(startedPath)
			return statErr == nil
		})
		waitReady()
		time.Sleep(150 * time.Millisecond)
		mustOK(t, os.WriteFile(goPath, []byte("go"), 0o600))

		res := <-done
		if res.err != nil {
			t.Fatalf("helper failed: %v\n%s", res.err, res.out)
		}
		codeRaw, err := os.ReadFile(codePath)
		mustOK(t, err)
		code, err := strconv.Atoi(strings.TrimSpace(string(codeRaw)))
		mustOK(t, err)
		stderrRaw, err := os.ReadFile(stderrPath)
		mustOK(t, err)
		stdoutRaw, err := os.ReadFile(stdoutPath)
		mustOK(t, err)
		return code, string(stdoutRaw), string(stderrRaw)
	}

	t.Run("task_wait", func(t *testing.T) {
		vidNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, generation.NodeKindVideo, 0, 0))(t)
		saveDesktopConfig(t, s, vidNode.Node.ID, mediaProv.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "win-task-wait", nil)
		task := must(s.Nodes.SubmitNodeTask(ctx, vidNode.Node.ID))(t)
		queued := waitDesktopTask(t, s.Catalog, task.ID, func(st generation.TaskSummary) bool {
			return st.Status == generation.TaskStatusQueued && st.RemoteTaskID != ""
		})
		cancelBefore := fake.Count("/v2/video_generation/" + queued.RemoteTaskID)

		code, out, errOut := runCtrlC(t, []string{"task", "wait", task.ID, "--timeout", "30s"}, func() {})
		if code != controlwire.ExitInterrupted || errOut != "" {
			t.Fatalf("task wait CTRL_C_EVENT = (%d, %q, %q)", code, out, errOut)
		}
		var env struct {
			Schema string                      `json:"schema"`
			OK     bool                        `json:"ok"`
			Error  *controlwire.APIError       `json:"error"`
			Data   *controlwire.TaskWaitResult `json:"data"`
		}
		mustOK(t, json.Unmarshal([]byte(out), &env))
		if env.Schema != controlwire.EnvelopeSchema || env.OK || env.Error == nil || env.Error.Code != controlwire.CodeInterrupted {
			t.Fatalf("unexpected envelope: %s", out)
		}
		if env.Data == nil || env.Data.Completed || len(env.Data.Tasks) != 1 || env.Data.Tasks[0].ID != task.ID || env.Data.Tasks[0].Status != "queued" {
			t.Fatalf("unexpected snapshot data: %s", out)
		}
		if fake.Count("/v2/video_generation/"+queued.RemoteTaskID) != cancelBefore {
			t.Fatalf("CTRL_C_EVENT sent remote cancel request")
		}
		if still := must(s.Catalog.GetTask(ctx, task.ID))(t); still.Status != generation.TaskStatusQueued {
			t.Fatalf("CTRL_C_EVENT mutated real backend task: %+v", still)
		}
	})

	t.Run("node_submit_wait", func(t *testing.T) {
		countV2Cancels := func() int {
			n := 0
			for _, req := range fake.Requests("/v2/video_generation/") {
				if req.Method == http.MethodDelete && strings.HasPrefix(req.Path, "/v2/video_generation/") {
					n++
				}
			}
			return n
		}
		vidNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, generation.NodeKindVideo, 200, 0))(t)
		saveDesktopConfig(t, s, vidNode.Node.ID, mediaProv.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "win-submit-wait", nil)
		cancelBefore := countV2Cancels()
		var createdTaskID string

		code, out, errOut := runCtrlC(t, []string{"node", "submit", vidNode.Node.ID, "--wait", "--timeout", "30s"}, func() {
			testkit.Eventually(t, 5*time.Second, "node submit created task", func() bool {
				page := must(s.Catalog.ListTasks(ctx, generation.TaskListFilter{NodeID: vidNode.Node.ID, Limit: 5}))(t)
				if len(page.Items) == 1 {
					createdTaskID = page.Items[0].ID
					return true
				}
				return false
			})
		})
		if code != controlwire.ExitInterrupted || errOut != "" {
			t.Fatalf("node submit --wait CTRL_C_EVENT = (%d, %q, %q)", code, out, errOut)
		}
		var env struct {
			Schema string                      `json:"schema"`
			OK     bool                        `json:"ok"`
			Error  *controlwire.APIError       `json:"error"`
			Data   *controlwire.TaskWaitResult `json:"data"`
		}
		mustOK(t, json.Unmarshal([]byte(out), &env))
		if env.Schema != controlwire.EnvelopeSchema || env.OK || env.Error == nil || env.Error.Code != controlwire.CodeInterrupted {
			t.Fatalf("unexpected envelope: %s", out)
		}
		if env.Data == nil || env.Data.Completed || len(env.Data.Tasks) != 1 || env.Data.Tasks[0].ID != createdTaskID {
			t.Fatalf("unexpected snapshot data: %s (created=%s)", out, createdTaskID)
		}
		if countV2Cancels() != cancelBefore {
			t.Fatalf("CTRL_C_EVENT sent remote cancel request")
		}
		if st := must(s.Catalog.GetTask(ctx, createdTaskID))(t); st.Status != generation.TaskStatusPending && st.Status != generation.TaskStatusSubmitting && st.Status != generation.TaskStatusQueued {
			t.Fatalf("CTRL_C_EVENT unexpectedly settled real backend task: %+v", st)
		}
	})
}
