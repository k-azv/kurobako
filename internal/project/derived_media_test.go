package project_test

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func prepareProjectVideoMedia(t *testing.T, f *projectFixture, projectID string, videoBytes []byte, name string) *asset.PreparedMedia {
	t.Helper()
	prepared, err := f.assets.PrepareMedia(f.ctx, projectID, name, "", bytes.NewReader(videoBytes), "video")
	if err != nil {
		t.Fatal(err)
	}
	return prepared
}

func TestCommitDerivedMediaNodeRightSidePlacementAndEvents(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "异步衍生落盘")
	if err != nil {
		t.Fatal(err)
	}
	videoPath := writeProjectTwoFrameVideo(t, t.TempDir(), "src.mp4")
	videoBytes, err := os.ReadFile(videoPath)
	if err != nil {
		t.Fatal(err)
	}
	sourceAsset, err := f.assets.ImportMediaFile(f.ctx, proj.ID, videoPath)
	if err != nil {
		t.Fatal(err)
	}
	sourceNode, err := f.projects.CreateCanvasNodeFromAsset(f.ctx, proj.ID, sourceAsset.ID, 100, 50)
	if err != nil {
		t.Fatal(err)
	}
	// 移动源节点位置：落盘必须以当前最新布局为准而非提交时的陈旧 SourceBounds
	if err := f.projects.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
		{ID: sourceNode.Node.ID, X: 200, Y: 80, ZIndex: sourceNode.ZIndex},
	}); err != nil {
		t.Fatal(err)
	}
	sourceBefore, err := f.nodes.GetNode(f.ctx, sourceNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}

	// src.mp4 为 64x48 (4:3)，宽 224 时显示高度为 168
	const (
		gapX      = 36.0
		gapY      = 24.0
		nodeW     = 224.0
		displayH  = 168.0
		srcX      = 200.0
		srcY      = 80.0
		baseX     = srcX + nodeW + gapX
		baseStepY = displayH + gapY
		baseStepX = nodeW + gapX
	)

	paramsJSON := `{"start_ms":0,"end_ms":500,"clip_duration_ms":500,"source_duration_ms":1000,"source_width":64,"source_height":48,"output_width":64,"output_height":48,"has_audio":false}`
	recorder := testkit.NewChangeRecorder(t, f.changes)
	var beforeTxCalled bool
	prepared1 := prepareProjectVideoMedia(t, f, proj.ID, videoBytes, "trim1.mp4")
	defer prepared1.Release()
	first, err := f.projects.CommitDerivedMediaNode(f.ctx, project.CommitDerivedMediaNodeRequest{
		Node: node.DerivedMediaNodeRequest{
			ProjectID:      proj.ID,
			SourceNodeID:   sourceNode.Node.ID,
			SourceNodeName: sourceNode.Node.Name,
			OutputKind:     "video",
			Operation:      node.DerivationOpVideoTrim,
			ParamsJSON:     paramsJSON,
			Inputs: []asset.AssetDerivationInput{{
				SlotIndex: 0, Role: "source", Kind: "video", Name: sourceAsset.Name,
				InputAssetID: sourceAsset.ID, InputBlobID: sourceAsset.BlobID,
			}},
			ArchiveSuffix: "-trim-00m00s000ms-00m00s500ms",
			Prepared:      prepared1,
		},
		SourceBounds: project.DerivedNodeBounds{X: 100, Y: 50, Width: 224, Height: 168, Valid: true},
		BeforeTransaction: func() error {
			beforeTxCalled = true
			// 写事务尚未执行：已提交快照内不应看到待落盘新节点
			snapshot, readErr := f.projects.GetCanvas(f.ctx, proj.ID)
			if readErr != nil {
				return readErr
			}
			if len(snapshot.Nodes) != 1 {
				t.Fatalf("canvas mutated before Transaction: got %d nodes", len(snapshot.Nodes))
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !beforeTxCalled {
		t.Fatal("BeforeTransaction was not called")
	}
	if first.OutputNodeID == "" || first.OutputAssetID == "" || first.OutputNodeKind != "video" ||
		first.OutputNodeName != sourceNode.Node.Name+" · Clip" {
		t.Fatalf("first committed = %#v", first)
	}
	changes := recorder.Snapshot()
	changeKey := func(change platform.Change) [3]string {
		return [3]string{change.Resource, change.ID, change.Kind}
	}
	if len(changes) != 3 ||
		changeKey(changes[0]) != [3]string{platform.AssetResource, first.OutputAssetID, "created"} ||
		changeKey(changes[1]) != [3]string{platform.ProjectResource, proj.ID, "canvas-updated"} ||
		changeKey(changes[2]) != [3]string{platform.NodeResource, first.OutputNodeID, "created"} {
		t.Fatalf("commit changes = %#v", changes)
	}

	canvas, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	findNode := func(id string) project.CanvasNode {
		t.Helper()
		for _, item := range canvas.Nodes {
			if item.Node.ID == id {
				return item
			}
		}
		t.Fatalf("node %s not found on canvas", id)
		return project.CanvasNode{}
	}
	firstCanvas := findNode(first.OutputNodeID)
	if firstCanvas.X != baseX || firstCanvas.Y != srcY ||
		firstCanvas.Width != nodeW || firstCanvas.Height != 126 ||
		firstCanvas.ZIndex <= sourceNode.ZIndex {
		t.Fatalf("first canvas node = (%v,%v %vx%v z=%d), want (%v,%v %vx126)",
			firstCanvas.X, firstCanvas.Y, firstCanvas.Width, firstCanvas.Height, firstCanvas.ZIndex, baseX, srcY, nodeW)
	}
	// 连续提交 6 段：前 6 个落首列（行 0..5），第 7 个换到第二列行 0
	for i := 1; i < 7; i++ {
		prepared := prepareProjectVideoMedia(t, f, proj.ID, videoBytes, "trim.mp4")
		defer prepared.Release()
		out, err := f.projects.CommitDerivedMediaNode(f.ctx, project.CommitDerivedMediaNodeRequest{
			Node: node.DerivedMediaNodeRequest{
				ProjectID:      proj.ID,
				SourceNodeID:   sourceNode.Node.ID,
				SourceNodeName: sourceNode.Node.Name,
				OutputKind:     "video",
				Operation:      node.DerivationOpVideoTrim,
				ParamsJSON:     paramsJSON,
				Inputs: []asset.AssetDerivationInput{{
					SlotIndex: 0, Role: "source", Kind: "video", Name: sourceAsset.Name,
					InputAssetID: sourceAsset.ID, InputBlobID: sourceAsset.BlobID,
				}},
				ArchiveSuffix: "-trim",
				Prepared:      prepared,
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		canvas, err = f.projects.GetCanvas(f.ctx, proj.ID)
		if err != nil {
			t.Fatal(err)
		}
		got := findNode(out.OutputNodeID)
		wantCol := float64(i / 6)
		wantRow := float64(i % 6)
		wantX := baseX + wantCol*baseStepX
		wantY := srcY + wantRow*baseStepY
		if got.X != wantX || got.Y != wantY {
			t.Fatalf("clip %d pos = (%v,%v), want (%v,%v)", i, got.X, got.Y, wantX, wantY)
		}
	}

	sourceAfter, err := f.nodes.GetNode(f.ctx, sourceNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(sourceBefore, sourceAfter) {
		t.Fatalf("source node mutated:\nbefore=%#v\nafter=%#v", sourceBefore, sourceAfter)
	}
	if count := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_tasks"); count != 0 {
		t.Fatalf("generation_tasks rows = %d, want 0", count)
	}
}

func TestCommitDerivedMediaNodeDeletedSourceAndAbortCleanup(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "源节点删除与中止")
	if err != nil {
		t.Fatal(err)
	}
	videoPath := writeProjectTwoFrameVideo(t, t.TempDir(), "src.mp4")
	videoBytes, err := os.ReadFile(videoPath)
	if err != nil {
		t.Fatal(err)
	}
	sourceAsset, err := f.assets.ImportMediaFile(f.ctx, proj.ID, videoPath)
	if err != nil {
		t.Fatal(err)
	}
	sourceNode, err := f.projects.CreateCanvasNodeFromAsset(f.ctx, proj.ID, sourceAsset.ID, 40, 60)
	if err != nil {
		t.Fatal(err)
	}
	// 删除源节点但保留源素材
	if _, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{sourceNode.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}

	// BeforeTransaction 返回错误时跳过写事务且不提交 PreparedMedia，Release 须清掉未提交文件
	abortErr := errors.New("cancelled before tx")
	preparedAbort := prepareProjectVideoMedia(t, f, proj.ID, videoBytes, "abort.mp4")
	abortBlobPath := filepath.Join(f.media.Root(), filepath.FromSlash(preparedAbort.Blob.RelativePath))
	blobsBefore := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs")
	assetsBefore := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets")
	nodesBefore := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes")
	canvasBefore := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes")

	func() {
		defer preparedAbort.Release()
		_, err := f.projects.CommitDerivedMediaNode(f.ctx, project.CommitDerivedMediaNodeRequest{
			Node: node.DerivedMediaNodeRequest{
				ProjectID:      proj.ID,
				SourceNodeID:   sourceNode.Node.ID,
				SourceNodeName: sourceNode.Node.Name,
				OutputKind:     "video",
				Operation:      node.DerivationOpVideoTrim,
				ParamsJSON:     `{}`,
				Inputs: []asset.AssetDerivationInput{{
					SlotIndex: 0, Role: "source", Kind: "video", Name: sourceAsset.Name,
					InputAssetID: sourceAsset.ID, InputBlobID: sourceAsset.BlobID,
				}},
				ArchiveSuffix: "-abort",
				Prepared:      preparedAbort,
			},
			SourceBounds: project.DerivedNodeBounds{X: 40, Y: 60, Width: 224, Height: 168, Valid: true},
			BeforeTransaction: func() error {
				return abortErr
			},
		})
		if !errors.Is(err, abortErr) {
			t.Fatalf("abort err = %v, want %v", err, abortErr)
		}
	}()
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs") != blobsBefore ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets") != assetsBefore ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes") != nodesBefore ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes") != canvasBefore {
		t.Fatal("aborted commit left database records")
	}
	if _, err := os.Stat(abortBlobPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("aborted blob file still exists: %s err=%v", abortBlobPath, err)
	}

	// store.Transaction 因取消上下文失败时不调用 Commit，Release 须清掉未提交文件
	preparedTxFail := prepareProjectVideoMedia(t, f, proj.ID, videoBytes, "txfail.mp4")
	txFailBlobPath := filepath.Join(f.media.Root(), filepath.FromSlash(preparedTxFail.Blob.RelativePath))
	func() {
		defer preparedTxFail.Release()
		txCtx, cancel := context.WithCancel(f.ctx)
		defer cancel()
		_, err := f.projects.CommitDerivedMediaNode(txCtx, project.CommitDerivedMediaNodeRequest{
			Node: node.DerivedMediaNodeRequest{
				ProjectID:      proj.ID,
				SourceNodeID:   sourceNode.Node.ID,
				SourceNodeName: sourceNode.Node.Name,
				OutputKind:     "video",
				Operation:      node.DerivationOpVideoTrim,
				ParamsJSON:     `{}`,
				Inputs: []asset.AssetDerivationInput{{
					SlotIndex: 0, Role: "source", Kind: "video", Name: sourceAsset.Name,
					InputAssetID: sourceAsset.ID, InputBlobID: sourceAsset.BlobID,
				}},
				ArchiveSuffix: "-txfail",
				Prepared:      preparedTxFail,
			},
			BeforeTransaction: func() error {
				cancel()
				return nil
			},
		})
		if err == nil {
			t.Fatal("expected transaction failure when context cancelled in BeforeTransaction")
		}
	}()
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs") != blobsBefore ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets") != assetsBefore ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes") != nodesBefore ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes") != canvasBefore {
		t.Fatal("failed transaction left database records")
	}
	if _, err := os.Stat(txFailBlobPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed transaction blob file still exists: %s err=%v", txFailBlobPath, err)
	}

	// 源节点已删 + SourceBounds.Valid=true：落于冻结边界右侧，无 node_references，保留 derivation
	preparedValid := prepareProjectVideoMedia(t, f, proj.ID, videoBytes, "detached-valid.mp4")
	defer preparedValid.Release()
	detached, err := f.projects.CommitDerivedMediaNode(f.ctx, project.CommitDerivedMediaNodeRequest{
		Node: node.DerivedMediaNodeRequest{
			ProjectID:      proj.ID,
			SourceNodeID:   sourceNode.Node.ID,
			SourceNodeName: "Deleted Clip",
			OutputKind:     "video",
			Operation:      node.DerivationOpVideoTrim,
			ParamsJSON:     `{"start_ms":0,"end_ms":500}`,
			Inputs: []asset.AssetDerivationInput{{
				SlotIndex: 0, Role: "source", Kind: "video", Name: sourceAsset.Name,
				InputAssetID: sourceAsset.ID, InputBlobID: sourceAsset.BlobID,
			}},
			ArchiveSuffix: "-trim",
			Prepared:      preparedValid,
		},
		SourceBounds: project.DerivedNodeBounds{X: 40, Y: 60, Width: 224, Height: 168, Valid: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	canvas, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(canvas.Nodes) != 1 || canvas.Nodes[0].X != 40+224+36 || canvas.Nodes[0].Y != 60 {
		t.Fatalf("detached canvas = %#v, want (300, 60)", canvas.Nodes)
	}
	storedDetached, err := f.nodes.GetNode(f.ctx, detached.OutputNodeID)
	if err != nil {
		t.Fatal(err)
	}
	if len(storedDetached.NodeReferences) != 0 || storedDetached.Name != "Deleted Clip · Clip" {
		t.Fatalf("detached node = %#v", storedDetached)
	}
	if storedDetached.Config == nil || len(storedDetached.Config.References) != 0 {
		t.Fatalf("detached config = %#v", storedDetached.Config)
	}
	deriv, err := f.assets.GetAssetDerivation(f.ctx, detached.OutputAssetID)
	if err != nil || deriv == nil || len(deriv.Inputs) != 1 || deriv.Inputs[0].InputAssetID != sourceAsset.ID {
		t.Fatalf("detached derivation = %#v err=%v", deriv, err)
	}

	// 源节点已删 + SourceBounds.Valid=false：落于最右障碍外加 36，y=0
	preparedAudio, err := f.assets.PrepareMedia(f.ctx, proj.ID, "derived.wav", "", bytes.NewReader(testkit.MinimalWAV()), "audio")
	if err != nil {
		t.Fatal(err)
	}
	defer preparedAudio.Release()
	audioOut, err := f.projects.CommitDerivedMediaNode(f.ctx, project.CommitDerivedMediaNodeRequest{
		Node: node.DerivedMediaNodeRequest{
			ProjectID:      proj.ID,
			SourceNodeID:   sourceNode.Node.ID,
			SourceNodeName: "Deleted Clip",
			OutputKind:     "audio",
			Operation:      "synthetic_extract_audio",
			ParamsJSON:     `{}`,
			Inputs: []asset.AssetDerivationInput{{
				SlotIndex: 0, Role: "source", Kind: "video", Name: sourceAsset.Name,
				InputAssetID: sourceAsset.ID, InputBlobID: sourceAsset.BlobID,
			}},
			ArchiveSuffix: "-audio",
			Prepared:      preparedAudio,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	canvas, err = f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	var audioCanvas project.CanvasNode
	for _, item := range canvas.Nodes {
		if item.Node.ID == audioOut.OutputNodeID {
			audioCanvas = item
		}
	}
	if audioCanvas.X != 300+224+36 || audioCanvas.Y != 0 || audioCanvas.Width != 224 || audioCanvas.Height != 64 {
		t.Fatalf("fallback audio canvas = %#v, want (560, 0, 224x64)", audioCanvas)
	}

	// Tier 2 软删断链与项目克隆兼容性
	deletePreview, err := f.assets.DeleteProjectAsset(f.ctx, sourceAsset.ID, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	if deletePreview.Deleted || deletePreview.BlockedTier != asset.UsageTierDetachable || len(deletePreview.Usages) != 2 {
		t.Fatalf("tier 2 preview = %#v", deletePreview)
	}
	confirmDelete, err := f.assets.DeleteProjectAsset(f.ctx, sourceAsset.ID, []string{detached.OutputAssetID, audioOut.OutputAssetID}, true)
	if err != nil || !confirmDelete.Deleted {
		t.Fatalf("tier 2 confirm = %#v err=%v", confirmDelete, err)
	}
	detachedDerivAfter, err := f.assets.GetAssetDerivation(f.ctx, detached.OutputAssetID)
	if err != nil || detachedDerivAfter == nil || len(detachedDerivAfter.Inputs) != 1 ||
		!detachedDerivAfter.Inputs[0].Removed || detachedDerivAfter.Inputs[0].InputAssetID != "" {
		t.Fatalf("detached derivation after delete = %#v err=%v", detachedDerivAfter, err)
	}

	// 项目克隆保持 HasDerivation=true, HasMetadata=false 且保留 removed 断链输入
	clonedProj, err := f.projects.CreateProject(f.ctx, "克隆目标")
	if err != nil {
		t.Fatal(err)
	}
	assetStmts, assetIDMap, err := f.assets.CloneProjectStatements(f.ctx, proj.ID, clonedProj.ID)
	if err != nil {
		t.Fatal(err)
	}
	nodeStmts, _, err := f.nodes.PrepareProjectClone(f.ctx, proj.ID, clonedProj.ID, nil, assetIDMap, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, append(assetStmts, nodeStmts...)); err != nil {
		t.Fatal(err)
	}
	clonedAssetID := assetIDMap[detached.OutputAssetID]
	clonedAsset, err := f.assets.GetAsset(f.ctx, clonedAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if !clonedAsset.HasDerivation || clonedAsset.HasMetadata {
		t.Fatalf("cloned asset flags = %#v", clonedAsset)
	}
	clonedDeriv, err := f.assets.GetAssetDerivation(f.ctx, clonedAssetID)
	if err != nil || clonedDeriv == nil || clonedDeriv.Operation != node.DerivationOpVideoTrim ||
		len(clonedDeriv.Inputs) != 1 || !clonedDeriv.Inputs[0].Removed {
		t.Fatalf("cloned derivation = %#v err=%v", clonedDeriv, err)
	}
}

func TestResolveDerivedSourceBoundsNormalizesCanvasLayout(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "冻结源边界")
	if err != nil {
		t.Fatal(err)
	}
	otherProj, err := f.projects.CreateProject(f.ctx, "其他项目")
	if err != nil {
		t.Fatal(err)
	}
	audioAsset, err := f.assets.PrepareMedia(f.ctx, proj.ID, "voice.wav", "", bytes.NewReader(testkit.MinimalWAV()), "audio")
	if err != nil {
		t.Fatal(err)
	}
	defer audioAsset.Release()
	if err := f.store.WithWrite(f.ctx, func(ctx context.Context) error {
		if _, txErr := f.store.Transaction(ctx, audioAsset.Statements); txErr != nil {
			return txErr
		}
		audioAsset.Commit()
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	audioNode, err := f.projects.CreateCanvasNodeFromAsset(f.ctx, proj.ID, audioAsset.Asset.ID, 120, 80)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.projects.UpdateNodeLayout(f.ctx, proj.ID, project.NodeLayoutUpdate{
		ID: audioNode.Node.ID, X: 120, Y: 80, Width: 360, Height: 64,
	}); err != nil {
		t.Fatal(err)
	}

	var (
		bounds project.DerivedNodeBounds
		found  bool
	)
	if err := f.store.WithWrite(f.ctx, func(ctx context.Context) error {
		var resolveErr error
		bounds, found, resolveErr = f.projects.ResolveDerivedSourceBounds(ctx, proj.ID, audioNode.Node.ID)
		return resolveErr
	}); err != nil {
		t.Fatal(err)
	}
	want := project.DerivedNodeBounds{X: 120, Y: 80, Width: 360, Height: 64, Valid: true}
	if !found || bounds != want {
		t.Fatalf("ResolveDerivedSourceBounds = (%+v, %v), want (%+v, true)", bounds, found, want)
	}

	if err := f.store.WithWrite(f.ctx, func(ctx context.Context) error {
		var resolveErr error
		bounds, found, resolveErr = f.projects.ResolveDerivedSourceBounds(ctx, otherProj.ID, audioNode.Node.ID)
		return resolveErr
	}); err != nil {
		t.Fatal(err)
	}
	if found || bounds.Valid {
		t.Fatalf("cross-project bounds = (%+v, %v), want (invalid, false)", bounds, found)
	}

	if err := f.store.WithWrite(f.ctx, func(ctx context.Context) error {
		var resolveErr error
		bounds, found, resolveErr = f.projects.ResolveDerivedSourceBounds(ctx, proj.ID, "missing-node")
		return resolveErr
	}); err != nil {
		t.Fatal(err)
	}
	if found || bounds.Valid {
		t.Fatalf("missing node bounds = (%+v, %v), want (invalid, false)", bounds, found)
	}
}
