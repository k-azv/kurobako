package app

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type appFakeLocalRunner struct {
	op  string
	run func(ctx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error)
}

func (r appFakeLocalRunner) Operation() string { return r.op }

func (r appFakeLocalRunner) Run(ctx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
	return r.run(ctx, req)
}

func createImageSourceNode(t *testing.T, s *Services, projectID string, x, y float64) (nodeID string, srcAsset asset.Asset) {
	t.Helper()
	ctx := context.Background()
	view := must(s.Projects.CreateCanvasNode(ctx, projectID, "image", x, y))(t)
	prepared := must(s.Assets.PrepareMedia(ctx, projectID, "source.png", "image/png", bytes.NewReader(testkit.PNG(16, 12)), "image"))(t)
	mustOK(t, s.Store.WithWrite(ctx, func(writeCtx context.Context) error {
		stmts := append(prepared.Statements, sqlite.Statement{
			SQL:  `UPDATE nodes SET current_asset_id=? WHERE id=?`,
			Args: []any{prepared.Asset.ID, view.Node.ID},
		})
		_, err := s.Store.Transaction(writeCtx, stmts)
		return err
	}))
	prepared.Commit()
	return view.Node.ID, prepared.Asset
}

func TestAssembledLocalRunnerAtomicCommitAndNoUndo(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "Local Runner Atomic"))(t)
	srcNodeID, srcAsset := createImageSourceNode(t, s, proj.ID, 40, 60)

	var (
		outputDiskPath string
		mu             sync.Mutex
		sawCommitted   bool
		writeLockFree  bool
		taskIDRef      string
	)
	mustOK(t, s.Catalog.RegisterLocalRunner(appFakeLocalRunner{
		op: "fake_atomic_op",
		run: func(runCtx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
			prepared, err := s.Assets.PrepareMedia(runCtx, proj.ID, "derived.png", "image/png", bytes.NewReader(testkit.PNG(20, 14)), "image")
			if err != nil {
				return generation.LocalRunOutput{}, err
			}
			mu.Lock()
			outputDiskPath = filepath.Join(s.Media.Root(), filepath.FromSlash(prepared.Blob.RelativePath))
			mu.Unlock()
			return generation.LocalRunOutput{
				PreparedMedia: prepared,
				OutputKind:    generation.NodeKindImage,
				ArchiveSuffix: "-cut",
				ParamsJSON:    `{"start_ms":0,"end_ms":500}`,
			}, nil
		},
	}))

	unsub := s.Changes.Subscribe(func(change platform.Change) {
		mu.Lock()
		tid := taskIDRef
		mu.Unlock()
		if tid == "" || change.Resource != platform.TaskResource || change.ID != tid || change.Kind != "updated" {
			return
		}
		err := s.Store.WithWrite(ctx, func(wCtx context.Context) error {
			rows, qErr := s.Store.Query(wCtx, `SELECT status, output_node_id, output_asset_id FROM generation_tasks WHERE id=?`, tid)
			if qErr != nil || len(rows.Values) != 1 {
				return qErr
			}
			if rows.Values[0][0] == "succeeded" {
				outNodeID, _ := rows.Values[0][1].(string)
				outAssetID, _ := rows.Values[0][2].(string)
				mu.Lock()
				writeLockFree = true
				sawCommitted = outNodeID != "" && outAssetID != "" &&
					testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM nodes WHERE id=?`, outNodeID) == 1 &&
					testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM asset_derivations WHERE asset_id=?`, outAssetID) == 1
				mu.Unlock()
			}
			return nil
		})
		if err != nil {
			t.Errorf("subscriber WithWrite failed: %v", err)
		}
	})
	defer unsub()

	undoBefore := must(s.Undo.State(ctx, proj.ID))(t)
	task, commit, err := s.Catalog.SubmitLocalTask(ctx, generation.LocalTaskSubmission{
		ProjectID:         proj.ID,
		Operation:         "fake_atomic_op",
		OutputKind:        generation.NodeKindImage,
		SourceNodeID:      srcNodeID,
		SourceNodeName:    "Source",
		SourceNodeKind:    "image",
		SourceBounds:      generation.LocalSourceBounds{X: 40, Y: 60, Width: 240, Height: 180, Valid: true},
		DerivedParamsJSON: `{"start_ms":0,"end_ms":500}`,
		ArchiveSuffix:     "-cut",
		Inputs: []generation.FrozenInput{{
			SlotIndex: 0, Role: "source", Kind: "image",
			Name: srcAsset.Name, AssetID: srcAsset.ID, BlobID: srcAsset.BlobID,
		}},
	})
	mustOK(t, err)
	mu.Lock()
	taskIDRef = task.ID
	mu.Unlock()
	commit()

	settled := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if settled.Status != generation.TaskStatusSucceeded {
		t.Fatalf("settled = %s/%s, want succeeded", settled.Status, settled.ErrorCode)
	}
	if testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM nodes WHERE id=?`, settled.OutputNodeID) != 1 {
		t.Fatalf("output node %s missing", settled.OutputNodeID)
	}
	if testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM asset_derivations WHERE asset_id=?`, settled.OutputAssetID) != 1 {
		t.Fatalf("asset_derivations missing for %s", settled.OutputAssetID)
	}
	if testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM node_references WHERE source_node_id=? AND target_node_id=?`, srcNodeID, settled.OutputNodeID) != 1 {
		t.Fatalf("expected reference edge from live source node to derived node")
	}
	if testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?`, task.ID) != 0 {
		t.Fatalf("frozen inputs not released")
	}
	undoAfter := must(s.Undo.State(ctx, proj.ID))(t)
	if undoAfter != undoBefore {
		t.Fatalf("local runner mutated undo history: before=%+v after=%+v", undoBefore, undoAfter)
	}
	mu.Lock()
	gotPath, gotFree, gotCommitted := outputDiskPath, writeLockFree, sawCommitted
	mu.Unlock()
	if !gotFree || !gotCommitted {
		t.Fatalf("notifications were not published after write lock exit with committed rows: writeLockFree=%v sawCommitted=%v", gotFree, gotCommitted)
	}
	data, err := os.ReadFile(gotPath)
	mustOK(t, err)
	if len(data) == 0 {
		t.Fatalf("output blob file on disk is empty: %s", gotPath)
	}
}

func TestAssembledLocalRunnerAtomicRollbackOnTaskWriteFailure(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "Local Runner Rollback"))(t)
	srcNodeID, srcAsset := createImageSourceNode(t, s, proj.ID, 10, 20)

	nodesBefore := testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM nodes WHERE project_id=?`, proj.ID)
	assetsBefore := testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM project_assets WHERE project_id=?`, proj.ID)
	blobsBefore := testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM blobs`)
	derivationsBefore := testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM asset_derivations WHERE project_id=?`, proj.ID)
	edgesBefore := testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM node_references`)

	var diskPath string
	var mu sync.Mutex
	mustOK(t, s.Catalog.RegisterLocalRunner(appFakeLocalRunner{
		op: "rollback_op",
		run: func(runCtx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
			prepared, err := s.Assets.PrepareMedia(runCtx, proj.ID, "rollback.png", "image/png", bytes.NewReader(testkit.PNG(18, 12)), "image")
			if err != nil {
				return generation.LocalRunOutput{}, err
			}
			mu.Lock()
			diskPath = filepath.Join(s.Media.Root(), filepath.FromSlash(prepared.Blob.RelativePath))
			mu.Unlock()
			return generation.LocalRunOutput{PreparedMedia: prepared, OutputKind: generation.NodeKindImage}, nil
		},
	}))

	// Inject atomic failure on the task status update statement in the unified commit transaction.
	mustOK(t, s.Store.WithWrite(ctx, func(wCtx context.Context) error {
		_, err := s.Store.Transaction(wCtx, []sqlite.Statement{{
			SQL: `CREATE TRIGGER fail_local_succeed BEFORE UPDATE OF status ON generation_tasks
				WHEN NEW.status = 'succeeded' AND NEW.operation = 'rollback_op'
				BEGIN
					SELECT RAISE(ABORT, 'injected_task_update_fail');
				END`,
		}})
		return err
	}))

	task, commit, err := s.Catalog.SubmitLocalTask(ctx, generation.LocalTaskSubmission{
		ProjectID: proj.ID, Operation: "rollback_op", OutputKind: generation.NodeKindImage,
		SourceNodeID: srcNodeID, SourceNodeName: "Source", SourceNodeKind: "image",
		SourceBounds: generation.LocalSourceBounds{X: 10, Y: 20, Width: 240, Height: 180, Valid: true},
		Inputs: []generation.FrozenInput{{
			SlotIndex: 0, Role: "source", Kind: "image",
			Name: srcAsset.Name, AssetID: srcAsset.ID, BlobID: srcAsset.BlobID,
		}},
	})
	mustOK(t, err)
	commit()

	settled := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if settled.Status != generation.TaskStatusFailed {
		t.Fatalf("settled = %s, want failed after injected trigger abort", settled.Status)
	}
	if testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM nodes WHERE project_id=?`, proj.ID) != nodesBefore ||
		testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM project_assets WHERE project_id=?`, proj.ID) != assetsBefore ||
		testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM blobs`) != blobsBefore ||
		testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM asset_derivations WHERE project_id=?`, proj.ID) != derivationsBefore ||
		testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM node_references`) != edgesBefore ||
		testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?`, task.ID) != 0 {
		t.Fatalf("atomic rollback left database residue")
	}
	mu.Lock()
	gotPath := diskPath
	mu.Unlock()
	if gotPath == "" {
		t.Fatal("runner did not produce prepared media path")
	}
	if _, err := os.Stat(gotPath); !os.IsNotExist(err) {
		t.Fatalf("rolled back prepared media file still exists on disk: %s (err=%v)", gotPath, err)
	}
}

func TestAssembledLocalRunnerRetryAfterSourceNodeDeleted(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "Local Runner Deleted Source"))(t)
	srcNodeID, srcAsset := createImageSourceNode(t, s, proj.ID, 100, 120)

	var shouldFail atomic.Bool
	shouldFail.Store(true)
	mustOK(t, s.Catalog.RegisterLocalRunner(appFakeLocalRunner{
		op: "deleted_src_op",
		run: func(runCtx context.Context, req generation.LocalRunRequest) (generation.LocalRunOutput, error) {
			if shouldFail.Load() {
				return generation.LocalRunOutput{}, platform.NewAppError("transient_fail", nil)
			}
			prepared, err := s.Assets.PrepareMedia(runCtx, proj.ID, "after-delete.png", "image/png", bytes.NewReader(testkit.PNG(20, 14)), "image")
			if err != nil {
				return generation.LocalRunOutput{}, err
			}
			return generation.LocalRunOutput{PreparedMedia: prepared, OutputKind: generation.NodeKindImage}, nil
		},
	}))

	bounds := generation.LocalSourceBounds{X: 100, Y: 120, Width: 240, Height: 180, Valid: true}
	task, commit, err := s.Catalog.SubmitLocalTask(ctx, generation.LocalTaskSubmission{
		ProjectID: proj.ID, Operation: "deleted_src_op", OutputKind: generation.NodeKindImage,
		SourceNodeID: srcNodeID, SourceNodeName: "Gone Source", SourceNodeKind: "image",
		SourceBounds: bounds,
		Inputs: []generation.FrozenInput{{
			SlotIndex: 0, Role: "source", Kind: "image",
			Name: srcAsset.Name, AssetID: srcAsset.ID, BlobID: srcAsset.BlobID,
		}},
	})
	mustOK(t, err)
	commit()

	waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusFailed
	})
	mustOK(t, s.Projects.DeleteCanvasNodes(ctx, proj.ID, []string{srcNodeID}))

	shouldFail.Store(false)
	_, err = s.Catalog.RetryTask(ctx, task.ID)
	mustOK(t, err)

	settled := waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if settled.Status != generation.TaskStatusSucceeded {
		t.Fatalf("retry after source deletion = %s/%s, want succeeded", settled.Status, settled.ErrorCode)
	}
	if testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM node_references WHERE target_node_id=?`, settled.OutputNodeID) != 0 {
		t.Fatalf("retry after source deletion must not create broken edge")
	}
	if testkit.RowCount(t, s.Store, `SELECT COUNT(*) FROM asset_derivations WHERE asset_id=?`, settled.OutputAssetID) != 1 {
		t.Fatalf("retry after source deletion missing asset_derivations")
	}
	rows := must(s.Store.Query(ctx, `SELECT x, y FROM canvas_nodes WHERE node_id=?`, settled.OutputNodeID))(t)
	if len(rows.Values) != 1 {
		t.Fatalf("missing canvas_nodes layout for %s", settled.OutputNodeID)
	}
	posX, _ := rows.Values[0][0].(float64)
	posY, _ := rows.Values[0][1].(float64)
	if posX <= bounds.X+bounds.Width || posY != bounds.Y {
		t.Fatalf("derived node position = (%.1f, %.1f), want right of frozen bounds %+v", posX, posY, bounds)
	}
}
