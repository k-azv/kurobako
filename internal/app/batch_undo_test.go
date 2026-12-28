package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

type batchImageSpec struct {
	errJSON string
	png     []byte
	gate    <-chan struct{}
	hit     chan<- struct{}
}

type batchImageServer struct {
	server  *httptest.Server
	mu      sync.Mutex
	batches [][]batchImageSpec
	nextIdx int
	submits atomic.Int64
}

func newBatchImageServer(t *testing.T, batches ...[]batchImageSpec) *batchImageServer {
	t.Helper()
	b := &batchImageServer{batches: batches}
	b.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/images/generations":
			b.submits.Add(1)
			var payload struct {
				N int `json:"n"`
			}
			_ = json.NewDecoder(r.Body).Decode(&payload)
			b.mu.Lock()
			idx := b.nextIdx
			if idx >= len(b.batches) {
				idx = len(b.batches) - 1
			}
			spec := b.batches[idx]
			b.nextIdx++
			b.mu.Unlock()
			if payload.N != len(spec) {
				http.Error(w, fmt.Sprintf("unexpected n=%d want %d", payload.N, len(spec)), http.StatusBadRequest)
				return
			}
			data := make([]map[string]any, len(spec))
			for i, item := range spec {
				if item.errJSON != "" {
					data[i] = map[string]any{"error": json.RawMessage(item.errJSON)}
					continue
				}
				data[i] = map[string]any{"url": fmt.Sprintf("http://%s/batch-%d-item-%d.png", r.Host, idx, i)}
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"data": data})
		default:
			var batchIdx, itemIdx int
			if _, err := fmt.Sscanf(r.URL.Path, "/batch-%d-item-%d.png", &batchIdx, &itemIdx); err != nil {
				http.NotFound(w, r)
				return
			}
			b.mu.Lock()
			if batchIdx < 0 || batchIdx >= len(b.batches) || itemIdx < 0 || itemIdx >= len(b.batches[batchIdx]) {
				b.mu.Unlock()
				http.NotFound(w, r)
				return
			}
			item := b.batches[batchIdx][itemIdx]
			b.mu.Unlock()
			if item.hit != nil {
				select {
				case item.hit <- struct{}{}:
				default:
				}
			}
			if item.gate != nil {
				select {
				case <-item.gate:
				case <-r.Context().Done():
					return
				}
			}
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(item.png)
		}
	}))
	t.Cleanup(b.server.Close)
	return b
}

func saveImageConfigWithCount(
	t *testing.T,
	s *Services,
	nodeID, providerID, prompt string,
	count int,
) node.NodeConfig {
	t.Helper()
	ctx := context.Background()
	model := s.Catalog.ResolveModelForNode(ctx, providerID, "MiniMax-H3-Image", generation.NodeKindImage)
	cfg := must(s.Nodes.GetNodeConfig(ctx, nodeID))(t)
	cfg.ProviderID = providerID
	cfg.ModelID = "MiniMax-H3-Image"
	cfg.InputMode = "text-to-image"
	cfg.Prompt = generation.PromptTokensFromText(prompt)
	cfg.Params = generation.DefaultParamValues(model.Capabilities, "text-to-image")
	cfg.CandidateCount = count
	return must(s.Nodes.SaveNodeConfig(ctx, nodeID, cfg))(t)
}

func intPtr(value int) *int {
	return &value
}

func TestAssembledMultiCandidateStreamingPreservesUndoRedoStack(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	gate := make(chan struct{})
	firstHit := make(chan struct{}, 1)
	srv := newBatchImageServer(t, []batchImageSpec{
		{png: testkit.PNGShade(6, 4, 10), gate: gate, hit: firstHit},
		{png: testkit.PNGShade(7, 5, 20)},
		{png: testkit.PNGShade(8, 6, 30)},
	})
	s := openAppServices(t, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "多候选归档不扰动撤销栈"))(t)
	nodeA := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	nodeB := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 240, 0))(t)
	prov := createMediaProviderAtURL(t, s, "批量归档账号", srv.server.URL)
	baseCfg := saveImageConfigWithCount(t, s, nodeA.Node.ID, prov.ID, "霓虹雨夜", 1)

	// 构造既有双栈状态：Undo 栈顶 = edit_config(A, CandidateCount=3)，Redo 栈顶 = move_nodes(B)
	must(s.Undo.UpdateNodeConfig(ctx, nodeA.Node.ID, node.NodeConfigPatch{CandidateCount: intPtr(3)}))(t)
	mustOK(t, s.Undo.UpdateNodePositions(ctx, proj.ID, []project.Position{{ID: nodeB.Node.ID, X: 360, Y: 120}}))
	undoneMove := must(s.Undo.Undo(ctx, proj.ID))(t)
	if !undoneMove.Applied || undoneMove.Kind != undo.KindMoveNodes {
		t.Fatalf("undo move = %#v", undoneMove)
	}
	baselineState := must(s.Undo.State(ctx, proj.ID))(t)
	if !baselineState.CanUndo || baselineState.Depth != 1 || baselineState.NextKind != undo.KindEditConfig ||
		!baselineState.CanRedo || baselineState.RedoDepth != 1 || baselineState.NextRedoKind != undo.KindMoveNodes {
		t.Fatalf("unexpected baseline undo state = %#v", baselineState)
	}

	task := must(s.Nodes.SubmitNodeTask(ctx, nodeA.Node.ID))(t)
	if task.BatchID == "" || task.BatchIndex != 0 {
		t.Fatalf("submitted task = %#v", task)
	}
	<-firstHit
	// 首份成功自动采用且第二份静默追加，第三份仍在下载期间
	var midRows []generation.TaskSummary
	testkit.Eventually(t, 5*time.Second, "two siblings succeeded", func() bool {
		rows, err := s.Catalog.ListBatchTasks(ctx, task.BatchID)
		if err != nil || len(rows) != 3 {
			return false
		}
		succ := 0
		for _, r := range rows {
			if r.Status == generation.TaskStatusSucceeded {
				succ++
			}
		}
		if succ == 2 {
			midRows = rows
			return true
		}
		return false
	})
	adoptedVersionID := ""
	for _, r := range midRows {
		if r.Status == generation.TaskStatusSucceeded && r.VersionNumber == 1 {
			adoptedVersionID = r.VersionID
			break
		}
	}
	if adoptedVersionID == "" {
		t.Fatalf("first archived sibling did not record version_id: %#v", midRows)
	}
	if midNode := must(s.Nodes.GetNode(ctx, nodeA.Node.ID))(t); midNode.SelectedVersionID != adoptedVersionID || midNode.VersionCount != 2 {
		t.Fatalf("mid node = %#v, want selected=%s versionCount=2", midNode, adoptedVersionID)
	}
	if midState := must(s.Undo.State(ctx, proj.ID))(t); midState != baselineState {
		t.Fatalf("streaming candidate landing mutated undo state:\n got: %#v\nwant: %#v", midState, baselineState)
	}

	close(gate)
	testkit.Eventually(t, 5*time.Second, "all three siblings succeeded", func() bool {
		rows, err := s.Catalog.ListBatchTasks(ctx, task.BatchID)
		if err != nil || len(rows) != 3 {
			return false
		}
		for _, r := range rows {
			if r.Status != generation.TaskStatusSucceeded {
				return false
			}
		}
		return true
	})
	if srv.submits.Load() != 1 {
		t.Fatalf("submits=%d, want 1", srv.submits.Load())
	}
	if doneNode := must(s.Nodes.GetNode(ctx, nodeA.Node.ID))(t); doneNode.SelectedVersionID != adoptedVersionID || doneNode.VersionCount != 3 {
		t.Fatalf("done node = %#v, want selected=%s versionCount=3", doneNode, adoptedVersionID)
	}
	if afterState := must(s.Undo.State(ctx, proj.ID))(t); afterState != baselineState {
		t.Fatalf("terminal multi-candidate task mutated undo state:\n got: %#v\nwant: %#v", afterState, baselineState)
	}

	// 验证栈顶仍可正常重做节点 B 的移动，以及双向撤销/重做节点 A 的 CandidateCount 且不扰动无关参数
	redoneMove := must(s.Undo.Redo(ctx, proj.ID))(t)
	if !redoneMove.Applied || redoneMove.Kind != undo.KindMoveNodes {
		t.Fatalf("redo move B after batch archive = %#v", redoneMove)
	}
	canvas := must(s.Projects.GetCanvas(ctx, proj.ID))(t)
	var movedB project.CanvasNode
	for _, item := range canvas.Nodes {
		if item.Node.ID == nodeB.Node.ID {
			movedB = item
		}
	}
	if movedB.X != 360 || movedB.Y != 120 {
		t.Fatalf("node B position after redo = (%v, %v), want (360, 120)", movedB.X, movedB.Y)
	}
	must(s.Undo.Undo(ctx, proj.ID))(t)
	undoneCount := must(s.Undo.Undo(ctx, proj.ID))(t)
	if !undoneCount.Applied || undoneCount.Kind != undo.KindEditConfig || undoneCount.TargetNodeID != nodeA.Node.ID {
		t.Fatalf("undo CandidateCount = %#v", undoneCount)
	}
	cfgAfterUndo := must(s.Nodes.GetNodeConfig(ctx, nodeA.Node.ID))(t)
	if cfgAfterUndo.CandidateCount != 1 || cfgAfterUndo.Params["aspect_ratio"] != baseCfg.Params["aspect_ratio"] {
		t.Fatalf("config after undo = %#v", cfgAfterUndo)
	}
	redoneCount := must(s.Undo.Redo(ctx, proj.ID))(t)
	if !redoneCount.Applied || redoneCount.Kind != undo.KindEditConfig || redoneCount.TargetNodeID != nodeA.Node.ID {
		t.Fatalf("redo CandidateCount = %#v", redoneCount)
	}
	cfgAfterRedo := must(s.Nodes.GetNodeConfig(ctx, nodeA.Node.ID))(t)
	if cfgAfterRedo.CandidateCount != 3 || cfgAfterRedo.Params["aspect_ratio"] != baseCfg.Params["aspect_ratio"] {
		t.Fatalf("config after redo = %#v", cfgAfterRedo)
	}
}

func TestAssembledMultiCandidateLockIsolationAndOutcomeGuards(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("unlocked_edits_and_locked_undo_then_partial_succeeded_create_guard", func(t *testing.T) {
		t.Parallel()
		gate := make(chan struct{})
		hit := make(chan struct{}, 1)
		srv := newBatchImageServer(t, []batchImageSpec{
			{png: testkit.PNGShade(6, 4, 1), gate: gate, hit: hit},
			{errJSON: `{"message":"blocked","type":"content_filter"}`},
			{png: testkit.PNGShade(8, 6, 3), gate: gate},
		})
		s := openAppServices(t, withFastEngine)
		proj := must(s.Projects.CreateProject(ctx, "锁隔离与部分成功新建守卫"))(t)
		nodeA := must(s.Undo.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
		nodeB := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 240, 0))(t)
		prov := createMediaProviderAtURL(t, s, "锁隔离账号", srv.server.URL)
		saveImageConfigWithCount(t, s, nodeA.Node.ID, prov.ID, "锁住节点", 1)
		saveImageConfigWithCount(t, s, nodeB.Node.ID, prov.ID, "空闲节点", 1)
		must(s.Undo.UpdateNodeConfig(ctx, nodeA.Node.ID, node.NodeConfigPatch{CandidateCount: intPtr(3)}))(t)

		task := must(s.Nodes.SubmitNodeTask(ctx, nodeA.Node.ID))(t)
		<-hit
		waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusArchiving
		})

		// (a) 节点 A 持锁期间，未锁节点 B 的编辑正常撤销/重做
		must(s.Undo.UpdateNodeConfig(ctx, nodeB.Node.ID, node.NodeConfigPatch{CandidateCount: intPtr(2)}))(t)
		if res := must(s.Undo.Undo(ctx, proj.ID))(t); !res.Applied || res.TargetNodeID != nodeB.Node.ID {
			t.Fatalf("undo unlocked node B = %#v", res)
		}
		if must(s.Nodes.GetNodeConfig(ctx, nodeB.Node.ID))(t).CandidateCount != 1 {
			t.Fatal("node B CandidateCount did not revert to 1")
		}
		if res := must(s.Undo.Redo(ctx, proj.ID))(t); !res.Applied || res.TargetNodeID != nodeB.Node.ID {
			t.Fatalf("redo unlocked node B = %#v", res)
		}
		if must(s.Nodes.GetNodeConfig(ctx, nodeB.Node.ID))(t).CandidateCount != 2 {
			t.Fatal("node B CandidateCount did not redo to 2")
		}
		must(s.Undo.Undo(ctx, proj.ID))(t)

		// (b) 针对锁定节点 A 的撤销返回 ErrNodeLocked 且保持栈顶不变
		lockedState := must(s.Undo.State(ctx, proj.ID))(t)
		if _, err := s.Undo.Undo(ctx, proj.ID); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("undo locked node A err = %v, want ErrNodeLocked", err)
		}
		if afterLocked := must(s.Undo.State(ctx, proj.ID))(t); afterLocked != lockedState {
			t.Fatalf("locked undo mutated stack state:\n got: %#v\nwant: %#v", afterLocked, lockedState)
		}

		// (c) 释放下载门闩进入混合终态解锁后，撤销 edit_config 可执行，create_node 撤销识别新成果并安全跳过
		close(gate)
		testkit.Eventually(t, 5*time.Second, "batch settles 2 succeeded and 1 failed", func() bool {
			rows, err := s.Catalog.ListBatchTasks(ctx, task.BatchID)
			if err != nil || len(rows) != 3 {
				return false
			}
			succ, fail := 0, 0
			for _, r := range rows {
				switch r.Status {
				case generation.TaskStatusSucceeded:
					succ++
				case generation.TaskStatusFailed:
					fail++
				}
			}
			return succ == 2 && fail == 1
		})
		if res := must(s.Undo.Undo(ctx, proj.ID))(t); !res.Applied || res.Kind != undo.KindEditConfig || res.TargetNodeID != nodeA.Node.ID {
			t.Fatalf("undo edit_config after unlock = %#v", res)
		}
		skippedCreate := must(s.Undo.Undo(ctx, proj.ID))(t)
		if skippedCreate.Applied || skippedCreate.Kind != undo.KindCreateNode ||
			skippedCreate.NoticeCode != undo.NoticeCreateSkippedHasOutputs {
			t.Fatalf("create_node undo after partial_succeeded = %#v", skippedCreate)
		}
		if gotVersions := must(s.Nodes.ListNodeVersions(ctx, nodeA.Node.ID))(t); len(gotVersions) != 2 {
			t.Fatalf("versions after skipped create_node undo = %#v, want 2", gotVersions)
		}
	})

	t.Run("locked_redo_and_create_undo_preserve_stack_then_partial_succeeded_skips", func(t *testing.T) {
		t.Parallel()
		gate := make(chan struct{})
		hit := make(chan struct{}, 1)
		srv := newBatchImageServer(t, []batchImageSpec{
			{png: testkit.PNGShade(6, 4, 1), gate: gate, hit: hit},
			{errJSON: `{"message":"blocked","type":"content_filter"}`},
			{png: testkit.PNGShade(8, 6, 3), gate: gate},
		})
		s := openAppServices(t, withFastEngine)
		proj := must(s.Projects.CreateProject(ctx, "锁重做与新建撤销守卫"))(t)
		nodeA := must(s.Undo.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
		prov := createMediaProviderAtURL(t, s, "锁重做账号", srv.server.URL)
		saveImageConfigWithCount(t, s, nodeA.Node.ID, prov.ID, "重做锁定", 1)
		must(s.Undo.UpdateNodeConfig(ctx, nodeA.Node.ID, node.NodeConfigPatch{CandidateCount: intPtr(3)}))(t)
		must(s.Undo.Undo(ctx, proj.ID))(t)
		saveImageConfigWithCount(t, s, nodeA.Node.ID, prov.ID, "重做锁定", 3)

		task := must(s.Nodes.SubmitNodeTask(ctx, nodeA.Node.ID))(t)
		<-hit
		waitTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
			return summary.Status == generation.TaskStatusArchiving
		})
		lockedState := must(s.Undo.State(ctx, proj.ID))(t)
		if !lockedState.CanUndo || lockedState.NextKind != undo.KindCreateNode ||
			!lockedState.CanRedo || lockedState.NextRedoKind != undo.KindEditConfig {
			t.Fatalf("unexpected locked state = %#v", lockedState)
		}
		if _, err := s.Undo.Redo(ctx, proj.ID); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("redo locked node A err = %v, want ErrNodeLocked", err)
		}
		if _, err := s.Undo.Undo(ctx, proj.ID); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("undo create_node on locked node A err = %v, want ErrNodeLocked", err)
		}
		if afterLocked := must(s.Undo.State(ctx, proj.ID))(t); afterLocked != lockedState {
			t.Fatalf("locked undo/redo mutated stack state:\n got: %#v\nwant: %#v", afterLocked, lockedState)
		}

		close(gate)
		testkit.Eventually(t, 5*time.Second, "mixed batch settles", func() bool {
			rows, err := s.Catalog.ListBatchTasks(ctx, task.BatchID)
			if err != nil || len(rows) != 3 {
				return false
			}
			for _, r := range rows {
				if r.Status != generation.TaskStatusSucceeded && r.Status != generation.TaskStatusFailed {
					return false
				}
			}
			return true
		})
		skippedCreate := must(s.Undo.Undo(ctx, proj.ID))(t)
		if skippedCreate.Applied || skippedCreate.Kind != undo.KindCreateNode ||
			skippedCreate.NoticeCode != undo.NoticeCreateSkippedHasOutputs {
			t.Fatalf("create_node undo after partial_succeeded = %#v", skippedCreate)
		}
		if gotVersions := must(s.Nodes.ListNodeVersions(ctx, nodeA.Node.ID))(t); len(gotVersions) != 2 {
			t.Fatalf("versions after skipped create_node undo = %#v, want 2", gotVersions)
		}
	})

	for _, tc := range []struct {
		name       string
		secondSpec []batchImageSpec
		wantSucc   int
		wantFail   int
		wantCount  int
	}{
		{
			name: "delete_redo_guarded_after_succeeded_batch",
			secondSpec: []batchImageSpec{
				{png: testkit.PNGShade(7, 5, 20)},
				{png: testkit.PNGShade(8, 6, 30)},
			},
			wantSucc:  2,
			wantFail:  0,
			wantCount: 3,
		},
		{
			name: "delete_redo_guarded_after_mixed_batch",
			secondSpec: []batchImageSpec{
				{png: testkit.PNGShade(7, 5, 20)},
				{errJSON: `{"message":"blocked","type":"content_filter"}`},
			},
			wantSucc:  1,
			wantFail:  1,
			wantCount: 2,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			gate := make(chan struct{})
			hit := make(chan struct{}, 1)
			secondBatch := slices.Clone(tc.secondSpec)
			secondBatch[0].gate = gate
			secondBatch[0].hit = hit
			srv := newBatchImageServer(t,
				[]batchImageSpec{{png: testkit.PNGShade(6, 4, 10)}},
				secondBatch,
			)
			s := openAppServices(t, withFastEngine)
			proj := must(s.Projects.CreateProject(ctx, tc.name))(t)
			target := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
			prov := createMediaProviderAtURL(t, s, tc.name+"账号", srv.server.URL)
			saveImageConfigWithCount(t, s, target.Node.ID, prov.ID, "基线版本", 1)

			baseTask := must(s.Nodes.SubmitNodeTask(ctx, target.Node.ID))(t)
			waitTask(t, s.Catalog, baseTask.ID, func(summary generation.TaskSummary) bool {
				return summary.Status == generation.TaskStatusSucceeded
			})

			must(s.Undo.DeleteCanvasSelection(ctx, proj.ID, []string{target.Node.ID}, nil))(t)
			if res := must(s.Undo.Undo(ctx, proj.ID))(t); !res.Applied || res.Kind != undo.KindDeleteSelection {
				t.Fatalf("undo delete_selection = %#v", res)
			}
			saveImageConfigWithCount(t, s, target.Node.ID, prov.ID, "新批次", 2)
			newTask := must(s.Nodes.SubmitNodeTask(ctx, target.Node.ID))(t)
			<-hit
			waitTask(t, s.Catalog, newTask.ID, func(summary generation.TaskSummary) bool {
				return summary.Status == generation.TaskStatusArchiving
			})

			lockedState := must(s.Undo.State(ctx, proj.ID))(t)
			if _, err := s.Undo.Redo(ctx, proj.ID); !errors.Is(err, generation.ErrNodeLocked) {
				t.Fatalf("redo delete_selection while locked err = %v, want ErrNodeLocked", err)
			}
			if afterLocked := must(s.Undo.State(ctx, proj.ID))(t); afterLocked != lockedState {
				t.Fatalf("locked delete redo mutated stack:\n got: %#v\nwant: %#v", afterLocked, lockedState)
			}

			close(gate)
			testkit.Eventually(t, 5*time.Second, "second batch settled", func() bool {
				rows, err := s.Catalog.ListBatchTasks(ctx, newTask.BatchID)
				if err != nil || len(rows) != 2 {
					return false
				}
				succ, fail := 0, 0
				for _, r := range rows {
					switch r.Status {
					case generation.TaskStatusSucceeded:
						succ++
					case generation.TaskStatusFailed:
						fail++
					}
				}
				return succ == tc.wantSucc && fail == tc.wantFail
			})
			skippedRedo := must(s.Undo.Redo(ctx, proj.ID))(t)
			if skippedRedo.Applied || skippedRedo.Kind != undo.KindDeleteSelection ||
				skippedRedo.NoticeCode != undo.NoticeDeleteSkippedNewOutputs {
				t.Fatalf("redo delete_selection after %s = %#v", tc.name, skippedRedo)
			}
			if gotVersions := must(s.Nodes.ListNodeVersions(ctx, target.Node.ID))(t); len(gotVersions) != tc.wantCount {
				t.Fatalf("versions after skipped delete redo = %d, want %d", len(gotVersions), tc.wantCount)
			}
		})
	}
}

func TestAssembledSparsePartialBatchDeleteUndoRedoUndo(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv := newBatchImageServer(t, []batchImageSpec{
		{png: testkit.PNGShade(6, 4, 10)},
		{errJSON: `{"message":"blocked","type":"content_filter"}`},
		{png: testkit.PNGShade(8, 6, 30)},
		{png: testkit.PNGShade(10, 8, 40)},
	})
	s := openAppServices(t, withFastEngine)
	proj := must(s.Projects.CreateProject(ctx, "稀疏部分成功删除恢复"))(t)
	target := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 20, 40))(t)
	prov := createMediaProviderAtURL(t, s, "稀疏批次账号", srv.server.URL)
	saveImageConfigWithCount(t, s, target.Node.ID, prov.ID, "四抽三中", 4)

	task := must(s.Nodes.SubmitNodeTask(ctx, target.Node.ID))(t)
	var doneRows []generation.TaskSummary
	testkit.Eventually(t, 5*time.Second, "sparse batch settles 3 succeeded and 1 failed", func() bool {
		rows, err := s.Catalog.ListBatchTasks(ctx, task.BatchID)
		if err != nil || len(rows) != 4 {
			return false
		}
		succ, fail := 0, 0
		for _, r := range rows {
			switch r.Status {
			case generation.TaskStatusSucceeded:
				succ++
			case generation.TaskStatusFailed:
				fail++
			}
		}
		if succ == 3 && fail == 1 {
			doneRows = rows
			return true
		}
		return false
	})
	rowByID := map[string]generation.TaskSummary{}
	for _, r := range doneRows {
		rowByID[r.ID] = r
	}

	type versionTuple struct {
		id      string
		taskID  string
		batchID string
		index   int
		number  int
		assetID string
	}
	snapshotVersions := func() ([]versionTuple, string) {
		t.Helper()
		detail := must(s.Nodes.GetNode(ctx, target.Node.ID))(t)
		versions := must(s.Nodes.ListNodeVersions(ctx, target.Node.ID))(t)
		out := make([]versionTuple, len(versions))
		for i, v := range versions {
			out[i] = versionTuple{
				id: v.ID, taskID: v.TaskID, batchID: v.BatchID, index: v.BatchIndex,
				number: v.VersionNumber, assetID: v.OutputAssetID,
			}
		}
		return out, detail.SelectedVersionID
	}

	wantVersions, wantSelected := snapshotVersions()
	gotIndices := []int{wantVersions[0].index, wantVersions[1].index, wantVersions[2].index}
	slices.Sort(gotIndices)
	if !slices.Equal(gotIndices, []int{0, 2, 3}) {
		t.Fatalf("batch indices = %v, want [0 2 3]", gotIndices)
	}
	for _, v := range wantVersions {
		if _, ok := rowByID[v.taskID]; !ok || v.batchID != task.BatchID {
			t.Fatalf("version %#v lost batch link %s", v, task.BatchID)
		}
	}

	must(s.Undo.DeleteCanvasSelection(ctx, proj.ID, []string{target.Node.ID}, nil))(t)
	if res := must(s.Undo.Undo(ctx, proj.ID))(t); !res.Applied || res.NoticeCode != "" {
		t.Fatalf("first undo = %#v", res)
	}
	gotVersions, gotSelected := snapshotVersions()
	if !slices.Equal(gotVersions, wantVersions) || gotSelected != wantSelected {
		t.Fatalf("after first undo versions=%#v selected=%q, want %#v selected=%q",
			gotVersions, gotSelected, wantVersions, wantSelected)
	}

	if res := must(s.Undo.Redo(ctx, proj.ID))(t); !res.Applied || res.NoticeCode != "" {
		t.Fatalf("redo = %#v", res)
	}
	if _, err := s.Nodes.GetNode(ctx, target.Node.ID); err == nil {
		t.Fatal("node survived redo delete")
	}

	if res := must(s.Undo.Undo(ctx, proj.ID))(t); !res.Applied || res.NoticeCode != "" {
		t.Fatalf("second undo = %#v", res)
	}
	gotVersions, gotSelected = snapshotVersions()
	if !slices.Equal(gotVersions, wantVersions) || gotSelected != wantSelected {
		t.Fatalf("after second undo versions=%#v selected=%q, want %#v selected=%q",
			gotVersions, gotSelected, wantVersions, wantSelected)
	}
	testkit.AssertForeignKeys(t, s.Store)
}
