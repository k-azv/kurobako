package undo_test

import (
	"encoding/json"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestUndoConfigSkipNoticeCodes(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "MiniMax", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}

	t.Run("prompt edited later", func(t *testing.T) {
		t.Parallel()
		proj := f.createProject(t, "提示词跳过")
		target, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.UpdateNodeConfig(f.ctx, target.Node.ID, node.NodeConfigPatch{
			ProviderID: strPtr(provider.ID), ModelID: strPtr("image-01"), InputMode: strPtr("text"),
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.UpdateNodeConfig(f.ctx, target.Node.ID, node.NodeConfigPatch{
			Prompt: promptTokensPtr("提示词 A"), DeleteParamKeys: []string{"nonexistent"},
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.UpdateNodeConfig(f.ctx, target.Node.ID, node.NodeConfigPatch{
			Prompt: promptTokensPtr("提示词 C"),
		}); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.UndoNodeConfig(f.ctx, proj.ID, target.Node.ID)
		if err != nil || res.Applied || res.Kind != undo.KindEditConfig ||
			res.NoticeCode != undo.NoticePromptEditedSkipped || res.NoticeParams != nil {
			t.Fatalf("prompt edited undo = %#v, err=%v", res, err)
		}
	})

	t.Run("config unchanged or edited later", func(t *testing.T) {
		t.Parallel()
		proj := f.createProject(t, "配置一致跳过")
		target, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.UpdateNodeConfig(f.ctx, target.Node.ID, node.NodeConfigPatch{
			ProviderID: strPtr(provider.ID), ModelID: strPtr("image-01"), InputMode: strPtr("text"),
			Params: map[string]string{"aspect_ratio": "1:1"},
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.UpdateNodeConfig(f.ctx, target.Node.ID, node.NodeConfigPatch{
			Params: map[string]string{"aspect_ratio": "16:9"},
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.nodes.UpdateNodeConfig(f.ctx, target.Node.ID, node.NodeConfigPatch{
			Params: map[string]string{"aspect_ratio": "1:1"},
		}); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.UndoNodeConfig(f.ctx, proj.ID, target.Node.ID)
		if err != nil || res.Applied || res.Kind != undo.KindEditConfig ||
			res.NoticeCode != undo.NoticeConfigUnchangedOrEditedSkipped || res.NoticeParams != nil {
			t.Fatalf("unchanged config undo = %#v, err=%v", res, err)
		}
	})

	t.Run("node type changed", func(t *testing.T) {
		t.Parallel()
		proj := f.createProject(t, "类型变更跳过")
		target, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "video", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.UpdateNodeConfig(f.ctx, target.Node.ID, node.NodeConfigPatch{
			ProviderID: strPtr(provider.ID), ModelID: strPtr("MiniMax-H3"), InputMode: strPtr("text-to-video"),
			Params: map[string]string{"resolution": "768P"},
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := f.nodes.ChangeNodeType(f.ctx, target.Node.ID, "image"); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.UndoNodeConfig(f.ctx, proj.ID, target.Node.ID)
		if err != nil || res.Applied || res.Kind != undo.KindEditConfig ||
			res.NoticeCode != undo.NoticeNodeTypeChangedSkipped || res.NoticeParams != nil {
			t.Fatalf("type changed undo = %#v, err=%v", res, err)
		}
	})
}

func TestUndoCommandReportsExpiredNotice(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "失效命令")
	res, err := f.undo.UndoCommand(f.ctx, proj.ID, undo.ScopeCanvas, "", "missing-command")
	if err != nil || res.Applied || res.NoticeCode != undo.NoticeAlreadyUndoneOrExpired || res.NoticeParams != nil {
		t.Fatalf("missing stack command = %#v, err=%v", res, err)
	}
	if _, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0); err != nil {
		t.Fatal(err)
	}
	res, err = f.undo.UndoCommand(f.ctx, proj.ID, undo.ScopeCanvas, "", "missing-command")
	if err != nil || res.Applied || res.NoticeCode != undo.NoticeAlreadyUndoneOrExpired || res.NoticeParams != nil {
		t.Fatalf("stale command = %#v, err=%v", res, err)
	}
}

func TestUndoDeleteSelectionReportsAllSkipParams(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "全部跳过计数")
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "MiniMax", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	src, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	kept, err := f.undo.CreateCanvasNodeWithText(f.ctx, proj.ID, "保留文本", 60, 0)
	if err != nil {
		t.Fatal(err)
	}
	dst, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 120, 0)
	if err != nil {
		t.Fatal(err)
	}
	outAsset := f.importPNG(t, proj.ID, "skip-out.png", 4)
	f.seedVersion(t, proj.ID, dst.Node.ID, "ver-skip", "task-skip", 1, outAsset, provider.ID, "image-01", "text", "版本提示词")
	if err := f.undo.AddNodeReference(f.ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{dst.Node.ID, kept.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	if err := f.projects.DeleteCanvasNodes(f.ctx, proj.ID, []string{src.Node.ID}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
		{SQL: `DELETE FROM generation_tasks WHERE output_asset_id=?`, Args: []any{outAsset.ID}},
		{SQL: `DELETE FROM project_assets WHERE id=?`, Args: []any{outAsset.ID}},
	}); err != nil {
		t.Fatal(err)
	}

	res, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindDeleteSelection ||
		res.NoticeCode != undo.NoticeRestoredWithSkipped || res.NoticeParams == nil {
		t.Fatalf("undo delete selection = %#v, err=%v", res, err)
	}
	want := undo.UndoNoticeParams{SkippedNodes: 1, SkippedAssets: 1, SkippedVersions: 1, SkippedEdges: 1}
	if *res.NoticeParams != want {
		t.Fatalf("notice params = %#v, want %#v", *res.NoticeParams, want)
	}
	if _, err := f.nodes.GetNode(f.ctx, kept.Node.ID); err != nil {
		t.Fatalf("restorable node missing after undo: %v", err)
	}
	if _, err := f.nodes.GetNode(f.ctx, dst.Node.ID); err == nil {
		t.Fatal("skipped node unexpectedly restored")
	}
}

func TestUndoStateAndResultJSONUseStructuredContract(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "撤销线协议")
	src, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	dst, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 120, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.undo.AddNodeReference(f.ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	state, err := f.undo.State(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	rawState, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	var stateJSON map[string]any
	if err := json.Unmarshal(rawState, &stateJSON); err != nil {
		t.Fatal(err)
	}
	if stateJSON["next_kind"] != undo.KindAddReference {
		t.Fatalf("state json = %s", rawState)
	}
	if _, has := stateJSON["next_label"]; has {
		t.Fatalf("state json leaks legacy label: %s", rawState)
	}

	if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{dst.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	if err := f.projects.DeleteCanvasNodes(f.ctx, proj.ID, []string{src.Node.ID}); err != nil {
		t.Fatal(err)
	}
	res, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	rawResult, err := json.Marshal(res)
	if err != nil {
		t.Fatal(err)
	}
	var resultJSON map[string]any
	if err := json.Unmarshal(rawResult, &resultJSON); err != nil {
		t.Fatal(err)
	}
	if resultJSON["kind"] != undo.KindDeleteSelection ||
		resultJSON["notice_code"] != undo.NoticeRestoredWithSkipped {
		t.Fatalf("result json = %s", rawResult)
	}
	for _, legacyKey := range []string{"label", "notice"} {
		if _, has := resultJSON[legacyKey]; has {
			t.Fatalf("result json leaks legacy %q: %s", legacyKey, rawResult)
		}
	}
	params, ok := resultJSON["notice_params"].(map[string]any)
	if !ok || len(params) != 1 {
		t.Fatalf("notice params json = %s", rawResult)
	}
	if edges, ok := params["skipped_edges"].(float64); !ok || edges != 1 {
		t.Fatalf("skipped_edges json = %#v", params)
	}
}
