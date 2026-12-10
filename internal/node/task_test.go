package node_test

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func createValProvider(t *testing.T, catalog *generation.Service, name string) generation.ProviderSummary {
	t.Helper()
	p, err := catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: name, Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func saveValVideoDraft(t *testing.T, nodes *node.Service, catalog *generation.Service, nodeID, pid, mode, prompt string) node.NodeDraft {
	t.Helper()
	ctx := context.Background()
	model, err := catalog.ResolveProviderModel(ctx, pid, "MiniMax-H3", generation.NodeKindVideo)
	if err != nil {
		t.Fatal(err)
	}
	d, _ := nodes.GetNodeDraft(ctx, nodeID)
	d.ProviderID, d.ModelID, d.InputMode, d.Params = pid, "MiniMax-H3", mode, generation.DefaultParams(model, mode)
	d.Prompt = promptTokens(prompt)
	saved, err := nodes.SaveNodeDraft(ctx, nodeID, d)
	if err != nil {
		t.Fatal(err)
	}
	return saved
}

func TestValidateNodeDraftReportsUnavailableModelOrMode(t *testing.T) {
	t.Parallel()
	f := newDraftPlanFixture(t)
	p := createValProvider(t, f.catalog, "预校验不可用账号")
	target := f.createNode(t, "video")
	base := saveValVideoDraft(t, f.nodes, f.catalog, target.ID, p.ID, "text-to-video", "镜头缓慢推进")

	for _, tc := range []struct {
		name   string
		mutate func(*node.NodeDraft)
	}{
		{"provider_missing", func(d *node.NodeDraft) { d.ProviderID = "" }},
		{"model_missing", func(d *node.NodeDraft) { d.ModelID = "missing-model" }},
		{"input_mode_missing", func(d *node.NodeDraft) { d.InputMode = "missing-mode" }},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			d := base
			tc.mutate(&d)
			res, err := f.nodes.ValidateNodeDraft(f.ctx, target.ID, node.ValidateNodeDraftRequest{Draft: d})
			if err != nil || res.Valid || len(res.Errors) != 1 ||
				res.Errors[0].Code != "model_or_mode_unavailable" ||
				res.Errors[0].Field != "model_id" ||
				res.Errors[0].Message != "请选择可用的服务商与模型" || len(res.Warnings) != 0 {
				t.Fatalf("unavailable validation = %#v, err=%v", res, err)
			}
		})
	}

	t.Run("catalog_unavailable", func(t *testing.T) {
		t.Parallel()
		_, _, _, nodes, _ := newTestNodeStoreWithCatalog(t, nil)
		c, _ := nodes.CreateNode(context.Background(), "project", "video")
		if _, err := nodes.ValidateNodeDraft(context.Background(), c.ID, node.ValidateNodeDraftRequest{}); err == nil ||
			!strings.Contains(err.Error(), "node: 生成服务不可用") {
			t.Fatalf("catalog-less validation err = %v", err)
		}
	})
}

func TestValidateNodeDraftEffectiveAssetFallback(t *testing.T) {
	t.Parallel()
	f := newDraftPlanFixture(t)
	p := createValProvider(t, f.catalog, "素材回退预校验账号")
	target := f.createNode(t, "video")
	emptySrc, fullSrc, slotSrc := f.createNode(t, "text"), f.createNode(t, "text"), f.createNode(t, "text")
	saveValVideoDraft(t, f.nodes, f.catalog, target.ID, p.ID, "text-to-video", "")
	_, _ = f.nodes.UpdateTextNodeBody(f.ctx, fullSrc.ID, "数据库正文")
	slotAsset, _ := f.assets.CreateText(f.ctx, "project", "槽位正文")
	blankViewAsset, _ := f.assets.CreateText(f.ctx, "project", " \t\n ")
	for _, s := range []string{emptySrc.ID, fullSrc.ID, slotSrc.ID} {
		_ = f.nodes.AddNodeReference(f.ctx, s, target.ID)
	}
	base, _ := f.nodes.GetNodeDraft(f.ctx, target.ID)

	for _, tc := range []struct {
		name    string
		slot    node.ReferenceSlot
		sources map[string]node.DraftSourceFact
		want    string
	}{
		{"view_fact_wins", node.ReferenceSlot{Kind: "node_reference", SourceNodeID: emptySrc.ID, Role: "reference"}, map[string]node.DraftSourceFact{emptySrc.ID: {Type: "image", CurrentAssetID: slotAsset.ID}}, ""},
		{"database_reference_fallback", node.ReferenceSlot{Kind: "node_reference", SourceNodeID: fullSrc.ID, Role: "reference"}, map[string]node.DraftSourceFact{fullSrc.ID: {Type: "text"}}, ""},
		{"real_slot_asset_fallback", node.ReferenceSlot{Kind: "node_reference", SourceNodeID: slotSrc.ID, Role: "reference", AssetID: slotAsset.ID}, nil, ""},
		{"existing_blank_view_blocks_fallback", node.ReferenceSlot{Kind: "node_reference", SourceNodeID: fullSrc.ID, Role: "reference"}, map[string]node.DraftSourceFact{fullSrc.ID: {Type: "text", CurrentAssetID: blankViewAsset.ID}}, "prompt_required"},
		{"missing_view_falls_back_to_db", node.ReferenceSlot{Kind: "node_reference", SourceNodeID: fullSrc.ID, Role: "reference", AssetID: blankViewAsset.ID}, map[string]node.DraftSourceFact{fullSrc.ID: {Type: "text", CurrentAssetID: "missing-view-asset"}}, ""},
		{"all_missing", node.ReferenceSlot{Kind: "node_reference", SourceNodeID: emptySrc.ID, Role: "reference", AssetID: "missing-slot-asset"}, map[string]node.DraftSourceFact{emptySrc.ID: {Type: "text", CurrentAssetID: "missing-view-asset"}}, "prompt_required"},
		{"all_empty", node.ReferenceSlot{Kind: "node_reference", SourceNodeID: emptySrc.ID, Role: "reference"}, nil, "prompt_required"},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			d := base
			d.References = []node.ReferenceSlot{tc.slot}
			res, err := f.nodes.ValidateNodeDraft(f.ctx, target.ID, node.ValidateNodeDraftRequest{Draft: d, Sources: tc.sources})
			if err != nil {
				t.Fatal(err)
			}
			if tc.want != "" {
				if res.Valid || len(res.Errors) != 1 || res.Errors[0].Code != tc.want {
					t.Fatalf("empty input validation = %#v", res)
				}
				return
			}
			if !res.Valid || len(res.Errors) != 0 {
				t.Fatalf("fallback validation = %#v", res)
			}
		})
	}
}

func TestValidateNodeDraftAndSubmitInputRules(t *testing.T) {
	t.Parallel()
	t.Run("blank_text_and_stale_after_preflight", func(t *testing.T) {
		t.Parallel()
		f := newDraftPlanFixture(t)
		p := createValProvider(t, f.catalog, "文本校验账号")
		src, target := f.createNode(t, "text"), f.createNode(t, "video")
		saveValVideoDraft(t, f.nodes, f.catalog, target.ID, p.ID, "text-to-video", "")
		_ = f.nodes.AddNodeReference(f.ctx, src.ID, target.ID)

		// valid text preflight -> mutate to blank -> submit rejected
		_, _ = f.nodes.UpdateTextNodeBody(f.ctx, src.ID, "有效台词")
		srcRec, _ := f.nodes.GetNode(f.ctx, src.ID)
		draft, _ := f.nodes.GetNodeDraft(f.ctx, target.ID)
		res, _ := f.nodes.ValidateNodeDraft(f.ctx, target.ID, node.ValidateNodeDraftRequest{
			Draft: draft, Sources: map[string]node.DraftSourceFact{src.ID: {Type: srcRec.Type, CurrentAssetID: srcRec.CurrentAssetID}},
		})
		if !res.Valid {
			t.Fatalf("valid preflight = %#v", res)
		}
		_, _ = f.nodes.UpdateTextNodeBody(f.ctx, src.ID, "\t \n ")
		srcRec, _ = f.nodes.GetNode(f.ctx, src.ID)
		res, _ = f.nodes.ValidateNodeDraft(f.ctx, target.ID, node.ValidateNodeDraftRequest{
			Draft: draft, Sources: map[string]node.DraftSourceFact{src.ID: {Type: srcRec.Type, CurrentAssetID: srcRec.CurrentAssetID}},
		})
		if res.Valid || len(res.Errors) != 1 || res.Errors[0].Code != "prompt_required" {
			t.Fatalf("blank text preflight = %#v", res)
		}
		var published atomic.Int32
		unsub := f.changes.Subscribe(func(platform.Change) { published.Add(1) })
		defer unsub()
		if _, err := f.nodes.SubmitNodeTask(f.ctx, target.ID); err == nil ||
			!strings.Contains(err.Error(), "提交前需要填写提示词或提供文本参考") ||
			strings.Contains(err.Error(), "尚未包含可用内容") {
			t.Fatalf("submit err = %v", err)
		}
		if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_tasks") != 0 || published.Load() != 0 {
			t.Fatalf("failed submit mutated tasks or published changes")
		}
	})

	t.Run("requires_first_frame_when_last_frame_effective", func(t *testing.T) {
		t.Parallel()
		f := newDraftPlanFixture(t)
		p := createValProvider(t, f.catalog, "首尾帧校验账号")
		src, target := f.createNode(t, "image"), f.createNode(t, "video")
		lastFrame := f.importImage(t, "effective-last-frame.png")
		model, _ := f.catalog.ResolveProviderModel(f.ctx, p.ID, "MiniMax-H3", generation.NodeKindVideo)
		saved, _ := f.nodes.SaveNodeDraft(f.ctx, target.ID, node.NodeDraft{
			ProviderID: p.ID, ModelID: "MiniMax-H3", InputMode: "first-last-frame", Prompt: promptTokens("保留有效尾帧"),
			Params: generation.DefaultParams(model, "first-last-frame"),
			References: []node.ReferenceSlot{
				{Kind: "node_reference", SourceNodeID: src.ID, Role: "first_frame"},
				{Kind: "independent_asset", AssetID: lastFrame.ID, Role: "last_frame"},
			},
		})
		res, _ := f.nodes.ValidateNodeDraft(f.ctx, target.ID, node.ValidateNodeDraftRequest{
			Draft: saved, Sources: map[string]node.DraftSourceFact{src.ID: {Type: "image"}},
		})
		if res.Valid || len(res.Errors) != 1 || res.Errors[0].Code != "role_required" {
			t.Fatalf("empty first frame = %#v", res)
		}
		if _, err := f.nodes.SubmitNodeTask(f.ctx, target.ID); err == nil ||
			!strings.Contains(err.Error(), "提交前需要至少 1 个首帧参考") {
			t.Fatalf("submit err = %v", err)
		}
		if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_tasks") != 0 {
			t.Fatal("unexpected task row")
		}
	})

	t.Run("image_replacement_after_preflight_and_only_effective_frozen", func(t *testing.T) {
		t.Parallel()
		driver := &syncMediaDriver{release: make(chan struct{}), output: cachedTestMP4(t), name: "mixed.mp4", mimeType: "video/mp4"}
		f := newTaskEngineFixtureWith(t, func(c *generation.Service) error {
			return c.RegisterMediaDriver("minimax", "MiniMax-H3", driver)
		})
		release := gateReleaser(t, driver.release)
		p := createValProvider(t, f.catalog, "快照与冻结账号")
		src, emptySrc, target := func() (node.Node, node.Node, node.Node) {
			s, _ := f.nodes.CreateNode(f.ctx, "project", "image")
			e, _ := f.nodes.CreateNode(f.ctx, "project", "image")
			tg, _ := f.nodes.CreateNode(f.ctx, "project", "video")
			return s, e, tg
		}()
		aA := importTestImage(t, f.assets, "project", "val-a.png", 5, 3)
		aB := importTestImage(t, f.assets, "project", "val-b.png", 7, 2)
		if _, err := f.nodes.SetNodeContent(f.ctx, src.ID, aA.ID); err != nil {
			t.Fatal(err)
		}
		saveValVideoDraft(t, f.nodes, f.catalog, target.ID, p.ID, "first-frame", "沿用最新首帧")
		_ = f.nodes.AddNodeReference(f.ctx, src.ID, target.ID)
		d, _ := f.nodes.GetNodeDraft(f.ctx, target.ID)
		res, _ := f.nodes.ValidateNodeDraft(f.ctx, target.ID, node.ValidateNodeDraftRequest{
			Draft: d, Sources: map[string]node.DraftSourceFact{src.ID: {Type: "image", CurrentAssetID: aA.ID}},
		})
		if !res.Valid {
			t.Fatalf("preflight = %#v", res)
		}
		if _, err := f.nodes.SetNodeContent(f.ctx, src.ID, aB.ID); err != nil {
			t.Fatal(err)
		}
		sub1, _ := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		rows, _ := f.store.Query(f.ctx, `SELECT slot_index,role,kind,input_asset_id,COALESCE(input_blob_id,'') FROM generation_task_inputs WHERE task_id=? ORDER BY slot_index`, sub1.ID)
		if len(rows.Values) != 1 || rows.Values[0][1] != "first_frame" || rows.Values[0][3] != aB.ID || rows.Values[0][4] != aB.BlobID {
			t.Fatalf("frozen replacement = %#v", rows.Values)
		}
		release()
		waitForTask(t, f.catalog, sub1.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })

		// Mix empty + full wire in omni-reference: only full wire is frozen
		d2, _ := f.nodes.GetNodeDraft(f.ctx, target.ID)
		d2.InputMode = "omni-reference"
		d2.References = []node.ReferenceSlot{
			{Kind: "node_reference", SourceNodeID: emptySrc.ID, Role: "reference"},
			{Kind: "node_reference", SourceNodeID: src.ID, Role: "reference"},
		}
		if _, err := f.nodes.SaveNodeDraft(f.ctx, target.ID, d2); err != nil {
			t.Fatal(err)
		}
		driver.release = make(chan struct{})
		release2 := gateReleaser(t, driver.release)
		sub2, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		rows, _ = f.store.Query(f.ctx, `SELECT slot_index,role,kind,input_asset_id,COALESCE(input_blob_id,'') FROM generation_task_inputs WHERE task_id=? ORDER BY slot_index`, sub2.ID)
		if len(rows.Values) != 1 || rows.Values[0][1] != "reference" || rows.Values[0][3] != aB.ID || rows.Values[0][4] != aB.BlobID {
			t.Fatalf("frozen mixed = %#v", rows.Values)
		}
		release2()
		waitForTask(t, f.catalog, sub2.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
	})
}

func TestValidateNodeDraftReadOnlyLockedAndAssetReadFailure(t *testing.T) {
	t.Parallel()
	t.Run("asset_read_failure_propagates", func(t *testing.T) {
		t.Parallel()
		f := newTaskEngineFixture(t)
		p := createValProvider(t, f.catalog, "素材读取失败账号")
		target, _ := f.nodes.CreateNode(f.ctx, "project", "image")
		src, _ := f.nodes.CreateNode(f.ctx, "project", "text")
		ref, _ := f.nodes.UpdateTextNodeBody(f.ctx, src.ID, "正文")
		model, _ := f.catalog.ResolveProviderModel(f.ctx, p.ID, "image-01", generation.NodeKindImage)
		saved, _ := f.nodes.SaveNodeDraft(f.ctx, target.ID, node.NodeDraft{
			ProviderID: p.ID, ModelID: "image-01", InputMode: "reference", Prompt: promptTokens("读取真实素材"),
			Params:     generation.DefaultParams(model, "reference"),
			References: []node.ReferenceSlot{{Kind: "node_reference", SourceNodeID: src.ID, Role: "reference"}},
		})
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{SQL: "UPDATE project_assets SET text_body=x'00' WHERE id=?", Args: []any{ref.CurrentAssetID}}}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.nodes.ValidateNodeDraft(f.ctx, target.ID, node.ValidateNodeDraftRequest{Draft: saved}); err == nil ||
			!strings.Contains(err.Error(), "stored row has unexpected column types") {
			t.Fatalf("preflight read err = %v", err)
		}
		if _, err := f.nodes.SubmitNodeTask(f.ctx, target.ID); err == nil ||
			!strings.Contains(err.Error(), "stored row has unexpected column types") {
			t.Fatalf("submit read err = %v", err)
		}
		if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_tasks") != 0 {
			t.Fatal("unexpected task row")
		}
	})

	t.Run("readonly_and_ignores_task_lock", func(t *testing.T) {
		t.Parallel()
		f := newDraftPlanFixture(t)
		p := createValProvider(t, f.catalog, "只读预校验账号")
		target := f.createNode(t, "video")
		saveValVideoDraft(t, f.nodes, f.catalog, target.ID, p.ID, "text-to-video", "只读校验")
		d, _ := f.nodes.GetNodeDraft(f.ctx, target.ID)
		beforeRows, _ := f.store.Query(f.ctx, "SELECT config,revision FROM node_config WHERE node_id=?", target.ID)
		var published atomic.Int32
		unsub := f.changes.Subscribe(func(platform.Change) { published.Add(1) })
		defer unsub()
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('validation-locked',?,?,'video','local_queued',?,'MiniMax-H3','text-to-video',1,1)`,
			Args: []any{"project", target.ID, p.ID},
		}}); err != nil {
			t.Fatal(err)
		}
		res, err := f.nodes.ValidateNodeDraft(f.ctx, target.ID, node.ValidateNodeDraftRequest{Draft: d})
		afterRows, _ := f.store.Query(f.ctx, "SELECT config,revision FROM node_config WHERE node_id=?", target.ID)
		if err != nil || !res.Valid || !reflect.DeepEqual(beforeRows.Values, afterRows.Values) || published.Load() != 0 {
			t.Fatalf("locked preflight res=%#v published=%d err=%v", res, published.Load(), err)
		}
		if _, err := f.nodes.SubmitNodeTask(f.ctx, target.ID); !errors.Is(err, generation.ErrNodeLocked) ||
			!strings.Contains(err.Error(), "node has non-terminal tasks") {
			t.Fatalf("locked submit err = %v", err)
		}
		if _, err := f.nodes.ValidateNodeDraft(f.ctx, "missing-node", node.ValidateNodeDraftRequest{Draft: d}); err == nil ||
			!strings.Contains(err.Error(), "node: not found: missing-node") {
			t.Fatalf("missing node err = %v", err)
		}
	})

	t.Run("warnings_do_not_block_submission", func(t *testing.T) {
		t.Parallel()
		driver := &syncMediaDriver{release: make(chan struct{}), output: cachedTestMP4(t), name: "warning.mp4", mimeType: "video/mp4"}
		f := newTaskEngineFixtureWith(t, func(c *generation.Service) error {
			return c.RegisterMediaDriver("minimax", "MiniMax-H3", driver)
		})
		release := gateReleaser(t, driver.release)
		p := createValProvider(t, f.catalog, "警告预校验账号")
		target, _ := f.nodes.CreateNode(f.ctx, "project", "video")
		model, _ := f.catalog.ResolveProviderModel(f.ctx, p.ID, "MiniMax-H3", generation.NodeKindVideo)
		params := generation.DefaultParams(model, "text-to-video")
		params["fast_pretreatment"], params["prompt_optimizer"] = "true", "false"
		saved, _ := f.nodes.SaveNodeDraft(f.ctx, target.ID, node.NodeDraft{
			ProviderID: p.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video", Prompt: promptTokens("镜头缓慢推进"), Params: params,
		})
		res, _ := f.nodes.ValidateNodeDraft(f.ctx, target.ID, node.ValidateNodeDraftRequest{Draft: saved})
		if !res.Valid || len(res.Warnings) == 0 {
			t.Fatalf("warning preflight = %#v", res)
		}
		sub, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		release()
		finished := waitForTask(t, f.catalog, sub.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
		if finished.Status != generation.TaskStatusSucceeded {
			t.Fatalf("warning task = %#v", finished)
		}
	})
}
