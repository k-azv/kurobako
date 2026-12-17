package undo_test

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/undo"
)

func createTimelineProvider(t *testing.T, f *undoFixture, name string) generation.ProviderSummary {
	t.Helper()
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: name, PresetID: "minimax", SiteID: "cn", Models: allMiniMaxUndoModels(), APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	return provider
}

func TestUndoResultTargetMatrix(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	provider := createTimelineProvider(t, f, "矩阵账号")
	seedImageNode := func(t *testing.T, proj project.Project, name string) node.Node {
		t.Helper()
		created, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		_ = name
		return created
	}

	t.Run("move_nodes", func(t *testing.T) {
		proj := f.createProject(t, "矩阵-移动")
		created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 10, 10)
		if err != nil {
			t.Fatal(err)
		}
		if err := f.undo.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
			{ID: created.Node.ID, X: 80, Y: 60, ZIndex: created.ZIndex},
		}); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindMoveNodes ||
			res.TargetNodeID != created.Node.ID || res.OpensConfig {
			t.Fatalf("move_nodes result = %#v, err=%v", res, err)
		}
	})

	t.Run("create_node", func(t *testing.T) {
		proj := f.createProject(t, "矩阵-创建")
		if _, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindCreateNode ||
			res.TargetNodeID != "" || res.OpensConfig {
			t.Fatalf("create_node result = %#v, err=%v", res, err)
		}
	})

	t.Run("delete_selection_nodes", func(t *testing.T) {
		proj := f.createProject(t, "矩阵-删除节点")
		created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{created.Node.ID}, nil); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindDeleteSelection ||
			res.TargetNodeID != created.Node.ID || res.OpensConfig {
			t.Fatalf("delete_selection nodes result = %#v, err=%v", res, err)
		}
	})

	t.Run("delete_selection_edges_only", func(t *testing.T) {
		proj := f.createProject(t, "矩阵-删除连线")
		src, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		dst, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.nodes.UpdateNodeConfig(f.ctx, dst.ID, node.NodeConfigPatch{
			ProviderID: strPtr(provider.ID), ModelID: strPtr("image-01"), InputMode: strPtr("reference"),
		}); err != nil {
			t.Fatal(err)
		}
		if err := f.nodes.AddNodeReference(f.ctx, src.ID, dst.ID); err != nil {
			t.Fatal(err)
		}
		snapshot, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, nil, []node.DeletedReferenceSnapshot{
			{SourceNodeID: src.ID, TargetNodeID: dst.ID},
		})
		if err != nil {
			t.Fatal(err)
		}
		if len(snapshot.Nodes) != 0 || len(snapshot.References) != 1 {
			t.Fatalf("edges-only snapshot = %#v", snapshot)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindDeleteSelection ||
			res.TargetNodeID != dst.ID || res.OpensConfig || res.NoticeCode != "" {
			t.Fatalf("delete_selection edges-only result = %#v, err=%v", res, err)
		}
	})

	t.Run("add_reference", func(t *testing.T) {
		proj := f.createProject(t, "矩阵-添加引用")
		src, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		dst, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		if err := f.undo.AddNodeReference(f.ctx, src.ID, dst.ID); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindAddReference ||
			res.TargetNodeID != dst.ID || res.OpensConfig {
			t.Fatalf("add_reference result = %#v, err=%v", res, err)
		}
	})

	t.Run("add_references", func(t *testing.T) {
		proj := f.createProject(t, "矩阵-批量引用")
		src1, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		src2, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		dst, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		if err := f.undo.AddNodeReferences(f.ctx, []string{src1.ID, src2.ID}, dst.ID); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindAddReferences ||
			res.TargetNodeID != dst.ID || res.OpensConfig {
			t.Fatalf("add_references result = %#v, err=%v", res, err)
		}
	})

	t.Run("remove_reference", func(t *testing.T) {
		proj := f.createProject(t, "矩阵-移除引用")
		src, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		dst, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		if err := f.nodes.AddNodeReference(f.ctx, src.ID, dst.ID); err != nil {
			t.Fatal(err)
		}
		if err := f.undo.RemoveNodeReference(f.ctx, src.ID, dst.ID); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindRemoveReference ||
			res.TargetNodeID != dst.ID || res.OpensConfig {
			t.Fatalf("remove_reference result = %#v, err=%v", res, err)
		}
	})

	t.Run("node_content", func(t *testing.T) {
		proj := f.createProject(t, "矩阵-节点内容")
		target := seedImageNode(t, proj, "content")
		first := f.importPNG(t, proj.ID, "matrix-first.png", 1)
		second := f.importPNG(t, proj.ID, "matrix-second.png", 2)
		if _, err := f.nodes.SetNodeContent(f.ctx, target.ID, first.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.SetNodeContent(f.ctx, target.ID, second.ID); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindNodeContent ||
			res.TargetNodeID != target.ID || res.OpensConfig {
			t.Fatalf("node_content result = %#v, err=%v", res, err)
		}
	})

	t.Run("text_body", func(t *testing.T) {
		proj := f.createProject(t, "矩阵-文本正文")
		created, err := f.nodes.CreateNode(f.ctx, proj.ID, "text")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.UpdateTextNodeBody(f.ctx, created.ID, "正文内容"); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindTextBody ||
			res.TargetNodeID != created.ID || res.OpensConfig {
			t.Fatalf("text_body result = %#v, err=%v", res, err)
		}
	})

	t.Run("edit_config", func(t *testing.T) {
		proj := f.createProject(t, "矩阵-配置编辑")
		target := seedImageNode(t, proj, "config")
		if _, err := f.undo.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			ProviderID: strPtr(provider.ID), ModelID: strPtr("image-01"), InputMode: strPtr("text"),
			Params: map[string]string{"aspect_ratio": "16:9"},
		}); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindEditConfig ||
			res.TargetNodeID != target.ID || !res.OpensConfig {
			t.Fatalf("edit_config result = %#v, err=%v", res, err)
		}
	})

	t.Run("select_version", func(t *testing.T) {
		proj := f.createProject(t, "矩阵-切换版本")
		target := seedImageNode(t, proj, "version")
		v1 := f.importPNG(t, proj.ID, "matrix-v1.png", 3)
		v2 := f.importPNG(t, proj.ID, "matrix-v2.png", 4)
		f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-1", proj.ID+"-task-1", 1, v1, provider.ID, "image-01", "text", "版本一")
		f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-2", proj.ID+"-task-2", 2, v2, provider.ID, "image-01", "text", "版本二")
		if _, err := f.undo.SelectNodeVersion(f.ctx, target.ID, proj.ID+"-ver-1"); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindSelectVersion ||
			res.TargetNodeID != target.ID || res.OpensConfig {
			t.Fatalf("select_version result = %#v, err=%v", res, err)
		}
	})

	t.Run("select_version_with_config_restored", func(t *testing.T) {
		proj := f.createProject(t, "矩阵-组合恢复配置")
		target := seedImageNode(t, proj, "combined")
		v1 := f.importPNG(t, proj.ID, "matrix-c1.png", 5)
		v2 := f.importPNG(t, proj.ID, "matrix-c2.png", 6)
		f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-1", proj.ID+"-task-1", 1, v1, provider.ID, "image-01", "text", "版本一提示词")
		f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-2", proj.ID+"-task-2", 2, v2, provider.ID, "image-01", "text", "版本二提示词")
		draft, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			ProviderID: strPtr(provider.ID), ModelID: strPtr("image-01"), InputMode: strPtr("text"),
			Prompt: promptTokensPtr("草稿提示词"), Params: map[string]string{"aspect_ratio": "1:1"},
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.SelectNodeVersionWithConfig(f.ctx, target.ID, proj.ID+"-ver-1", true, int64(draft.Revision), "[]"); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindSelectVersionWithConfig ||
			res.TargetNodeID != target.ID || !res.OpensConfig {
			t.Fatalf("select_version_with_config restored result = %#v, err=%v", res, err)
		}
	})

	t.Run("select_version_with_config_matched", func(t *testing.T) {
		proj := f.createProject(t, "矩阵-组合配置一致")
		target := seedImageNode(t, proj, "matched")
		v1 := f.importPNG(t, proj.ID, "matrix-m1.png", 7)
		v2 := f.importPNG(t, proj.ID, "matrix-m2.png", 8)
		f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-1", proj.ID+"-task-1", 1, v1, provider.ID, "image-01", "text", "版本一提示词")
		f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-2", proj.ID+"-task-2", 2, v2, provider.ID, "image-01", "text", "版本二提示词")
		matched, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			ProviderID: strPtr(provider.ID), ModelID: strPtr("image-01"), InputMode: strPtr("text"),
			Prompt: promptTokensPtr("版本一提示词"), Params: map[string]string{"aspect_ratio": "16:9"},
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.SelectNodeVersionWithConfig(f.ctx, target.ID, proj.ID+"-ver-1", true, int64(matched.Revision), "[]"); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindSelectVersionWithConfig ||
			res.TargetNodeID != target.ID || !res.OpensConfig {
			t.Fatalf("select_version_with_config matched result = %#v, err=%v", res, err)
		}
		got, err := f.nodes.GetNode(f.ctx, target.ID)
		if err != nil || got.SelectedVersionID != proj.ID+"-ver-2" {
			t.Fatalf("matched config undo version = %#v, err=%v", got, err)
		}
	})

	t.Run("select_version_with_config_skipped", func(t *testing.T) {
		proj := f.createProject(t, "矩阵-组合跳过配置")
		target := seedImageNode(t, proj, "skipped")
		v1 := f.importPNG(t, proj.ID, "matrix-s1.png", 9)
		v2 := f.importPNG(t, proj.ID, "matrix-s2.png", 10)
		f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-1", proj.ID+"-task-1", 1, v1, provider.ID, "image-01", "text", "版本一提示词")
		f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-2", proj.ID+"-task-2", 2, v2, provider.ID, "image-01", "text", "版本二提示词")
		draft, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			ProviderID: strPtr(provider.ID), ModelID: strPtr("image-01"), InputMode: strPtr("text"),
			Prompt: promptTokensPtr("草稿提示词"), Params: map[string]string{"aspect_ratio": "1:1"},
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.SelectNodeVersionWithConfig(f.ctx, target.ID, proj.ID+"-ver-1", true, int64(draft.Revision), "[]"); err != nil {
			t.Fatal(err)
		}
		if _, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			Prompt: promptTokensPtr("后续漂移提示词"),
		}); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindSelectVersionWithConfig ||
			res.TargetNodeID != target.ID || res.OpensConfig ||
			res.NoticeCode != undo.NoticeVersionRestoredConfigSkipped {
			t.Fatalf("select_version_with_config skipped result = %#v, err=%v", res, err)
		}
		got, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil || promptText(got.Prompt) != "后续漂移提示词" {
			t.Fatalf("skipped config undo clobbered drift: %#v, err=%v", got, err)
		}
	})

	t.Run("rename_node", func(t *testing.T) {
		proj := f.createProject(t, "矩阵-重命名")
		target := seedImageNode(t, proj, "rename")
		if _, err := f.undo.RenameNode(f.ctx, target.ID, "新名称"); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindRenameNode ||
			res.TargetNodeID != target.ID || res.OpensConfig {
			t.Fatalf("rename_node result = %#v, err=%v", res, err)
		}
	})

	t.Run("change_node_type", func(t *testing.T) {
		proj := f.createProject(t, "矩阵-类型切换")
		target := seedImageNode(t, proj, "type")
		if _, err := f.undo.ChangeNodeType(f.ctx, target.ID, "text"); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindChangeNodeType ||
			res.TargetNodeID != target.ID || !res.OpensConfig {
			t.Fatalf("change_node_type result = %#v, err=%v", res, err)
		}
	})
}

func TestUndoSelectVersionMatchingConfigDetectsExternalDrift(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	provider := createTimelineProvider(t, f, "版本漂移账号")
	seedMatchingSwitch := func(t *testing.T, name string, shade uint8) (project.Project, node.Node) {
		t.Helper()
		proj := f.createProject(t, name)
		target, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		v1 := f.importPNG(t, proj.ID, name+"-v1.png", shade)
		v2 := f.importPNG(t, proj.ID, name+"-v2.png", shade+1)
		f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-1", proj.ID+"-task-1", 1, v1, provider.ID, "image-01", "text", "一致提示词")
		f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-2", proj.ID+"-task-2", 2, v2, provider.ID, "image-01", "text", "一致提示词")
		matched, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			ProviderID: strPtr(provider.ID), ModelID: strPtr("image-01"), InputMode: strPtr("text"),
			Prompt: promptTokensPtr("一致提示词"), Params: map[string]string{"aspect_ratio": "16:9"},
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.SelectNodeVersionWithConfig(f.ctx, target.ID, proj.ID+"-ver-1", true, int64(matched.Revision), "[]"); err != nil {
			t.Fatal(err)
		}
		return proj, target
	}

	t.Run("matching_config_without_drift_opens_config", func(t *testing.T) {
		proj, target := seedMatchingSwitch(t, "版本漂移-无漂移", 1)
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindSelectVersionWithConfig ||
			res.TargetNodeID != target.ID || !res.OpensConfig || res.NoticeCode != "" {
			t.Fatalf("matching config undo = %#v, err=%v", res, err)
		}
	})

	t.Run("external_drift_after_matching_config_switch_skips_config", func(t *testing.T) {
		proj, target := seedMatchingSwitch(t, "版本漂移-外部漂移", 3)
		if _, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			Prompt: promptTokensPtr("外部漂移提示词"),
		}); err != nil {
			t.Fatal(err)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindSelectVersionWithConfig ||
			res.TargetNodeID != target.ID || res.OpensConfig ||
			res.NoticeCode != undo.NoticeVersionRestoredConfigSkipped {
			t.Fatalf("drifted matching config undo = %#v, err=%v", res, err)
		}
		got, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
		if err != nil || promptText(got.Prompt) != "外部漂移提示词" {
			t.Fatalf("drifted config = %#v, err=%v", got, err)
		}
		gotNode, err := f.nodes.GetNode(f.ctx, target.ID)
		if err != nil || gotNode.SelectedVersionID != proj.ID+"-ver-2" {
			t.Fatalf("node after drifted undo = %#v, err=%v", gotNode, err)
		}
	})
}

func TestUndoConcurrentWritesPushInCommitOrder(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	provider := createTimelineProvider(t, f, "并发写入账号")
	proj := f.createProject(t, "并发写入顺序")
	nodeA, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	nodeB, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 200, 0)
	if err != nil {
		t.Fatal(err)
	}
	initial := node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID), ModelID: strPtr("image-01"), InputMode: strPtr("text"),
		Prompt: promptTokensPtr("初始"), Params: map[string]string{"aspect_ratio": "1:1"},
	}
	if _, err := f.nodes.UpdateNodeConfig(f.ctx, nodeA.Node.ID, initial); err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.UpdateNodeConfig(f.ctx, nodeB.Node.ID, initial); err != nil {
		t.Fatal(err)
	}
	if err := f.undo.ClearProject(f.ctx, proj.ID); err != nil {
		t.Fatal(err)
	}

	firstPublished := make(chan struct{})
	releaseFirst := make(chan struct{})
	var once sync.Once
	unsub := f.changes.Subscribe(func(change platform.Change) {
		if change.Resource != platform.NodeResource || change.ID != nodeA.Node.ID || change.Kind != "updated" {
			return
		}
		once.Do(func() {
			close(firstPublished)
			<-releaseFirst
		})
	})
	defer unsub()

	firstDone := make(chan error, 1)
	go func() {
		_, err := f.undo.UpdateNodeConfig(f.ctx, nodeA.Node.ID, node.NodeConfigPatch{
			Params: map[string]string{"aspect_ratio": "4:3"},
		})
		firstDone <- err
	}()
	<-firstPublished

	secondStarted := make(chan struct{})
	secondDone := make(chan error, 1)
	go func() {
		close(secondStarted)
		_, err := f.undo.UpdateNodeConfig(f.ctx, nodeB.Node.ID, node.NodeConfigPatch{
			Params: map[string]string{"aspect_ratio": "16:9"},
		})
		secondDone <- err
	}()
	<-secondStarted
	close(releaseFirst)

	if err := <-firstDone; err != nil {
		t.Fatalf("first write = %v", err)
	}
	if err := <-secondDone; err != nil {
		t.Fatalf("second write = %v", err)
	}

	firstUndo, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !firstUndo.Applied || firstUndo.Kind != undo.KindEditConfig ||
		firstUndo.TargetNodeID != nodeB.Node.ID {
		t.Fatalf("first undo should reverse second write: %#v, err=%v", firstUndo, err)
	}
	secondUndo, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !secondUndo.Applied || secondUndo.Kind != undo.KindEditConfig ||
		secondUndo.TargetNodeID != nodeA.Node.ID {
		t.Fatalf("second undo should reverse first write: %#v, err=%v", secondUndo, err)
	}
}

type pauseOnceContext struct {
	context.Context
	once    sync.Once
	entered chan struct{}
	release chan struct{}
}

func (ctx *pauseOnceContext) Err() error {
	ctx.once.Do(func() {
		close(ctx.entered)
		<-ctx.release
	})
	return ctx.Context.Err()
}

func TestUndoRetryRetainExposesOnlyFinalStateAndSerializesWrites(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	provider := createTimelineProvider(t, f, "重试保留账号")
	proj := f.createProject(t, "重试保留")
	target, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID), ModelID: strPtr("image-01"), InputMode: strPtr("text"),
		Prompt: promptTokensPtr("初始"), Params: map[string]string{"aspect_ratio": "1:1"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
		Params: map[string]string{"aspect_ratio": "4:3"},
	}); err != nil {
		t.Fatal(err)
	}
	other, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	stateBefore, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || stateBefore.Depth != 1 || stateBefore.NextKind != undo.KindEditConfig || stateBefore.HeadCommandID == "" {
		t.Fatalf("state before = %#v, err=%v", stateBefore, err)
	}
	now := time.Now().UnixMilli()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
			prompt,params_json,status,created_at,updated_at
		) VALUES('retry-lock-task',?,?,'image',?,'image-01','text','x','{}','running',?,?)`,
		Args: []any{proj.ID, target.ID, provider.ID, now, now},
	}}); err != nil {
		t.Fatal(err)
	}

	var (
		eventsMu   sync.Mutex
		undoEvents []platform.Change
	)
	unsub := f.changes.Subscribe(func(change platform.Change) {
		if change.Resource != platform.UndoResource || change.ID != proj.ID {
			return
		}
		eventsMu.Lock()
		undoEvents = append(undoEvents, change)
		eventsMu.Unlock()
	})
	defer unsub()

	pauseCtx := &pauseOnceContext{
		Context: context.Background(),
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	undoDone := make(chan struct {
		result undo.UndoResult
		err    error
	}, 1)
	go func() {
		result, err := f.undo.Undo(pauseCtx, proj.ID)
		undoDone <- struct {
			result undo.UndoResult
			err    error
		}{result, err}
	}()
	<-pauseCtx.entered

	stateDuring, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || !stateDuring.CanUndo || stateDuring.Depth != stateBefore.Depth ||
		stateDuring.HeadCommandID != stateBefore.HeadCommandID {
		t.Fatalf("state during failing undo exposed transient pop: %#v, err=%v", stateDuring, err)
	}
	eventsMu.Lock()
	duringEvents := len(undoEvents)
	eventsMu.Unlock()
	if duringEvents != 0 {
		t.Fatalf("failing undo published %d undo events while in flight", duringEvents)
	}

	writeDone := make(chan error, 1)
	go func() {
		_, err := f.undo.RenameNode(f.ctx, other.ID, "并发改名")
		writeDone <- err
	}()
	close(pauseCtx.release)

	outcome := <-undoDone
	if !errors.Is(outcome.err, generation.ErrNodeLocked) || outcome.result.Applied {
		t.Fatalf("locked undo = %#v, err=%v, want ErrNodeLocked", outcome.result, outcome.err)
	}
	if err := <-writeDone; err != nil {
		t.Fatalf("concurrent write = %v", err)
	}

	stateAfter, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || stateAfter.Depth != stateBefore.Depth+1 ||
		stateAfter.NextKind != undo.KindRenameNode || stateAfter.HeadCommandID == stateBefore.HeadCommandID {
		t.Fatalf("state after concurrent write = %#v, err=%v (before=%#v)", stateAfter, err, stateBefore)
	}
	eventsMu.Lock()
	afterEvents := append([]platform.Change(nil), undoEvents...)
	eventsMu.Unlock()
	if len(afterEvents) != 1 || afterEvents[0].Kind != "updated" {
		t.Fatalf("undo events = %#v, want single committed push event", afterEvents)
	}

	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: "UPDATE generation_tasks SET status='failed',finished_at=? WHERE id='retry-lock-task'", Args: []any{now},
	}}); err != nil {
		t.Fatal(err)
	}
	firstUndo, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !firstUndo.Applied || firstUndo.Kind != undo.KindRenameNode || firstUndo.TargetNodeID != other.ID {
		t.Fatalf("first undo should reverse concurrent write: %#v, err=%v", firstUndo, err)
	}
	secondUndo, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !secondUndo.Applied || secondUndo.Kind != undo.KindEditConfig || secondUndo.TargetNodeID != target.ID {
		t.Fatalf("second undo should reverse retained failed entry: %#v, err=%v", secondUndo, err)
	}
	config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil || config.Params["aspect_ratio"] != "1:1" {
		t.Fatalf("retained config entry restored params = %#v, err=%v", config.Params, err)
	}
}

func seedAsyncVersion(
	f *undoFixture,
	projectID, nodeID, versionID, taskID string,
	number int,
	outputAsset asset.Asset,
	providerID, modelID, mode, prompt string,
) error {
	now := time.Now().UnixMilli()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
		{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
				prompt,params_json,status,output_asset_id,created_at,updated_at,finished_at
			) VALUES(?,?,?,'image',?,?,?,?,'{}','succeeded',?,?,?,?)`,
			Args: []any{taskID, projectID, nodeID, providerID, modelID, mode, prompt, outputAsset.ID, now, now, now},
		},
		{
			SQL: `INSERT INTO generation_versions(
				id,project_id,node_id,task_id,version_number,output_asset_id,created_at
			) VALUES(?,?,?,?,?,?,?)`,
			Args: []any{versionID, projectID, nodeID, taskID, number, outputAsset.ID, now},
		},
		{
			SQL: `UPDATE nodes
				SET current_asset_id=?,selected_version_id=?,type_locked=1,next_version_number=?
				WHERE id=?`,
			Args: []any{outputAsset.ID, versionID, number + 1, nodeID},
		},
	}); err != nil {
		return err
	}
	return f.assets.RecordAssetMetadata(f.ctx, asset.AssetMetadata{
		AssetID:    outputAsset.ID,
		ProjectID:  projectID,
		ProviderID: providerID,
		ModelID:    modelID,
		InputMode:  mode,
		Prompt:     asset.ArchivedPromptTokensFromText(prompt),
		ParamsJSON: `{"aspect_ratio":"16:9"}`,
	})
}

func TestUndoVersionSwitchWriteLockSnapshotProtectsAsyncOutput(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	provider := createTimelineProvider(t, f, "版本快照账号")

	t.Run("select_version", func(t *testing.T) {
		proj := f.createProject(t, "版本快照-单选")
		target, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		v1 := f.importPNG(t, proj.ID, "snap-v1.png", 1)
		v2 := f.importPNG(t, proj.ID, "snap-v2.png", 2)
		asyncAsset := f.importPNG(t, proj.ID, "snap-async.png", 3)
		f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-1", proj.ID+"-task-1", 1, v1, provider.ID, "image-01", "text", "版本一")
		f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-2", proj.ID+"-task-2", 2, v2, provider.ID, "image-01", "text", "版本二")

		var (
			once     sync.Once
			asyncErr error
		)
		unsub := f.changes.Subscribe(func(change platform.Change) {
			if change.Resource != platform.NodeResource || change.ID != target.ID || change.Kind != "updated" {
				return
			}
			once.Do(func() {
				asyncErr = seedAsyncVersion(f, proj.ID, target.ID, proj.ID+"-ver-async", proj.ID+"-task-async", 3, asyncAsset, provider.ID, "image-01", "text", "异步产出")
			})
		})
		after, err := f.undo.SelectNodeVersion(f.ctx, target.ID, proj.ID+"-ver-1")
		unsub()
		if err != nil || asyncErr != nil {
			t.Fatalf("select version err=%v asyncErr=%v", err, asyncErr)
		}
		if after.SelectedVersionID != proj.ID+"-ver-1" || after.CurrentAssetID != v1.ID {
			t.Fatalf("returned node snapshot = %#v, want committed ver-1 synced under write lock", after)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || res.Applied || res.NoticeCode != undo.NoticeVersionContentChangedSkipped {
			t.Fatalf("undo after async completion = %#v, err=%v", res, err)
		}
		got, err := f.nodes.GetNode(f.ctx, target.ID)
		if err != nil || got.SelectedVersionID != proj.ID+"-ver-async" || got.CurrentAssetID != asyncAsset.ID {
			t.Fatalf("async output clobbered by undo: %#v, err=%v", got, err)
		}
	})

	t.Run("select_version_with_config", func(t *testing.T) {
		proj := f.createProject(t, "版本快照-组合")
		target, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		v1 := f.importPNG(t, proj.ID, "snap-c1.png", 4)
		v2 := f.importPNG(t, proj.ID, "snap-c2.png", 5)
		asyncAsset := f.importPNG(t, proj.ID, "snap-casync.png", 6)
		f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-1", proj.ID+"-task-1", 1, v1, provider.ID, "image-01", "text", "版本一提示词")
		f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-2", proj.ID+"-task-2", 2, v2, provider.ID, "image-01", "text", "版本二提示词")
		draft, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			ProviderID: strPtr(provider.ID), ModelID: strPtr("image-01"), InputMode: strPtr("text"),
			Prompt: promptTokensPtr("草稿提示词"), Params: map[string]string{"aspect_ratio": "1:1"},
		})
		if err != nil {
			t.Fatal(err)
		}

		var (
			once     sync.Once
			asyncErr error
		)
		unsub := f.changes.Subscribe(func(change platform.Change) {
			if change.Resource != platform.NodeResource || change.ID != target.ID || change.Kind != "updated" {
				return
			}
			once.Do(func() {
				asyncErr = seedAsyncVersion(f, proj.ID, target.ID, proj.ID+"-ver-async", proj.ID+"-task-async", 3, asyncAsset, provider.ID, "image-01", "text", "异步产出")
			})
		})
		out, err := f.undo.SelectNodeVersionWithConfig(f.ctx, target.ID, proj.ID+"-ver-1", true, int64(draft.Revision), "[]")
		unsub()
		if err != nil || asyncErr != nil {
			t.Fatalf("select version with config err=%v asyncErr=%v", err, asyncErr)
		}
		if out.Node.SelectedVersionID != proj.ID+"-ver-1" || out.Node.CurrentAssetID != v1.ID {
			t.Fatalf("returned node snapshot = %#v, want committed ver-1 synced under write lock", out.Node)
		}
		res, err := f.undo.Undo(f.ctx, proj.ID)
		if err != nil || res.Applied || res.NoticeCode != undo.NoticeVersionContentChangedSkipped {
			t.Fatalf("undo after async completion = %#v, err=%v", res, err)
		}
		got, err := f.nodes.GetNode(f.ctx, target.ID)
		if err != nil || got.SelectedVersionID != proj.ID+"-ver-async" || got.CurrentAssetID != asyncAsset.ID {
			t.Fatalf("async output clobbered by undo: %#v, err=%v", got, err)
		}
	})
}

func TestUndoRestoresCommittedTransactionDespiteContextCancelOnPublish(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	provider := createTimelineProvider(t, f, "提交后可读账号")

	runUndoCancelOnPublish := func(t *testing.T, projectID, nodeID string) (undo.UndoResult, error) {
		t.Helper()
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		var once sync.Once
		unsub := f.changes.Subscribe(func(change platform.Change) {
			if change.Resource != platform.NodeResource || change.ID != nodeID {
				return
			}
			once.Do(cancel)
		})
		res, err := f.undo.Undo(ctx, projectID)
		unsub()
		return res, err
	}

	t.Run("node_content", func(t *testing.T) {
		proj := f.createProject(t, "提交后取消-内容")
		target, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		first := f.importPNG(t, proj.ID, "cancel-first.png", 1)
		second := f.importPNG(t, proj.ID, "cancel-second.png", 2)
		if _, err := f.nodes.SetNodeContent(f.ctx, target.ID, first.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.SetNodeContent(f.ctx, target.ID, second.ID); err != nil {
			t.Fatal(err)
		}
		res, err := runUndoCancelOnPublish(t, proj.ID, target.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindNodeContent || res.State.CanUndo {
			t.Fatalf("node_content undo with cancel = %#v, err=%v", res, err)
		}
		got, err := f.nodes.GetNode(f.ctx, target.ID)
		if err != nil || got.CurrentAssetID != first.ID {
			t.Fatalf("node content after undo = %#v, err=%v", got, err)
		}
	})

	t.Run("text_body", func(t *testing.T) {
		proj := f.createProject(t, "提交后取消-正文")
		target, err := f.nodes.CreateNode(f.ctx, proj.ID, "text")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.UpdateTextNodeBody(f.ctx, target.ID, "正文内容"); err != nil {
			t.Fatal(err)
		}
		res, err := runUndoCancelOnPublish(t, proj.ID, target.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindTextBody || res.State.CanUndo {
			t.Fatalf("text_body undo with cancel = %#v, err=%v", res, err)
		}
		got, err := f.nodes.GetNode(f.ctx, target.ID)
		if err != nil || got.TextBody != "" || got.CurrentAssetID != "" {
			t.Fatalf("text node after undo = %#v, err=%v", got, err)
		}
	})

	t.Run("select_version_with_config", func(t *testing.T) {
		proj := f.createProject(t, "提交后取消-版本")
		target, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		v1 := f.importPNG(t, proj.ID, "cancel-v1.png", 3)
		v2 := f.importPNG(t, proj.ID, "cancel-v2.png", 4)
		f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-1", proj.ID+"-task-1", 1, v1, provider.ID, "image-01", "text", "版本一提示词")
		f.seedVersion(t, proj.ID, target.ID, proj.ID+"-ver-2", proj.ID+"-task-2", 2, v2, provider.ID, "image-01", "text", "版本二提示词")
		draft, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
			ProviderID: strPtr(provider.ID), ModelID: strPtr("image-01"), InputMode: strPtr("text"),
			Prompt: promptTokensPtr("草稿提示词"), Params: map[string]string{"aspect_ratio": "1:1"},
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.SelectNodeVersionWithConfig(f.ctx, target.ID, proj.ID+"-ver-1", true, int64(draft.Revision), "[]"); err != nil {
			t.Fatal(err)
		}
		res, err := runUndoCancelOnPublish(t, proj.ID, target.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindSelectVersionWithConfig || res.State.CanUndo {
			t.Fatalf("select_version_with_config undo with cancel = %#v, err=%v", res, err)
		}
		got, err := f.nodes.GetNode(f.ctx, target.ID)
		if err != nil || got.SelectedVersionID != proj.ID+"-ver-2" {
			t.Fatalf("version after undo = %#v, err=%v", got, err)
		}
	})

	t.Run("change_node_type", func(t *testing.T) {
		proj := f.createProject(t, "提交后取消-类型")
		target, err := f.nodes.CreateNode(f.ctx, proj.ID, "image")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.undo.ChangeNodeType(f.ctx, target.ID, "text"); err != nil {
			t.Fatal(err)
		}
		res, err := runUndoCancelOnPublish(t, proj.ID, target.ID)
		if err != nil || !res.Applied || res.Kind != undo.KindChangeNodeType || res.State.CanUndo {
			t.Fatalf("change_node_type undo with cancel = %#v, err=%v", res, err)
		}
		got, err := f.nodes.GetNode(f.ctx, target.ID)
		if err != nil || got.Type != "image" {
			t.Fatalf("type after undo = %#v, err=%v", got, err)
		}
	})
}

func TestUndoChangeEventsOnlyOnFinalStackChanges(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "撤销事件协议")
	var (
		mu     sync.Mutex
		events []platform.Change
	)
	unsub := f.changes.Subscribe(func(change platform.Change) {
		if change.Resource != platform.UndoResource || change.ID != proj.ID {
			return
		}
		mu.Lock()
		events = append(events, change)
		mu.Unlock()
	})
	defer unsub()
	eventCount := func() int {
		mu.Lock()
		defer mu.Unlock()
		return len(events)
	}

	if _, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0); err != nil {
		t.Fatal(err)
	}
	if eventCount() != 1 {
		t.Fatalf("push events = %d, want 1", eventCount())
	}
	state, err := f.undo.State(f.ctx, proj.ID)
	if err != nil || state.HeadCommandID == "" || state.NextKind != undo.KindCreateNode {
		t.Fatalf("state after create = %#v, err=%v", state, err)
	}
	headID := state.HeadCommandID

	if err := f.undo.ClearProject(f.ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	if eventCount() != 2 {
		t.Fatalf("clear events = %d, want 2", eventCount())
	}
	state, _ = f.undo.State(f.ctx, proj.ID)
	if state.CanUndo || state.HeadCommandID != "" || state.Depth != 0 {
		t.Fatalf("state after clear = %#v", state)
	}
	if err := f.undo.ClearProject(f.ctx, proj.ID); err != nil {
		t.Fatal(err)
	}
	if eventCount() != 2 {
		t.Fatalf("empty clear published event: %d", eventCount())
	}

	if _, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0); err != nil {
		t.Fatal(err)
	}
	if eventCount() != 3 {
		t.Fatalf("second push events = %d, want 3", eventCount())
	}
	if res, err := f.undo.UndoCommand(f.ctx, proj.ID, headID); err != nil || res.Applied || res.NoticeCode != undo.NoticeAlreadyUndoneOrExpired {
		t.Fatalf("expired head command = %#v, err=%v", res, err)
	}
	if eventCount() != 3 {
		t.Fatalf("rejected UndoCommand published event: %d", eventCount())
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.State.CanUndo || res.State.HeadCommandID != "" {
		t.Fatalf("undo create = %#v, err=%v", res, err)
	}
	if eventCount() != 4 {
		t.Fatalf("pop events = %d, want 4", eventCount())
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || res.Applied {
		t.Fatalf("empty undo = %#v, err=%v", res, err)
	}
	if eventCount() != 4 {
		t.Fatalf("empty undo published event: %d", eventCount())
	}
}
