package node_test

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type mediaImportFixture struct {
	ctx     context.Context
	store   *platform.Store
	media   *platform.MediaServer
	assets  *asset.Service
	changes *platform.Changes
	nodes   *node.Service
}

func newMediaImportFixture(t *testing.T) *mediaImportFixture {
	t.Helper()
	return newMediaImportFixtureWithCatalog(t, nil)
}

func newMediaImportFixtureWithCatalog(t *testing.T, catalog *generation.Service) *mediaImportFixture {
	t.Helper()
	store := testkit.OpenStore(t, allNodeMigrations()...)
	media := testkit.NewMediaServer(t)
	changes := testkit.NewChanges(t)
	assets := asset.New(store, changes, media)
	return &mediaImportFixture{
		ctx: context.Background(), store: store, media: media,
		assets: assets, changes: changes,
		nodes: node.New(store, assets, changes, catalog),
	}
}

func (f *mediaImportFixture) writeFile(t *testing.T, name string, data []byte) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func (f *mediaImportFixture) mediaFiles(t *testing.T) []string {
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

func (f *mediaImportFixture) mediaRowCounts(t *testing.T) (blobs, projectAssets int64) {
	t.Helper()
	return testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs"),
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets")
}

func assertNoMediaImportResidue(t *testing.T, f *mediaImportFixture, recorder *testkit.ChangeRecorder) {
	t.Helper()
	blobs, projectAssets := f.mediaRowCounts(t)
	if blobs != 0 || projectAssets != 0 {
		t.Fatalf("residue rows: blobs=%d project_assets=%d", blobs, projectAssets)
	}
	if files := f.mediaFiles(t); len(files) != 0 {
		t.Fatalf("residue media files = %v", files)
	}
	if events := recorder.Snapshot(); len(events) != 0 {
		t.Fatalf("residue changes = %#v", events)
	}
}

func TestFillEmptyNodeFromMediaFileNamesFromArchive(t *testing.T) {
	t.Parallel()
	f := newMediaImportFixture(t)
	target, err := f.nodes.CreateNodeForTest(f.ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	recorder := testkit.NewChangeRecorder(t, f.changes)
	source := f.writeFile(t, "假日照片.png", testkit.PNG(9, 5))

	filled, err := f.nodes.FillEmptyNodeFromMediaFile(f.ctx, target.ID, source)
	if err != nil {
		t.Fatal(err)
	}
	if filled.ID != target.ID || filled.CurrentAssetID == "" || !filled.TypeLocked ||
		filled.Name != "假日照片" || !filled.NameIsAuto ||
		filled.Media == nil || filled.Media.Width != 9 || filled.Media.Height != 5 ||
		filled.Media.Name != "假日照片.png" {
		t.Fatalf("filled = %#v", filled)
	}
	if events := recorder.Snapshot(); len(events) != 2 ||
		events[0].Resource != platform.AssetResource || events[0].ID != filled.CurrentAssetID || events[0].Kind != "created" ||
		events[1].Resource != platform.NodeResource || events[1].ID != target.ID || events[1].Kind != "updated" ||
		events[0].Revision == 0 || events[1].Revision <= events[0].Revision {
		t.Fatalf("changes = %#v", events)
	}
	detail, err := f.nodes.GetNode(f.ctx, target.ID)
	if err != nil || detail.CurrentAssetID != filled.CurrentAssetID || detail.Name != "假日照片" {
		t.Fatalf("stored node = %#v, err=%v", detail, err)
	}
	blobs, projectAssets := f.mediaRowCounts(t)
	if blobs != 1 || projectAssets != 1 {
		t.Fatalf("rows: blobs=%d project_assets=%d", blobs, projectAssets)
	}
	if files := f.mediaFiles(t); len(files) != 1 {
		t.Fatalf("managed files = %v", files)
	}
}

func TestFillEmptyNodeFromMediaReaderUsesFileName(t *testing.T) {
	t.Parallel()
	f := newMediaImportFixture(t)
	target, err := f.nodes.CreateNodeForTest(f.ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	filled, err := f.nodes.FillEmptyNodeFromMediaReader(
		f.ctx, target.ID, "clip.png", "image/png", bytes.NewReader(testkit.PNG(6, 4)))
	if err != nil {
		t.Fatal(err)
	}
	if filled.Name != "clip" || filled.Media == nil || filled.Media.Width != 6 || filled.Media.Height != 4 {
		t.Fatalf("filled = %#v", filled)
	}
}

func TestSetNodeMediaReplacesContentAndKeepsName(t *testing.T) {
	t.Parallel()
	f := newMediaImportFixture(t)
	target, err := f.nodes.CreateNodeForTest(f.ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.RenameNode(f.ctx, target.ID, "海报"); err != nil {
		t.Fatal(err)
	}
	oldAsset := importTestImage(t, f.assets, "project", "旧图.png", 3, 2)
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, target.ID, oldAsset.ID); err != nil {
		t.Fatal(err)
	}
	insertVersion(t, f.store, target.ID, "version-old", 1, oldAsset.ID, 1)
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: "UPDATE nodes SET selected_version_id='version-old' WHERE id=?", Args: []any{target.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	recorder := testkit.NewChangeRecorder(t, f.changes)
	source := f.writeFile(t, "新图.png", testkit.PNG(7, 4))

	result, err := f.nodes.SetNodeMediaFromFile(f.ctx, target.ID, source)
	if err != nil {
		t.Fatal(err)
	}
	if result.PreviousAssetID != oldAsset.ID || result.Node.Name != "海报" || result.Node.NameIsAuto ||
		result.Node.SelectedVersionID != "" || !result.Node.TypeLocked ||
		result.Node.Media == nil || result.Node.Media.Width != 7 || result.Node.CurrentAssetID == oldAsset.ID {
		t.Fatalf("replaced = %#v", result)
	}
	if events := recorder.Snapshot(); len(events) != 2 ||
		events[0].Resource != platform.AssetResource || events[0].ID != result.Node.CurrentAssetID || events[0].Kind != "created" ||
		events[1].Resource != platform.NodeResource || events[1].ID != target.ID || events[1].Kind != "updated" ||
		events[0].Revision == 0 || events[1].Revision <= events[0].Revision {
		t.Fatalf("changes = %#v", events)
	}
	rows, err := f.store.Query(f.ctx,
		"SELECT COALESCE(current_asset_id,''),COALESCE(selected_version_id,''),name,name_is_auto FROM nodes WHERE id=?",
		target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0] != result.Node.CurrentAssetID ||
		rows.Values[0][1] != "" || rows.Values[0][2] != "海报" || rows.Values[0][3] != int64(0) {
		t.Fatalf("stored node = %#v", rows.Values)
	}
	if blobs, projectAssets := f.mediaRowCounts(t); blobs != 2 || projectAssets != 2 {
		t.Fatalf("rows: blobs=%d project_assets=%d", blobs, projectAssets)
	}
}

func TestSetNodeMediaOnEmptyNodeAutoNames(t *testing.T) {
	t.Parallel()
	f := newMediaImportFixture(t)
	target, err := f.nodes.CreateNodeForTest(f.ctx, "project", "video")
	if err != nil {
		t.Fatal(err)
	}
	result, err := f.nodes.SetNodeMediaFromReader(
		f.ctx, target.ID, "片段.mp4", "", bytes.NewReader(cachedTestMP4(t)))
	if err != nil {
		t.Fatal(err)
	}
	if result.PreviousAssetID != "" || result.Node.Name != "片段" || !result.Node.NameIsAuto ||
		result.Node.Media == nil || result.Node.Media.MIMEType != "video/mp4" {
		t.Fatalf("result = %#v", result)
	}
}

func TestNodeMediaImportFailuresLeaveNoResidue(t *testing.T) {
	t.Parallel()
	t.Run("text_node", func(t *testing.T) {
		t.Parallel()
		f := newMediaImportFixture(t)
		target, err := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		if err != nil {
			t.Fatal(err)
		}
		recorder := testkit.NewChangeRecorder(t, f.changes)
		source := f.writeFile(t, "文本节点.png", testkit.PNG(2, 2))
		if _, err := f.nodes.FillEmptyNodeFromMediaFile(f.ctx, target.ID, source); err == nil ||
			appErrorCode(t, err).Code != "node_content_incompatible" {
			t.Fatalf("text node import err = %v", err)
		}
		assertNoMediaImportResidue(t, f, recorder)
	})

	t.Run("incompatible_kind", func(t *testing.T) {
		t.Parallel()
		f := newMediaImportFixture(t)
		target, err := f.nodes.CreateNodeForTest(f.ctx, "project", "audio")
		if err != nil {
			t.Fatal(err)
		}
		recorder := testkit.NewChangeRecorder(t, f.changes)
		if _, err := f.nodes.SetNodeMediaFromReader(
			f.ctx, target.ID, "图片.png", "image/png", bytes.NewReader(testkit.PNG(4, 4))); err == nil ||
			appErrorCode(t, err).Code != "node_content_incompatible" {
			t.Fatalf("incompatible import err = %v", err)
		}
		assertNoMediaImportResidue(t, f, recorder)
	})

	t.Run("non_empty_fill", func(t *testing.T) {
		t.Parallel()
		f := newMediaImportFixture(t)
		target, err := f.nodes.CreateNodeForTest(f.ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		existing := importTestImage(t, f.assets, "project", "既有.png", 3, 3)
		if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, target.ID, existing.ID); err != nil {
			t.Fatal(err)
		}
		recorder := testkit.NewChangeRecorder(t, f.changes)
		source := f.writeFile(t, "不应覆盖.png", testkit.PNG(5, 5))
		if _, err := f.nodes.FillEmptyNodeFromMediaFile(f.ctx, target.ID, source); !errors.Is(err, node.ErrNodeNotEmpty) {
			t.Fatalf("non-empty fill err = %v", err)
		}
		if blobs, projectAssets := f.mediaRowCounts(t); blobs != 1 || projectAssets != 1 {
			t.Fatalf("residue rows: blobs=%d project_assets=%d", blobs, projectAssets)
		}
		if files := f.mediaFiles(t); len(files) != 1 {
			t.Fatalf("residue media files = %v", files)
		}
		if events := recorder.Snapshot(); len(events) != 0 {
			t.Fatalf("residue changes = %#v", events)
		}
	})

	t.Run("locked_node", func(t *testing.T) {
		t.Parallel()
		f := newMediaImportFixture(t)
		target, err := f.nodes.CreateNodeForTest(f.ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at)
				VALUES('running-task','project',?,'image','running','provider','model','mode',1,1)`,
			Args: []any{target.ID},
		}}); err != nil {
			t.Fatal(err)
		}
		recorder := testkit.NewChangeRecorder(t, f.changes)
		source := f.writeFile(t, "锁定.png", testkit.PNG(4, 4))
		if _, err := f.nodes.SetNodeMediaFromFile(f.ctx, target.ID, source); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("locked import err = %v", err)
		}
		assertNoMediaImportResidue(t, f, recorder)
	})

	t.Run("missing_node", func(t *testing.T) {
		t.Parallel()
		f := newMediaImportFixture(t)
		recorder := testkit.NewChangeRecorder(t, f.changes)
		if _, err := f.nodes.SetNodeMediaFromReader(
			f.ctx, "missing", "缺失.png", "image/png", bytes.NewReader(testkit.PNG(2, 2))); err == nil ||
			appErrorCode(t, err).Code != "node_not_found" {
			t.Fatalf("missing node err = %v", err)
		}
		assertNoMediaImportResidue(t, f, recorder)
	})

	t.Run("corrupt_media", func(t *testing.T) {
		t.Parallel()
		f := newMediaImportFixture(t)
		target, err := f.nodes.CreateNodeForTest(f.ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		recorder := testkit.NewChangeRecorder(t, f.changes)
		source := f.writeFile(t, "损坏.png", []byte("not an image"))
		if _, err := f.nodes.SetNodeMediaFromFile(f.ctx, target.ID, source); err == nil {
			t.Fatal("corrupt media accepted")
		}
		assertNoMediaImportResidue(t, f, recorder)
	})

	t.Run("update_rollback_empty_fill", func(t *testing.T) {
		t.Parallel()
		f := newMediaImportFixture(t)
		target, err := f.nodes.CreateNodeForTest(f.ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: `CREATE TRIGGER fail_node_fill_update BEFORE UPDATE ON nodes
				BEGIN SELECT RAISE(ABORT, 'inject node update failure'); END`,
		}}); err != nil {
			t.Fatal(err)
		}
		recorder := testkit.NewChangeRecorder(t, f.changes)
		source := f.writeFile(t, "回滚首填.png", testkit.PNG(6, 4))
		if _, err := f.nodes.FillEmptyNodeFromMediaFile(f.ctx, target.ID, source); err == nil {
			t.Fatal("FillEmptyNodeFromMediaFile succeeded despite update trigger")
		}
		assertNoMediaImportResidue(t, f, recorder)
		got, err := f.nodes.GetNode(f.ctx, target.ID)
		if err != nil || got.CurrentAssetID != "" || got.TypeLocked || got.Name != target.Name || !got.NameIsAuto {
			t.Fatalf("node mutated after rollback = %#v, err=%v", got, err)
		}
	})

	t.Run("update_rollback_replace", func(t *testing.T) {
		t.Parallel()
		f := newMediaImportFixture(t)
		target, err := f.nodes.CreateNodeForTest(f.ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		existing := importTestImage(t, f.assets, "project", "原图.png", 4, 4)
		if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, target.ID, existing.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.nodes.RenameNode(f.ctx, target.ID, "手动主镜头"); err != nil {
			t.Fatal(err)
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: `CREATE TRIGGER fail_node_replace_update BEFORE UPDATE ON nodes
				BEGIN SELECT RAISE(ABORT, 'inject node replace failure'); END`,
		}}); err != nil {
			t.Fatal(err)
		}
		recorder := testkit.NewChangeRecorder(t, f.changes)
		source := f.writeFile(t, "回滚替换.png", testkit.PNG(8, 6))
		if _, err := f.nodes.SetNodeMediaFromFile(f.ctx, target.ID, source); err == nil {
			t.Fatal("SetNodeMediaFromFile succeeded despite update trigger")
		}
		if blobs, projectAssets := f.mediaRowCounts(t); blobs != 1 || projectAssets != 1 {
			t.Fatalf("residue rows after replace rollback: blobs=%d project_assets=%d", blobs, projectAssets)
		}
		if files := f.mediaFiles(t); len(files) != 1 {
			t.Fatalf("residue media files after replace rollback = %v", files)
		}
		if events := recorder.Snapshot(); len(events) != 0 {
			t.Fatalf("residue changes after replace rollback = %#v", events)
		}
		got, err := f.nodes.GetNode(f.ctx, target.ID)
		if err != nil || got.CurrentAssetID != existing.ID || got.Name != "手动主镜头" || got.NameIsAuto {
			t.Fatalf("node mutated after replace rollback = %#v, err=%v", got, err)
		}
	})
}

func TestPrepareNodeFromSavedPromptStatementsDeduplicatesAttachments(t *testing.T) {
	t.Parallel()
	f := newMediaImportFixture(t)
	source := importTestImage(t, f.assets, "source-project", "共享帧.png", 8, 5)
	f.nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: "prompt", Scope: "global", NodeKind: "image",
			ProviderID: "provider", ModelID: "model", InputMode: "reference",
			Prompt: asset.ArchivedPromptTokensFromText("复用提示词"), ParamsJSON: `{"seed":"7"}`,
			Attachments: []node.SavedPromptAttachmentRecipe{
				{SlotIndex: 0, Role: "first_frame", Kind: "image", Name: "首帧", BlobID: source.BlobID},
				{SlotIndex: 1, Role: "last_frame", Kind: "image", Name: "尾帧", BlobID: source.BlobID},
			},
		}, nil
	}))
	recorder := testkit.NewChangeRecorder(t, f.changes)

	created, statements, createdAssetIDs, err := f.nodes.PrepareNodeFromSavedPromptStatements(f.ctx, "target-project", "prompt")
	if err != nil {
		t.Fatal(err)
	}
	if created.Type != "image" || created.Name != "Image 1" || !created.NameIsAuto || created.ProjectID != "target-project" {
		t.Fatalf("created = %#v", created)
	}
	if created.Config == nil || created.Config.Revision != 1 || promptText(created.Config.Prompt) != "复用提示词" ||
		created.Config.Params["seed"] != "7" || len(created.Config.References) != 2 ||
		created.Config.References[0].Role != "first_frame" || created.Config.References[1].Role != "last_frame" ||
		created.Config.References[0].AssetID != created.Config.References[1].AssetID ||
		created.Config.References[0].Media == nil || created.Config.References[0].Media.Width != 8 {
		t.Fatalf("config = %#v", created.Config)
	}
	if len(createdAssetIDs) != 1 || createdAssetIDs[0] != created.Config.References[0].AssetID {
		t.Fatalf("created assets = %v", createdAssetIDs)
	}
	if events := recorder.Snapshot(); len(events) != 0 {
		t.Fatalf("prepare published changes = %#v", events)
	}
	if _, err := f.store.Transaction(f.ctx, statements); err != nil {
		t.Fatal(err)
	}
	rows, err := f.store.Query(f.ctx, "SELECT slot,asset_id FROM node_config_assets WHERE node_id=? ORDER BY slot", created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 2 || rows.Values[0][0] != "reference:0:first_frame" ||
		rows.Values[1][0] != "reference:1:last_frame" || rows.Values[0][1] != rows.Values[1][1] {
		t.Fatalf("stored config assets = %#v", rows.Values)
	}
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets WHERE project_id='target-project'") != 1 ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes") != 1 {
		t.Fatal("saved prompt node was not persisted atomically")
	}
}

func TestPrepareNodeFromSavedPromptStatementsRejectsInvalidInput(t *testing.T) {
	t.Parallel()
	t.Run("no_reader", func(t *testing.T) {
		t.Parallel()
		f := newMediaImportFixture(t)
		if _, _, _, err := f.nodes.PrepareNodeFromSavedPromptStatements(f.ctx, "project", "prompt"); err == nil {
			t.Fatal("prepare succeeded without SavedPromptReader")
		}
		if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes") != 0 {
			t.Fatal("reader failure created nodes")
		}
	})

	t.Run("scope_error", func(t *testing.T) {
		t.Parallel()
		f := newMediaImportFixture(t)
		f.nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
			return node.SavedPromptRecipe{}, errors.New("library: scope mismatch")
		}))
		if _, _, _, err := f.nodes.PrepareNodeFromSavedPromptStatements(f.ctx, "project", "prompt"); err == nil {
			t.Fatal("scope failure accepted")
		}
		if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes") != 0 ||
			testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets") != 0 {
			t.Fatal("scope failure left residue")
		}
	})

	t.Run("invalid_params", func(t *testing.T) {
		t.Parallel()
		f := newMediaImportFixture(t)
		source := importTestImage(t, f.assets, "source-project", "参数.png", 4, 3)
		f.nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
			return node.SavedPromptRecipe{
				ID: "prompt", Scope: "global", NodeKind: "image", Prompt: asset.ArchivedPromptTokensFromText("非法参数"), ParamsJSON: `{"seed":`,
				Attachments: []node.SavedPromptAttachmentRecipe{
					{SlotIndex: 0, Role: "reference", Kind: "image", Name: "附件", BlobID: source.BlobID},
				},
			}, nil
		}))
		if _, _, _, err := f.nodes.PrepareNodeFromSavedPromptStatements(f.ctx, "target-project", "prompt"); err == nil {
			t.Fatal("invalid params accepted")
		}
		if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets WHERE project_id='target-project'") != 0 ||
			testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes") != 0 {
			t.Fatal("invalid params left residue")
		}
	})

	t.Run("invalid_node_kind", func(t *testing.T) {
		t.Parallel()
		f := newMediaImportFixture(t)
		f.nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
			return node.SavedPromptRecipe{ID: "prompt", Scope: "global", NodeKind: "config", ParamsJSON: `{}`}, nil
		}))
		if _, _, _, err := f.nodes.PrepareNodeFromSavedPromptStatements(f.ctx, "project", "prompt"); err == nil ||
			appErrorCode(t, err).Code != "invalid_node_type" {
			t.Fatalf("invalid kind err = %v", err)
		}
	})

	t.Run("deleted_provider_diagnostics", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		catalog := newTestGeneration(t)
		models, err := catalog.ListModels(ctx, "image")
		if err != nil || len(models) == 0 {
			t.Fatalf("models = %d, err=%v", len(models), err)
		}
		model := models[0]
		resolved := catalog.ResolveModelForNode(ctx, model.ProviderID, model.ModelID, "image")
		inputMode := resolved.Capabilities.Modes[0].ID
		if err := catalog.DeleteProvider(ctx, model.ProviderID); err != nil {
			t.Fatal(err)
		}
		f := newMediaImportFixtureWithCatalog(t, catalog)
		f.nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
			return node.SavedPromptRecipe{
				ID: "prompt", Scope: "global", NodeKind: "image",
				ProviderID: model.ProviderID, ModelID: model.ModelID, InputMode: inputMode,
				Prompt: asset.ArchivedPromptTokensFromText("保留的提示词"), ParamsJSON: `{"resolution":"1K"}`,
			}, nil
		}))
		created, _, _, err := f.nodes.PrepareNodeFromSavedPromptStatements(f.ctx, "project", "prompt")
		if err != nil {
			t.Fatal(err)
		}
		if created.Config == nil || created.Config.Evaluated.ModelStatus != node.ModelStatusUnavailable ||
			!hasConfigIssue(created.Config.Evaluated.SubmitErrors, "provider_unavailable") {
			t.Fatalf("diagnostics = %#v", created.Config)
		}
	})
}

func TestPrepareNodeFromPreparedMediaStatementsRejectsForeignProject(t *testing.T) {
	t.Parallel()
	f := newMediaImportFixture(t)
	source := f.writeFile(t, "跨项目.png", testkit.PNG(3, 3))
	prepared, err := f.nodes.PrepareMediaFromFile(f.ctx, "source-project", source)
	if err != nil {
		t.Fatal(err)
	}
	defer prepared.Release()
	if _, _, err := f.nodes.PrepareNodeFromPreparedMediaStatements(f.ctx, "target-project", prepared); err == nil {
		t.Fatal("foreign project media accepted")
	}
	prepared.Release()
	if files := f.mediaFiles(t); len(files) != 0 {
		t.Fatalf("released media remains: %v", files)
	}
}
