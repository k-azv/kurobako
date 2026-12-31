package undo_test

import (
	"bytes"
	"context"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
	"github.com/k-azv/kurobako/internal/generation/provider/minimax"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

type undoFixture struct {
	ctx       context.Context
	store     *platform.Store
	changes   *platform.Changes
	media     *platform.MediaServer
	assets    *asset.Service
	catalog   *generation.Service
	nodes     *node.Service
	libraries *library.Service
	projects  *project.Service
	undo      *undo.Service
}

func newUndoFixture(t *testing.T) *undoFixture {
	t.Helper()
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	migrations = append(migrations, project.CanvasMigrations()...)
	migrations = append(migrations, library.Migrations()...)

	store := testkit.OpenStore(t, migrations...)
	changes := testkit.NewChanges(t)
	media := testkit.NewMediaServer(t)
	assets := asset.New(store, changes, media)
	dataDir := t.TempDir()
	catalog := generation.New(store, changes, dataDir)
	registerUndoRegistry(t, catalog, dataDir)
	nodes := node.New(store, assets, changes, catalog)
	libraries := library.New(store, assets, changes)
	libraries.AttachNodeContent(nodes)
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	assets.RegisterUsageChecker(nodes)
	assets.RegisterUsageChecker(catalog)
	assets.RegisterProjectChecker(projects)
	undoService := undo.New(projects, nodes, assets, catalog, changes)
	return &undoFixture{
		ctx:       context.Background(),
		store:     store,
		changes:   changes,
		media:     media,
		assets:    assets,
		catalog:   catalog,
		nodes:     nodes,
		libraries: libraries,
		projects:  projects,
		undo:      undoService,
	}
}

func strPtr(v string) *string { return &v }

func promptTokensPtr(text string) *[]generation.PromptToken {
	tokens := generation.PromptTokensFromText(text)
	return &tokens
}

func promptText(tokens []generation.PromptToken) string {
	var b strings.Builder
	for _, token := range tokens {
		if token.Type == generation.PromptTokenTypeText {
			b.WriteString(token.Text)
		}
	}
	return b.String()
}

func (f *undoFixture) createProject(t *testing.T, name string) project.Project {
	t.Helper()
	rec, err := f.projects.CreateProject(f.ctx, name)
	if err != nil {
		t.Fatal(err)
	}
	return rec
}

func (f *undoFixture) createCanvasNodeRecord(ctx context.Context, projectID, kind string) (node.Node, error) {
	created, err := f.projects.CreateCanvasNode(ctx, projectID, kind, 0, 0)
	return created.Node, err
}

func (f *undoFixture) importPNG(t *testing.T, projectID, name string, shade uint8) asset.Asset {
	t.Helper()
	path := testkit.WritePNG(t, "", name, 4, 4)
	_ = shade
	rec, err := f.assets.ImportImageFile(f.ctx, projectID, path)
	if err != nil {
		t.Fatal(err)
	}
	return rec
}

func (f *undoFixture) replaceImageMedia(t *testing.T, nodeID, name string, width, height int) node.Node {
	t.Helper()
	path := testkit.WritePNG(t, "", name, width, height)
	res, err := f.undo.SetNodeMediaFromFile(f.ctx, nodeID, path)
	if err != nil {
		t.Fatal(err)
	}
	return res.Node
}

func (f *undoFixture) attachSharedTextAsset(t *testing.T, nodeID, assetID string) {
	t.Helper()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL:  `UPDATE nodes SET current_asset_id=?, selected_version_id=NULL, type_locked=1 WHERE id=?`,
		Args: []any{assetID, nodeID},
	}}); err != nil {
		t.Fatal(err)
	}
}

func (f *undoFixture) seedVersion(t *testing.T, projectID, nodeID, versionID, taskID string, number int, outputAsset asset.Asset, providerID, modelID, mode, prompt string) {
	t.Helper()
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
		t.Fatal(err)
	}
	if err := f.assets.RecordAssetMetadata(f.ctx, asset.AssetMetadata{
		AssetID:    outputAsset.ID,
		ProjectID:  projectID,
		ProviderID: providerID,
		ModelID:    modelID,
		InputMode:  mode,
		Prompt:     asset.ArchivedPromptTokensFromText(prompt),
		ParamsJSON: `{"aspect_ratio":"16:9"}`,
	}); err != nil {
		t.Fatal(err)
	}
}

func TestUndoProjectIsolationAndClear(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	projA := f.createProject(t, "项目 A")
	projB := f.createProject(t, "项目 B")

	// 空栈撤销幂等返回 Applied=false
	emptyRes, err := f.undo.Undo(f.ctx, projA.ID)
	if err != nil || emptyRes.Applied || emptyRes.State.CanUndo {
		t.Fatalf("empty undo = %#v, err=%v", emptyRes, err)
	}

	nodeA, err := f.undo.CreateCanvasNode(f.ctx, projA.ID, "image", 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	nodeB, err := f.undo.CreateCanvasNode(f.ctx, projB.ID, "text", 30, 40)
	if err != nil {
		t.Fatal(err)
	}

	stateA, err := f.undo.State(f.ctx, projA.ID)
	if err != nil || !stateA.CanUndo || stateA.Depth != 1 || stateA.NextKind != undo.KindCreateNode {
		t.Fatalf("stateA = %#v, err=%v", stateA, err)
	}
	if err := f.undo.ClearProject(f.ctx, projA.ID); err != nil {
		t.Fatal(err)
	}
	stateA, _ = f.undo.State(f.ctx, projA.ID)
	stateB, _ := f.undo.State(f.ctx, projB.ID)
	if stateA.CanUndo || stateA.Depth != 0 {
		t.Fatalf("stateA after clear = %#v", stateA)
	}
	if !stateB.CanUndo || stateB.Depth != 1 {
		t.Fatalf("stateB affected by clearA = %#v", stateB)
	}

	// 撤销 B 的节点创建不影响 A 的画布
	resB, err := f.undo.Undo(f.ctx, projB.ID)
	if err != nil || !resB.Applied || resB.Kind != undo.KindCreateNode || resB.State.CanUndo {
		t.Fatalf("undoB = %#v, err=%v", resB, err)
	}
	canvasA, err := f.projects.GetCanvas(f.ctx, projA.ID)
	if err != nil || len(canvasA.Nodes) != 1 || canvasA.Nodes[0].Node.ID != nodeA.Node.ID {
		t.Fatalf("canvasA = %#v, err=%v", canvasA, err)
	}
	canvasB, err := f.projects.GetCanvas(f.ctx, projB.ID)
	if err != nil || len(canvasB.Nodes) != 0 {
		t.Fatalf("canvasB after undo = %#v, err=%v", canvasB, err)
	}
	_ = nodeB
}

func TestUndoCanvasOperationsAndReferences(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "画布操作")

	src, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	dst, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 100, 200)
	if err != nil {
		t.Fatal(err)
	}

	// 移动节点 + 无变更移动不入栈
	if err := f.undo.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
		{ID: dst.Node.ID, X: 100, Y: 200, ZIndex: dst.ZIndex},
	}); err != nil {
		t.Fatal(err)
	}
	st, _ := f.undo.State(f.ctx, proj.ID)
	if st.Depth != 2 {
		t.Fatalf("no-op move pushed entry: depth=%d", st.Depth)
	}
	if err := f.undo.UpdateNodePositions(f.ctx, proj.ID, []project.Position{
		{ID: dst.Node.ID, X: 320, Y: 440, ZIndex: dst.ZIndex + 1},
	}); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindMoveNodes {
		t.Fatalf("undo move = %#v, err=%v", res, err)
	}
	positions, err := f.projects.GetCanvasPositions(f.ctx, proj.ID, []string{dst.Node.ID})
	if err != nil || len(positions) != 1 || positions[0].X != 100 || positions[0].Y != 200 || positions[0].ZIndex != dst.ZIndex {
		t.Fatalf("restored positions = %#v, err=%v", positions, err)
	}

	// 添加连线 -> 撤销 -> 重新添加 -> 移除连线 -> 撤销恢复连线
	if err := f.undo.AddNodeReference(f.ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindAddReference {
		t.Fatalf("undo add ref = %#v, err=%v", res, err)
	}
	if got, _ := f.nodes.GetNode(f.ctx, dst.Node.ID); len(got.NodeReferences) != 0 {
		t.Fatalf("refs after undo add = %#v", got.NodeReferences)
	}
	if err := f.undo.AddNodeReference(f.ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.undo.RemoveNodeReference(f.ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindRemoveReference {
		t.Fatalf("undo remove ref = %#v, err=%v", res, err)
	}
	if got, _ := f.nodes.GetNode(f.ctx, dst.Node.ID); len(got.NodeReferences) != 1 || got.NodeReferences[0].SourceNodeID != src.Node.ID {
		t.Fatalf("refs after undo remove = %#v", got.NodeReferences)
	}

	// 删除选区快照 -> 撤销恢复节点与连线
	if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{dst.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	if canvas, _ := f.projects.GetCanvas(f.ctx, proj.ID); len(canvas.Nodes) != 1 {
		t.Fatalf("canvas after delete = %#v", canvas.Nodes)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindDeleteSelection {
		t.Fatalf("undo delete = %#v, err=%v", res, err)
	}
	canvas, err := f.projects.GetCanvas(f.ctx, proj.ID)
	if err != nil || len(canvas.Nodes) != 2 {
		t.Fatalf("canvas after undo delete = %#v, err=%v", canvas.Nodes, err)
	}
	if got, _ := f.nodes.GetNode(f.ctx, dst.Node.ID); len(got.NodeReferences) != 1 || got.NodeReferences[0].SourceNodeID != src.Node.ID {
		t.Fatalf("restored node refs = %#v", got.NodeReferences)
	}
}

func TestUndoFieldLevelConfigDoesNotClobberAsyncGeneration(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "异步生成不覆盖")
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxUndoModels(), APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	cn, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	// 初始配置
	if _, err := f.undo.UpdateNodeConfig(f.ctx, cn.Node.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID),
		ModelID:    strPtr("image-01"),
		InputMode:  strPtr("text"),
		Prompt:     promptTokensPtr("初版提示词"),
		Params:     map[string]string{"aspect_ratio": "1:1"},
	}); err != nil {
		t.Fatal(err)
	}
	// 仅编辑结构化参数字段（纯提示词键入交由前端 PromptEditor 文本历史处理）
	if _, err := f.undo.UpdateNodeConfig(f.ctx, cn.Node.ID, node.NodeConfigPatch{
		Params: map[string]string{"aspect_ratio": "4:3"},
	}); err != nil {
		t.Fatal(err)
	}

	// 模拟后台异步生成归档（不经由 GUI 撤销栈）：写入新成果与版本，并另有一处 CLI 直接修改 prompt
	generatedAsset := f.importPNG(t, proj.ID, "gen-v1.png", 99)
	f.seedVersion(t, proj.ID, cn.Node.ID, "ver-1", "task-1", 1, generatedAsset, provider.ID, "image-01", "text", "后台生成提示词")
	if _, err := f.nodes.UpdateNodeConfig(f.ctx, cn.Node.ID, node.NodeConfigPatch{
		Prompt: promptTokensPtr("CLI 并发修改提示词"),
	}); err != nil {
		t.Fatal(err)
	}

	// 撤销最后一次节点配置编辑（aspect_ratio）：应只恢复 aspect_ratio，绝不覆盖异步生成成果、版本或后续未触碰的 prompt
	res, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindEditConfig {
		t.Fatalf("undo config = %#v, err=%v", res, err)
	}
	gotNode, err := f.nodes.GetNode(f.ctx, cn.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotNode.CurrentAssetID != generatedAsset.ID || gotNode.SelectedVersionID != "ver-1" || gotNode.VersionCount != 1 {
		t.Fatalf("undo clobbered async generation outcome: %#v", gotNode)
	}
	gotConfig, err := f.nodes.GetNodeConfig(f.ctx, cn.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotConfig.Params["aspect_ratio"] != "1:1" {
		t.Fatalf("aspect_ratio = %q, want 1:1", gotConfig.Params["aspect_ratio"])
	}
	if promptText(gotConfig.Prompt) != "CLI 并发修改提示词" {
		t.Fatalf("unrelated prompt clobbered: %q", gotConfig.Prompt)
	}
}

func TestUndoVersionSwitchWithOptionalLinkedConfig(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "版本切换联动")
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxUndoModels(), APIKey: "secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	cn, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	asset1 := f.importPNG(t, proj.ID, "v1.png", 10)
	asset2 := f.importPNG(t, proj.ID, "v2.png", 20)
	f.seedVersion(t, proj.ID, cn.Node.ID, "ver-1", "task-1", 1, asset1, provider.ID, "image-01", "text", "版本一提示词")
	f.seedVersion(t, proj.ID, cn.Node.ID, "ver-2", "task-2", 2, asset2, provider.ID, "image-01", "text", "版本二提示词")
	if _, err := f.nodes.UpdateNodeConfig(f.ctx, cn.Node.ID, node.NodeConfigPatch{
		ProviderID: strPtr(provider.ID), ModelID: strPtr("image-01"), InputMode: strPtr("text"), Prompt: promptTokensPtr("当前草稿提示词"),
	}); err != nil {
		t.Fatal(err)
	}

	// 切换至 ver-1 并联动应用其配置
	configBeforeSwitch, err := f.nodes.GetNodeConfig(f.ctx, cn.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	switched, err := f.undo.SelectNodeVersionWithConfig(f.ctx, cn.Node.ID, "ver-1", true, int64(configBeforeSwitch.Revision), "[]")
	if err != nil || !switched.AppliedConfig || switched.Node.SelectedVersionID != "ver-1" {
		t.Fatalf("switched = %#v, err=%v", switched, err)
	}
	if config, _ := f.nodes.GetNodeConfig(f.ctx, cn.Node.ID); promptText(config.Prompt) != "版本一提示词" {
		t.Fatalf("linked config prompt = %q", config.Prompt)
	}

	// 一次撤销同时回退版本指针与联动配置，且保留全部生成版本
	res, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindSelectVersionWithConfig {
		t.Fatalf("undo select version = %#v, err=%v", res, err)
	}
	gotNode, err := f.nodes.GetNode(f.ctx, cn.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotNode.SelectedVersionID != "ver-2" || gotNode.CurrentAssetID != asset2.ID || gotNode.VersionCount != 2 {
		t.Fatalf("node after undo version switch = %#v", gotNode)
	}
	if config, _ := f.nodes.GetNodeConfig(f.ctx, cn.Node.ID); promptText(config.Prompt) != "当前草稿提示词" {
		t.Fatalf("config prompt after undo = %q, want 当前草稿提示词", config.Prompt)
	}

	// 耦合切换后若用户继续修改提示词，则纯提示词修改不入项目撤销栈且整体撤销降级为仅回退版本内容
	configBeforeSecondSwitch, err := f.nodes.GetNodeConfig(f.ctx, cn.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.SelectNodeVersionWithConfig(f.ctx, cn.Node.ID, "ver-1", true, int64(configBeforeSecondSwitch.Revision), "[]"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateNodeConfig(f.ctx, cn.Node.ID, node.NodeConfigPatch{
		Prompt: promptTokensPtr("耦合切换后的本地编辑"),
	}); err != nil {
		t.Fatal(err)
	}
	if state, err := f.undo.State(f.ctx, proj.ID); err != nil || state.Depth != 2 || state.NextKind != undo.KindSelectVersionWithConfig {
		t.Fatalf("prompt-only edit should not push undo: %#v, err=%v", state, err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindSelectVersionWithConfig {
		t.Fatalf("degraded undo select version = %#v, err=%v", res, err)
	} else if res.NoticeCode != undo.NoticeVersionRestoredConfigSkipped || res.NoticeParams != nil {
		t.Fatalf("degraded undo notice = %q %#v, want version_restored_config_skipped", res.NoticeCode, res.NoticeParams)
	} else if res.TargetNodeID != cn.Node.ID || res.OpensConfig {
		t.Fatalf("degraded undo target = %q opensConfig=%v", res.TargetNodeID, res.OpensConfig)
	}
	if gotNode, _ := f.nodes.GetNode(f.ctx, cn.Node.ID); gotNode.SelectedVersionID != "ver-2" {
		t.Fatalf("selected version after degraded undo = %q, want ver-2", gotNode.SelectedVersionID)
	}
	if config, _ := f.nodes.GetNodeConfig(f.ctx, cn.Node.ID); promptText(config.Prompt) != "耦合切换后的本地编辑" {
		t.Fatalf("degraded undo clobbered later prompt edit: %q", config.Prompt)
	}
}

func TestUndoMediaImportCreateAndReplace(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "媒体导入撤销")

	file1 := testkit.WritePNG(t, "", "primary.png", 6, 4)
	file2 := testkit.WritePNG(t, "", "replacement.png", 8, 6)
	raw1, err := os.ReadFile(file1)
	if err != nil {
		t.Fatal(err)
	}
	raw2, err := os.ReadFile(file2)
	if err != nil {
		t.Fatal(err)
	}

	// 1. CreateCanvasNodeFromMediaFile 入栈并可撤销删除节点
	fromFile, err := f.undo.CreateCanvasNodeFromMediaFile(f.ctx, proj.ID, file1, 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindCreateNode {
		t.Fatalf("undo create from file = %#v, err=%v", res, err)
	}
	if canvas, _ := f.projects.GetCanvas(f.ctx, proj.ID); len(canvas.Nodes) != 0 {
		t.Fatalf("canvas after undo create from file = %d", len(canvas.Nodes))
	}
	_ = fromFile

	// 2. CreateCanvasNodeFromMediaReader 入栈并可撤销删除节点
	fromReader, err := f.undo.CreateCanvasNodeFromMediaReader(f.ctx, proj.ID, "drop.png", "image/png", bytes.NewReader(raw1), 30, 40)
	if err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindCreateNode {
		t.Fatalf("undo create from reader = %#v, err=%v", res, err)
	}
	if canvas, _ := f.projects.GetCanvas(f.ctx, proj.ID); len(canvas.Nodes) != 0 {
		t.Fatalf("canvas after undo create from reader = %d", len(canvas.Nodes))
	}
	_ = fromReader

	// 3. 空节点首次 SetNodeMediaFromFile 登记 nodeContentCommand，再次替换已有内容同样入栈
	cn, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 50, 60)
	if err != nil {
		t.Fatal(err)
	}
	firstFill, err := f.undo.SetNodeMediaFromFile(f.ctx, cn.Node.ID, file1)
	if err != nil {
		t.Fatal(err)
	}
	if st, _ := f.undo.State(f.ctx, proj.ID); st.Depth != 2 || st.NextKind != undo.KindNodeContent {
		t.Fatalf("empty-node fill should push content undo: %#v", st)
	}
	replaced, err := f.undo.SetNodeMediaFromFile(f.ctx, cn.Node.ID, file2)
	if err != nil {
		t.Fatal(err)
	}
	if replaced.Node.CurrentAssetID == firstFill.Node.CurrentAssetID {
		t.Fatalf("expected replaced asset id to differ")
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindNodeContent {
		t.Fatalf("undo replace from file = %#v, err=%v", res, err)
	}
	if got, _ := f.nodes.GetNode(f.ctx, cn.Node.ID); got.CurrentAssetID != firstFill.Node.CurrentAssetID {
		t.Fatalf("restored asset after file replace undo = %q, want %q", got.CurrentAssetID, firstFill.Node.CurrentAssetID)
	}

	// 4. SetNodeMediaFromReader 替换已有内容同样入栈并恢复原素材
	if _, err := f.undo.SetNodeMediaFromReader(f.ctx, cn.Node.ID, "paste.png", "image/png", bytes.NewReader(raw2)); err != nil {
		t.Fatal(err)
	}
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindNodeContent {
		t.Fatalf("undo replace from reader = %#v, err=%v", res, err)
	}
	if got, _ := f.nodes.GetNode(f.ctx, cn.Node.ID); got.CurrentAssetID != firstFill.Node.CurrentAssetID {
		t.Fatalf("restored asset after reader replace undo = %q, want %q", got.CurrentAssetID, firstFill.Node.CurrentAssetID)
	}
}

func TestUndoRetainsEntryWhenNodeLockedAndDropsWhenMediaDeleted(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "撤销错误策略")
	cn, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	first := f.importPNG(t, proj.ID, "first.png", 1)
	if _, err := f.undo.FillEmptyNodeFromAsset(f.ctx, cn.Node.ID, first.ID); err != nil {
		t.Fatal(err)
	}
	f.replaceImageMedia(t, cn.Node.ID, "second.png", 6, 4)

	// 模拟节点正在执行生成任务（ErrNodeLocked）：撤销应报错并保留栈顶供任务结束后重试
	now := time.Now().UnixMilli()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
			prompt,params_json,status,created_at,updated_at
		) VALUES('active-task',?,?,'image','p','m','text','x','{}','running',?,?)`,
		Args: []any{proj.ID, cn.Node.ID, now, now},
	}}); err != nil {
		t.Fatal(err)
	}
	res, err := f.undo.Undo(f.ctx, proj.ID)
	if !errors.Is(err, generation.ErrNodeLocked) || res.Applied || !res.State.CanUndo {
		t.Fatalf("locked undo = %#v, err=%v", res, err)
	}

	// 任务结束且物理删除 first 素材（不可逆操作不入栈）：此时该条内容撤销不可恢复，报错同时弹出死项，不阻断下方栈项
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: "UPDATE generation_tasks SET status='failed',finished_at=? WHERE id='active-task'", Args: []any{now},
	}}); err != nil {
		t.Fatal(err)
	}
	if err := f.assets.DeleteAsset(f.ctx, first.ID); err != nil {
		t.Fatal(err)
	}
	depthBefore, _ := f.undo.State(f.ctx, proj.ID)
	res, err = f.undo.Undo(f.ctx, proj.ID)
	if !errors.Is(err, asset.ErrAssetNotFound) || res.Applied || res.State.Depth != depthBefore.Depth-1 {
		t.Fatalf("deleted-asset undo = %#v, err=%v (before=%d)", res, err, depthBefore.Depth)
	}
}

func TestUndoConcurrentMultiProjectRace(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	projA := f.createProject(t, "并发 A")
	projB := f.createProject(t, "并发 B")
	nodeA, err := f.undo.CreateCanvasNode(f.ctx, projA.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	nodeB, err := f.undo.CreateCanvasNode(f.ctx, projB.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	errs := make(chan error, 64)
	run := func(projectID, nodeID string) {
		defer wg.Done()
		for step := range 8 {
			if err := f.undo.UpdateNodePositions(f.ctx, projectID, []project.Position{
				{ID: nodeID, X: float64(step + 1), Y: float64(step * 2), ZIndex: 1},
			}); err != nil {
				errs <- err
				return
			}
			if _, err := f.undo.State(f.ctx, projectID); err != nil {
				errs <- err
				return
			}
			if step%2 == 1 {
				if _, err := f.undo.Undo(f.ctx, projectID); err != nil {
					errs <- err
					return
				}
			}
		}
	}
	wg.Add(2)
	go run(projA.ID, nodeA.Node.ID)
	go run(projB.ID, nodeB.Node.ID)
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
}

func TestUndoDeleteSelectionReportsSkipNoticeWhenPeerDeleted(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "恢复跳过提示")
	src, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "text", 10, 10)
	if err != nil {
		t.Fatal(err)
	}
	dst, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 120, 10)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.undo.AddNodeReference(f.ctx, src.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.DeleteCanvasSelection(f.ctx, proj.ID, []string{dst.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}
	// 通过内部服务直接删除上游节点（模拟不可逆物理清理/CLI 写入，不入撤销栈）
	if _, err := f.projects.DeleteCanvasSelection(f.ctx, proj.ID, []string{src.Node.ID}, nil); err != nil {
		t.Fatal(err)
	}

	res, err := f.undo.Undo(f.ctx, proj.ID)
	if err != nil || !res.Applied || res.Kind != undo.KindDeleteSelection {
		t.Fatalf("undo delete = %#v, err=%v", res, err)
	}
	if res.NoticeCode != undo.NoticeRestoredWithSkipped || res.NoticeParams == nil ||
		*res.NoticeParams != (undo.UndoNoticeParams{SkippedEdges: 1}) {
		t.Fatalf("notice = %q %#v, want restored_with_skipped edges=1", res.NoticeCode, res.NoticeParams)
	}
}

func TestUndoRenameChangeTypeAndTextBody(t *testing.T) {
	t.Parallel()
	f := newUndoFixture(t)
	proj := f.createProject(t, "节点属性撤销")
	cn, err := f.undo.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	originalName := cn.Node.Name

	if _, err := f.undo.RenameNode(f.ctx, cn.Node.ID, "镜头 A"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.ChangeNodeType(f.ctx, cn.Node.ID, "text"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.undo.UpdateTextNodeBody(f.ctx, cn.Node.ID, "第一段正文"); err != nil {
		t.Fatal(err)
	}

	// 1. 撤销文本内容
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindTextBody {
		t.Fatalf("undo text body = %#v, err=%v", res, err)
	}
	if got, _ := f.nodes.GetNode(f.ctx, cn.Node.ID); got.TextBody != "" || got.CurrentAssetID != "" {
		t.Fatalf("after undo text body = %#v", got)
	}

	// 2. 撤销节点类型切换
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindChangeNodeType {
		t.Fatalf("undo type = %#v, err=%v", res, err)
	}
	if got, _ := f.nodes.GetNode(f.ctx, cn.Node.ID); got.Type != "image" || got.Name != "镜头 A" {
		t.Fatalf("after undo type = %#v", got)
	}

	// 3. 撤销节点重命名
	if res, err := f.undo.Undo(f.ctx, proj.ID); err != nil || !res.Applied || res.Kind != undo.KindRenameNode {
		t.Fatalf("undo rename = %#v, err=%v", res, err)
	}
	if got, _ := f.nodes.GetNode(f.ctx, cn.Node.ID); got.Name != originalName || !got.NameIsAuto {
		t.Fatalf("after undo rename = %#v", got)
	}
}

func allMiniMaxUndoModels() []generation.ProviderModelInput {
	entries := []struct{ id, kind string }{
		{"MiniMax-H3", generation.NodeKindVideo}, {"MiniMax-H3-Max", generation.NodeKindVideo},
		{"MiniMax-H3-Lite", generation.NodeKindVideo}, {"MiniMax-H3-Highspeed", generation.NodeKindVideo},
		{"MiniMax-Hailuo-02", generation.NodeKindVideo}, {"MiniMax-Hailuo-2.3", generation.NodeKindVideo},
		{"MiniMax-Hailuo-2.3-Fast", generation.NodeKindVideo},
		{"MiniMax-H3-Image", generation.NodeKindImage}, {"image-01", generation.NodeKindImage},
		{"image-01-live", generation.NodeKindImage},
		{"speech-2.8-turbo", generation.NodeKindAudio}, {"speech-2.8-hd", generation.NodeKindAudio},
		{"speech-2.6-turbo", generation.NodeKindAudio}, {"speech-2.6-hd", generation.NodeKindAudio},
		{"speech-02-turbo", generation.NodeKindAudio}, {"speech-02-hd", generation.NodeKindAudio},
		{"music-3.0", generation.NodeKindAudio}, {"music-2.6", generation.NodeKindAudio},
		{"music-2.5", generation.NodeKindAudio}, {"music-2.0", generation.NodeKindAudio},
		{"MiniMax-M3.1-Flash", generation.NodeKindText}, {"MiniMax-M3", generation.NodeKindText},
	}
	models := make([]generation.ProviderModelInput, 0, len(entries))
	for _, entry := range entries {
		models = append(models, generation.ProviderModelInput{
			ModelID: entry.id, NodeKind: entry.kind, Source: generation.ModelSourceBuiltin, Enabled: true,
		})
	}
	return models
}

func registerUndoRegistry(t *testing.T, catalog *generation.Service, dataDir string) {
	t.Helper()
	if _, err := llm.Register(catalog.Registry(), llm.Options{DataDir: dataDir}); err != nil {
		t.Fatal(err)
	}
	if err := minimax.Register(catalog.Registry(), minimax.Options{DataDir: dataDir}); err != nil {
		t.Fatal(err)
	}
	if err := catalog.Registry().Freeze(); err != nil {
		t.Fatal(err)
	}
	if err := catalog.LoadProviders(); err != nil {
		t.Fatal(err)
	}
}
