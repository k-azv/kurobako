package node_test

import (
	"context"
	"encoding/json"
	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestNodeDraftOrderedImageModeReadViewsAndPersistence(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	ctx := fixture.ctx
	target := fixture.createNode(test, "video")
	imageAsset := fixture.importImage(test, "ordered-read-view.png")
	draft, err := fixture.nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if draft.OrderedImageMode {
		test.Fatalf("default draft ordered image mode = %#v", draft)
	}
	draft.InputMode = "first-last-frame"
	draft.References = []node.ReferenceSlot{{
		Kind: "independent_asset", AssetID: imageAsset.ID, Role: "reference",
	}}
	saved, err := fixture.nodes.SaveNodeDraft(ctx, target.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	if !saved.OrderedImageMode {
		test.Fatalf("saved ordered image mode = %#v", saved)
	}

	rows, err := fixture.store.Query(ctx, "SELECT config FROM node_config WHERE node_id=?", target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		test.Fatalf("stored config rows = %#v", rows.Values)
	}
	raw, ok := rows.Values[0][0].(string)
	if !ok {
		test.Fatalf("stored config type = %T", rows.Values[0][0])
	}
	if strings.Contains(raw, "ordered_image_mode") {
		test.Fatalf("persisted config contains ordered_image_mode: %s", raw)
	}
	persisted := map[string]json.RawMessage{}
	if err := json.Unmarshal([]byte(raw), &persisted); err != nil {
		test.Fatal(err)
	}
	if _, ok := persisted["ordered_image_mode"]; ok {
		test.Fatalf("persisted config key exists: %s", raw)
	}
	reloaded, err := fixture.nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if !reloaded.OrderedImageMode {
		test.Fatalf("reloaded ordered image mode = %#v", reloaded)
	}
	draft = reloaded
	draft.InputMode = "omni-reference"
	notOrdered, err := fixture.nodes.SaveNodeDraft(ctx, target.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	if notOrdered.OrderedImageMode {
		test.Fatalf("omni-reference saved ordered image mode = %#v", notOrdered)
	}
	reloaded, err = fixture.nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if reloaded.OrderedImageMode {
		test.Fatalf("omni-reference reloaded ordered image mode = %#v", reloaded)
	}

	model, err := fixture.catalog.ResolveProviderModel(ctx, draft.ProviderID, draft.ModelID, generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	paramsJSON, err := json.Marshal(generation.DefaultParams(model, "first-last-frame"))
	if err != nil {
		test.Fatal(err)
	}
	blobAsset := importTestBlob(test, fixture.assets, "ordered-saved-prompt.png", 6, 4)
	fixture.nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: "ordered-prompt", Scope: "global", NodeKind: "video",
			ProviderID: draft.ProviderID, ModelID: draft.ModelID,
			InputMode: "first-last-frame", Prompt: "已保存首尾帧",
			ParamsJSON: string(paramsJSON),
			Attachments: []node.SavedPromptAttachmentRecipe{{
				SlotIndex: 0, Role: "first_frame", Kind: "image",
				Name: "首帧", BlobID: blobAsset.BlobID,
			}},
		}, nil
	}))
	promptTarget := fixture.createNode(test, "video")
	appliedPrompt, err := fixture.nodes.ApplySavedPrompt(ctx, promptTarget.ID, 0, "ordered-prompt")
	if err != nil {
		test.Fatal(err)
	}
	if !appliedPrompt.OrderedImageMode {
		test.Fatalf("saved prompt ordered image mode = %#v", appliedPrompt)
	}

	versionTarget := fixture.createNode(test, "video")
	outputID := importVersionVideo(test, fixture.assets, "project")
	if err := fixture.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: outputID, ProjectID: "project",
		ProviderID: draft.ProviderID, ModelID: draft.ModelID,
		InputMode: "first-last-frame", Prompt: "版本首尾帧",
		ParamsJSON: string(paramsJSON),
		Inputs:     []asset.AssetMetadataInput{},
	}); err != nil {
		test.Fatal(err)
	}
	insertVersion(test, fixture.store, versionTarget.ID, "version-1", 1, outputID, 100)
	appliedVersion, err := fixture.nodes.ApplyVersionConfigToDraft(ctx, versionTarget.ID, "version-1", 0)
	if err != nil {
		test.Fatal(err)
	}
	if !appliedVersion.Draft.OrderedImageMode {
		test.Fatalf("version ordered image mode = %#v", appliedVersion.Draft)
	}
}

func TestNodeDraftReferenceAdmissionRefreshesAcrossReadViews(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	ctx := fixture.ctx
	assertImageAdmission := func(label string, admission *node.DraftReferenceAdmission, used, limit int, role string) {
		test.Helper()
		if admission == nil || !admission.Ready {
			test.Fatalf("%s admission = %#v", label, admission)
		}
		imageAdmission := admission.Kinds["image"]
		if !imageAdmission.Accepted || imageAdmission.Used != used ||
			!imageAdmission.HasLimit || imageAdmission.Limit != limit ||
			imageAdmission.DefaultRole != role || imageAdmission.RoleAvailable != (role != "") {
			test.Fatalf("%s image admission = %#v", label, imageAdmission)
		}
	}
	target := fixture.createNode(test, "video")
	initial, err := fixture.nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	assertImageAdmission("initial", initial.ReferenceAdmission, 0, 10, "reference")

	imageAsset := fixture.importImage(test, "admission-read-view.png")
	draft := initial
	draft.InputMode = "first-last-frame"
	draft.Prompt = "准入只读视图"
	draft.References = []node.ReferenceSlot{{
		Kind: "independent_asset", AssetID: imageAsset.ID, Role: "reference",
	}}
	saved, err := fixture.nodes.SaveNodeDraft(ctx, target.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	assertImageAdmission("saved", saved.ReferenceAdmission, 1, 2, "last_frame")
	if !saved.OrderedImageMode || len(saved.References) != 1 || saved.References[0].Role != "first_frame" {
		test.Fatalf("saved ordered draft = %#v", saved)
	}

	rows, err := fixture.store.Query(ctx, "SELECT config FROM node_config WHERE node_id=?", target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		test.Fatalf("stored config rows = %#v", rows.Values)
	}
	raw, ok := rows.Values[0][0].(string)
	if !ok {
		test.Fatalf("stored config type = %T", rows.Values[0][0])
	}
	persisted := map[string]json.RawMessage{}
	if err := json.Unmarshal([]byte(raw), &persisted); err != nil {
		test.Fatal(err)
	}
	if _, ok := persisted["reference_admission"]; ok {
		test.Fatalf("persisted config contains reference_admission: %s", raw)
	}
	if strings.Contains(raw, "reference_admission") {
		test.Fatalf("persisted config mentions reference_admission: %s", raw)
	}

	reloaded, err := fixture.nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	assertImageAdmission("reloaded", reloaded.ReferenceAdmission, 1, 2, "last_frame")

	staleTarget := fixture.createNode(test, "video")
	staleDraft, err := fixture.nodes.GetNodeDraft(ctx, staleTarget.ID)
	if err != nil {
		test.Fatal(err)
	}
	staleDraft.ProviderID = "missing-provider"
	staleDraft.ProviderName = ""
	staleDraft.ModelID = "MiniMax-H3"
	staleSaved, err := fixture.nodes.SaveNodeDraft(ctx, staleTarget.ID, staleDraft)
	if err != nil {
		test.Fatal(err)
	}
	if staleSaved.ReferenceAdmission == nil || staleSaved.ReferenceAdmission.Ready ||
		len(staleSaved.ReferenceAdmission.Kinds) != 0 {
		test.Fatalf("stale provider admission = %#v", staleSaved.ReferenceAdmission)
	}
	staleReloaded, err := fixture.nodes.GetNodeDraft(ctx, staleTarget.ID)
	if err != nil {
		test.Fatal(err)
	}
	if staleReloaded.ReferenceAdmission == nil || staleReloaded.ReferenceAdmission.Ready ||
		len(staleReloaded.ReferenceAdmission.Kinds) != 0 {
		test.Fatalf("reloaded stale provider admission = %#v", staleReloaded.ReferenceAdmission)
	}

	blobAsset := importTestBlob(test, fixture.assets, "admission-saved-prompt.png", 6, 4)
	fixture.nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
		return node.SavedPromptRecipe{
			ID: "admission-prompt", Scope: "global", NodeKind: "video",
			ProviderID: saved.ProviderID, ModelID: saved.ModelID,
			InputMode: "first-last-frame", Prompt: "已保存首帧",
			ParamsJSON: "{}",
			Attachments: []node.SavedPromptAttachmentRecipe{{
				SlotIndex: 0, Role: "first_frame", Kind: "image",
				Name: "首帧", BlobID: blobAsset.BlobID,
			}},
		}, nil
	}))
	promptTarget := fixture.createNode(test, "video")
	appliedPrompt, err := fixture.nodes.ApplySavedPrompt(ctx, promptTarget.ID, 0, "admission-prompt")
	if err != nil {
		test.Fatal(err)
	}
	assertImageAdmission("saved prompt", appliedPrompt.ReferenceAdmission, 1, 2, "last_frame")
	if len(appliedPrompt.References) != 1 || appliedPrompt.References[0].Role != "first_frame" {
		test.Fatalf("saved prompt references = %#v", appliedPrompt.References)
	}

	versionTarget := fixture.createNode(test, "video")
	outputID := importVersionVideo(test, fixture.assets, "project")
	if err := fixture.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: outputID, ProjectID: "project",
		ProviderID: saved.ProviderID, ModelID: saved.ModelID,
		InputMode: "first-last-frame", Prompt: "版本首帧",
		ParamsJSON: "{}",
		Inputs:     []asset.AssetMetadataInput{},
	}); err != nil {
		test.Fatal(err)
	}
	insertVersion(test, fixture.store, versionTarget.ID, "version-admission", 1, outputID, 100)
	appliedVersion, err := fixture.nodes.ApplyVersionConfigToDraft(ctx, versionTarget.ID, "version-admission", 0)
	if err != nil {
		test.Fatal(err)
	}
	assertImageAdmission("version", appliedVersion.Draft.ReferenceAdmission, 0, 2, "first_frame")
}

func TestGetNodeDraftReadsConcurrentlyDuringWriteScope(test *testing.T) {
	ctx := context.Background()
	store, _, _, nodes, _ := newTestNodeStore(test)
	video, err := nodes.CreateNode(ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	entered := make(chan struct{})
	release := make(chan struct{})
	writerDone := make(chan struct{})
	go func() {
		_ = store.WithWrite(ctx, func(context.Context) error {
			close(entered)
			<-release
			return nil
		})
		close(writerDone)
	}()
	<-entered
	result := make(chan error, 1)
	go func() {
		_, readErr := nodes.GetNodeDraft(ctx, video.ID)
		result <- readErr
	}()
	select {
	case readErr := <-result:
		if readErr != nil {
			close(release)
			<-writerDone
			test.Fatal(readErr)
		}
	case <-time.After(2 * time.Second):
		close(release)
		<-writerDone
		test.Fatal("GetNodeDraft blocked while a write scope was active")
	}
	close(release)
	<-writerDone
}

func TestDraftSaveDoesNotCommitWhenViewPreparationFails(test *testing.T) {
	ctx := context.Background()
	dataDir := test.TempDir()
	setupCatalog := generation.New(nil, nil, dataDir)
	provider, err := setupCatalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "视图失败账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}

	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "view-failure.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := append(asset.Migrations(), generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	if _, err = store.Transaction(ctx, []sqlite.Statement{{
		SQL: "ALTER TABLE generation_tasks RENAME TO unavailable_generation_tasks",
	}}); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	catalog := generation.New(store, nil, dataDir)
	nodes := node.New(store, assets, changes, catalog)
	video, err := nodes.CreateNode(ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	draft := node.NodeDraft{
		ProviderID: provider.ID,
		ModelID:    "MiniMax-H3",
		InputMode:  "text-to-video",
		Prompt:     "不得落盘",
		Params:     map[string]string{"duration": "5", "resolution": "768P"},
	}
	if _, err = nodes.SaveNodeDraft(ctx, video.ID, draft); err == nil {
		test.Fatal("save unexpectedly succeeded without generation_tasks")
	}
	rows, err := store.Query(ctx, "SELECT COUNT(*) FROM node_config WHERE node_id=?", video.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 || rows.Values[0][0].(int64) != 0 {
		test.Fatalf("failed view preparation committed a draft: %#v", rows.Values)
	}
}

func TestEmptyNodeReferenceDraftPreservesSlotWithoutWarning(test *testing.T) {
	ctx := context.Background()
	_, _, _, nodes, _ := newTestNodeStore(test)
	source, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	if err = nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.InputMode = "first-frame"
	draft.References[0].Role = "first_frame"
	saved, err := nodes.SaveNodeDraft(ctx, target.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	if saved.Revision != draft.Revision+1 || len(saved.Errors) != 0 || len(saved.Warnings) != 0 {
		test.Fatalf("empty reference draft = %#v", saved)
	}
	if len(saved.References) != 1 || saved.References[0].Role != "first_frame" ||
		saved.References[0].SourceNodeID != source.ID {
		test.Fatalf("empty reference slot = %#v", saved.References)
	}
}

func TestDraftPersistenceAndReferences(test *testing.T) {
	ctx := context.Background()
	databasePath := filepath.Join(test.TempDir(), "draft.db")
	store, err := platform.OpenStore(ctx, databasePath)
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := append(asset.Migrations(), generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	catalog := newTestGeneration(test)
	nodes := node.New(store, assets, changes, catalog)
	source, _ := nodes.CreateNode(ctx, "project", "text")
	target, _ := nodes.CreateNode(ctx, "project", "video")
	if err = nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil || len(draft.References) != 1 {
		test.Fatal(draft, err)
	}
	draft.ModelID = "MiniMax-Hailuo-02"
	draft.Prompt = "镜头缓慢推进"
	draft.InputMode = "text-to-video"
	if _, err = nodes.SaveNodeDraft(ctx, target.ID, draft); err != nil {
		test.Fatal(err)
	}
	if err = store.Close(); err != nil {
		test.Fatal(err)
	}
	reopened, err := platform.OpenStore(ctx, databasePath)
	if err != nil {
		test.Fatal(err)
	}
	defer reopened.Close()
	assets = asset.New(reopened, changes, testMediaServer(test))
	nodes = node.New(reopened, assets, changes, catalog)
	draft, err = nodes.GetNodeDraft(ctx, target.ID)
	if err != nil || draft.InputMode != "text-to-video" || draft.Prompt != "镜头缓慢推进" || len(draft.References) != 1 {
		test.Fatal(draft, err)
	}
	text, _ := assets.CreateText(ctx, "project", "正文")
	draft.References = append(draft.References, node.ReferenceSlot{Kind: "independent_asset", AssetID: text.ID, Role: "reference"})
	if _, err = nodes.SaveNodeDraft(ctx, target.ID, draft); err == nil {
		test.Fatal("text accepted")
	}
}

func TestIndependentMediaSurvivesSourceChanges(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "independent.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := append(asset.Migrations(), generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, newTestGeneration(test))
	assets.RegisterUsageChecker(nodes)
	source, _ := nodes.CreateNode(ctx, "project", "image")
	target, _ := nodes.CreateNode(ctx, "project", "video")
	path := filepath.Join(test.TempDir(), "reference.png")
	if err = os.WriteFile(path, testPNG(test, 11, 5), 0600); err != nil {
		test.Fatal(err)
	}
	original, err := assets.ImportImageFile(ctx, "project", path)
	if err != nil {
		test.Fatal(err)
	}
	replacement, err := assets.ImportImageFile(ctx, "project", path)
	if err != nil {
		test.Fatal(err)
	}
	if _, err = nodes.SetNodeContent(ctx, source.ID, original.ID); err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.InputMode = "first-frame"
	draft.References = []node.ReferenceSlot{{Kind: "independent_asset", AssetID: original.ID, Role: "first_frame"}}
	if _, err = nodes.SaveNodeDraft(ctx, target.ID, draft); err != nil {
		test.Fatal(err)
	}
	if _, err = nodes.SetNodeContent(ctx, source.ID, replacement.ID); err != nil {
		test.Fatal(err)
	}
	if err = nodes.DeleteNode(ctx, source.ID); err != nil {
		test.Fatal(err)
	}
	draft, err = nodes.GetNodeDraft(ctx, target.ID)
	if err != nil || draft.References[0].AssetID != original.ID || draft.References[0].Media == nil {
		test.Fatal(draft, err)
	}
	detail, _ := nodes.GetNode(ctx, target.ID)
	if len(detail.NodeReferences) != 0 {
		test.Fatal(detail)
	}
	if err = assets.DeleteAsset(ctx, original.ID); err == nil || !strings.Contains(err.Error(), target.ID) {
		test.Fatal(err)
	}
	draft.References = []node.ReferenceSlot{}
	if _, err = nodes.SaveNodeDraft(ctx, target.ID, draft); err != nil {
		test.Fatal(err)
	}
	if err = assets.DeleteAsset(ctx, original.ID); err != nil {
		test.Fatal(err)
	}
}

func TestChangeNodeTypeResetsDraftAndPreservesReferences(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "change-type.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := append(asset.Migrations(), generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, newTestGeneration(test))

	source, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	if err = nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	path := filepath.Join(test.TempDir(), "reference.png")
	if err = os.WriteFile(path, testPNG(test, 5, 3), 0o600); err != nil {
		test.Fatal(err)
	}
	image, err := assets.ImportImageFile(ctx, "project", path)
	if err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.Prompt = "旧视频草稿"
	draft.Params["duration"] = "10"
	draft.References = append(draft.References, node.ReferenceSlot{
		Kind: "independent_asset", AssetID: image.ID, Role: "reference",
	})
	if _, err = nodes.SaveNodeDraft(ctx, target.ID, draft); err != nil {
		test.Fatal(err)
	}

	changed, err := nodes.ChangeNodeType(ctx, target.ID, "audio")
	if err != nil {
		test.Fatal(err)
	}
	if changed.Type != "audio" || changed.Draft == nil || changed.Draft.ModelID != "speech-2.8-turbo" || len(changed.DraftAssets) != 0 || len(changed.NodeReferences) != 1 {
		test.Fatalf("changed node = %#v", changed)
	}

	draft, err = nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if draft.ModelID != "speech-2.8-turbo" || draft.InputMode != "tts" || draft.Prompt != "" ||
		draft.Params["voice_id"] != "male-qn-qingse" || draft.Params["speed"] != "1" {
		test.Fatalf("reset draft = %#v", draft)
	}
	if len(draft.References) != 1 || draft.References[0].Kind != "node_reference" ||
		draft.References[0].SourceNodeID != source.ID || draft.References[0].AssetID != "" {
		test.Fatalf("references = %#v", draft.References)
	}
}

func TestTextDraftSupportsPromptAndIndependentImage(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "text-draft.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := append(asset.Migrations(), generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, newTestGeneration(test))

	text, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, text.ID)
	if err != nil {
		test.Fatal(err)
	}
	if draft.ModelID != "MiniMax-M3.1-Flash" || draft.InputMode != "script" {
		test.Fatalf("default text draft = %#v", draft)
	}
	path := filepath.Join(test.TempDir(), "reference.png")
	if err = os.WriteFile(path, testPNG(test, 8, 4), 0o600); err != nil {
		test.Fatal(err)
	}
	image, err := assets.ImportImageFile(ctx, "project", path)
	if err != nil {
		test.Fatal(err)
	}
	draft.Prompt = "扩写第三镜"
	draft.References = []node.ReferenceSlot{{
		Kind: "independent_asset", AssetID: image.ID, Role: "reference",
	}}
	saved, err := nodes.SaveNodeDraft(ctx, text.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	if saved.Prompt != draft.Prompt || len(saved.References) != 1 || saved.References[0].AssetID != image.ID {
		test.Fatalf("saved text draft = %#v", saved)
	}
	if len(saved.Warnings) != 0 {
		test.Fatalf("text draft warnings = %#v", saved.Warnings)
	}
}

func TestGetNodeDraftConcurrentReferenceMutationsKeepConsistentSnapshot(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "draft-snapshot.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := append(asset.Migrations(), generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	if err = store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, testMediaServer(test))
	nodes := node.New(store, assets, changes, newTestGeneration(test))

	source, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}

	done := make(chan struct{})
	errCh := make(chan error, 1)
	go func() {
		defer close(done)
		for range 15 {
			if err := nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
				errCh <- err
				return
			}
			if err := nodes.RemoveNodeReference(ctx, source.ID, target.ID); err != nil {
				errCh <- err
				return
			}
		}
	}()

	for {
		select {
		case <-done:
			select {
			case err := <-errCh:
				test.Fatal(err)
			default:
				return
			}
		default:
			draft, err := nodes.GetNodeDraft(ctx, target.ID)
			if err != nil {
				test.Fatal(err)
			}
			linked := 0
			for _, slot := range draft.References {
				if slot.Kind == "node_reference" && slot.SourceNodeID == source.ID {
					linked++
				}
			}
			wantLinked := draft.Revision % 2
			if linked != wantLinked {
				test.Fatalf("torn draft snapshot: revision=%d has %d linked references, want %d", draft.Revision, linked, wantLinked)
			}
		}
	}
}
