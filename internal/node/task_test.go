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
		Name: name, PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels(),
	})
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func saveValVideoConfig(t *testing.T, nodes *node.Service, catalog *generation.Service, nodeID, pid, mode, prompt string) node.NodeConfig {
	t.Helper()
	ctx := context.Background()
	model, err := catalog.ResolveProviderModel(ctx, pid, "MiniMax-H3", generation.NodeKindVideo)
	if err != nil {
		t.Fatal(err)
	}
	c, _ := nodes.GetNodeConfig(ctx, nodeID)
	c.ProviderID, c.ModelID, c.InputMode, c.Params = pid, "MiniMax-H3", mode, generation.DefaultParams(model, mode)
	c.Prompt = promptTokens(prompt)
	saved, err := nodes.SaveNodeConfig(ctx, nodeID, c)
	if err != nil {
		t.Fatal(err)
	}
	return saved
}

func TestValidateNodeConfigReportsUnavailableModelOrMode(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	p := createValProvider(t, f.catalog, "预校验不可用账号")
	target := f.createNode(t, "video")

	for _, tc := range []struct {
		name   string
		mutate func(*node.NodeConfig)
	}{
		{"provider_missing", func(c *node.NodeConfig) { c.ProviderID = "" }},
		{"model_missing", func(c *node.NodeConfig) { c.ModelID = "missing-model" }},
		{"input_mode_missing", func(c *node.NodeConfig) { c.InputMode = "missing-mode" }},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			saved := saveValVideoConfig(t, f.nodes, f.catalog, target.ID, p.ID, "text-to-video", "镜头缓慢推进")
			tc.mutate(&saved)
			if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, saved); err != nil {
				t.Fatal(err)
			}
			res, err := f.nodes.ValidateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{})
			if err != nil || res.Valid || len(res.Errors) != 1 ||
				res.Errors[0].Code != "model_or_mode_unavailable" ||
				res.Errors[0].Field != "model_id" || len(res.Errors[0].Params) != 0 || len(res.Warnings) != 0 {
				t.Fatalf("unavailable validation = %#v, err=%v", res, err)
			}
		})
	}

	t.Run("catalog_unavailable", func(t *testing.T) {
		t.Parallel()
		_, _, _, nodes, _ := newTestNodeStoreWithCatalog(t, nil)
		c, _ := nodes.CreateNode(context.Background(), "project", "video")
		if _, err := nodes.ValidateNodeConfig(context.Background(), c.ID, node.NodeConfigPatch{}); err == nil ||
			appErrorCode(t, err).Code != "generation_service_unavailable" {
			t.Fatalf("catalog-less validation err = %v", err)
		}
	})
}

func TestValidateNodeConfigReadsSourceContentRealtime(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	p := createValProvider(t, f.catalog, "素材回退预校验账号")
	target := f.createNode(t, "video")
	src := f.createNode(t, "text")
	saveValVideoConfig(t, f.nodes, f.catalog, target.ID, p.ID, "text-to-video", "")
	if err := f.nodes.AddNodeReference(f.ctx, src.ID, target.ID); err != nil {
		t.Fatal(err)
	}

	res, err := f.nodes.ValidateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{})
	if err != nil || res.Valid || len(res.Errors) != 1 || res.Errors[0].Code != "prompt_required" {
		t.Fatalf("empty source validation = %#v, err=%v", res, err)
	}
	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, src.ID, "有效台词"); err != nil {
		t.Fatal(err)
	}
	res, err = f.nodes.ValidateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{})
	if err != nil || !res.Valid || len(res.Errors) != 0 {
		t.Fatalf("filled source validation = %#v, err=%v", res, err)
	}
	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, src.ID, " \t\n "); err != nil {
		t.Fatal(err)
	}
	res, err = f.nodes.ValidateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{})
	if err != nil || res.Valid || len(res.Errors) != 1 || res.Errors[0].Code != "prompt_required" {
		t.Fatalf("blank source validation = %#v, err=%v", res, err)
	}
}

func TestValidateNodeConfigAndSubmitInputRules(t *testing.T) {
	t.Parallel()
	t.Run("blank_text_and_stale_after_preflight", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		p := createValProvider(t, f.catalog, "文本校验账号")
		src, target := f.createNode(t, "text"), f.createNode(t, "video")
		saveValVideoConfig(t, f.nodes, f.catalog, target.ID, p.ID, "text-to-video", "")
		_ = f.nodes.AddNodeReference(f.ctx, src.ID, target.ID)

		// valid text preflight -> mutate to blank -> submit rejected
		_, _ = f.nodes.UpdateTextNodeBody(f.ctx, src.ID, "有效台词")
		res, _ := f.nodes.ValidateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{})
		if !res.Valid {
			t.Fatalf("valid preflight = %#v", res)
		}
		_, _ = f.nodes.UpdateTextNodeBody(f.ctx, src.ID, "\t \n ")
		res, _ = f.nodes.ValidateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{})
		if res.Valid || len(res.Errors) != 1 || res.Errors[0].Code != "prompt_required" {
			t.Fatalf("blank text preflight = %#v", res)
		}
		var published atomic.Int32
		unsub := f.changes.Subscribe(func(platform.Change) { published.Add(1) })
		defer unsub()
		if _, err := f.nodes.SubmitNodeTask(f.ctx, target.ID); err == nil {
			t.Fatalf("submit err = %v", err)
		} else {
			appErr := appErrorCode(t, err)
			if appErr.Code != "config_validation_failed" || !hasAppErrorIssue(appErr, "prompt_required") ||
				strings.Contains(err.Error(), "尚未包含可用内容") {
				t.Fatalf("submit err = %v", err)
			}
		}
		if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_tasks") != 0 || published.Load() != 0 {
			t.Fatalf("failed submit mutated tasks or published changes")
		}
	})

	t.Run("requires_first_frame_when_last_frame_effective", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		p := createValProvider(t, f.catalog, "首尾帧校验账号")
		src, target := f.createNode(t, "image"), f.createNode(t, "video")
		lastFrame := f.importImage(t, "effective-last-frame.png")
		model, _ := f.catalog.ResolveProviderModel(f.ctx, p.ID, "MiniMax-H3", generation.NodeKindVideo)
		_, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, node.NodeConfig{
			ProviderID: p.ID, ModelID: "MiniMax-H3", InputMode: "first-last-frame", Prompt: promptTokens("保留有效尾帧"),
			Params: generation.DefaultParams(model, "first-last-frame"),
			References: []node.ReferenceSlot{
				{Kind: "node_reference", SourceNodeID: src.ID, Role: "first_frame"},
				{Kind: "independent_asset", AssetID: lastFrame.ID, Role: "last_frame"},
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		res, _ := f.nodes.ValidateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{})
		if res.Valid || len(res.Errors) != 1 || res.Errors[0].Code != "role_required" {
			t.Fatalf("empty first frame = %#v", res)
		}
		if _, err := f.nodes.SubmitNodeTask(f.ctx, target.ID); err == nil {
			t.Fatalf("submit err = %v", err)
		} else {
			appErr := appErrorCode(t, err)
			if appErr.Code != "config_validation_failed" ||
				!hasAppErrorIssueWith(appErr, "role_required", map[string]string{"min": "1", "role": "first_frame"}) {
				t.Fatalf("submit err = %v", err)
			}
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
		saveValVideoConfig(t, f.nodes, f.catalog, target.ID, p.ID, "first-frame", "沿用最新首帧")
		_ = f.nodes.AddNodeReference(f.ctx, src.ID, target.ID)
		res, _ := f.nodes.ValidateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{})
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
		c2, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
		c2.InputMode = "omni-reference"
		c2.References = []node.ReferenceSlot{
			{Kind: "node_reference", SourceNodeID: emptySrc.ID, Role: "reference"},
			{Kind: "node_reference", SourceNodeID: src.ID, Role: "reference"},
		}
		if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, c2); err != nil {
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

func TestValidateNodeConfigReadOnlyLockedAndAssetReadFailure(t *testing.T) {
	t.Parallel()
	t.Run("asset_read_failure_propagates", func(t *testing.T) {
		t.Parallel()
		f := newTaskEngineFixture(t)
		p := createValProvider(t, f.catalog, "素材读取失败账号")
		target, _ := f.nodes.CreateNode(f.ctx, "project", "image")
		src, _ := f.nodes.CreateNode(f.ctx, "project", "text")
		ref, _ := f.nodes.UpdateTextNodeBody(f.ctx, src.ID, "正文")
		model, _ := f.catalog.ResolveProviderModel(f.ctx, p.ID, "image-01", generation.NodeKindImage)
		_, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, node.NodeConfig{
			ProviderID: p.ID, ModelID: "image-01", InputMode: "reference", Prompt: promptTokens("读取真实素材"),
			Params:     generation.DefaultParams(model, "reference"),
			References: []node.ReferenceSlot{{Kind: "node_reference", SourceNodeID: src.ID, Role: "reference"}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{SQL: "UPDATE project_assets SET text_body=x'00' WHERE id=?", Args: []any{ref.CurrentAssetID}}}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.nodes.ValidateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{}); err == nil ||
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
		f := newConfigPlanFixture(t)
		p := createValProvider(t, f.catalog, "只读预校验账号")
		target := f.createNode(t, "video")
		saveValVideoConfig(t, f.nodes, f.catalog, target.ID, p.ID, "text-to-video", "只读校验")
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
		res, err := f.nodes.ValidateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{})
		afterRows, _ := f.store.Query(f.ctx, "SELECT config,revision FROM node_config WHERE node_id=?", target.ID)
		if err != nil || !res.Valid || !reflect.DeepEqual(beforeRows.Values, afterRows.Values) || published.Load() != 0 {
			t.Fatalf("locked preflight res=%#v published=%d err=%v", res, published.Load(), err)
		}
		if _, err := f.nodes.SubmitNodeTask(f.ctx, target.ID); !errors.Is(err, generation.ErrNodeLocked) ||
			appErrorCode(t, err).Code != "node_locked" {
			t.Fatalf("locked submit err = %v", err)
		}
		if _, err := f.nodes.ValidateNodeConfig(f.ctx, "missing-node", node.NodeConfigPatch{}); err == nil ||
			appErrorCode(t, err).Code != "node_not_found" {
			t.Fatalf("missing node err = %v", err)
		}
	})

	t.Run("warnings_do_not_block_submission", func(t *testing.T) {
		t.Skip("TODO(issue-18): new MiniMax capability schema declares no warning constraints")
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
		_, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, node.NodeConfig{
			ProviderID: p.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video", Prompt: promptTokens("镜头缓慢推进"), Params: params,
		})
		if err != nil {
			t.Fatal(err)
		}
		res, _ := f.nodes.ValidateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{})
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
