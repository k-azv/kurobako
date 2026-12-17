package node_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestLoopbackSixStatesHoldEveryNodeWriteBoundary(t *testing.T) {
	t.Parallel()
	var modesMu sync.Mutex
	modes := map[string]string{}
	submittingEntered, submittingGate := make(chan struct{}, 1), make(chan struct{})
	downloadEntered, downloadGate := make(chan struct{}, 1), make(chan struct{})
	output := testkit.PNG(6, 3)
	driver := newHTTPMediaDriver(t, func(w http.ResponseWriter, r *http.Request) {
		pid := r.Header.Get("X-Provider-ID")
		modesMu.Lock()
		mode := modes[pid]
		modesMu.Unlock()
		switch r.URL.Path {
		case "/submit":
			if mode == "submitting" {
				select {
				case submittingEntered <- struct{}{}:
				default:
				}
				select {
				case <-submittingGate:
				case <-r.Context().Done():
					return
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"id": "remote-" + pid, "status": "queued"})
		case "/status":
			st := "queued"
			switch mode {
			case "running":
				st = "running"
			case "completed", "downloading_archiving":
				st = "completed"
			case "uncertain":
				http.Error(w, "temporary failure", http.StatusServiceUnavailable)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"id": r.URL.Query().Get("id"), "status": st})
		case "/download":
			if mode == "downloading_archiving" {
				select {
				case downloadEntered <- struct{}{}:
				default:
				}
				select {
				case <-downloadGate:
				case <-r.Context().Done():
					return
				}
			}
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(output)
		default:
			http.NotFound(w, r)
		}
	})
	f := newTaskEngineFixtureOptions(t, generation.TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 6, PollInterval: 10 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: 2 * time.Second,
	}, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", driver) })
	releaseSub, releaseDL := gateReleaser(t, submittingGate), gateReleaser(t, downloadGate)
	addProv := func(name, mode string) string {
		p, _ := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{Name: name, PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels()})
		modesMu.Lock()
		modes[p.ID] = mode
		modesMu.Unlock()
		return p.ID
	}
	fillPID := addProv("占槽", "queued")
	pids := map[string]string{
		"local_queued": fillPID, "submitting": addProv("提交", "submitting"),
		"queued": addProv("排队", "queued"), "running": addProv("执行", "running"),
		"downloading_archiving": addProv("下载", "downloading_archiving"), "uncertain": addProv("未确认", "uncertain"),
	}
	input := importTestImage(t, f.assets, "project", "state-input.png", 2, 2)
	other := importTestImage(t, f.assets, "project", "state-other.png", 3, 2)
	model, _ := f.catalog.ResolveProviderModel(f.ctx, fillPID, "image-01", generation.NodeKindImage)
	filler := submitImageTask(t, f, fillPID, "占满槽位")
	waitForTask(t, f.catalog, filler.ID, func(c generation.TaskSummary) bool { return c.Status == generation.TaskStatusQueued })

	assertLocked := func(t *testing.T, st generation.TaskStatus, nodeID string) {
		t.Helper()
		peer, _ := f.nodes.CreateNode(f.ctx, "project", "image")
		config, _ := f.nodes.GetNodeConfig(f.ctx, nodeID)
		before := rawNodeSnapshot(t, f, nodeID)
		for op, err := range map[string]error{
			"save":   func() error { _, e := f.nodes.SaveNodeConfig(f.ctx, nodeID, config); return e }(),
			"asset":  f.nodes.SetConfigAsset(f.ctx, nodeID, "reference", other.ID),
			"type":   func() error { _, e := f.nodes.ChangeNodeType(f.ctx, nodeID, "video"); return e }(),
			"body":   func() error { _, e := f.nodes.SetNodeContent(f.ctx, nodeID, input.ID); return e }(),
			"submit": func() error { _, e := f.nodes.SubmitNodeTask(f.ctx, nodeID); return e }(),
			"del":    f.nodes.DeleteNode(f.ctx, nodeID),
			"batch":  f.projects.DeleteCanvasNodes(f.ctx, "project", []string{peer.ID, nodeID}),
		} {
			if !errors.Is(err, generation.ErrNodeLocked) {
				t.Fatalf("%s on %s = %v", op, st, err)
			}
		}
		if _, err := f.nodes.GetNode(f.ctx, nodeID); err != nil || rawNodeSnapshot(t, f, nodeID) != before {
			t.Fatalf("locked node read/snapshot err=%v", err)
		}
	}

	for _, tc := range []struct {
		name      string
		want      generation.TaskStatus
		gate      chan struct{}
		releaseFn func()
		withdraw  bool
	}{
		{name: "local_queued", want: generation.TaskStatusLocalQueued, withdraw: true},
		{name: "submitting", want: generation.TaskStatusSubmitting, gate: submittingEntered, releaseFn: releaseSub},
		{name: "queued", want: generation.TaskStatusQueued},
		{name: "running", want: generation.TaskStatusRunning},
		{name: "downloading_archiving", want: generation.TaskStatusDownloadingArchiving, gate: downloadEntered, releaseFn: releaseDL},
		{name: "uncertain", want: generation.TaskStatusUncertain},
	} {
		t.Run(tc.name, func(t *testing.T) {
			task := submitReferenceTask(t, f, pids[tc.name], model, input.ID, tc.name)
			if tc.gate != nil {
				select {
				case <-tc.gate:
				case <-waitDeadline(t):
					t.Fatalf("%s did not block", tc.name)
				}
			}
			cur := waitForTask(t, f.catalog, task.ID, func(c generation.TaskSummary) bool { return c.Status == tc.want })
			assertLocked(t, cur.Status, task.NodeID)
			if tc.withdraw {
				_, _ = f.catalog.WithdrawTask(f.ctx, task.ID)
				waitForTask(t, f.catalog, task.ID, func(c generation.TaskSummary) bool { return c.Status == generation.TaskStatusCancelled })
				modesMu.Lock()
				modes[fillPID] = "completed"
				modesMu.Unlock()
				waitForTask(t, f.catalog, filler.ID, func(c generation.TaskSummary) bool { return c.Status == generation.TaskStatusSucceeded })
			} else {
				_, _ = f.catalog.AbandonTask(f.ctx, task.ID)
				if tc.releaseFn != nil {
					tc.releaseFn()
				}
				waitForTask(t, f.catalog, task.ID, func(c generation.TaskSummary) bool { return c.Status == generation.TaskStatusAbandoned })
				if tc.name == "downloading_archiving" && countRows(t, f, "generation_versions") != 1 {
					t.Fatal("abandoned download archived a version")
				}
			}
			d, _ := f.nodes.GetNodeConfig(f.ctx, task.NodeID)
			if _, err := f.nodes.SaveNodeConfig(f.ctx, task.NodeID, d); err != nil {
				t.Fatalf("node remained locked: %v", err)
			}
		})
	}
}

func TestDeleteRestoreClearsMissingSelectedVersion(t *testing.T) {
	t.Parallel()
	f := newTaskEngineFixtureBase(t, nil)
	proj, _ := f.projects.CreateProject(f.ctx, "恢复项目")
	nv, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	out := importTestImage(t, f.assets, proj.ID, "version.png", 5, 5)
	if _, err := f.nodes.SetNodeContent(f.ctx, nv.Node.ID, out.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
		{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,remote_task_id,created_at,updated_at,finished_at) VALUES('terminal',?,?,'image','succeeded','provider','image-01','text-to-image','remote',1,1,1)`, Args: []any{proj.ID, nv.Node.ID}},
		{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('version-1',?,?,'terminal',1,?,1)`, Args: []any{proj.ID, nv.Node.ID, out.ID}},
		{SQL: "UPDATE nodes SET selected_version_id='version-1',next_version_number=5 WHERE id=?", Args: []any{nv.Node.ID}},
	}); err != nil {
		t.Fatal(err)
	}
	canvas, _ := f.projects.GetCanvas(f.ctx, proj.ID)
	_ = f.projects.DeleteCanvasNodes(f.ctx, proj.ID, []string{nv.Node.ID})
	if countRows(t, f, "generation_versions") != 0 {
		t.Fatal("node deletion retained versions")
	}
	if _, err := f.assets.GetAsset(f.ctx, out.ID); err != nil {
		t.Fatalf("node deletion removed asset: %v", err)
	}
	_, _ = f.projects.RestoreCanvasNodes(f.ctx, proj.ID, project.RestoreCanvasSnapshot{Nodes: []project.RestoreCanvasNode{{CanvasNode: canvas.Nodes[0]}}})
	if r, err := f.nodes.GetNode(f.ctx, nv.Node.ID); err != nil || r.SelectedVersionID != "" || r.CurrentAssetID != out.ID || r.NextVersionNumber != 5 {
		t.Fatalf("restored = %#v, err=%v", r, err)
	}
}

func TestFrozenInputsAndVersionOutputsBlockAssetDeletion(t *testing.T) {
	t.Parallel()
	f := newTaskEngineFixtureBase(t, nil)
	proj, _ := f.projects.CreateProject(f.ctx, "占用项目")
	nv, _ := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	in := importTestImage(t, f.assets, proj.ID, "usage.png", 4, 4)
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
		{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('usage-task',?,?,'image','queued','provider','image-01','reference',1,1)`, Args: []any{proj.ID, nv.Node.ID}},
		{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id) VALUES('usage-task',0,'reference','image','usage.png',?,?)`, Args: []any{in.ID, in.BlobID}},
	}); err != nil {
		t.Fatal(err)
	}
	if r, _ := f.assets.DeleteProjectAsset(f.ctx, in.ID, nil, false); r.Deleted || r.BlockedTier != asset.UsageTierBlocking || r.Usages[0].Kind != "generation_task_input" {
		t.Fatalf("frozen usage = %#v", r)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
		{SQL: "UPDATE generation_tasks SET status='failed',finished_at=2 WHERE id='usage-task'"},
		{SQL: "DELETE FROM generation_task_inputs WHERE task_id='usage-task'"},
		{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at,finished_at) VALUES('version-task',?,?,'image','succeeded','provider','image-01','reference',1,1,1)`, Args: []any{proj.ID, nv.Node.ID}},
		{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('usage-version',?,?,'version-task',1,?,1)`, Args: []any{proj.ID, nv.Node.ID, in.ID}},
	}); err != nil {
		t.Fatal(err)
	}
	if r, _ := f.assets.DeleteProjectAsset(f.ctx, in.ID, nil, false); r.Deleted || r.BlockedTier != asset.UsageTierBlocking || r.Usages[0].Kind != "generation_version_output" {
		t.Fatalf("version output usage = %#v", r)
	}
}
