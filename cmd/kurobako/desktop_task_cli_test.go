package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/app"
	"github.com/k-azv/kurobako/internal/cli"
	"github.com/k-azv/kurobako/internal/control"
	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func runTaskCLI(t *testing.T, dataDir string, args ...string) (int, string, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	fullArgs := append([]string{"--data-dir", dataDir}, args...)
	code := cli.Run(context.Background(), fullArgs, cli.Options{
		Version:     "0.1.0",
		Stdout:      &stdout,
		Stderr:      &stderr,
		RetryWindow: 300 * time.Millisecond,
	})
	return code, stdout.String(), stderr.String()
}

func startTaskControl(t *testing.T, s *app.Services, dataDir string) *control.Server {
	t.Helper()
	srv, err := control.Start(control.Options{
		Services: s,
		DataDir:  dataDir,
		Version:  "0.1.0",
	})
	mustOK(t, err)
	t.Cleanup(func() { _ = srv.CloseForQuit(context.Background()) })
	return srv
}

func createDesktopTextProvider(t *testing.T, s *app.Services, name, baseURL string) generation.ProviderSummary {
	t.Helper()
	vision := true
	reasoning := false
	return must(s.Catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: name, BaseURL: baseURL, APIKey: "desktop-text-key",
		Models: []generation.ProviderModelInput{{
			ModelID: "cli-text-model", NodeKind: generation.NodeKindText,
			Source: generation.ModelSourceManual, Enabled: true,
			Binding: "llm/openai_chat",
			Text: &generation.TextModelInput{
				Overrides: &generation.TextOverrides{Vision: &vision, Reasoning: &reasoning},
			},
		}},
	}))(t)
}

func startFakeTextServer(t *testing.T, body string, hold <-chan struct{}) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fl, _ := w.(http.Flusher)
		chunk, _ := json.Marshal(map[string]any{
			"choices": []any{map[string]any{"delta": map[string]any{"content": body}}},
		})
		_, _ = fmt.Fprintf(w, "data: %s\n\n", chunk)
		if fl != nil {
			fl.Flush()
		}
		if hold != nil {
			select {
			case <-hold:
			case <-r.Context().Done():
				return
			}
		}
		done, _ := json.Marshal(map[string]any{
			"choices": []any{map[string]any{"delta": map[string]string{}, "finish_reason": "stop"}},
		})
		_, _ = fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", done)
		if fl != nil {
			fl.Flush()
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func saveDesktopImageCandidateConfig(t *testing.T, s *app.Services, nodeID, providerID, prompt string, candidates int) {
	t.Helper()
	ctx := context.Background()
	model := s.Catalog.ResolveModelForNode(ctx, providerID, "image-01", generation.NodeKindImage)
	current := must(s.Nodes.GetNodeConfig(ctx, nodeID))(t)
	current.ProviderID = providerID
	current.ModelID = "image-01"
	current.InputMode = "text-to-image"
	current.CandidateCount = candidates
	current.Prompt = generation.PromptTokensFromText(prompt)
	current.Params = generation.DefaultParamValues(model.Capabilities, "text-to-image")
	must(s.Nodes.SaveNodeConfig(ctx, nodeID, current))(t)
}

func TestTaskCLISubmitListGetRefreshAndDeletedHistory(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	s := openDesktopServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), withFastDesktopEngine)
	startTaskControl(t, s, dataDir)

	fake := testkit.NewMiniMaxFakeServer(t)
	imgBytes := testkit.PNG(4, 4)
	fake.SetMediaBytes(imgBytes, nil, cachedDesktopMP4(t))
	multiImgSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/image_generation" {
			var req struct {
				N int `json:"n"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			n := max(1, req.N)
			images := make([]string, n)
			enc := base64.StdEncoding.EncodeToString(imgBytes)
			for i := range images {
				images[i] = enc
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
				"data":      map[string]any{"image_base64": images},
			})
			return
		}
		target, err := http.NewRequestWithContext(r.Context(), r.Method, fake.URL()+r.URL.RequestURI(), r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		target.Header = r.Header.Clone()
		resp, err := http.DefaultClient.Do(target)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		for k, vals := range resp.Header {
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(resp.StatusCode)
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(resp.Body)
		_, _ = w.Write(buf.Bytes())
	}))
	t.Cleanup(multiImgSrv.Close)
	mediaProv := createDesktopMediaProvider(t, s, "任务媒体账号", multiImgSrv.URL)

	textSrv := startFakeTextServer(t, "完整生成的文本正文内容", nil)
	textProv := createDesktopTextProvider(t, s, "任务文本账号", textSrv.URL)

	proj := must(s.Projects.CreateProject(ctx, "任务契约项目"))(t)
	otherProj := must(s.Projects.CreateProject(ctx, "其它项目"))(t)

	// 1. Single-candidate image submit returns tasks[] (len=1).
	singleNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, generation.NodeKindImage, 0, 0))(t)
	saveDesktopImageCandidateConfig(t, s, singleNode.Node.ID, mediaProv.ID, "单候选图片", 1)
	code, out, errOut := runTaskCLI(t, dataDir, "node", "submit", singleNode.Node.ID)
	if code != controlwire.ExitOK || errOut != "" {
		t.Fatalf("single node submit = (%d, %q, %q)", code, out, errOut)
	}
	var singleEnv controlwire.Envelope[controlwire.NodeSubmitResult]
	mustOK(t, json.Unmarshal([]byte(out), &singleEnv))
	if singleEnv.Data == nil || len(singleEnv.Data.Tasks) != 1 || singleEnv.Data.BatchID != "" {
		t.Fatalf("single submit data = %+v", singleEnv.Data)
	}
	singleTaskID := singleEnv.Data.Tasks[0].ID

	// Wait for single image task and check inlined media deliverables (zero loopback URLs).
	code, out, errOut = runTaskCLI(t, dataDir, "task", "wait", singleTaskID, "--timeout", "10s")
	if code != controlwire.ExitOK || errOut != "" {
		t.Fatalf("single task wait = (%d, %q, %q)", code, out, errOut)
	}
	if strings.Contains(out, "media_url") || strings.Contains(out, "thumbnail_url") {
		t.Fatalf("task wait leaked loopback URL: %s", out)
	}
	var singleWaitEnv controlwire.Envelope[controlwire.TaskWaitResult]
	mustOK(t, json.Unmarshal([]byte(out), &singleWaitEnv))
	singleTask := singleWaitEnv.Data.Tasks[0]
	if singleTask.Status != "succeeded" || singleTask.VersionID == "" || singleTask.VersionNumber == nil ||
		singleTask.AdoptedAsCurrent == nil || !*singleTask.AdoptedAsCurrent ||
		singleTask.OutputAssetID == "" || singleTask.OutputFilePath == "" ||
		singleTask.ReadOnly == nil || !*singleTask.ReadOnly || singleTask.Media == nil {
		t.Fatalf("single media deliverable = %+v", singleTask)
	}
	if _, err := os.Stat(singleTask.OutputFilePath); err != nil {
		t.Fatalf("output_file_path stat failed: %v", err)
	}

	// 2. Multi-candidate image submit --wait returns all candidate task IDs and converges.
	multiNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, generation.NodeKindImage, 200, 0))(t)
	saveDesktopImageCandidateConfig(t, s, multiNode.Node.ID, mediaProv.ID, "多候选图片", 2)
	code, out, errOut = runTaskCLI(t, dataDir, "node", "submit", multiNode.Node.ID, "--wait", "--timeout", "10s")
	if code != controlwire.ExitOK || errOut != "" {
		t.Fatalf("multi submit --wait = (%d, %q, %q)", code, out, errOut)
	}
	var multiWaitEnv controlwire.Envelope[controlwire.TaskWaitResult]
	mustOK(t, json.Unmarshal([]byte(out), &multiWaitEnv))
	if !multiWaitEnv.Data.Completed || multiWaitEnv.Data.Summary.Total != 2 || multiWaitEnv.Data.Summary.Succeeded != 2 || len(multiWaitEnv.Data.Tasks) != 2 {
		t.Fatalf("multi submit --wait data = %+v", multiWaitEnv.Data)
	}
	if multiWaitEnv.Data.Tasks[0].BatchID == "" || multiWaitEnv.Data.Tasks[0].BatchID != multiWaitEnv.Data.Tasks[1].BatchID {
		t.Fatalf("multi candidates did not share batch_id: %+v", multiWaitEnv.Data.Tasks)
	}

	// 3. Text node submit --wait inlines full text_body and bypasses desktop undo stack.
	textNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, generation.NodeKindText, 400, 0))(t)
	must(s.Nodes.UpdateTextNodeBody(ctx, textNode.Node.ID, "原始文本"))(t)
	saveDesktopConfig(t, s, textNode.Node.ID, textProv.ID, "cli-text-model", generation.NodeKindText, "script", "生成新正文", nil)
	code, out, errOut = runTaskCLI(t, dataDir, "node", "submit", textNode.Node.ID, "--wait", "--timeout", "10s")
	if code != controlwire.ExitOK || errOut != "" {
		t.Fatalf("text submit --wait = (%d, %q, %q)", code, out, errOut)
	}
	var textWaitEnv controlwire.Envelope[controlwire.TaskWaitResult]
	mustOK(t, json.Unmarshal([]byte(out), &textWaitEnv))
	if textWaitEnv.Data.Tasks[0].TextBody == nil || *textWaitEnv.Data.Tasks[0].TextBody != "完整生成的文本正文内容" {
		t.Fatalf("text wait deliverable = %+v", textWaitEnv.Data.Tasks[0])
	}
	if undoState := must(s.Undo.State(ctx, proj.ID))(t); undoState.CanUndo {
		t.Fatalf("CLI text submit polluted desktop undo stack: %+v", undoState)
	}

	// 4. Desktop HideCompletedTasks must NOT hide rows from `task list`.
	hiddenCount := must(s.Catalog.HideCompletedTasks(ctx, proj.ID))(t)
	if hiddenCount == 0 {
		t.Fatal("expected HideCompletedTasks to hide completed tasks")
	}
	code, out, errOut = runTaskCLI(t, dataDir, "task", "list", "--project", proj.ID, "--limit", "2", "--offset", "0")
	if code != controlwire.ExitOK || errOut != "" {
		t.Fatalf("task list = (%d, %q, %q)", code, out, errOut)
	}
	var listEnv controlwire.Envelope[controlwire.TaskListResult]
	mustOK(t, json.Unmarshal([]byte(out), &listEnv))
	if listEnv.Data.Total != 4 || !listEnv.Data.HasMore || len(listEnv.Data.Items) != 2 {
		t.Fatalf("task list page1 = %+v", listEnv.Data)
	}
	// Filter by node + status and confirm empty result on unrelated project.
	code, out, _ = runTaskCLI(t, dataDir, "task", "list", "--node", singleNode.Node.ID, "--status", "succeeded")
	if code != controlwire.ExitOK {
		t.Fatalf("filtered task list = (%d, %q)", code, out)
	}
	var nodeListEnv controlwire.Envelope[controlwire.TaskListResult]
	mustOK(t, json.Unmarshal([]byte(out), &nodeListEnv))
	if nodeListEnv.Data.Total != 1 || nodeListEnv.Data.Items[0].ID != singleTaskID {
		t.Fatalf("node filtered list = %+v", nodeListEnv.Data)
	}
	code, out, _ = runTaskCLI(t, dataDir, "task", "list", "--project", otherProj.ID)
	mustOK(t, json.Unmarshal([]byte(out), &nodeListEnv))
	if code != controlwire.ExitOK || nodeListEnv.Data.Total != 0 {
		t.Fatalf("otherProj list = %+v", nodeListEnv.Data)
	}

	// 5. Historical succeeded task with deleted version AND deleted asset stays succeeded and omits deleted fields.
	nonSelectedVerID := ""
	nonSelectedTaskID := ""
	nonSelectedAssetID := ""
	for _, task := range multiWaitEnv.Data.Tasks {
		if task.AdoptedAsCurrent != nil && !*task.AdoptedAsCurrent {
			nonSelectedVerID = task.VersionID
			nonSelectedTaskID = task.ID
			nonSelectedAssetID = task.OutputAssetID
			break
		}
	}
	if nonSelectedVerID == "" {
		t.Fatalf("expected one non-selected version in %+v", multiWaitEnv.Data.Tasks)
	}
	must(s.Nodes.DeleteGenerationVersion(ctx, multiNode.Node.ID, nonSelectedVerID))(t)
	_, err := s.Store.Transaction(ctx, []sqlite.Statement{
		{SQL: "UPDATE generation_tasks SET output_asset_id=NULL WHERE id=?", Args: []any{nonSelectedTaskID}},
		{SQL: "DELETE FROM project_assets WHERE id=?", Args: []any{nonSelectedAssetID}},
	})
	mustOK(t, err)
	code, out, errOut = runTaskCLI(t, dataDir, "task", "get", nonSelectedTaskID)
	if code != controlwire.ExitOK || errOut != "" {
		t.Fatalf("task get deleted history = (%d, %q, %q)", code, out, errOut)
	}
	var histEnv controlwire.Envelope[controlwire.TaskDetail]
	mustOK(t, json.Unmarshal([]byte(out), &histEnv))
	h := histEnv.Data
	if h.Status != "succeeded" || h.VersionID != "" || h.VersionNumber != nil || h.AdoptedAsCurrent != nil ||
		h.OutputAssetID != "" || h.OutputFilePath != "" || h.ReadOnly != nil || h.Media != nil {
		t.Fatalf("deleted history leaked stale fields: %+v", h)
	}

	// 6. Derived task output_node_id is returned on task get.
	mustExecDesktop(t, s.Store, sqlite.Statement{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,target_kind,driver_kind,operation,output_node_id,
			status,provider_id,model_id,input_mode,created_at,updated_at,finished_at
		) VALUES('derived-ok',?,'','image','derived','local','video_extract_frame','derived-node-1','succeeded','','','',1,2,2)`,
		Args: []any{proj.ID},
	})
	code, out, _ = runTaskCLI(t, dataDir, "task", "get", "derived-ok")
	var derivedEnv controlwire.Envelope[controlwire.TaskDetail]
	mustOK(t, json.Unmarshal([]byte(out), &derivedEnv))
	if code != controlwire.ExitOK || derivedEnv.Data.OutputNodeID != "derived-node-1" {
		t.Fatalf("derived task get = (%d, %+v)", code, derivedEnv.Data)
	}

	// 7. task get --refresh triggers read-only remote refresh.
	fake.SetInitialV2Status("queued")
	vidNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, generation.NodeKindVideo, 600, 0))(t)
	saveDesktopConfig(t, s, vidNode.Node.ID, mediaProv.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "刷新验证", nil)
	vidTask := must(s.Nodes.SubmitNodeTask(ctx, vidNode.Node.ID))(t)
	vidQueued := waitDesktopTask(t, s.Catalog, vidTask.ID, func(st generation.TaskSummary) bool {
		return st.Status == generation.TaskStatusQueued && st.RemoteTaskID != ""
	})
	beforeRefresh := fake.Count("/v2/query/video_generation/" + vidQueued.RemoteTaskID)
	fake.CompleteQueued()
	code, out, errOut = runTaskCLI(t, dataDir, "task", "get", vidTask.ID, "--refresh")
	if code != controlwire.ExitOK || errOut != "" {
		t.Fatalf("task get --refresh = (%d, %q, %q)", code, out, errOut)
	}
	if fake.Count("/v2/query/video_generation/"+vidQueued.RemoteTaskID) <= beforeRefresh {
		t.Fatal("task get --refresh did not query remote provider")
	}
	var refreshedEnv controlwire.Envelope[controlwire.TaskDetail]
	mustOK(t, json.Unmarshal([]byte(out), &refreshedEnv))
	if refreshedEnv.Data.Status != "archiving" && refreshedEnv.Data.Status != "succeeded" {
		t.Fatalf("refreshed task status = %+v", refreshedEnv.Data)
	}
}

func TestTaskCLIWaitTimeoutPartialStallCancelAndAbandon(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	s := openDesktopServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), withFastDesktopEngine)
	startTaskControl(t, s, dataDir)

	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	fake.SetMediaBytes(testkit.PNG(4, 4), nil, cachedDesktopMP4(t))
	mediaProv := createDesktopMediaProvider(t, s, "控制媒体账号", fake.URL())

	proj := must(s.Projects.CreateProject(ctx, "等待与控制项目"))(t)
	vidNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, generation.NodeKindVideo, 0, 0))(t)
	saveDesktopConfig(t, s, vidNode.Node.ID, mediaProv.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "超时任务", nil)

	// 1. Invalid timeouts (<= 0 or malformed) return exit 2 and never submit.
	for _, args := range [][]string{
		{"task", "wait", "any-id", "--timeout", "0s"},
		{"task", "wait", "any-id", "--timeout=-1s"},
		{"task", "wait", "any-id", "--timeout", "nope"},
		{"node", "submit", vidNode.Node.ID, "--wait", "--timeout", "0"},
	} {
		code, out, errOut := runTaskCLI(t, dataDir, args...)
		if code != controlwire.ExitInvalidArgs || errOut != "" || !strings.Contains(out, `"code":"invalid_args"`) {
			t.Fatalf("args %v = (%d, %q, %q), want exit 2 invalid_args", args, code, out, errOut)
		}
	}
	if lockedErr := generation.EnsureNodeWritable(ctx, s.Store, vidNode.Node.ID); lockedErr != nil {
		t.Fatalf("node should not have been submitted on invalid timeout: %v", lockedErr)
	}

	// 2. Timeout returns exit 4 with top-level data snapshot and NEVER cancels backend task.
	vidTask := must(s.Nodes.SubmitNodeTask(ctx, vidNode.Node.ID))(t)
	vidQueued := waitDesktopTask(t, s.Catalog, vidTask.ID, func(st generation.TaskSummary) bool {
		return st.Status == generation.TaskStatusQueued && st.RemoteTaskID != ""
	})
	code, out, errOut := runTaskCLI(t, dataDir, "task", "wait", vidTask.ID, "--timeout", "80ms")
	if code != controlwire.ExitTimeout || errOut != "" {
		t.Fatalf("wait timeout = (%d, %q, %q)", code, out, errOut)
	}
	var timeoutEnv struct {
		OK    bool                       `json:"ok"`
		Data  controlwire.TaskWaitResult `json:"data"`
		Error controlwire.APIError       `json:"error"`
	}
	mustOK(t, json.Unmarshal([]byte(out), &timeoutEnv))
	if timeoutEnv.OK || timeoutEnv.Error.Code != controlwire.CodeTimeout || !timeoutEnv.Data.TimedOut ||
		len(timeoutEnv.Data.Tasks) != 1 || timeoutEnv.Data.Tasks[0].ID != vidTask.ID || timeoutEnv.Data.Tasks[0].Status != "queued" {
		t.Fatalf("unexpected timeout envelope: %s", out)
	}
	if still := must(s.Catalog.GetTask(ctx, vidTask.ID))(t); still.Status != generation.TaskStatusQueued {
		t.Fatalf("timeout unexpectedly altered backend task: %+v", still)
	}

	// 3. Running remote task with queued_only cancel_capability rejects cancel and preserves task.
	fake.SetTaskStatus(vidQueued.RemoteTaskID, "running")
	waitDesktopTask(t, s.Catalog, vidTask.ID, func(st generation.TaskSummary) bool {
		return st.Status == generation.TaskStatusRunning
	})
	code, out, errOut = runTaskCLI(t, dataDir, "task", "cancel", vidTask.ID)
	if code != controlwire.ExitFailed || errOut != "" || !strings.Contains(out, `"code":"task_cancel_unsupported"`) {
		t.Fatalf("unsupported cancel = (%d, %q, %q)", code, out, errOut)
	}
	if still := must(s.Catalog.GetTask(ctx, vidTask.ID))(t); still.Status != generation.TaskStatusRunning {
		t.Fatalf("unsupported cancel mutated task: %+v", still)
	}

	// 4. Abandon stops local tracking with zero remote cancel request and unlocks node.
	cancelCallsBefore := fake.Count("/v2/video_generation/" + vidQueued.RemoteTaskID)
	code, out, errOut = runTaskCLI(t, dataDir, "task", "abandon", vidTask.ID)
	if code != controlwire.ExitOK || errOut != "" {
		t.Fatalf("abandon = (%d, %q, %q)", code, out, errOut)
	}
	if fake.Count("/v2/video_generation/"+vidQueued.RemoteTaskID) != cancelCallsBefore {
		t.Fatal("abandon sent remote cancel request")
	}
	if abandoned := must(s.Catalog.GetTask(ctx, vidTask.ID))(t); abandoned.Status != generation.TaskStatusAbandoned {
		t.Fatalf("abandoned task = %+v", abandoned)
	}
	if err := generation.EnsureNodeWritable(ctx, s.Store, vidNode.Node.ID); err != nil {
		t.Fatalf("node remained locked after abandon: %v", err)
	}
	// Disallowed abandon on terminal task fails with exit 1.
	if code, _, _ := runTaskCLI(t, dataDir, "task", "abandon", vidTask.ID); code != controlwire.ExitFailed {
		t.Fatalf("re-abandon terminal task exit = %d, want 1", code)
	}

	// 5. Partial success (1 succeeded + 1 failed) returns exit 1 with top-level data snapshot.
	mustExecDesktop(t, s.Store,
		sqlite.Statement{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,target_kind,driver_kind,status,provider_id,model_id,input_mode,
				created_at,updated_at,finished_at
			) VALUES
			('mix-ok',?,'n-ok','image','node','cloud','succeeded',?,'image-01','text-to-image',1,2,2),
			('mix-fail',?,'n-fail','image','node','cloud','failed',?,'image-01','text-to-image',1,2,2)`,
			Args: []any{proj.ID, mediaProv.ID, proj.ID, mediaProv.ID},
		},
	)
	code, out, errOut = runTaskCLI(t, dataDir, "task", "wait", "mix-ok", "mix-fail", "--timeout", "10s")
	if code != controlwire.ExitFailed || errOut != "" {
		t.Fatalf("partial wait = (%d, %q, %q)", code, out, errOut)
	}
	var partialEnv struct {
		OK   bool                       `json:"ok"`
		Data controlwire.TaskWaitResult `json:"data"`
	}
	mustOK(t, json.Unmarshal([]byte(out), &partialEnv))
	if partialEnv.OK || !partialEnv.Data.Completed || partialEnv.Data.Summary.Succeeded != 1 || partialEnv.Data.Summary.Failed != 1 {
		t.Fatalf("partial wait envelope = %s", out)
	}

	// 6. Stall immediate convergence: uncertain and queued-with-next_poll_at=0 return immediately (exit 1).
	mustExecDesktop(t, s.Store, sqlite.Statement{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,target_kind,driver_kind,status,provider_id,model_id,input_mode,
			remote_task_id,next_poll_at,created_at,updated_at,finished_at
		) VALUES
		('stall-uncertain',?,'n-u','video','node','cloud','uncertain',?,'MiniMax-H3','text-to-video','',0,1,2,0),
		('stall-broken',?,'n-b','video','node','cloud','queued',?,'MiniMax-H3','text-to-video','rem-b',0,1,2,0)`,
		Args: []any{proj.ID, mediaProv.ID, proj.ID, mediaProv.ID},
	})
	for _, id := range []string{"stall-uncertain", "stall-broken"} {
		start := time.Now()
		code, out, errOut = runTaskCLI(t, dataDir, "task", "wait", id, "--timeout", "10s")
		if time.Since(start) > 2*time.Second || code != controlwire.ExitFailed || errOut != "" {
			t.Fatalf("stall wait %s = (%d, elapsed=%v, %q, %q)", id, code, time.Since(start), out, errOut)
		}
		var stallEnv struct {
			Data controlwire.TaskWaitResult `json:"data"`
		}
		mustOK(t, json.Unmarshal([]byte(out), &stallEnv))
		if stallEnv.Data.TimedOut || stallEnv.Data.Summary.Stalled != 1 {
			t.Fatalf("stall envelope %s = %s", id, out)
		}
	}

	// 7. Native coalesced pending batch cancel: incomplete subset fails listing sibling IDs; full set withdraws.
	snap := `{"version":1,"provider_id":"` + mediaProv.ID + `","model_id":"image-01","binding":"model/minimax/image-01","node_kind":"image","input_mode":"text-to-image"}`
	mustExecDesktop(t, s.Store, sqlite.Statement{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,target_kind,driver_kind,batch_id,batch_index,
			status,provider_id,model_id,input_mode,execution_snapshot_json,created_at,updated_at
		) VALUES
		('cb-1',?,'n-cb','image','node','cloud','batch-cb',0,'pending',?,'image-01','text-to-image',?,1,1),
		('cb-2',?,'n-cb','image','node','cloud','batch-cb',1,'pending',?,'image-01','text-to-image',?,1,1)`,
		Args: []any{proj.ID, mediaProv.ID, snap, proj.ID, mediaProv.ID, snap},
	})
	code, out, errOut = runTaskCLI(t, dataDir, "task", "cancel", "cb-1")
	if code != controlwire.ExitFailed || errOut != "" || !strings.Contains(out, controlwire.CodeBatchCancelIncomplete) || !strings.Contains(out, "cb-2") {
		t.Fatalf("incomplete batch cancel = (%d, %q, %q)", code, out, errOut)
	}
	code, out, errOut = runTaskCLI(t, dataDir, "task", "cancel", "cb-1", "cb-2")
	if code != controlwire.ExitOK || errOut != "" {
		t.Fatalf("full batch cancel = (%d, %q, %q)", code, out, errOut)
	}
	if s1, s2 := must(s.Catalog.GetTask(ctx, "cb-1"))(t), must(s.Catalog.GetTask(ctx, "cb-2"))(t); s1.Status != generation.TaskStatusCancelled || s2.Status != generation.TaskStatusCancelled {
		t.Fatalf("batch members not cancelled: %+v %+v", s1, s2)
	}

	// 8. Text cancel stops streaming, discards partial output, keeps original body, and unlocks node.
	hold := make(chan struct{})
	defer close(hold)
	textSrv := startFakeTextServer(t, "不应保留的半截正文", hold)
	textProv := createDesktopTextProvider(t, s, "取消文本账号", textSrv.URL)
	textNode := must(s.Projects.CreateCanvasNode(ctx, proj.ID, generation.NodeKindText, 300, 0))(t)
	must(s.Nodes.UpdateTextNodeBody(ctx, textNode.Node.ID, "保留原正文"))(t)
	saveDesktopConfig(t, s, textNode.Node.ID, textProv.ID, "cli-text-model", generation.NodeKindText, "script", "测试停止", nil)
	textTask := must(s.Nodes.SubmitNodeTask(ctx, textNode.Node.ID))(t)
	waitDesktopTask(t, s.Catalog, textTask.ID, func(st generation.TaskSummary) bool {
		return st.Status == generation.TaskStatusRunning
	})
	code, out, errOut = runTaskCLI(t, dataDir, "task", "cancel", textTask.ID)
	if code != controlwire.ExitOK || errOut != "" {
		t.Fatalf("text cancel = (%d, %q, %q)", code, out, errOut)
	}
	if got := must(s.Nodes.GetNode(ctx, textNode.Node.ID))(t); got.TextBody != "保留原正文" {
		t.Fatalf("text cancel modified body: %+v", got)
	}
	if got := must(s.Catalog.GetTask(ctx, textTask.ID))(t); got.Status != generation.TaskStatusCancelled {
		t.Fatalf("text cancel status = %+v", got)
	}
	if err := generation.EnsureNodeWritable(ctx, s.Store, textNode.Node.ID); err != nil {
		t.Fatalf("text node stayed locked after cancel: %v", err)
	}
}

func TestTaskCLINonWaitAbruptDisconnect(t *testing.T) {
	t.Parallel()
	dropDir := t.TempDir()
	dropSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if hj, ok := w.(http.Hijacker); ok {
			if conn, _, err := hj.Hijack(); err == nil {
				_ = conn.Close()
			}
		}
	}))
	t.Cleanup(dropSrv.Close)
	mustOK(t, controlwire.WriteDiscoveryAtomic(dropDir, controlwire.Discovery{
		SchemaVersion: controlwire.DiscoverySchemaVersion,
		Addr:          strings.TrimPrefix(dropSrv.URL, "http://"),
		Token:         "drop-non-wait-token",
		DataDir:       dropDir,
	}))
	code, out, errOut := runTaskCLI(t, dropDir, "node", "submit", "node-drop")
	if code != controlwire.ExitHostUnavailable || errOut != "" {
		t.Fatalf("non-wait abrupt disconnect = (%d, %q, %q)", code, out, errOut)
	}
	var rawEnv map[string]json.RawMessage
	mustOK(t, json.Unmarshal([]byte(out), &rawEnv))
	if _, hasData := rawEnv["data"]; hasData {
		t.Fatalf("non-wait abrupt disconnect must omit data, got %s", out)
	}
	var env controlwire.ErrorEnvelope
	mustOK(t, json.Unmarshal([]byte(out), &env))
	if env.OK || env.Error == nil || env.Error.Code != controlwire.CodeControlConnectionBroken ||
		!env.Error.Retryable || env.Error.Hint != "" {
		t.Fatalf("non-wait abrupt disconnect envelope = %s", out)
	}
}

func mustExecDesktop(t *testing.T, store *platform.Store, stmts ...sqlite.Statement) {
	t.Helper()
	_, err := store.Transaction(context.Background(), stmts)
	mustOK(t, err)
}
