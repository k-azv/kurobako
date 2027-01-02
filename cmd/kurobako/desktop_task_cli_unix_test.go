//go:build !windows

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestTaskCLIPOSIXSignalsInterruptWithoutCancelling(t *testing.T) {
	t.Parallel()
	root := repoRoot(t)
	binary := cachedProdBinary(t, root)
	ctx := context.Background()
	dataDir := t.TempDir()
	s := openDesktopServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), withFastDesktopEngine)
	startTaskControl(t, s, dataDir)

	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	mediaProv := createDesktopMediaProvider(t, s, "信号媒体账号", fake.URL())
	proj := must(s.Projects.CreateProject(ctx, "信号中断项目"))(t)

	runAndSignal := func(sig syscall.Signal, args []string, ready func()) (int, string, string) {
		t.Helper()
		cmdCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		cmd := exec.CommandContext(cmdCtx, binary, append([]string{"--data-dir", dataDir}, args...)...)
		cmd.Env = envWithout(envWithout(os.Environ(), "DISPLAY"), "WAYLAND_DISPLAY")
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		mustOK(t, cmd.Start())
		ready()
		time.Sleep(80 * time.Millisecond)
		mustOK(t, cmd.Process.Signal(sig))
		err := cmd.Wait()
		code := 0
		if err != nil {
			var exitErr *exec.ExitError
			if !errors.As(err, &exitErr) {
				t.Fatalf("wait %v: %v", args, err)
			}
			code = exitErr.ExitCode()
		}
		return code, stdout.String(), stderr.String()
	}

	// 1. SIGINT and SIGTERM on `task wait`.
	vidNode1 := must(s.Projects.CreateCanvasNode(ctx, proj.ID, generation.NodeKindVideo, 0, 0))(t)
	saveDesktopConfig(t, s, vidNode1.Node.ID, mediaProv.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "task-wait信号", nil)
	t1 := must(s.Nodes.SubmitNodeTask(ctx, vidNode1.Node.ID))(t)
	t1Queued := waitDesktopTask(t, s.Catalog, t1.ID, func(st generation.TaskSummary) bool {
		return st.Status == generation.TaskStatusQueued && st.RemoteTaskID != ""
	})
	for _, sig := range []syscall.Signal{syscall.SIGINT, syscall.SIGTERM} {
		cancelBefore := fake.Count("/v2/video_generation/" + t1Queued.RemoteTaskID)
		code, out, errOut := runAndSignal(sig, []string{"task", "wait", t1.ID, "--timeout", "30s"}, func() {})
		if code != controlwire.ExitInterrupted || errOut != "" {
			t.Fatalf("task wait %v = (%d, %q, %q)", sig, code, out, errOut)
		}
		var env struct {
			OK    bool                       `json:"ok"`
			Data  controlwire.TaskWaitResult `json:"data"`
			Error controlwire.APIError       `json:"error"`
		}
		mustOK(t, json.Unmarshal([]byte(out), &env))
		if env.OK || env.Error.Code != controlwire.CodeInterrupted || len(env.Data.Tasks) != 1 || env.Data.Tasks[0].ID != t1.ID || env.Data.Tasks[0].Status != "queued" {
			t.Fatalf("task wait %v envelope = %s", sig, out)
		}
		if fake.Count("/v2/video_generation/"+t1Queued.RemoteTaskID) != cancelBefore || must(s.Catalog.GetTask(ctx, t1.ID))(t).Status != generation.TaskStatusQueued {
			t.Fatalf("task wait %v cancelled backend task", sig)
		}
	}

	// 2. SIGINT and SIGTERM on `node submit --wait`.
	countV2Cancels := func() int {
		n := 0
		for _, req := range fake.Requests("/v2/video_generation/") {
			if req.Method == http.MethodDelete && strings.HasPrefix(req.Path, "/v2/video_generation/") {
				n++
			}
		}
		return n
	}
	for i, sig := range []syscall.Signal{syscall.SIGINT, syscall.SIGTERM} {
		nodeView := must(s.Projects.CreateCanvasNode(ctx, proj.ID, generation.NodeKindVideo, float64(200*(i+1)), 0))(t)
		saveDesktopConfig(t, s, nodeView.Node.ID, mediaProv.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "submit-wait信号", nil)
		cancelBefore := countV2Cancels()
		var createdTaskID string
		code, out, errOut := runAndSignal(sig, []string{"node", "submit", nodeView.Node.ID, "--wait", "--timeout", "30s"}, func() {
			testkit.Eventually(t, 5*time.Second, "node submit created task", func() bool {
				page := must(s.Catalog.ListTasks(ctx, generation.TaskListFilter{NodeID: nodeView.Node.ID, Limit: 5}))(t)
				if len(page.Items) == 1 {
					createdTaskID = page.Items[0].ID
					return true
				}
				return false
			})
		})
		if code != controlwire.ExitInterrupted || errOut != "" {
			t.Fatalf("node submit --wait %v = (%d, %q, %q)", sig, code, out, errOut)
		}
		var env struct {
			OK    bool                       `json:"ok"`
			Data  controlwire.TaskWaitResult `json:"data"`
			Error controlwire.APIError       `json:"error"`
		}
		mustOK(t, json.Unmarshal([]byte(out), &env))
		if env.OK || env.Error.Code != controlwire.CodeInterrupted || len(env.Data.Tasks) != 1 || env.Data.Tasks[0].ID != createdTaskID {
			t.Fatalf("node submit --wait %v envelope = %s (created=%s)", sig, out, createdTaskID)
		}
		if countV2Cancels() != cancelBefore {
			t.Fatalf("node submit --wait %v cancelled backend task", sig)
		}
		if st := must(s.Catalog.GetTask(ctx, createdTaskID))(t); st.Status != generation.TaskStatusPending && st.Status != generation.TaskStatusSubmitting && st.Status != generation.TaskStatusQueued {
			t.Fatalf("node submit --wait %v unexpectedly settled task: %+v", sig, st)
		}
	}

	// 3. SIGINT on `node submit --wait` after partial completion returns FRESH succeeded state & output path.
	fake.SetMediaBytes(nil, nil, cachedDesktopMP4(t))
	partialNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, generation.NodeKindVideo, 800, 0))(t)
	model := s.Catalog.ResolveModelForNode(ctx, mediaProv.ID, "MiniMax-H3", generation.NodeKindVideo)
	partialCfg := must(s.Nodes.GetNodeConfig(ctx, partialNode.Node.ID))(t)
	partialCfg.ProviderID = mediaProv.ID
	partialCfg.ModelID = "MiniMax-H3"
	partialCfg.InputMode = "text-to-video"
	partialCfg.CandidateCount = 2
	partialCfg.Prompt = generation.PromptTokensFromText("partial-submit-wait-signal")
	partialCfg.Params = generation.DefaultParamValues(model.Capabilities, "text-to-video")
	must(s.Nodes.SaveNodeConfig(ctx, partialNode.Node.ID, partialCfg))(t)

	var firstID, secondID string
	code, out, errOut := runAndSignal(syscall.SIGINT, []string{"node", "submit", partialNode.Node.ID, "--wait", "--timeout", "30s"}, func() {
		testkit.Eventually(t, 5*time.Second, "both video candidates queued", func() bool {
			page := must(s.Catalog.ListTasks(ctx, generation.TaskListFilter{NodeID: partialNode.Node.ID, Limit: 5}))(t)
			if len(page.Items) != 2 {
				return false
			}
			if page.Items[0].RemoteTaskID == "" || page.Items[1].RemoteTaskID == "" {
				return false
			}
			firstID = page.Items[0].ID
			secondID = page.Items[1].ID
			fake.SetTaskStatus(page.Items[0].RemoteTaskID, "succeeded")
			return true
		})
		testkit.Eventually(t, 10*time.Second, "first candidate succeeded while second stays queued", func() bool {
			tFirst := must(s.Catalog.GetTask(ctx, firstID))(t)
			tSecond := must(s.Catalog.GetTask(ctx, secondID))(t)
			return tFirst.Status == generation.TaskStatusSucceeded && tSecond.Status == generation.TaskStatusQueued
		})
	})
	if code != controlwire.ExitInterrupted || errOut != "" {
		t.Fatalf("partial node submit --wait SIGINT = (%d, %q, %q)", code, out, errOut)
	}
	var partialEnv struct {
		OK    bool                       `json:"ok"`
		Data  controlwire.TaskWaitResult `json:"data"`
		Error controlwire.APIError       `json:"error"`
	}
	mustOK(t, json.Unmarshal([]byte(out), &partialEnv))
	if partialEnv.OK || partialEnv.Error.Code != controlwire.CodeInterrupted || partialEnv.Data.Completed ||
		partialEnv.Data.Summary.Total != 2 || partialEnv.Data.Summary.Succeeded != 1 || partialEnv.Data.Summary.Active != 1 {
		t.Fatalf("partial interrupt envelope = %s", out)
	}
	var gotFirst, gotSecond *controlwire.TaskDetail
	for i := range partialEnv.Data.Tasks {
		switch partialEnv.Data.Tasks[i].ID {
		case firstID:
			gotFirst = &partialEnv.Data.Tasks[i]
		case secondID:
			gotSecond = &partialEnv.Data.Tasks[i]
		}
	}
	if gotFirst == nil || gotFirst.Status != "succeeded" || gotFirst.OutputFilePath == "" || gotFirst.VersionID == "" {
		t.Fatalf("expected fresh succeeded deliverable for first candidate, got %+v (raw=%s)", gotFirst, out)
	}
	if gotSecond == nil || gotSecond.Status != "queued" {
		t.Fatalf("expected queued second candidate, got %+v (raw=%s)", gotSecond, out)
	}
	if still := must(s.Catalog.GetTask(ctx, secondID))(t); still.Status != generation.TaskStatusQueued {
		t.Fatalf("partial interrupt altered second backend task: %+v", still)
	}

	// 4. SIGINT and SIGTERM during `node.submit` HTTP call (with --wait) return exit 130 & valid JSON.
	for _, sig := range []syscall.Signal{syscall.SIGINT, syscall.SIGTERM} {
		holdDir := t.TempDir()
		submitEntered := make(chan struct{}, 1)
		holdSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == controlwire.OpsPrefix+controlwire.OpNodeSubmit {
				select {
				case submitEntered <- struct{}{}:
				default:
				}
				select {
				case <-r.Context().Done():
				case <-time.After(15 * time.Second):
				}
				return
			}
			w.WriteHeader(http.StatusNotFound)
		}))
		t.Cleanup(holdSrv.Close)
		mustOK(t, controlwire.WriteDiscoveryAtomic(holdDir, controlwire.Discovery{
			SchemaVersion: controlwire.DiscoverySchemaVersion,
			Addr:          strings.TrimPrefix(holdSrv.URL, "http://"),
			Token:         "hold-submit-token",
			DataDir:       holdDir,
		}))
		cmdCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		cmd := exec.CommandContext(cmdCtx, binary, "--data-dir", holdDir, "node", "submit", "node-hold", "--wait", "--timeout", "30s")
		cmd.Env = envWithout(envWithout(os.Environ(), "DISPLAY"), "WAYLAND_DISPLAY")
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		mustOK(t, cmd.Start())
		select {
		case <-submitEntered:
		case <-time.After(5 * time.Second):
			cancel()
			_ = cmd.Wait()
			t.Fatalf("timed out waiting for node.submit during %v", sig)
		}
		time.Sleep(50 * time.Millisecond)
		mustOK(t, cmd.Process.Signal(sig))
		waitErr := cmd.Wait()
		cancel()
		exitCode := 0
		if waitErr != nil {
			var exitErr *exec.ExitError
			if !errors.As(waitErr, &exitErr) {
				t.Fatalf("wait submit-phase %v: %v", sig, waitErr)
			}
			exitCode = exitErr.ExitCode()
		}
		if exitCode != controlwire.ExitInterrupted || stderr.Len() != 0 {
			t.Fatalf("submit-phase %v = (%d, %q, %q)", sig, exitCode, stdout.String(), stderr.String())
		}
		var rawEnv map[string]json.RawMessage
		mustOK(t, json.Unmarshal(stdout.Bytes(), &rawEnv))
		if _, hasData := rawEnv["data"]; hasData {
			t.Fatalf("submit-phase %v must omit data, got %s", sig, stdout.String())
		}
		var env controlwire.ErrorEnvelope
		mustOK(t, json.Unmarshal(stdout.Bytes(), &env))
		if env.Schema != controlwire.EnvelopeSchema || env.OK || env.Error == nil ||
			env.Error.Code != controlwire.CodeInterrupted ||
			env.Error.Params["phase"] != "submit" ||
			env.Error.Params["node_id"] != "node-hold" ||
			env.Error.Message != "Command interrupted during submit before task IDs were returned; submission outcome is unknown." ||
			env.Error.Hint != "" {
			t.Fatalf("submit-phase %v envelope = %s", sig, stdout.String())
		}
	}

	// 5. Interrupt snapshot on `task wait`: partial unavailability keeps only fetched tasks; full unavailability omits data.
	for _, tc := range []struct {
		name               string
		taskIDs            []string
		available          map[string]controlwire.TaskDetail
		wantHasData        bool
		wantTaskIDs        []string
		wantUnavailableIDs string
		wantAllTaskIDs     string
	}{
		{
			name:    "partial_unavailable",
			taskIDs: []string{"t-ok", "t-missing"},
			available: map[string]controlwire.TaskDetail{
				"t-ok": {ID: "t-ok", ProjectID: "proj-snap", NodeID: "node-snap", Status: "succeeded"},
			},
			wantHasData:        true,
			wantTaskIDs:        []string{"t-ok"},
			wantUnavailableIDs: "t-missing",
		},
		{
			name:           "full_unavailable",
			taskIDs:        []string{"t-miss-1", "t-miss-2"},
			available:      map[string]controlwire.TaskDetail{},
			wantHasData:    false,
			wantAllTaskIDs: "t-miss-1,t-miss-2",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snapDir := t.TempDir()
			waitEntered := make(chan struct{}, 1)
			snapSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case controlwire.OpsPrefix + controlwire.OpTaskWait:
					select {
					case waitEntered <- struct{}{}:
					default:
					}
					select {
					case <-r.Context().Done():
					case <-time.After(15 * time.Second):
					}
				case controlwire.OpsPrefix + controlwire.OpTaskGet:
					var req controlwire.TaskGetRequest
					_ = json.NewDecoder(r.Body).Decode(&req)
					detail, ok := tc.available[req.TaskID]
					if !ok {
						w.WriteHeader(http.StatusInternalServerError)
						return
					}
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(controlwire.Envelope[controlwire.TaskDetail]{
						Schema: controlwire.EnvelopeSchema,
						OK:     true,
						Data:   &detail,
					})
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			t.Cleanup(snapSrv.Close)
			mustOK(t, controlwire.WriteDiscoveryAtomic(snapDir, controlwire.Discovery{
				SchemaVersion: controlwire.DiscoverySchemaVersion,
				Addr:          strings.TrimPrefix(snapSrv.URL, "http://"),
				Token:         "snap-token",
				DataDir:       snapDir,
			}))
			cmdArgs := append([]string{"--data-dir", snapDir, "task", "wait"}, tc.taskIDs...)
			cmdArgs = append(cmdArgs, "--timeout", "30s")
			cmdCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
			cmd := exec.CommandContext(cmdCtx, binary, cmdArgs...)
			cmd.Env = envWithout(envWithout(os.Environ(), "DISPLAY"), "WAYLAND_DISPLAY")
			var stdout, stderr bytes.Buffer
			cmd.Stdout, cmd.Stderr = &stdout, &stderr
			mustOK(t, cmd.Start())
			select {
			case <-waitEntered:
			case <-time.After(5 * time.Second):
				cancel()
				_ = cmd.Wait()
				t.Fatalf("timed out waiting for task.wait in %s", tc.name)
			}
			time.Sleep(50 * time.Millisecond)
			mustOK(t, cmd.Process.Signal(syscall.SIGINT))
			waitErr := cmd.Wait()
			cancel()
			exitCode := 0
			if waitErr != nil {
				var exitErr *exec.ExitError
				if !errors.As(waitErr, &exitErr) {
					t.Fatalf("wait %s: %v", tc.name, waitErr)
				}
				exitCode = exitErr.ExitCode()
			}
			if exitCode != controlwire.ExitInterrupted || stderr.Len() != 0 {
				t.Fatalf("%s = (%d, %q, %q)", tc.name, exitCode, stdout.String(), stderr.String())
			}
			var rawEnv map[string]json.RawMessage
			mustOK(t, json.Unmarshal(stdout.Bytes(), &rawEnv))
			_, hasData := rawEnv["data"]
			if hasData != tc.wantHasData {
				t.Fatalf("%s hasData = %v, want %v (raw=%s)", tc.name, hasData, tc.wantHasData, stdout.String())
			}
			var env struct {
				Schema string                      `json:"schema"`
				OK     bool                        `json:"ok"`
				Data   *controlwire.TaskWaitResult `json:"data"`
				Error  *controlwire.APIError       `json:"error"`
			}
			mustOK(t, json.Unmarshal(stdout.Bytes(), &env))
			if env.Schema != controlwire.EnvelopeSchema || env.OK || env.Error == nil || env.Error.Code != controlwire.CodeInterrupted {
				t.Fatalf("%s envelope = %s", tc.name, stdout.String())
			}
			if tc.wantHasData {
				if env.Data == nil || env.Data.Completed || env.Data.Summary.Total != len(tc.wantTaskIDs) || len(env.Data.Tasks) != len(tc.wantTaskIDs) {
					t.Fatalf("%s data = %+v (raw=%s)", tc.name, env.Data, stdout.String())
				}
				for i, wantID := range tc.wantTaskIDs {
					if env.Data.Tasks[i].ID != wantID {
						t.Fatalf("%s tasks[%d].ID = %q, want %q", tc.name, i, env.Data.Tasks[i].ID, wantID)
					}
				}
				if env.Error.Params["unavailable_task_ids"] != tc.wantUnavailableIDs {
					t.Fatalf("%s unavailable_task_ids = %q, want %q", tc.name, env.Error.Params["unavailable_task_ids"], tc.wantUnavailableIDs)
				}
			} else if env.Error.Params["task_ids"] != tc.wantAllTaskIDs || env.Error.Params["snapshot_unavailable"] != "true" {
				t.Fatalf("%s params = %+v, want task_ids=%q snapshot_unavailable=true", tc.name, env.Error.Params, tc.wantAllTaskIDs)
			}
		})
	}
}
