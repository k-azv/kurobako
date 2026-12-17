package generation_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

const interruptedTextCode = "text_interrupted_on_restart"

// recoveryDriver 统一承载恢复测试中 Submit/GetTask/Download 的可编排桩行为
type recoveryDriver struct {
	mu              sync.Mutex
	submitRemote    string
	blockFirstSub   bool
	subEntered      chan struct{}
	subRelease      chan struct{}
	subCalls        atomic.Int64
	getStatus       generation.RemoteStatus
	getOutput       *generation.RemoteOutput
	getErr          error
	getFunc         func(remoteID string) (generation.RemoteTask, error)
	blockGet        bool
	getEntered      chan struct{}
	getRelease      chan struct{}
	getCalls        atomic.Int64
	getIDs          []string
	downloadBody    []byte
	downloadCalls   atomic.Int64
	downloadedID    string
	downloadedOut   *generation.RemoteOutput
	downloadIDs     []string
	downloadOutputs []*generation.RemoteOutput
	terminal        atomic.Bool
}

func (d *recoveryDriver) Submit(ctx context.Context, _ generation.Connection, _ generation.ExecutionRequest) (generation.SubmitResult, error) {
	call := d.subCalls.Add(1)
	if d.blockFirstSub && call == 1 {
		select {
		case d.subEntered <- struct{}{}:
		default:
		}
		select {
		case <-d.subRelease:
		case <-ctx.Done():
			return generation.SubmitResult{}, ctx.Err()
		}
	}
	rid := d.submitRemote
	if rid == "" {
		rid = fmt.Sprintf("pause-remote-%d", call)
	}
	return generation.SubmitResult{Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: rid, Status: generation.RemoteStatusQueued}, nil
}

func (d *recoveryDriver) GetTask(ctx context.Context, _ generation.Connection, remoteID string) (generation.RemoteTask, error) {
	d.getCalls.Add(1)
	d.mu.Lock()
	d.getIDs = append(d.getIDs, remoteID)
	fn, gErr, st, out := d.getFunc, d.getErr, d.getStatus, d.getOutput
	d.mu.Unlock()
	if d.blockGet {
		select {
		case d.getEntered <- struct{}{}:
		default:
		}
		select {
		case <-d.getRelease:
		case <-ctx.Done():
			return generation.RemoteTask{}, ctx.Err()
		}
	}
	if fn != nil {
		return fn(remoteID)
	}
	if gErr != nil {
		return generation.RemoteTask{}, gErr
	}
	if d.terminal.Load() {
		st = generation.RemoteStatusCancelled
	}
	return generation.RemoteTask{RemoteTaskID: remoteID, Status: st, Output: out}, nil
}

func (d *recoveryDriver) Download(_ context.Context, _ generation.Connection, remoteID string, output *generation.RemoteOutput) (*generation.MediaOutput, error) {
	d.downloadCalls.Add(1)
	d.mu.Lock()
	d.downloadedID, d.downloadedOut = remoteID, output
	d.downloadIDs = append(d.downloadIDs, remoteID)
	d.downloadOutputs = append(d.downloadOutputs, output)
	body := append([]byte(nil), d.downloadBody...)
	d.mu.Unlock()
	return &generation.MediaOutput{Body: io.NopCloser(bytes.NewReader(body)), Name: "recovered.png", MIMEType: "image/png"}, nil
}

func (d *recoveryDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (d *recoveryDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return nil
}

type recoveryStack struct {
	ctx       context.Context
	store     *platform.Store
	media     *platform.MediaServer
	changes   *platform.Changes
	assets    *asset.Service
	catalog   *generation.Service
	nodes     *node.Service
	projects  *project.Service
	closeOnce sync.Once
	closeErr  error
}

func openRecoveryStack(t *testing.T, dataDir string, start bool, configure func(*generation.Service) error, opts ...generation.TaskEngineOptions) *recoveryStack {
	t.Helper()
	ctx := context.Background()
	noErr(t, os.MkdirAll(dataDir, 0o700))
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	migrations = append(migrations, project.CanvasMigrations()...)
	store := testkit.OpenStoreAt(t, filepath.Join(dataDir, "kurobako.db"), migrations...)
	media, err := platform.NewMediaServer(filepath.Join(dataDir, "media"))
	noErr(t, err)
	changes := testkit.NewChanges(t)
	assets := asset.New(store, changes, media)
	catalog := generation.New(store, changes, dataDir)
	registerTestRegistry(t, catalog.Registry(), dataDir)
	noErr(t, catalog.LoadProviders())
	nodes := node.New(store, assets, changes, catalog)
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	catalog.AttachAssets(assets)
	catalog.AttachOutcomeStatementBuilder(node.NewOutcomeStatementBuilder(nodes))
	assets.RegisterUsageChecker(nodes)
	assets.RegisterUsageChecker(catalog)
	stack := &recoveryStack{ctx: ctx, store: store, media: media, changes: changes, assets: assets, catalog: catalog, nodes: nodes, projects: projects}
	t.Cleanup(func() {
		if err := stack.close(); err != nil {
			t.Errorf("close recovery stack: %v", err)
		}
	})
	if configure != nil {
		noErr(t, configure(catalog))
	}
	if start {
		opt := generation.TaskEngineOptions{
			MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: 10 * time.Millisecond,
			RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
		}
		if len(opts) > 0 {
			opt = opts[0]
		}
		noErr(t, catalog.Start(ctx, opt))
	}
	return stack
}

func (s *recoveryStack) close() error {
	if s == nil {
		return nil
	}
	s.closeOnce.Do(func() {
		s.changes.Close()
		s.closeErr = errors.Join(s.catalog.Close(), s.media.Close(), s.store.Close())
	})
	return s.closeErr
}

func (s *recoveryStack) newProject(t *testing.T, name string) string {
	t.Helper()
	p, err := s.projects.CreateProject(s.ctx, name)
	noErr(t, err)
	return p.ID
}

func (s *recoveryStack) newImageNode(t *testing.T, projectID string) string {
	t.Helper()
	cn, err := s.projects.CreateCanvasNode(s.ctx, projectID, "image", 0, 0)
	noErr(t, err)
	return cn.Node.ID
}

func (s *recoveryStack) getTask(t *testing.T, id string) generation.TaskSummary {
	t.Helper()
	task, err := s.catalog.GetTask(s.ctx, id)
	noErr(t, err)
	return task
}

func (s *recoveryStack) getNode(t *testing.T, id string) node.Node {
	t.Helper()
	n, err := s.nodes.GetNode(s.ctx, id)
	noErr(t, err)
	return n
}

func (s *recoveryStack) getConfig(t *testing.T, id string) node.NodeConfig {
	t.Helper()
	d, err := s.nodes.GetNodeConfig(s.ctx, id)
	noErr(t, err)
	return d
}

type taskSeed struct {
	ID, NodeID, Kind, Status, ProviderID, ModelID, InputMode string
	RemoteTaskID, ErrorCode, ErrorParamsJSON, OutputAssetID  string
	Progress                                                 float64
	CreatedAt, UpdatedAt, FinishedAt                         int64
	FrozenInput                                              bool
}

func (s taskSeed) errorParamsJSON() string {
	if s.ErrorParamsJSON == "" {
		return "{}"
	}
	return s.ErrorParamsJSON
}

type taskSnapshotRow struct {
	Status, RemoteTaskID, ErrorCode, ErrorParamsJSON, OutputAssetID string
	Progress                                                        float64
	CreatedAt, UpdatedAt, FinishedAt                                int64
}

func (s taskSeed) state() taskSnapshotRow {
	return taskSnapshotRow{s.Status, s.RemoteTaskID, s.ErrorCode, s.errorParamsJSON(), s.OutputAssetID, s.Progress, s.CreatedAt, s.UpdatedAt, s.FinishedAt}
}

func seedAsset(t *testing.T, stack *recoveryStack, projectID, assetID, kind, body string) {
	t.Helper()
	if kind == "text" {
		mustExec(t, stack.store, sqlite.Statement{
			SQL: `INSERT INTO project_assets(id,project_id,kind,text_body,name,created_at) VALUES(?,?,'text',?,?,1)`, Args: []any{assetID, projectID, body, assetID},
		})
		return
	}
	blobID := "blob-" + assetID
	mustExec(t, stack.store,
		sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES(?,?,'image/png',?,1,1)`, Args: []any{blobID, kind, blobID + ".png"}},
		sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,name,created_at) VALUES(?,?,?,?,?,1)`, Args: []any{assetID, projectID, kind, blobID, assetID}},
	)
}

func seedTask(t *testing.T, stack *recoveryStack, projectID string, s taskSeed) {
	t.Helper()
	if s.OutputAssetID != "" {
		seedAsset(t, stack, projectID, s.OutputAssetID, s.Kind, "正文-"+s.ID)
	}
	var inAsset, inBlob, outAsset any
	if s.FrozenInput {
		aid := "input-" + s.ID
		seedAsset(t, stack, projectID, aid, s.Kind, "输入-"+s.ID)
		inAsset = aid
		if s.Kind != "text" {
			inBlob = "blob-" + aid
		}
	}
	if s.OutputAssetID != "" {
		outAsset = s.OutputAssetID
	}
	stmts := []sqlite.Statement{{
		SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,remote_task_id,supports_cancel,progress,error_code,error_params,output_asset_id,created_at,updated_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?)`,
		Args: []any{s.ID, projectID, s.NodeID, s.Kind, s.Status, s.ProviderID, s.ModelID, s.InputMode, s.RemoteTaskID, s.Progress, s.ErrorCode, s.errorParamsJSON(), outAsset, s.CreatedAt, s.UpdatedAt, s.FinishedAt},
	}}
	if s.FrozenInput {
		stmts = append(stmts, sqlite.Statement{
			SQL:  `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id) VALUES(?,0,'reference',?,'输入',?,?)`,
			Args: []any{s.ID, s.Kind, inAsset, inBlob},
		})
	}
	mustExec(t, stack.store, stmts...)
}

type dbSnapshot struct {
	tasks  map[string]taskSnapshotRow
	frozen map[string]int64
	bodies map[string]string
}

func captureSnapshot(t *testing.T, ctx context.Context, store *platform.Store) dbSnapshot {
	t.Helper()
	snap := dbSnapshot{tasks: map[string]taskSnapshotRow{}, frozen: map[string]int64{}, bodies: map[string]string{}}
	for _, r := range mustQuery(t, store, `SELECT id,status,remote_task_id,progress,error_code,error_params,COALESCE(output_asset_id,''),created_at,updated_at,finished_at FROM generation_tasks`).Values {
		prog, ok := r[3].(float64)
		if !ok {
			prog = float64(r[3].(int64))
		}
		snap.tasks[r[0].(string)] = taskSnapshotRow{r[1].(string), r[2].(string), r[4].(string), r[5].(string), r[6].(string), prog, r[7].(int64), r[8].(int64), r[9].(int64)}
	}
	for _, r := range mustQuery(t, store, "SELECT task_id,COUNT(*) FROM generation_task_inputs GROUP BY task_id").Values {
		snap.frozen[r[0].(string)] = r[1].(int64)
	}
	for _, r := range mustQuery(t, store, "SELECT id,text_body FROM project_assets WHERE kind='text'").Values {
		snap.bodies[r[0].(string)] = r[1].(string)
	}
	return snap
}

type phaseRecorder struct {
	t         *testing.T
	ctx       context.Context
	store     *platform.Store
	captureAt map[int]bool
	mu        sync.Mutex
	events    []platform.Change
	snapshots map[int]dbSnapshot
}

func (r *phaseRecorder) record(c platform.Change) {
	r.mu.Lock()
	idx := len(r.events)
	r.events = append(r.events, c)
	capture := r.captureAt[idx]
	r.mu.Unlock()
	if capture {
		s := captureSnapshot(r.t, r.ctx, r.store)
		r.mu.Lock()
		r.snapshots[idx] = s
		r.mu.Unlock()
	}
}

func frozenCount(t *testing.T, store *platform.Store, taskID string) int64 {
	t.Helper()
	return testkit.RowCount(t, store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", taskID)
}

func waitTaskMatch(t *testing.T, catalog *generation.Service, taskID string, pred func(generation.TaskSummary) bool) generation.TaskSummary {
	t.Helper()
	var last generation.TaskSummary
	testkit.Eventually(t, 5*time.Second, "task "+taskID, func() bool {
		cur, err := catalog.GetTask(context.Background(), taskID)
		noErr(t, err)
		last = cur
		return pred(cur)
	})
	return last
}

type seededRemote struct {
	task                       generation.TaskSummary
	projectID, nodeID, inputID string
	prompt                     string
}

func seedRemoteTask(t *testing.T, stack *recoveryStack) seededRemote {
	t.Helper()
	projID := stack.newProject(t, "远端恢复")
	nodeID := stack.newImageNode(t, projID)
	input, err := stack.assets.ImportImageFile(stack.ctx, projID, testkit.WritePNG(t, "", "reference.png", 6, 4))
	noErr(t, err)
	p := mediaProviderFromService(t, stack.catalog)
	resolved := stack.catalog.ResolveModelForNode(stack.ctx, p.ID, "image-01", generation.NodeKindImage)
	prompt := "重启后接回原成果"
	_, err = stack.nodes.SaveNodeConfig(stack.ctx, nodeID, node.NodeConfig{
		ProviderID: p.ID, ModelID: "image-01", InputMode: "reference", Prompt: generation.PromptTokensFromText(prompt), Params: generation.DefaultParamValues(resolved.Capabilities, "reference"),
		References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "reference"}},
	})
	noErr(t, err)
	task, err := stack.nodes.SubmitNodeTask(stack.ctx, nodeID)
	noErr(t, err)
	waitTaskMatch(t, stack.catalog, task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusQueued })
	return seededRemote{task, projID, nodeID, input.ID, prompt}
}

func TestStartupReconcilesInterruptedTextAndUnidentifiedTasks(t *testing.T) {
	t.Parallel()
	t.Run("text tasks without remote id", func(t *testing.T) {
		t.Parallel()
		stack := openRecoveryStack(t, t.TempDir(), false, nil)
		rec := testkit.NewChangeRecorder(t, stack.changes)
		for _, tc := range []struct {
			id, nodeID, status string
			createdAt          int64
		}{
			{"task-running", "node-running", "running", 1},
			{"task-local-queued", "node-local-queued", "local_queued", 2},
		} {
			seedTask(t, stack, "project", taskSeed{
				ID: tc.id, NodeID: tc.nodeID, Kind: "text", Status: tc.status, ProviderID: "provider", ModelID: "model", InputMode: "script",
				OutputAssetID: "body-" + tc.id, CreatedAt: tc.createdAt, UpdatedAt: tc.createdAt, FrozenInput: true,
			})
			mustExec(t, stack.store, sqlite.Statement{SQL: "UPDATE project_assets SET text_body='旧正文' WHERE id=?", Args: []any{"body-" + tc.id}})
		}
		noErr(t, stack.catalog.Start(stack.ctx, generation.TaskEngineOptions{}))
		for _, tc := range []struct{ id, nodeID string }{{"task-running", "node-running"}, {"task-local-queued", "node-local-queued"}} {
			got := stack.getTask(t, tc.id)
			if got.Status != generation.TaskStatusFailed || got.ErrorCode != interruptedTextCode ||
				got.ErrorParams != nil || got.OutputAssetID != "body-"+tc.id || got.FinishedAt <= 0 || got.UpdatedAt != got.FinishedAt ||
				frozenCount(t, stack.store, tc.id) != 0 {
				t.Fatalf("%s = %#v", tc.id, got)
			}
			noErr(t, generation.EnsureNodeWritable(stack.ctx, stack.store, tc.nodeID))
			if rows := mustQuery(t, stack.store, "SELECT text_body FROM project_assets WHERE id=?", "body-"+tc.id); rows.Values[0][0] != "旧正文" {
				t.Fatalf("body = %#v", rows.Values)
			}
		}
		want := []platform.Change{
			{Resource: platform.TaskResource, ID: "task-running", Kind: "updated"}, {Resource: platform.NodeResource, ID: "node-running", Kind: "updated"},
			{Resource: platform.TaskResource, ID: "task-local-queued", Kind: "updated"}, {Resource: platform.NodeResource, ID: "node-local-queued", Kind: "updated"},
		}
		assertChangesMatch(t, rec.Snapshot(), want)
	})

	t.Run("unidentified media matrix and remote text", func(t *testing.T) {
		t.Parallel()
		stack := openRecoveryStack(t, t.TempDir(), false, nil)
		tp := mustCreateProvider(t, stack.catalog, generation.CreateProviderInput{
			Name: "恢复文本账号", BaseURL: "http://127.0.0.1:1/v1",
			Models: []generation.ProviderModelInput{{
				ModelID: "text-model", NodeKind: generation.NodeKindText,
				Source: generation.ModelSourceManual, Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			}},
		})
		noErr(t, stack.catalog.RegisterTextDriver(generation.ProtocolOpenAIChat, &recoveryDriver{}))
		for _, s := range []taskSeed{
			{ID: "t-local", NodeID: "n-local", Kind: "image", Status: "local_queued", ProviderID: "p", ModelID: "m", InputMode: "reference", CreatedAt: 1, UpdatedAt: 1, FrozenInput: true},
			{ID: "t-run", NodeID: "n-run", Kind: "image", Status: "running", ProviderID: "p", ModelID: "m", InputMode: "reference", CreatedAt: 2, UpdatedAt: 2, FrozenInput: true},
			{ID: "t-arch", NodeID: "n-arch", Kind: "image", Status: "downloading_archiving", ProviderID: "p", ModelID: "m", InputMode: "reference", CreatedAt: 3, UpdatedAt: 3, FrozenInput: true},
			{ID: "t-sub", NodeID: "n-sub", Kind: "image", Status: "submitting", ProviderID: "p", ModelID: "m", InputMode: "reference", CreatedAt: 4, UpdatedAt: 4, FrozenInput: true},
			{ID: "t-unc", NodeID: "n-unc", Kind: "image", Status: "uncertain", ProviderID: "p", ModelID: "m", InputMode: "reference", CreatedAt: 5, UpdatedAt: 5, FrozenInput: true},
			{ID: "t-text-sub", NodeID: "n-text-sub", Kind: "text", Status: "submitting", ProviderID: "p", ModelID: "m", InputMode: "script", OutputAssetID: "body-sub", CreatedAt: 6, UpdatedAt: 6, FrozenInput: true},
			{ID: "t-text-remote", NodeID: "n-text-remote", Kind: "text", Status: "running", ProviderID: tp.ID, ModelID: "m", InputMode: "script", RemoteTaskID: "remote-1", OutputAssetID: "body-rem", CreatedAt: 7, UpdatedAt: 7, FrozenInput: true},
		} {
			seedTask(t, stack, "project", s)
		}
		noErr(t, stack.catalog.Start(stack.ctx, generation.TaskEngineOptions{PollInterval: time.Hour}))
		for _, exp := range []struct {
			id, nodeID, code string
			status           generation.TaskStatus
			inputs           int64
			locked           bool
		}{
			{"t-local", "n-local", "local_queued_interrupted", generation.TaskStatusFailed, 0, false},
			{"t-run", "n-run", "text_stream_interrupted", generation.TaskStatusFailed, 0, false},
			{"t-arch", "n-arch", "sync_archive_interrupted", generation.TaskStatusFailed, 0, false},
			{"t-sub", "n-sub", "submit_interrupted_uncertain", generation.TaskStatusUncertain, 1, true},
			{"t-unc", "n-unc", "", generation.TaskStatusUncertain, 1, true},
			{"t-text-sub", "n-text-sub", "submit_interrupted_uncertain", generation.TaskStatusUncertain, 1, true},
		} {
			got := stack.getTask(t, exp.id)
			if got.Status != exp.status || got.ErrorCode != exp.code || frozenCount(t, stack.store, exp.id) != exp.inputs ||
				(got.Status == generation.TaskStatusFailed && got.FinishedAt == 0) {
				t.Fatalf("%s = %#v frozen=%d", exp.id, got, frozenCount(t, stack.store, exp.id))
			}
			if lockErr := generation.EnsureNodeWritable(stack.ctx, stack.store, exp.nodeID); exp.locked != errors.Is(lockErr, generation.ErrNodeLocked) {
				t.Fatalf("%s lock = %v, want locked=%v", exp.id, lockErr, exp.locked)
			}
		}
		// 含 remote_task_id 的文本任务不得被文本专项阶段误判，须交由通用恢复查询远端
		if rem := waitTaskMatch(t, stack.catalog, "t-text-remote", func(s generation.TaskSummary) bool { return s.Status != generation.TaskStatusRunning }); rem.ErrorCode == interruptedTextCode {
			t.Fatalf("text-remote prematurely reconciled: %#v", rem)
		}
	})
}

func TestStartupRecoveryRemoteOutcomes(t *testing.T) {
	t.Parallel()
	t.Run("downloads completed remote task", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		first := openRecoveryStack(t, dir, true, func(c *generation.Service) error {
			return c.RegisterMediaDriver("minimax", "image-01", &recoveryDriver{submitRemote: "remote-restart", getStatus: generation.RemoteStatusQueued})
		})
		seeded := seedRemoteTask(t, first)
		noErr(t, first.close())
		ds := testkit.OpenStoreAt(t, filepath.Join(dir, "kurobako.db"))
		mustExec(t, ds, sqlite.Statement{SQL: "UPDATE generation_tasks SET status=?,updated_at=? WHERE id=?", Args: []any{string(generation.TaskStatusDownloadingArchiving), time.Now().UnixMilli(), seeded.task.ID}})
		_ = ds.Close()

		recDrv := &recoveryDriver{
			submitRemote: "remote-restart", getStatus: generation.RemoteStatusCompleted,
			getOutput: &generation.RemoteOutput{ID: "fresh-locator", Name: "recovered.png", MIMEType: "image/png"}, downloadBody: testkit.PNG(8, 5),
		}
		second := openRecoveryStack(t, dir, true, func(c *generation.Service) error { return c.RegisterMediaDriver("minimax", "image-01", recDrv) })
		finished := waitTaskMatch(t, second.catalog, seeded.task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
		recDrv.mu.Lock()
		dlID, dlOut := recDrv.downloadedID, recDrv.downloadedOut
		recDrv.mu.Unlock()
		nodeRec := second.getNode(t, seeded.nodeID)
		if recDrv.getCalls.Load() == 0 || recDrv.downloadCalls.Load() != 1 || dlID != "remote-restart" ||
			dlOut == nil || dlOut.ID != "fresh-locator" || finished.OutputAssetID == "" ||
			frozenCount(t, second.store, seeded.task.ID) != 0 || nodeRec.CurrentAssetID != finished.OutputAssetID ||
			testkit.RowCount(t, second.store, "SELECT COUNT(*) FROM generation_versions WHERE task_id=?", seeded.task.ID) != 1 {
			t.Fatalf("recovered=%#v node=%#v dl=%q/%#v", finished, nodeRec, dlID, dlOut)
		}
	})

	t.Run("expired remote fails and unlocks config", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		first := openRecoveryStack(t, dir, true, func(c *generation.Service) error {
			return c.RegisterMediaDriver("minimax", "image-01", &recoveryDriver{submitRemote: "remote-expired", getStatus: generation.RemoteStatusQueued})
		})
		seeded := seedRemoteTask(t, first)
		if frozenCount(t, first.store, seeded.task.ID) != 1 {
			t.Fatal("seed task did not freeze reference")
		}
		noErr(t, first.close())
		second := openRecoveryStack(t, dir, true, func(c *generation.Service) error {
			return c.RegisterMediaDriver("minimax", "image-01", &recoveryDriver{submitRemote: "remote-expired", getStatus: generation.RemoteStatusNotFound})
		})
		failed := waitTaskMatch(t, second.catalog, seeded.task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusFailed })
		config := second.getConfig(t, seeded.nodeID)
		if failed.ErrorCode != "remote_task_not_found" || failed.RemoteTaskID != "remote-expired" || failed.FinishedAt == 0 ||
			frozenCount(t, second.store, seeded.task.ID) != 0 || generation.PromptTokensPlainText(config.Prompt) != seeded.prompt || len(config.References) != 1 || config.References[0].AssetID != seeded.inputID {
			t.Fatalf("expired=%#v config=%#v", failed, config)
		}
		_, err := second.nodes.SaveNodeConfig(second.ctx, seeded.nodeID, config)
		noErr(t, err)
		if n := second.getNode(t, seeded.nodeID); n.CurrentAssetID != "" {
			t.Fatalf("node mutated: %#v", n)
		}
	})

	for _, tc := range []struct {
		name      string
		trigger   bool
		getStatus generation.RemoteStatus
		getErr    error
	}{
		{"network failure keeps uncertain", false, "", errors.New("network unavailable")},
		{"status write failure keeps uncertain", true, generation.RemoteStatusRunning, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			dir := t.TempDir()
			first := openRecoveryStack(t, dir, true, func(c *generation.Service) error {
				return c.RegisterMediaDriver("minimax", "image-01", &recoveryDriver{submitRemote: "remote-unc", getStatus: generation.RemoteStatusQueued})
			})
			seeded := seedRemoteTask(t, first)
			noErr(t, first.close())
			if tc.trigger {
				s := testkit.OpenStoreAt(t, filepath.Join(dir, "kurobako.db"))
				mustExec(t, s, sqlite.Statement{SQL: `CREATE TRIGGER recovery_apply_failure BEFORE UPDATE OF status ON generation_tasks WHEN NEW.status='running' BEGIN SELECT RAISE(ABORT, 'simulated remote status apply failure'); END`})
				_ = s.Close()
			}
			second := openRecoveryStack(t, dir, true, func(c *generation.Service) error {
				return c.RegisterMediaDriver("minimax", "image-01", &recoveryDriver{submitRemote: "remote-unc", getStatus: tc.getStatus, getErr: tc.getErr})
			})
			unc := waitTaskMatch(t, second.catalog, seeded.task.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusUncertain })
			config := second.getConfig(t, seeded.nodeID)
			if unc.RemoteTaskID != "remote-unc" || frozenCount(t, second.store, seeded.task.ID) != 1 {
				t.Fatalf("uncertain = %#v", unc)
			}
			if _, err := second.nodes.SaveNodeConfig(second.ctx, seeded.nodeID, config); !errors.Is(err, generation.ErrNodeLocked) {
				t.Fatalf("save while uncertain = %v, want ErrNodeLocked", err)
			}
		})
	}
}

func TestActiveLocalTaskCountAndPauseForQuit(t *testing.T) {
	t.Parallel()
	t.Run("active local count excludes uncertain and terminal", func(t *testing.T) {
		t.Parallel()
		stack := openRecoveryStack(t, t.TempDir(), false, nil)
		for i, st := range []generation.TaskStatus{
			generation.TaskStatusLocalQueued, generation.TaskStatusSubmitting, generation.TaskStatusQueued,
			generation.TaskStatusRunning, generation.TaskStatusDownloadingArchiving, generation.TaskStatusUncertain,
			generation.TaskStatusSucceeded, generation.TaskStatusFailed, generation.TaskStatusCancelled, generation.TaskStatusAbandoned,
		} {
			seedTask(t, stack, "project", taskSeed{ID: fmt.Sprintf("c-%d", i), NodeID: fmt.Sprintf("cn-%d", i), Kind: "image", Status: string(st), ProviderID: "p", ModelID: "image-01", InputMode: "reference"})
		}
		if count, err := stack.catalog.ActiveLocalTaskCount(stack.ctx); err != nil || count != 5 {
			t.Fatalf("active local count = %d, err=%v", count, err)
		}
	})

	t.Run("pause for quit waits for submitting and resume accepts work", func(t *testing.T) {
		t.Parallel()
		drv := &recoveryDriver{blockFirstSub: true, subEntered: make(chan struct{}, 1), subRelease: make(chan struct{}), getStatus: generation.RemoteStatusQueued}
		stack := openRecoveryStack(t, t.TempDir(), true, func(c *generation.Service) error {
			return c.RegisterMediaDriver("minimax", "image-01", drv)
		}, generation.TaskEngineOptions{
			MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 10 * time.Millisecond,
			RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
		})
		p := mediaProviderFromService(t, stack.catalog)
		sub := func(nodeID string) generation.TaskSubmission {
			return generation.TaskSubmission{
				ProjectID: "project", NodeID: nodeID, NodeKind: generation.NodeKindImage,
				ProviderID: p.ID, ModelID: "image-01", InputMode: "text-to-image", Prompt: asset.ArchivedPromptTokensFromText("退出宽限"), Params: map[string]string{},
			}
		}
		first, commit1, err := stack.catalog.SubmitTask(stack.ctx, sub("pause-node-1"))
		noErr(t, err)
		commit1()
		<-drv.subEntered
		paused := make(chan error, 1)
		go func() { paused <- stack.catalog.PauseForQuit(context.Background(), 500*time.Millisecond) }()
		testkit.Eventually(t, time.Second, "engine paused", func() bool {
			_, err := stack.catalog.RefreshTask(stack.ctx, first.ID)
			return errors.Is(err, generation.ErrTaskEnginePaused)
		})
		select {
		case err := <-paused:
			t.Fatalf("pause returned early: %v", err)
		default:
		}
		if _, _, err := stack.catalog.SubmitTask(stack.ctx, sub("pause-node-rejected")); !errors.Is(err, generation.ErrTaskEnginePaused) {
			t.Fatalf("submit while paused = %v", err)
		}
		if _, err := stack.catalog.CancelTask(stack.ctx, first.ID); !errors.Is(err, generation.ErrTaskEnginePaused) {
			t.Fatalf("cancel while paused = %v", err)
		}
		close(drv.subRelease)
		noErr(t, <-paused)
		if got := stack.getTask(t, first.ID); got.Status != generation.TaskStatusQueued || got.RemoteTaskID != "pause-remote-1" {
			t.Fatalf("in-flight after pause = %#v", got)
		}
		drv.terminal.Store(true)
		waitTaskMatch(t, stack.catalog, first.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusCancelled })
		drv.terminal.Store(false)
		stack.catalog.ResumeFromQuit()
		second, commit2, err := stack.catalog.SubmitTask(stack.ctx, sub("pause-node-2"))
		noErr(t, err)
		commit2()
		waitTaskMatch(t, stack.catalog, second.ID, func(s generation.TaskSummary) bool {
			return s.Status == generation.TaskStatusQueued && s.RemoteTaskID != ""
		})
		if drv.subCalls.Load() != 2 {
			t.Fatalf("submit calls = %d, want 2", drv.subCalls.Load())
		}
	})
}

func TestStartupRecoveryTwoPhaseBoundaryAC13(t *testing.T) {
	t.Parallel()

	t.Run("commits text phase before general scan", func(t *testing.T) {
		t.Parallel()
		stack := openRecoveryStack(t, t.TempDir(), false, nil)
		projID := stack.newProject(t, "混合恢复项目")
		dlNodeID := stack.newImageNode(t, projID)
		mp := mediaProviderFromService(t, stack.catalog)
		tp := mustCreateProvider(t, stack.catalog, generation.CreateProviderInput{
			Name: "混合恢复文本账号", BaseURL: "http://127.0.0.1:1/v1",
			Models: []generation.ProviderModelInput{{
				ModelID: "text-model", NodeKind: generation.NodeKindText,
				Source: generation.ModelSourceManual, Enabled: true, Binding: generation.BindingLLMOpenAIChat,
			}},
		})
		drv := &recoveryDriver{
			downloadBody: testkit.PNG(5, 3),
			getFunc: func(rid string) (generation.RemoteTask, error) {
				if rid == "remote-archiving-id" {
					return generation.RemoteTask{RemoteTaskID: rid, Status: generation.RemoteStatusCompleted, Output: &generation.RemoteOutput{ID: "fresh-locator", Name: "recovered.png", MIMEType: "image/png"}}, nil
				}
				return generation.RemoteTask{RemoteTaskID: rid, Status: generation.RemoteStatusNotFound}, nil
			},
		}
		noErr(t, stack.catalog.RegisterMediaDriver("minimax", "image-01", drv))
		noErr(t, stack.catalog.RegisterTextDriver(generation.ProtocolOpenAIChat, drv))

		phase1Seeds := []taskSeed{
			{ID: "phase1-b", NodeID: "node-phase1-b", Kind: "text", Status: "running", ProviderID: "provider", ModelID: "model", InputMode: "script", Progress: 0.6, OutputAssetID: "output-phase1-b", CreatedAt: 100, UpdatedAt: 100, FrozenInput: true},
			{ID: "phase1-late", NodeID: "node-phase1-late", Kind: "text", Status: "running", ProviderID: "provider", ModelID: "model", InputMode: "script", Progress: 0.8, OutputAssetID: "output-phase1-late", CreatedAt: 200, UpdatedAt: 200, FrozenInput: true},
			{ID: "phase1-a", NodeID: "node-phase1-a", Kind: "text", Status: "local_queued", ProviderID: "provider", ModelID: "model", InputMode: "script", Progress: 0.2, OutputAssetID: "output-phase1-a", CreatedAt: 100, UpdatedAt: 100, FrozenInput: true},
		}
		phase2Seeds := []taskSeed{
			{ID: "phase2-text-remote", NodeID: "node-phase2-text-remote", Kind: "text", Status: "running", ProviderID: tp.ID, ModelID: "text-model", InputMode: "script", RemoteTaskID: "remote-text-id", Progress: 0.55, OutputAssetID: "output-phase2-text-remote", CreatedAt: 300, UpdatedAt: 300, FinishedAt: 1111, FrozenInput: true},
			{ID: "phase2-media-local", NodeID: "node-phase2-media-local", Kind: "image", Status: "local_queued", ProviderID: "provider", ModelID: "model", InputMode: "reference", Progress: 0.25, OutputAssetID: "output-phase2-media-local", CreatedAt: 310, UpdatedAt: 310, FinishedAt: 2222, FrozenInput: true},
			{ID: "phase2-media-running", NodeID: "node-phase2-media-running", Kind: "image", Status: "running", ProviderID: "provider", ModelID: "model", InputMode: "reference", Progress: 0.45, OutputAssetID: "output-phase2-media-running", CreatedAt: 311, UpdatedAt: 311, FinishedAt: 3333, FrozenInput: true},
			{ID: "phase2-media-archiving", NodeID: "node-phase2-media-archiving", Kind: "image", Status: "downloading_archiving", ProviderID: "provider", ModelID: "model", InputMode: "reference", Progress: 0.65, OutputAssetID: "output-phase2-media-archiving", CreatedAt: 312, UpdatedAt: 312, FinishedAt: 4444, FrozenInput: true},
			{ID: "phase2-media-submitting", NodeID: "node-phase2-media-submitting", Kind: "image", Status: "submitting", ProviderID: "provider", ModelID: "model", InputMode: "reference", Progress: 0.75, OutputAssetID: "output-phase2-media-submitting", CreatedAt: 313, UpdatedAt: 313, FinishedAt: 5555, FrozenInput: true},
			{ID: "phase2-media-uncertain", NodeID: "node-phase2-media-uncertain", Kind: "image", Status: "uncertain", ProviderID: "provider", ModelID: "model", InputMode: "reference", ErrorCode: "remote_submit_unconfirmed", Progress: 0.85, OutputAssetID: "output-phase2-media-uncertain", CreatedAt: 314, UpdatedAt: 314, FinishedAt: 6666, FrozenInput: true},
			{ID: "phase2-remote-submitting", NodeID: "node-phase2-remote-submitting", Kind: "image", Status: "submitting", ProviderID: mp.ID, ModelID: "image-01", InputMode: "reference", RemoteTaskID: "remote-submitting-id", Progress: 0.95, OutputAssetID: "output-phase2-remote-submitting", CreatedAt: 320, UpdatedAt: 320, FinishedAt: 7777, FrozenInput: true},
			{ID: "phase2-remote-archiving", NodeID: dlNodeID, Kind: "image", Status: "downloading_archiving", ProviderID: mp.ID, ModelID: "image-01", InputMode: "reference", RemoteTaskID: "remote-archiving-id", Progress: 0.35, OutputAssetID: "output-phase2-remote-archiving", CreatedAt: 330, UpdatedAt: 330, FinishedAt: 8888, FrozenInput: true},
		}
		for _, s := range append(slices.Clone(phase1Seeds), phase2Seeds...) {
			seedTask(t, stack, projID, s)
		}
		phase1IDs := []string{"phase1-a", "phase1-b", "phase1-late"}
		lastP1Idx := 3*len(phase1IDs) - 1
		firstP2Idx := 3 * len(phase1IDs)
		rec := &phaseRecorder{t: t, ctx: stack.ctx, store: stack.store, captureAt: map[int]bool{0: true, lastP1Idx: true, firstP2Idx: true}, snapshots: map[int]dbSnapshot{}}
		t.Cleanup(stack.changes.Subscribe(rec.record))

		noErr(t, stack.catalog.Start(stack.ctx, generation.TaskEngineOptions{
			MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 10 * time.Millisecond,
			RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
		}))

		// 阶段 1 通知发出时阶段 1 已提交而阶段 2 尚未改写
		rec.mu.Lock()
		first, lastP1, second, events := rec.snapshots[0], rec.snapshots[lastP1Idx], rec.snapshots[firstP2Idx], slices.Clone(rec.events)
		rec.mu.Unlock()
		p1At := first.tasks["phase1-a"].UpdatedAt
		for _, snap := range []dbSnapshot{first, lastP1} {
			for _, id := range phase1IDs {
				st := snap.tasks[id]
				if st.Status != string(generation.TaskStatusFailed) || st.ErrorCode != interruptedTextCode ||
					st.UpdatedAt != p1At || st.FinishedAt != p1At || st.OutputAssetID != "output-"+id || snap.frozen[id] != 0 || snap.bodies["output-"+id] != "正文-"+id {
					t.Fatalf("%s at phase1 = %#v frozen=%d", id, st, snap.frozen[id])
				}
			}
			for _, s := range phase2Seeds {
				if snap.tasks[s.ID] != s.state() || snap.frozen[s.ID] != 1 {
					t.Fatalf("%s mutated before phase2: %#v", s.ID, snap.tasks[s.ID])
				}
			}
		}

		var wantEvents []platform.Change
		for _, id := range phase1IDs {
			wantEvents = append(wantEvents, platform.Change{Resource: platform.TaskResource, ID: id, Kind: "updated"}, platform.Change{Resource: platform.NodeResource, ID: "node-" + id, Kind: "updated"})
		}
		wantEvents = append(wantEvents,
			platform.Change{Resource: platform.TaskResource, ID: "phase2-media-local", Kind: "updated"}, platform.Change{Resource: platform.NodeResource, ID: "node-phase2-media-local", Kind: "updated"},
			platform.Change{Resource: platform.TaskResource, ID: "phase2-media-running", Kind: "updated"}, platform.Change{Resource: platform.NodeResource, ID: "node-phase2-media-running", Kind: "updated"},
			platform.Change{Resource: platform.TaskResource, ID: "phase2-media-archiving", Kind: "updated"}, platform.Change{Resource: platform.NodeResource, ID: "node-phase2-media-archiving", Kind: "updated"},
			platform.Change{Resource: platform.TaskResource, ID: "phase2-media-submitting", Kind: "updated"}, platform.Change{Resource: platform.TaskResource, ID: "phase2-remote-submitting", Kind: "updated"},
		)
		taskEvents := nonProviderChanges(events)
		if len(taskEvents) < len(wantEvents) {
			t.Fatalf("events = %#v, want prefix %#v", events, wantEvents)
		}
		assertChangesMatch(t, taskEvents[:len(wantEvents)], wantEvents)

		p2At := second.tasks["phase2-media-local"].UpdatedAt
		for id, code := range map[string]string{
			"phase2-media-local": "local_queued_interrupted", "phase2-media-running": "text_stream_interrupted", "phase2-media-archiving": "sync_archive_interrupted",
		} {
			st := second.tasks[id]
			if st.Status != string(generation.TaskStatusFailed) || st.ErrorCode != code || st.UpdatedAt != p2At || st.FinishedAt != p2At || second.frozen[id] != 0 {
				t.Fatalf("%s phase2 failed = %#v frozen=%d", id, st, second.frozen[id])
			}
		}
		if sub := second.tasks["phase2-media-submitting"]; sub.Status != string(generation.TaskStatusUncertain) || sub.ErrorCode != "submit_interrupted_uncertain" || sub.UpdatedAt != p2At || sub.FinishedAt != 5555 || second.frozen["phase2-media-submitting"] != 1 {
			t.Fatalf("phase2-media-submitting = %#v", sub)
		}
		if rem := second.tasks["phase2-remote-submitting"]; rem.Status != string(generation.TaskStatusQueued) || rem.UpdatedAt != p2At || rem.FinishedAt != 7777 || second.frozen["phase2-remote-submitting"] != 1 {
			t.Fatalf("phase2-remote-submitting = %#v", rem)
		}
		for _, s := range []taskSeed{phase2Seeds[0], phase2Seeds[5], phase2Seeds[7]} {
			if second.tasks[s.ID] != s.state() || second.frozen[s.ID] != 1 {
				t.Fatalf("%s unexpectedly mutated: %#v", s.ID, second.tasks[s.ID])
			}
		}

		finished := waitTaskMatch(t, stack.catalog, "phase2-remote-archiving", func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
		drv.mu.Lock()
		getIDs, subCalls, dlIDs, dlOuts := slices.Clone(drv.getIDs), drv.subCalls.Load(), slices.Clone(drv.downloadIDs), slices.Clone(drv.downloadOutputs)
		drv.mu.Unlock()
		if !slices.Equal(getIDs, []string{"remote-text-id", "remote-submitting-id", "remote-archiving-id"}) ||
			subCalls != 0 || !slices.Equal(dlIDs, []string{"remote-archiving-id"}) || len(dlOuts) != 1 || dlOuts[0].ID != "fresh-locator" ||
			stack.getNode(t, dlNodeID).CurrentAssetID != finished.OutputAssetID {
			t.Fatalf("recovery calls get=%v sub=%d dl=%v finished=%#v", getIDs, subCalls, dlIDs, finished)
		}
	})

	t.Run("general scan without writes stays silent", func(t *testing.T) {
		t.Parallel()
		stack := openRecoveryStack(t, t.TempDir(), false, nil)
		projID := stack.newProject(t, "空批次")
		mp := mediaProviderFromService(t, stack.catalog)
		drv := &recoveryDriver{blockGet: true, getEntered: make(chan struct{}, 1), getRelease: make(chan struct{}), getStatus: generation.RemoteStatusNotFound}
		noErr(t, stack.catalog.RegisterMediaDriver("minimax", "image-01", drv))
		seeds := []taskSeed{
			{ID: "e-unc", NodeID: "ne-1", Kind: "image", Status: "uncertain", ProviderID: "p", ModelID: "m", InputMode: "reference", ErrorCode: "remote_submit_unconfirmed", Progress: 0.5, OutputAssetID: "o1", CreatedAt: 100, UpdatedAt: 100, FinishedAt: 1234, FrozenInput: true},
			{ID: "e-run", NodeID: "ne-2", Kind: "image", Status: "running", ProviderID: mp.ID, ModelID: "image-01", InputMode: "reference", RemoteTaskID: "empty-remote-id", Progress: 0.6, OutputAssetID: "o2", CreatedAt: 200, UpdatedAt: 200, FinishedAt: 2345, FrozenInput: true},
		}
		for _, s := range seeds {
			seedTask(t, stack, projID, s)
		}
		rec := testkit.NewChangeRecorder(t, stack.changes)
		noErr(t, stack.catalog.Start(stack.ctx, generation.TaskEngineOptions{
			MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 10 * time.Millisecond,
			RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
		}))
		<-drv.getEntered
		if ev := rec.Snapshot(); len(ev) != 0 {
			t.Fatalf("silent scan published %#v", ev)
		}
		snap := captureSnapshot(t, stack.ctx, stack.store)
		for _, s := range seeds {
			if snap.tasks[s.ID] != s.state() || snap.frozen[s.ID] != 1 {
				t.Fatalf("%s mutated by silent scan: %#v", s.ID, snap.tasks[s.ID])
			}
		}
		close(drv.getRelease)
		waitTaskMatch(t, stack.catalog, "e-run", func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusFailed })
		if unc := stack.getTask(t, "e-unc"); unc.Status != generation.TaskStatusUncertain || unc.ErrorCode != "remote_submit_unconfirmed" || unc.FinishedAt != 1234 {
			t.Fatalf("uncertain = %#v", unc)
		}
	})

	t.Run("phase failure isolation", func(t *testing.T) {
		t.Parallel()
		for _, failPhase2 := range []bool{true, false} {
			name := "phase1 fails aborts before general scan"
			if failPhase2 {
				name = "phase2 fails keeps phase1 commit"
			}
			t.Run(name, func(t *testing.T) {
				t.Parallel()
				dir := t.TempDir()
				stack := openRecoveryStack(t, dir, false, nil)
				projID := stack.newProject(t, name)
				p1 := taskSeed{ID: "rb-p1", NodeID: "n-p1", Kind: "text", Status: "running", ProviderID: "p", ModelID: "m", InputMode: "script", ErrorCode: "old_error", Progress: 0.4, OutputAssetID: "o-p1", CreatedAt: 100, UpdatedAt: 110, FinishedAt: 120, FrozenInput: true}
				p2a := taskSeed{ID: "rb-p2a", NodeID: "n-p2a", Kind: "image", Status: "local_queued", ProviderID: "p", ModelID: "m", InputMode: "reference", ErrorCode: "old_error", Progress: 0.25, OutputAssetID: "o-p2a", CreatedAt: 200, UpdatedAt: 210, FinishedAt: 220, FrozenInput: true}
				p2b := taskSeed{ID: "rb-p2b", NodeID: "n-p2b", Kind: "image", Status: "submitting", ProviderID: "p", ModelID: "m", InputMode: "reference", ErrorCode: "old_error", Progress: 0.75, OutputAssetID: "o-p2b", CreatedAt: 300, UpdatedAt: 310, FinishedAt: 320, FrozenInput: true}
				for _, s := range []taskSeed{p1, p2a, p2b} {
					seedTask(t, stack, projID, s)
				}
				triggerSQL := `CREATE TRIGGER reject_p1 BEFORE UPDATE OF status ON generation_tasks WHEN NEW.id='rb-p1' BEGIN SELECT RAISE(ABORT,'simulated text restart failure'); END`
				if failPhase2 {
					triggerSQL = `CREATE TRIGGER reject_p2 BEFORE UPDATE OF status ON generation_tasks WHEN NEW.id='rb-p2b' BEGIN SELECT CASE WHEN (SELECT status FROM generation_tasks WHERE id='rb-p2a')='failed' AND NOT EXISTS(SELECT 1 FROM generation_task_inputs WHERE task_id='rb-p2a') THEN RAISE(ABORT,'simulated second phase batch failure') ELSE RAISE(ABORT,'earlier task not written') END; END`
				}
				mustExec(t, stack.store, sqlite.Statement{SQL: triggerSQL})
				rec := testkit.NewChangeRecorder(t, stack.changes)
				err := stack.catalog.Start(stack.ctx, generation.TaskEngineOptions{
					MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 10 * time.Millisecond,
					RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
				})
				if err == nil || (failPhase2 && !strings.Contains(err.Error(), "simulated second phase batch failure")) || (!failPhase2 && !strings.Contains(err.Error(), "simulated text restart failure")) {
					t.Fatalf("Start err = %v", err)
				}
				if pErr := stack.catalog.PauseForQuit(context.Background(), 0); !errors.Is(pErr, generation.ErrTaskEngineNotStarted) {
					t.Fatalf("PauseForQuit = %v", pErr)
				}
				events := rec.Snapshot()
				if failPhase2 {
					assertChangesMatch(t, events, []platform.Change{{Resource: platform.TaskResource, ID: p1.ID, Kind: "updated"}, {Resource: platform.NodeResource, ID: p1.NodeID, Kind: "updated"}})
					_ = stack.close()
					reopened := openRecoveryStack(t, dir, false, nil)
					snap := captureSnapshot(t, reopened.ctx, reopened.store)
					if snap.tasks[p1.ID].Status != string(generation.TaskStatusFailed) || snap.tasks[p1.ID].ErrorCode != interruptedTextCode || snap.frozen[p1.ID] != 0 ||
						snap.tasks[p2a.ID] != p2a.state() || snap.frozen[p2a.ID] != 1 || snap.tasks[p2b.ID] != p2b.state() || snap.frozen[p2b.ID] != 1 {
						t.Fatalf("reopened snap = %#v", snap)
					}
					return
				}
				if len(events) != 0 {
					t.Fatalf("phase1 failure published %#v", events)
				}
				snap := captureSnapshot(t, stack.ctx, stack.store)
				for _, s := range []taskSeed{p1, p2a, p2b} {
					if snap.tasks[s.ID] != s.state() || snap.frozen[s.ID] != 1 {
						t.Fatalf("%s mutated on phase1 rollback", s.ID)
					}
				}
			})
		}
	})

	t.Run("writes only assigned columns", func(t *testing.T) {
		t.Parallel()
		stack := openRecoveryStack(t, t.TempDir(), false, nil)
		projID := stack.newProject(t, "窄列恢复")
		mp := mediaProviderFromService(t, stack.catalog)
		drv := &recoveryDriver{blockGet: true, getEntered: make(chan struct{}, 1), getRelease: make(chan struct{}), getStatus: generation.RemoteStatusNotFound}
		noErr(t, stack.catalog.RegisterMediaDriver("minimax", "image-01", drv))
		p1 := taskSeed{ID: "c-p1", NodeID: "cn-p1", Kind: "text", Status: "running", ProviderID: "p", ModelID: "m", InputMode: "script", ErrorCode: "old_error", Progress: 0.35, OutputAssetID: "o-cp1", CreatedAt: 100, UpdatedAt: 110, FinishedAt: 120, FrozenInput: true}
		loc := taskSeed{ID: "c-loc", NodeID: "cn-loc", Kind: "image", Status: "local_queued", ProviderID: "p", ModelID: "m", InputMode: "reference", ErrorCode: "old_error", Progress: 0.45, OutputAssetID: "o-cloc", CreatedAt: 200, UpdatedAt: 210, FinishedAt: 220, FrozenInput: true}
		sub := taskSeed{ID: "c-sub", NodeID: "cn-sub", Kind: "image", Status: "submitting", ProviderID: "p", ModelID: "m", InputMode: "reference", ErrorCode: "old_error", Progress: 0.75, CreatedAt: 500, UpdatedAt: 510, FinishedAt: 520, FrozenInput: true}
		remSub := taskSeed{ID: "c-rsub", NodeID: "cn-rsub", Kind: "image", Status: "submitting", ProviderID: mp.ID, ModelID: "image-01", InputMode: "reference", RemoteTaskID: "remote-c-sub", ErrorCode: "existing_error", Progress: 0.85, OutputAssetID: "o-crsub", CreatedAt: 600, UpdatedAt: 610, FinishedAt: 620, FrozenInput: true}
		for _, s := range []taskSeed{p1, loc, sub, remSub} {
			seedTask(t, stack, projID, s)
		}
		seedAsset(t, stack, projID, "", "image", "")
		mustExec(t, stack.store,
			sqlite.Statement{SQL: "UPDATE generation_tasks SET output_asset_id='' WHERE id=?", Args: []any{sub.ID}},
			sqlite.Statement{SQL: `CREATE TRIGGER reject_unassigned_recovery_columns BEFORE UPDATE OF progress,remote_task_id,output_asset_id ON generation_tasks BEGIN SELECT RAISE(ABORT,'recovery wrote an unassigned task column'); END`},
			sqlite.Statement{SQL: `CREATE TRIGGER reject_nonterminal_finished_at BEFORE UPDATE OF finished_at ON generation_tasks WHEN NEW.status IN ('submitting','queued','running','downloading_archiving','uncertain') BEGIN SELECT RAISE(ABORT,'recovery wrote finished_at for a nonterminal task'); END`},
		)
		noErr(t, stack.catalog.Start(stack.ctx, generation.TaskEngineOptions{
			MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 10 * time.Millisecond,
			RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
		}))
		<-drv.getEntered
		snap := captureSnapshot(t, stack.ctx, stack.store)
		close(drv.getRelease)
		if snap.tasks[p1.ID].Status != string(generation.TaskStatusFailed) || snap.tasks[loc.ID].Status != string(generation.TaskStatusFailed) ||
			snap.tasks[sub.ID].Status != string(generation.TaskStatusUncertain) || snap.tasks[sub.ID].FinishedAt != sub.FinishedAt ||
			snap.tasks[remSub.ID].Status != string(generation.TaskStatusQueued) || snap.tasks[remSub.ID].FinishedAt != remSub.FinishedAt {
			t.Fatalf("narrow column snap = %#v", snap.tasks)
		}
		if rows := mustQuery(t, stack.store, "SELECT output_asset_id FROM generation_tasks WHERE id=?", sub.ID); rows.Values[0][0] != "" {
			t.Fatalf("raw output_asset_id = %#v", rows.Values)
		}
	})
}

func mediaProviderFromService(t *testing.T, s *generation.Service) generation.ProviderSummary {
	t.Helper()
	return mustCreateProvider(t, s, generation.CreateProviderInput{
		Name: "媒体账号-" + t.Name(), PresetID: "minimax", SiteID: "cn",
		Models: enabledPresetModels(s, "minimax"),
	})
}
