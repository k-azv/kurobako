package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestQuitCoordinationWithTaskWaits(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestQuitCoordinationWithTaskWaits") {
		return
	}
	ctx := context.Background()
	dataDir := t.TempDir()
	s := openDesktopServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), withFastDesktopEngine)
	shell := &desktop{}
	shell.configure(s, nil)
	mustOK(t, shell.startControl(dataDir, "0.1.0"))
	t.Cleanup(func() { _ = shell.shutdown(context.Background()) })

	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	fake.SetMediaBytes(nil, nil, cachedDesktopMP4(t))
	mediaProv := createDesktopMediaProvider(t, s, "退出等待媒体", fake.URL())

	holdText := make(chan struct{})
	defer close(holdText)
	textSrv := startFakeTextServer(t, "退出文本正文", holdText)
	textProv := createDesktopTextProvider(t, s, "退出等待文本", textSrv.URL)

	proj := must(s.Projects.CreateProject(ctx, "退出任务等待"))(t)
	vidNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, generation.NodeKindVideo, 0, 0))(t)
	saveDesktopConfig(t, s, vidNode.Node.ID, mediaProv.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "退出媒体", nil)
	vidTask := must(s.Nodes.SubmitNodeTask(ctx, vidNode.Node.ID))(t)
	waitDesktopTask(t, s.Catalog, vidTask.ID, func(st generation.TaskSummary) bool {
		return st.Status == generation.TaskStatusQueued && st.RemoteTaskID != ""
	})

	textNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, generation.NodeKindText, 200, 0))(t)
	saveDesktopConfig(t, s, textNode.Node.ID, textProv.ID, "cli-text-model", generation.NodeKindText, "script", "退出文本", nil)
	textTask := must(s.Nodes.SubmitNodeTask(ctx, textNode.Node.ID))(t)
	waitDesktopTask(t, s.Catalog, textTask.ID, func(st generation.TaskSummary) bool {
		return st.Status == generation.TaskStatusRunning
	})

	type cliOutcome struct {
		code   int
		out    string
		errOut string
	}
	vidWaitCh := make(chan cliOutcome, 1)
	go func() {
		c, o, e := runTaskCLI(t, dataDir, "task", "wait", vidTask.ID, "--timeout", "30s")
		vidWaitCh <- cliOutcome{c, o, e}
	}()
	textWaitCh := make(chan cliOutcome, 1)
	go func() {
		c, o, e := runTaskCLI(t, dataDir, "task", "wait", textTask.ID, "--timeout", "30s")
		textWaitCh <- cliOutcome{c, o, e}
	}()
	time.Sleep(80 * time.Millisecond)

	// 1. Cancel quit leaves both waits untouched.
	shell.confirmQuit = func(int) (bool, error) { return false, nil }
	if quitting, err := shell.attemptQuit(ctx, false); quitting || err != nil {
		t.Fatalf("cancel quit = (%v, %v)", quitting, err)
	}
	select {
	case got := <-vidWaitCh:
		t.Fatalf("cancel quit disrupted media wait: %+v", got)
	case got := <-textWaitCh:
		t.Fatalf("cancel quit disrupted text wait: %+v", got)
	default:
	}

	// 2. Confirm quit -> PauseForQuit settles streaming text task & pauses new submit -> save fails -> ResumeFromQuit keeps remote wait online.
	pausedSubmitCode := 0
	pausedSubmitOut := ""
	pausedSubmitNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, generation.NodeKindVideo, 400, 0))(t)
	saveDesktopConfig(t, s, pausedSubmitNode.Node.ID, mediaProv.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "暂停窗口提交", nil)
	shell.confirmQuit = func(int) (bool, error) { return true, nil }
	shell.coordinator = platform.NewQuitCoordinator(s.Store, s.Changes, func(context.Context) error {
		pausedSubmitCode, pausedSubmitOut, _ = runTaskCLI(t, dataDir, "node", "submit", pausedSubmitNode.Node.ID)
		return errors.New("save failed")
	}, s.Catalog, s.Media)
	shell.coordinator.SetPreStop(shell.stopControl)
	if quitting, err := shell.attemptQuit(ctx, false); quitting || !errors.Is(err, platform.ErrQuitSaveFailed) {
		t.Fatalf("save-fail quit = (%v, %v)", quitting, err)
	}
	if pausedSubmitCode != controlwire.ExitFailed || !strings.Contains(pausedSubmitOut, controlwire.CodeTaskEnginePaused) {
		t.Fatalf("submit while paused = (%d, %q), want exit 1 task_engine_paused", pausedSubmitCode, pausedSubmitOut)
	}
	textRes := <-textWaitCh
	if textRes.code != controlwire.ExitFailed || textRes.errOut != "" || !strings.Contains(textRes.out, `"status":"failed"`) {
		t.Fatalf("text wait after pause/resume = %+v", textRes)
	}
	select {
	case got := <-vidWaitCh:
		t.Fatalf("save-fail rollback disrupted remote media wait: %+v", got)
	default:
	}

	// Complete remote wait to confirm control channel stayed alive after save-fail rollback.
	fake.CompleteQueued()
	vidRes := <-vidWaitCh
	if vidRes.code != controlwire.ExitOK || vidRes.errOut != "" {
		t.Fatalf("remote wait after rollback = %+v", vidRes)
	}

	// 3. Irreversible quit wakes in-flight wait with exit 3 desktop_shutting_down + top-level data snapshot.
	vidNode2 := must(s.Projects.CreateCanvasNode(ctx, proj.ID, generation.NodeKindVideo, 600, 0))(t)
	saveDesktopConfig(t, s, vidNode2.Node.ID, mediaProv.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "不可逆退出唤醒", nil)
	vidTask2 := must(s.Nodes.SubmitNodeTask(ctx, vidNode2.Node.ID))(t)
	waitDesktopTask(t, s.Catalog, vidTask2.ID, func(st generation.TaskSummary) bool {
		return st.Status == generation.TaskStatusQueued && st.RemoteTaskID != ""
	})
	wakeCh := make(chan cliOutcome, 1)
	go func() {
		c, o, e := runTaskCLI(t, dataDir, "task", "wait", vidTask2.ID, "--timeout", "30s")
		wakeCh <- cliOutcome{c, o, e}
	}()
	time.Sleep(80 * time.Millisecond)

	shell.coordinator = platform.NewQuitCoordinator(s.Store, s.Changes, nil, s.Catalog, s.Media)
	shell.coordinator.SetPreStop(shell.stopControl)
	if quitting, err := shell.attemptQuit(ctx, false); !quitting || err != nil {
		t.Fatalf("irreversible quit = (%v, %v)", quitting, err)
	}
	wakeRes := <-wakeCh
	if wakeRes.code != controlwire.ExitHostUnavailable || wakeRes.errOut != "" {
		t.Fatalf("wait on irreversible quit = %+v", wakeRes)
	}
	var shutEnv struct {
		OK    bool                       `json:"ok"`
		Data  controlwire.TaskWaitResult `json:"data"`
		Error controlwire.APIError       `json:"error"`
	}
	mustOK(t, json.Unmarshal([]byte(wakeRes.out), &shutEnv))
	if shutEnv.OK || shutEnv.Error.Code != controlwire.CodeDesktopShuttingDown || len(shutEnv.Data.Tasks) != 1 || shutEnv.Data.Tasks[0].ID != vidTask2.ID {
		t.Fatalf("unexpected shutdown wait envelope: %s", wakeRes.out)
	}

	// 4. Abrupt TCP connection drop during wait exits 3 desktop_shutting_down without fabricated data.
	dropDir := t.TempDir()
	submittedDropTask := controlwire.TaskDetail{
		ID:        "t-sub-drop",
		ProjectID: "proj-drop",
		NodeID:    "node-drop",
		Status:    "queued",
	}
	dropSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == controlwire.OpsPrefix+controlwire.OpNodeSubmit {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(controlwire.Envelope[controlwire.NodeSubmitResult]{
				Schema: controlwire.EnvelopeSchema,
				OK:     true,
				Data:   &controlwire.NodeSubmitResult{NodeID: "node-drop", ProjectID: "proj-drop", Tasks: []controlwire.TaskDetail{submittedDropTask}},
			})
			return
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			return
		}
		conn, _, err := hj.Hijack()
		if err == nil {
			_ = conn.Close()
		}
	}))
	t.Cleanup(dropSrv.Close)
	mustOK(t, controlwire.WriteDiscoveryAtomic(dropDir, controlwire.Discovery{
		SchemaVersion: controlwire.DiscoverySchemaVersion,
		Addr:          strings.TrimPrefix(dropSrv.URL, "http://"),
		Token:         "drop-token",
		DataDir:       dropDir,
	}))
	for _, tc := range []struct {
		name        string
		args        []string
		wantTaskIDs string
	}{
		{"task wait", []string{"task", "wait", "t-drop", "--timeout", "10s"}, "t-drop"},
		{"node submit --wait", []string{"node", "submit", "node-drop", "--wait", "--timeout", "10s"}, "t-sub-drop"},
	} {
		code, out, errOut := runTaskCLI(t, dropDir, tc.args...)
		if code != controlwire.ExitHostUnavailable || errOut != "" {
			t.Fatalf("abrupt disconnect %s = (%d, %q, %q)", tc.name, code, out, errOut)
		}
		var rawEnv map[string]json.RawMessage
		mustOK(t, json.Unmarshal([]byte(out), &rawEnv))
		if _, hasData := rawEnv["data"]; hasData {
			t.Fatalf("abrupt disconnect %s must omit fabricated data: %s", tc.name, out)
		}
		var env controlwire.ErrorEnvelope
		mustOK(t, json.Unmarshal([]byte(out), &env))
		if env.OK || env.Error == nil || env.Error.Code != controlwire.CodeDesktopShuttingDown ||
			env.Error.Params["task_ids"] != tc.wantTaskIDs || env.Error.Params["snapshot_unavailable"] != "true" {
			t.Fatalf("abrupt disconnect %s envelope = %s", tc.name, out)
		}
	}
}
