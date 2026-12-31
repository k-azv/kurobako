package project_test

import (
	"bytes"
	"context"
	"fmt"
	"math"
	"os"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type savedPromptAdapter struct{ lib *library.Service }

func (a savedPromptAdapter) GetSavedPromptRecipe(ctx context.Context, id, targetProjectID string) (node.SavedPromptRecipe, error) {
	prompt, err := a.lib.GetAuthorizedSavedPrompt(ctx, id, targetProjectID)
	if err != nil {
		return node.SavedPromptRecipe{}, err
	}
	recipe := node.SavedPromptRecipe{
		ID: prompt.ID, Name: prompt.Name, Scope: prompt.Scope, ProjectID: prompt.ProjectID,
		NodeKind: prompt.NodeKind, ProviderID: prompt.ProviderID,
		ModelID: prompt.ModelID, InputMode: prompt.InputMode,
		Prompt: prompt.Prompt, ParamsJSON: prompt.ParamsJSON,
		Attachments: make([]node.SavedPromptAttachmentRecipe, 0, len(prompt.Attachments)),
	}
	for _, attachment := range prompt.Attachments {
		recipe.Attachments = append(recipe.Attachments, node.SavedPromptAttachmentRecipe{
			ID: attachment.ID, SlotIndex: attachment.SlotIndex, Role: attachment.Role,
			Kind: attachment.Kind, Name: attachment.Name, BlobID: attachment.BlobID,
		})
	}
	return recipe, nil
}

func savedPromptStatements(promptID, scope, scopeProjectID, paramsJSON string, attachments []node.SavedPromptAttachmentRecipe) []sqlite.Statement {
	var projectID any
	if scopeProjectID != "" {
		projectID = scopeProjectID
	}
	encodedPrompt, _ := asset.EncodeArchivedPromptTokens(asset.ArchivedPromptTokensFromText("提示词正文"))
	statements := []sqlite.Statement{{
		SQL: `INSERT INTO saved_prompts(
			id,scope,project_id,name,node_kind,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at
		) VALUES(?,?,?,'测试提示词','image','provider','model','reference',?,?,1,1)`,
		Args: []any{promptID, scope, projectID, encodedPrompt, paramsJSON},
	}}
	for _, attachment := range attachments {
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO saved_prompt_attachments(id,saved_prompt_id,slot_index,role,kind,name,blob_id)
				VALUES(?,?,?,?,?,?,?)`,
			Args: []any{
				fmt.Sprintf("%s-attachment-%d", promptID, attachment.SlotIndex), promptID,
				attachment.SlotIndex, attachment.Role, attachment.Kind, attachment.Name, attachment.BlobID,
			},
		})
	}
	return statements
}

func (f *projectFixture) mediaFiles(t *testing.T) []string {
	t.Helper()
	entries, err := os.ReadDir(f.media.Root())
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, len(entries))
	for index, entry := range entries {
		names[index] = entry.Name()
	}
	return names
}

func TestCreateCanvasNodeFromMediaFileAndReader(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	projectRecord, err := f.projects.CreateProject(f.ctx, "画布导入")
	if err != nil {
		t.Fatal(err)
	}
	recorder := testkit.NewChangeRecorder(t, f.changes)

	source := testkit.WritePNG(t, "", "画布照片.png", 12, 7)
	value, err := f.projects.CreateCanvasNodeFromMediaFile(f.ctx, projectRecord.ID, source, 42, 24)
	if err != nil {
		t.Fatal(err)
	}
	if value.X != 42 || value.Y != 24 || value.Width != 224 || value.Height != 126 || value.ZIndex != 1 ||
		value.Node.Type != "image" || !value.Node.TypeLocked || value.Node.Name != "画布照片" ||
		!value.Node.NameIsAuto || value.Node.CurrentAssetID == "" ||
		value.Node.Media == nil || value.Node.Media.Width != 12 || value.Node.Media.Height != 7 {
		t.Fatalf("created canvas node = %#v", value)
	}
	wantChanges := []platform.Change{
		{Resource: platform.AssetResource, ID: value.Node.CurrentAssetID, Kind: "created"},
		{Resource: platform.ProjectResource, ID: projectRecord.ID, Kind: "canvas-updated"},
		{Resource: platform.NodeResource, ID: value.Node.ID, Kind: "created"},
	}
	assertProjectChanges(t, recorder.Snapshot(), wantChanges)
	canvas, err := f.projects.GetCanvas(f.ctx, projectRecord.ID)
	if err != nil || len(canvas.Nodes) != 1 || canvas.Nodes[0].Node.ID != value.Node.ID ||
		canvas.Nodes[0].X != 42 || canvas.Nodes[0].Y != 24 || canvas.Nodes[0].ZIndex != 1 {
		t.Fatalf("canvas = %#v, err=%v", canvas, err)
	}
	summary, err := f.projects.GetProject(f.ctx, projectRecord.ID)
	if err != nil {
		t.Fatal(err)
	}
	assertProjectSummary(t, summary, 1, 1, value.Node.Media.MediaURL, "image")
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs") != 1 ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets") != 1 ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes") != 1 {
		t.Fatal("media node rows missing")
	}
	if files := f.mediaFiles(t); len(files) != 1 {
		t.Fatalf("managed files = %v", files)
	}

	recorder.Reset()
	readerValue, err := f.projects.CreateCanvasNodeFromMediaReader(
		f.ctx, projectRecord.ID, "第二张.png", "image/png", bytes.NewReader(testkit.PNG(4, 3)), 100, 50)
	if err != nil {
		t.Fatal(err)
	}
	if readerValue.ZIndex != 2 || readerValue.Node.Name != "第二张" || readerValue.X != 100 || readerValue.Y != 50 {
		t.Fatalf("reader canvas node = %#v", readerValue)
	}
	if events := recorder.Snapshot(); len(events) != 3 {
		t.Fatalf("reader changes = %#v", events)
	}
}

func TestCreateCanvasNodeFromMediaRejectsInvalidInput(t *testing.T) {
	t.Parallel()
	t.Run("missing_project", func(t *testing.T) {
		t.Parallel()
		f := newProjectFixture(t)
		source := testkit.WritePNG(t, "", "缺失项目.png", 3, 3)
		if _, err := f.projects.CreateCanvasNodeFromMediaFile(f.ctx, "missing", source, 0, 0); err == nil {
			t.Fatal("missing project accepted")
		}
		if files := f.mediaFiles(t); len(files) != 0 {
			t.Fatalf("managed files = %v", files)
		}
	})

	t.Run("invalid_position", func(t *testing.T) {
		t.Parallel()
		f := newProjectFixture(t)
		projectRecord, err := f.projects.CreateProject(f.ctx, "非法坐标")
		if err != nil {
			t.Fatal(err)
		}
		recorder := testkit.NewChangeRecorder(t, f.changes)
		source := testkit.WritePNG(t, "", "非法坐标.png", 3, 3)
		for _, position := range [][2]float64{{math.NaN(), 0}, {0, math.Inf(1)}} {
			if _, err := f.projects.CreateCanvasNodeFromMediaFile(
				f.ctx, projectRecord.ID, source, position[0], position[1]); err == nil {
				t.Fatalf("position %v accepted", position)
			}
		}
		if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs") != 0 ||
			testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes") != 0 {
			t.Fatal("invalid position left residue")
		}
		if files := f.mediaFiles(t); len(files) != 0 {
			t.Fatalf("managed files = %v", files)
		}
		if events := recorder.Snapshot(); len(events) != 0 {
			t.Fatalf("changes = %#v", events)
		}
	})

	t.Run("corrupt_media", func(t *testing.T) {
		t.Parallel()
		f := newProjectFixture(t)
		projectRecord, err := f.projects.CreateProject(f.ctx, "损坏媒体")
		if err != nil {
			t.Fatal(err)
		}
		recorder := testkit.NewChangeRecorder(t, f.changes)
		if _, err := f.projects.CreateCanvasNodeFromMediaReader(
			f.ctx, projectRecord.ID, "损坏.png", "image/png", bytes.NewReader([]byte("not an image")), 0, 0); err == nil {
			t.Fatal("corrupt media accepted")
		}
		if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs") != 0 ||
			testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets") != 0 ||
			testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes") != 0 ||
			testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes") != 0 {
			t.Fatal("corrupt media left residue")
		}
		if files := f.mediaFiles(t); len(files) != 0 {
			t.Fatalf("managed files = %v", files)
		}
		if events := recorder.Snapshot(); len(events) != 0 {
			t.Fatalf("changes = %#v", events)
		}
	})
}

func TestCreateCanvasNodeFromMediaRollsBackWhenLayoutFails(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	projectRecord, err := f.projects.CreateProject(f.ctx, "回滚")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `CREATE TRIGGER reject_canvas_layout BEFORE INSERT ON canvas_nodes
			BEGIN SELECT RAISE(ABORT,'reject layout'); END`,
	}}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := f.store.Transaction(context.Background(), []sqlite.Statement{{
			SQL: "DROP TRIGGER IF EXISTS reject_canvas_layout",
		}}); err != nil {
			t.Errorf("drop trigger: %v", err)
		}
	})
	recorder := testkit.NewChangeRecorder(t, f.changes)
	source := testkit.WritePNG(t, "", "回滚.png", 5, 4)
	if _, err := f.projects.CreateCanvasNodeFromMediaFile(f.ctx, projectRecord.ID, source, 0, 0); err == nil {
		t.Fatal("layout failure did not roll back")
	}
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs") != 0 ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets") != 0 ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes") != 0 ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes") != 0 {
		t.Fatal("rollback left database residue")
	}
	if files := f.mediaFiles(t); len(files) != 0 {
		t.Fatalf("rollback left managed files: %v", files)
	}
	if events := recorder.Snapshot(); len(events) != 0 {
		t.Fatalf("rollback published changes = %#v", events)
	}
}

func TestCreateCanvasNodeFromSavedPromptCreatesConfig(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	f.nodes.AttachSavedPrompts(savedPromptAdapter{lib: f.libraries})
	sourceProject, err := f.projects.CreateProject(f.ctx, "来源项目")
	if err != nil {
		t.Fatal(err)
	}
	source := f.importPNG(t, sourceProject.ID, "共享帧.png", 8, 5)
	targetProject, err := f.projects.CreateProject(f.ctx, "目标项目")
	if err != nil {
		t.Fatal(err)
	}
	attachments := []node.SavedPromptAttachmentRecipe{
		{SlotIndex: 0, Role: "first_frame", Kind: "image", Name: "首帧", BlobID: source.BlobID},
		{SlotIndex: 1, Role: "last_frame", Kind: "image", Name: "尾帧", BlobID: source.BlobID},
	}
	if _, err := f.store.Transaction(f.ctx,
		savedPromptStatements("prompt-ok", "global", "", `{"seed":"7"}`, attachments)); err != nil {
		t.Fatal(err)
	}
	recorder := testkit.NewChangeRecorder(t, f.changes)

	value, err := f.projects.CreateCanvasNodeFromSavedPrompt(f.ctx, targetProject.ID, "prompt-ok", 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	if value.X != 10 || value.Y != 20 || value.ZIndex != 1 || value.Node.Type != "image" ||
		value.Node.Name != "Image 1" || !value.Node.NameIsAuto || value.Node.CurrentAssetID != "" ||
		value.Node.Config == nil || value.Node.Config.Revision != 1 ||
		!generation.PromptTokensEqual(value.Node.Config.Prompt, generation.PromptTokensFromText("提示词正文")) || value.Node.Config.Params["seed"] != "7" ||
		len(value.Node.Config.References) != 2 ||
		value.Node.Config.References[0].Role != "first_frame" ||
		value.Node.Config.References[1].Role != "last_frame" ||
		value.Node.Config.References[0].AssetID != value.Node.Config.References[1].AssetID ||
		value.Node.Config.References[0].Media == nil || value.Node.Config.References[0].Media.Width != 8 {
		t.Fatalf("saved prompt canvas node = %#v", value)
	}
	createdAssetID := value.Node.Config.References[0].AssetID
	wantChanges := []platform.Change{
		{Resource: platform.AssetResource, ID: createdAssetID, Kind: "created"},
		{Resource: platform.ProjectResource, ID: targetProject.ID, Kind: "canvas-updated"},
		{Resource: platform.NodeResource, ID: value.Node.ID, Kind: "created"},
	}
	assertProjectChanges(t, recorder.Snapshot(), wantChanges)
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets WHERE project_id=?", targetProject.ID) != 1 ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes WHERE project_id=?", targetProject.ID) != 1 ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM node_config_assets WHERE node_id=?", value.Node.ID) != 2 ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes WHERE project_id=?", targetProject.ID) != 1 {
		t.Fatal("saved prompt rows missing")
	}
	config, err := f.nodes.GetNodeConfig(f.ctx, value.Node.ID)
	if err != nil || config.Revision != 1 || len(config.References) != 2 || config.References[0].Media == nil {
		t.Fatalf("persisted config = %#v, err=%v", config, err)
	}
	canvas, err := f.projects.GetCanvas(f.ctx, targetProject.ID)
	if err != nil || len(canvas.Nodes) != 1 || canvas.Nodes[0].X != 10 || canvas.Nodes[0].Y != 20 ||
		canvas.Nodes[0].ZIndex != 1 {
		t.Fatalf("canvas = %#v, err=%v", canvas, err)
	}
	summary, err := f.projects.GetProject(f.ctx, targetProject.ID)
	if err != nil {
		t.Fatal(err)
	}
	assertProjectSummary(t, summary, 1, 1, value.Node.Config.References[0].Media.MediaURL, "image")
	if files := f.mediaFiles(t); len(files) != 1 {
		t.Fatalf("managed files = %v", files)
	}
}

func TestCreateCanvasNodeFromSavedPromptRejectsInvalidInput(t *testing.T) {
	t.Parallel()
	t.Run("invalid_position_and_missing_project", func(t *testing.T) {
		t.Parallel()
		f := newProjectFixture(t)
		f.nodes.AttachSavedPrompts(savedPromptAdapter{lib: f.libraries})
		projectRecord, err := f.projects.CreateProject(f.ctx, "非法提示词")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.projects.CreateCanvasNodeFromSavedPrompt(
			f.ctx, projectRecord.ID, "missing-prompt", math.NaN(), 0); err == nil {
			t.Fatal("NaN position accepted")
		}
		if _, err := f.projects.CreateCanvasNodeFromSavedPrompt(
			f.ctx, "missing-project", "missing-prompt", 0, 0); err == nil {
			t.Fatal("missing project accepted")
		}
		if _, err := f.projects.CreateCanvasNodeFromSavedPrompt(
			f.ctx, projectRecord.ID, "missing-prompt", 0, 0); err == nil {
			t.Fatal("missing prompt accepted")
		}
		if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes") != 0 ||
			testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes") != 0 ||
			testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets") != 0 {
			t.Fatal("invalid input left residue")
		}
	})

	t.Run("cross_project_prompt", func(t *testing.T) {
		t.Parallel()
		f := newProjectFixture(t)
		f.nodes.AttachSavedPrompts(savedPromptAdapter{lib: f.libraries})
		sourceProject, err := f.projects.CreateProject(f.ctx, "提示词项目")
		if err != nil {
			t.Fatal(err)
		}
		targetProject, err := f.projects.CreateProject(f.ctx, "目标项目")
		if err != nil {
			t.Fatal(err)
		}
		source := f.importPNG(t, sourceProject.ID, "跨项目.png", 4, 4)
		attachments := []node.SavedPromptAttachmentRecipe{
			{SlotIndex: 0, Role: "reference", Kind: "image", Name: "附件", BlobID: source.BlobID},
		}
		if _, err := f.store.Transaction(f.ctx,
			savedPromptStatements("prompt-scoped", "project", sourceProject.ID, `{}`, attachments)); err != nil {
			t.Fatal(err)
		}
		if _, err := f.projects.CreateCanvasNodeFromSavedPrompt(f.ctx, targetProject.ID, "prompt-scoped", 0, 0); err == nil {
			t.Fatal("cross-project prompt accepted")
		}
		if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets WHERE project_id=?", targetProject.ID) != 0 ||
			testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes WHERE project_id=?", targetProject.ID) != 0 {
			t.Fatal("cross-project prompt left residue")
		}
	})

	t.Run("invalid_params", func(t *testing.T) {
		t.Parallel()
		f := newProjectFixture(t)
		f.nodes.AttachSavedPrompts(savedPromptAdapter{lib: f.libraries})
		projectRecord, err := f.projects.CreateProject(f.ctx, "非法参数")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.store.Transaction(f.ctx,
			savedPromptStatements("prompt-bad-params", "global", "", `{"seed":`, nil)); err != nil {
			t.Fatal(err)
		}
		if _, err := f.projects.CreateCanvasNodeFromSavedPrompt(f.ctx, projectRecord.ID, "prompt-bad-params", 0, 0); err == nil {
			t.Fatal("invalid params accepted")
		}
		if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes") != 0 ||
			testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes") != 0 ||
			testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets") != 0 {
			t.Fatal("invalid params left residue")
		}
	})
}

func TestCreateCanvasNodeFromSavedPromptRollsBackAttachments(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	f.nodes.AttachSavedPrompts(savedPromptAdapter{lib: f.libraries})
	sourceProject, err := f.projects.CreateProject(f.ctx, "附件来源")
	if err != nil {
		t.Fatal(err)
	}
	source := f.importPNG(t, sourceProject.ID, "回滚附件.png", 6, 6)
	targetProject, err := f.projects.CreateProject(f.ctx, "回滚目标")
	if err != nil {
		t.Fatal(err)
	}
	attachments := []node.SavedPromptAttachmentRecipe{
		{SlotIndex: 0, Role: "first_frame", Kind: "image", Name: "首帧", BlobID: source.BlobID},
	}
	if _, err := f.store.Transaction(f.ctx,
		savedPromptStatements("prompt-rollback", "global", "", `{}`, attachments)); err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `CREATE TRIGGER reject_node_config BEFORE INSERT ON node_config
			BEGIN SELECT RAISE(ABORT,'reject config'); END`,
	}}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := f.store.Transaction(context.Background(), []sqlite.Statement{{
			SQL: "DROP TRIGGER IF EXISTS reject_node_config",
		}}); err != nil {
			t.Errorf("drop trigger: %v", err)
		}
	})
	recorder := testkit.NewChangeRecorder(t, f.changes)
	if _, err := f.projects.CreateCanvasNodeFromSavedPrompt(f.ctx, targetProject.ID, "prompt-rollback", 0, 0); err == nil {
		t.Fatal("config config failure did not roll back")
	}
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets WHERE project_id=?", targetProject.ID) != 0 ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes WHERE project_id=?", targetProject.ID) != 0 ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes WHERE project_id=?", targetProject.ID) != 0 ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM node_config_assets") != 0 {
		t.Fatal("rollback left database residue")
	}
	if events := recorder.Snapshot(); len(events) != 0 {
		t.Fatalf("rollback published changes = %#v", events)
	}
}
