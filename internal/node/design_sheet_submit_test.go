package node_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestSubmitNodeTaskDesignSheetExpansionReuseDedupAndMetadataIsolation(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	f := newMiniMaxEnv(t, defaultEngineOptions())
	sheets := newFakeDesignSheetStore()
	f.nodes.AttachDesignSheets(sheets)

	srcProj, err := f.projects.CreateProject(f.ctx, "源项目")
	if err != nil {
		t.Fatal(err)
	}
	dstProj, err := f.projects.CreateProject(f.ctx, "目标项目")
	if err != nil {
		t.Fatal(err)
	}
	p := createMiniMaxProvider(t, f, "设定卡账号", fake.URL(), "ds-key")

	// Media blobs live only in srcProj, simulating a global sheet referenced from dstProj.
	img1 := importTestImage(t, f.assets, srcProj.ID, "front.png", 4, 3)
	img2 := importTestImage(t, f.assets, srcProj.ID, "side.png", 4, 3)
	vid1 := importTestVideoMP4(t, f.assets, srcProj.ID, "walk.mp4")
	sheets.put(node.DesignSheetData{
		ID: "ds-hero", Scope: "global", Name: "林夏", Description: "银发红瞳，深蓝外套",
		Items: []node.DesignSheetMediaItem{
			makeDesignSheetImageItem("i1", 0, "front.png", img1),
			makeDesignSheetImageItem("i2", 1, "side.png", img2),
			makeDesignSheetImageItem("i3", 2, "front-dup.png", img1), // same blob_id: must dedup project_assets insert
			{ID: "v1", ItemIndex: 3, Kind: "video", Name: "walk.mp4", BlobID: vid1.BlobID},
		},
	})
	sheets.put(node.DesignSheetData{
		ID: "ds-style", Scope: "global", Name: "夜景风格", Description: "冷蓝雨夜霓虹",
		Items: []node.DesignSheetMediaItem{
			makeDesignSheetImageItem("i4", 0, "front.png", img1),
		},
	})
	sheets.put(node.DesignSheetData{
		ID: "ds-no-desc", Scope: "global", Name: "无描述卡", Description: "",
		Items: []node.DesignSheetMediaItem{
			makeDesignSheetImageItem("i5", 0, "side.png", img2),
		},
	})

	recorder := testkit.NewChangeRecorder(t, f.changes)
	target, err := f.nodes.CreateNodeForTest(f.ctx, dstProj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	savePromptConfig(t, f, target.ID, p.ID, "MiniMax-H3-Image", "reference", []node.ReferenceSlot{
		{ID: "slot-hero", Kind: "design_sheet", DesignSheetID: "ds-hero", Role: "reference"},
		{ID: "slot-style", Kind: "design_sheet", DesignSheetID: "ds-style", Role: "reference"},
		{ID: "slot-nodesc", Kind: "design_sheet", DesignSheetID: "ds-no-desc", Role: "reference"},
	}, []generation.PromptToken{
		promptRefToken("slot-hero"),
		promptTextToken("站在站台，"),
		promptRefToken("slot-nodesc"),
	})

	beforeAssets := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets WHERE project_id=?", dstProj.ID)
	if beforeAssets != 0 {
		t.Fatalf("expected 0 project assets in dstProj before submit, got %d", beforeAssets)
	}

	recorder.Reset()
	done := submitPromptTask(t, f, target.ID)
	if done.Status != generation.TaskStatusSucceeded {
		t.Fatalf("submit status = %#v", done)
	}

	// Only 2 unique blobs (img1.BlobID, img2.BlobID) should be created in dstProj (not vid1, no dup for front-dup or ds-style).
	if got := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets WHERE project_id=? AND blob_id IN (?,?)", dstProj.ID, img1.BlobID, img2.BlobID); got != 2 {
		t.Fatalf("expected 2 deduplicated reused project_assets, got %d", got)
	}
	assetCreatedCount := 0
	for _, change := range recorder.Snapshot() {
		if change.Resource == platform.AssetResource && change.Kind == "created" {
			assetCreatedCount++
		}
	}
	// 2 reused input assets + 1 generated output asset.
	if assetCreatedCount != 3 {
		t.Fatalf("expected 3 asset created events (2 reused + 1 output), got %d: %+v", assetCreatedCount, recorder.Snapshot())
	}

	req := fake.Requests("/v1/images/edits")[0]
	wantPrompt := "<Picture 1>、<Picture 2>、<Picture 3>（银发红瞳，深蓝外套）站在站台，<Picture 5>\n冷蓝雨夜霓虹"
	if req.JSON["prompt"] != wantPrompt {
		t.Fatalf("compiled prompt = %q, want %q", req.JSON["prompt"], wantPrompt)
	}
	if imgs := req.JSON["images"].([]any); len(imgs) != 5 {
		t.Fatalf("expected 5 compatible images (video filtered out), got %d", len(imgs))
	}

	// Check historical Asset Metadata is completely decoupled from design_sheet_id.
	meta, err := f.assets.GetAssetMetadata(f.ctx, done.OutputAssetID)
	if err != nil || meta == nil {
		t.Fatalf("output metadata missing: %v", err)
	}
	metaJSON, err := json.Marshal(meta)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(metaJSON), "ds-hero") || strings.Contains(string(metaJSON), "design_sheet") {
		t.Fatalf("metadata leaked mutable design_sheet coupling: %s", metaJSON)
	}
	if len(meta.Inputs) != 5 {
		t.Fatalf("metadata inputs = %d, want 5", len(meta.Inputs))
	}

	// Mutating and deleting sheets must not affect historical metadata or version preview.
	sheets.delete("ds-hero")
	sheets.delete("ds-style")
	sheets.delete("ds-no-desc")
	reloadedMeta, err := f.assets.GetAssetMetadata(f.ctx, done.OutputAssetID)
	if err != nil || reloadedMeta == nil || len(reloadedMeta.Inputs) != 5 {
		t.Fatalf("metadata corrupted after deleting sheets: %+v err=%v", reloadedMeta, err)
	}
	versions, err := f.nodes.ListNodeVersions(f.ctx, target.ID)
	if err != nil || len(versions) != 1 {
		t.Fatalf("versions = %+v err=%v", versions, err)
	}
	preview, err := f.nodes.PreviewConfigOverwrite(f.ctx, target.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetVersion, VersionID: versions[0].ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !preview.NeedsConfirm || len(preview.Replaced) != 3 {
		t.Fatalf("overwrite preview should confirm replacing 3 design sheets: %+v", preview)
	}
	for _, item := range preview.Replaced {
		if item.Kind != "design_sheet" || item.Reason != "missing_design_sheet" {
			t.Fatalf("expected deleted design sheet replacement item, got %+v", item)
		}
	}
}

func TestSubmitNodeTaskDesignSheetRollbackAndMusicLyricsSeparation(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(nil, cachedTestAudio(t, ".mp3", "libmp3lame"), nil)
	f := newMiniMaxEnv(t, defaultEngineOptions())
	sheets := newFakeDesignSheetStore()
	f.nodes.AttachDesignSheets(sheets)

	srcProj, err := f.projects.CreateProject(f.ctx, "源")
	if err != nil {
		t.Fatal(err)
	}
	dstProj, err := f.projects.CreateProject(f.ctx, "目标")
	if err != nil {
		t.Fatal(err)
	}
	p := createMiniMaxProvider(t, f, "音乐账号", fake.URL(), "music-key")

	img := importTestImage(t, f.assets, srcProj.ID, "x.png", 4, 3)
	sheets.put(node.DesignSheetData{
		ID: "ds-pure-desc", Scope: "global", Name: "曲风设定", Description: "dreamy synthwave night",
		Items: []node.DesignSheetMediaItem{},
	})
	sheets.put(node.DesignSheetData{
		ID: "ds-img-fail", Scope: "global", Name: "坏卡", Description: "",
		Items: []node.DesignSheetMediaItem{makeDesignSheetImageItem("i1", 0, "x.png", img)},
	})

	// 1. Failing submit (missing music-2.5 lyrics) must leave zero project_assets rows in dstProj.
	audNode, err := f.nodes.CreateNodeForTest(f.ctx, dstProj.ID, "audio")
	if err != nil {
		t.Fatal(err)
	}
	savePromptConfig(t, f, audNode.ID, p.ID, "music-2.5", "music", []node.ReferenceSlot{
		{ID: "slot-desc", Kind: "design_sheet", DesignSheetID: "ds-pure-desc", Role: "reference"},
	}, []generation.PromptToken{})
	if _, err := f.nodes.SubmitNodeTask(f.ctx, audNode.ID); err == nil {
		t.Fatal("expected music-2.5 submit without real lyrics node to fail")
	}
	// Image node failing on quota must also leave zero reused project_assets in dstProj.
	imgNode, err := f.nodes.CreateNodeForTest(f.ctx, dstProj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	overRefs := make([]node.ReferenceSlot, 0, 17)
	for i := 0; i < 16; i++ {
		seed := importTestImage(t, f.assets, dstProj.ID, "s.png", 4, 3)
		overRefs = append(overRefs, node.ReferenceSlot{Kind: "independent_asset", AssetID: seed.ID, Role: "reference"})
	}
	overRefs = append(overRefs, node.ReferenceSlot{ID: "slot-over", Kind: "design_sheet", DesignSheetID: "ds-img-fail", Role: "reference"})
	savePromptConfig(t, f, imgNode.ID, p.ID, "MiniMax-H3-Image", "reference", overRefs, []generation.PromptToken{promptTextToken("hi")})
	if _, err := f.nodes.SubmitNodeTask(f.ctx, imgNode.ID); err == nil {
		t.Fatal("expected overflowing design sheet submit to fail")
	}
	if got := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets WHERE project_id=? AND blob_id=?", dstProj.ID, img.BlobID); got != 0 {
		t.Fatalf("failed submit leaked %d reused project_assets", got)
	}

	// 2. Adding a real unreferenced lyrics text node lets music-2.5 succeed with sheet description as style prompt.
	lyrics, err := f.nodes.CreateNodeForTest(f.ctx, dstProj.ID, "text")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, lyrics.ID, "星河落进窗台"); err != nil {
		t.Fatal(err)
	}
	savePromptConfig(t, f, audNode.ID, p.ID, "music-2.5", "music", []node.ReferenceSlot{
		{ID: "slot-desc", Kind: "design_sheet", DesignSheetID: "ds-pure-desc", Role: "reference"},
		{ID: "slot-lyrics", Kind: "node_reference", SourceNodeID: lyrics.ID, Role: "reference"},
	}, []generation.PromptToken{})
	done := submitPromptTask(t, f, audNode.ID)
	if done.Status != generation.TaskStatusSucceeded {
		t.Fatalf("music submit = %#v", done)
	}
	musicReq := fake.Requests("/v1/music_generation")[0].JSON
	if musicReq["prompt"] != "dreamy synthwave night" || musicReq["lyrics"] != "星河落进窗台" {
		t.Fatalf("music payload = %+v", musicReq)
	}

	// 3. Inline @pure-desc on an image node with empty editor text compiles directly to description text.
	textImg, err := f.nodes.CreateNodeForTest(f.ctx, dstProj.ID, "image")
	if err != nil {
		t.Fatal(err)
	}
	savePromptConfig(t, f, textImg.ID, p.ID, "MiniMax-H3-Image", "text-to-image", []node.ReferenceSlot{
		{ID: "slot-desc", Kind: "design_sheet", DesignSheetID: "ds-pure-desc", Role: "reference"},
	}, []generation.PromptToken{
		promptRefToken("slot-desc"),
	})
	doneImg := submitPromptTask(t, f, textImg.ID)
	if doneImg.Status != generation.TaskStatusSucceeded {
		t.Fatalf("pure-desc text-to-image submit = %#v", doneImg)
	}
	if got := fake.Requests("/v1/images/generations")[0].JSON["prompt"]; got != "dreamy synthwave night" {
		t.Fatalf("pure-desc prompt = %q", got)
	}
}

func TestDesignSheetOverwritePreviewCopyAndDeleteRestore(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	f, sheets := newDesignSheetFixture(t)
	img := f.importImage(t, "hero.png")
	sheets.put(node.DesignSheetData{
		ID: "ds-alive", Scope: "project", ProjectID: "project", Name: "林夏", Description: "银发",
		Items: []node.DesignSheetMediaItem{makeDesignSheetImageItem("i1", 0, "hero.png", img)},
	})
	sheets.put(node.DesignSheetData{
		ID: "ds-gone", Scope: "project", ProjectID: "project", Name: "将删卡", Description: "红裙",
		Items: []node.DesignSheetMediaItem{makeDesignSheetImageItem("i2", 0, "hero.png", img)},
	})

	// 1. Copy/paste retains live sheet with fresh SlotID and skips deleted sheet with orphan fallback label.
	src, err := f.nodes.CreateNodeForTest(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	rawCfg := mustMarshalRawConfig(t, map[string]any{
		"provider_id": "", "model_id": "", "input_mode": "",
		"prompt": []generation.PromptToken{
			{Type: generation.PromptTokenTypeRef, SlotID: "old-alive", FallbackLabel: "旧林夏"},
			{Type: generation.PromptTokenTypeRef, SlotID: "old-gone", FallbackLabel: "旧将删"},
		},
		"params": map[string]string{},
		"references": []node.ReferenceSlot{
			{ID: "old-alive", Kind: "design_sheet", DesignSheetID: "ds-alive", Role: "reference"},
			{ID: "old-gone", Kind: "design_sheet", DesignSheetID: "ds-gone", Role: "reference"},
		},
	})
	sheets.delete("ds-gone")

	prepared := insertCopiedNodes(t, f.store, f.nodes, "project", []node.CopyNodeInput{{
		SourceNodeID: src.ID, Type: "image", Name: "分镜1",
		HasConfig: true, RawConfig: rawCfg,
	}}, "Copy")
	if prepared.SkippedAssetCount != 1 || len(prepared.Nodes) != 1 {
		t.Fatalf("copy result = %+v", prepared)
	}
	copiedCfg := prepared.Nodes[0].Node.Config
	if len(copiedCfg.References) != 1 || copiedCfg.References[0].Kind != "design_sheet" ||
		copiedCfg.References[0].DesignSheetID != "ds-alive" || copiedCfg.References[0].ID == "old-alive" {
		t.Fatalf("copied references = %+v", copiedCfg.References)
	}
	if copiedCfg.Prompt[0].SlotID != copiedCfg.References[0].ID {
		t.Fatalf("alive sheet prompt token not remapped: %+v", copiedCfg.Prompt)
	}
	if copiedCfg.Prompt[1].SlotID == "old-gone" || copiedCfg.Prompt[1].SlotID == copiedCfg.References[0].ID ||
		copiedCfg.Prompt[1].FallbackLabel != "旧将删" {
		t.Fatalf("deleted sheet prompt token should become orphan preserving fallback: %+v", copiedCfg.Prompt[1])
	}

	// 2. RestoreNodesStatements restores live sheet with original SlotID and skips deleted sheet.
	snapLive := node.DeletedNodeSnapshot{
		Node: node.Node{
			ID: "restore-live", ProjectID: "project", Type: "image", Name: "待恢复存活", NextVersionNumber: 1,
			Config: &node.NodeConfig{
				Revision: 1,
				References: []node.ReferenceSlot{
					{ID: "slot-keep", Kind: "design_sheet", DesignSheetID: "ds-alive", Role: "reference"},
					{ID: "slot-drop", Kind: "design_sheet", DesignSheetID: "ds-gone", Role: "reference"},
				},
			},
		},
	}
	var restoreRes node.RestoreNodesResult
	if err := f.store.WithWrite(ctx, func(ctx context.Context) error {
		stmts, res, err := f.nodes.RestoreNodesStatements(ctx, "project", []node.DeletedNodeSnapshot{snapLive}, nil, node.RestoreNodesOptions{})
		if err != nil {
			return err
		}
		restoreRes = res
		_, err = f.store.Transaction(ctx, stmts)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if restoreRes.SkippedAssetCount != 1 || len(restoreRes.RestoredNodeIDs) != 1 {
		t.Fatalf("restore live result = %+v", restoreRes)
	}
	restoredCfg, err := f.nodes.GetNodeConfig(ctx, "restore-live")
	if err != nil {
		t.Fatal(err)
	}
	if len(restoredCfg.References) != 1 || restoredCfg.References[0].ID != "slot-keep" || restoredCfg.References[0].DesignSheetID != "ds-alive" {
		t.Fatalf("restored config = %+v", restoredCfg.References)
	}

	// Node holding ONLY a deleted design sheet behaves like deleted media and returns ErrRestoreMediaDeleted.
	snapOnlyDeleted := node.DeletedNodeSnapshot{
		Node: node.Node{
			ID: "restore-only-deleted", ProjectID: "project", Type: "image", Name: "仅含已删设定卡", NextVersionNumber: 1,
			Config: &node.NodeConfig{
				Revision: 1,
				References: []node.ReferenceSlot{
					{ID: "slot-only-gone", Kind: "design_sheet", DesignSheetID: "ds-gone", Role: "reference"},
				},
			},
		},
	}
	_, _, err = f.nodes.RestoreNodesStatements(ctx, "project", []node.DeletedNodeSnapshot{snapOnlyDeleted}, nil, node.RestoreNodesOptions{})
	if !errors.Is(err, node.ErrRestoreMediaDeleted) {
		t.Fatalf("expected ErrRestoreMediaDeleted for node holding only deleted sheet, got %v", err)
	}

	// 3. Overwrite preview reports live sheet name in Replaced and PromptBefore.
	defaultImg, err := f.nodes.CreateNodeForTest(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	defaultCfg, err := f.nodes.GetNodeConfig(ctx, defaultImg.ID)
	if err != nil {
		t.Fatal(err)
	}
	defaultCfg.References = []node.ReferenceSlot{{ID: "slot-live-ovr", Kind: "design_sheet", DesignSheetID: "ds-alive", Role: "reference"}}
	defaultCfg.Prompt = []generation.PromptToken{{Type: generation.PromptTokenTypeRef, SlotID: "slot-live-ovr", FallbackLabel: "旧名字"}}
	if _, err := f.nodes.SaveNodeConfig(ctx, defaultImg.ID, defaultCfg); err != nil {
		t.Fatal(err)
	}
	// Fake saved prompt to test PreviewConfigOverwrite on a node with default model/params + 1 design sheet.
	f.nodes.AttachSavedPrompts(fakeSavedPromptReader{recipe: node.SavedPromptRecipe{
		ID: "sp-1", Name: "模板", Scope: "project", ProjectID: "project",
		NodeKind: "image", ProviderID: defaultCfg.ProviderID, ModelID: defaultCfg.ModelID,
		InputMode: defaultCfg.InputMode, ParamsJSON: "{}",
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("新模板")},
	}})
	ovrPreview, err := f.nodes.PreviewConfigOverwrite(ctx, defaultImg.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetSavedPrompt, SavedPromptID: "sp-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !ovrPreview.NeedsConfirm || len(ovrPreview.Replaced) != 1 ||
		ovrPreview.Replaced[0].Kind != "design_sheet" || ovrPreview.Replaced[0].Name != "林夏" {
		t.Fatalf("overwrite preview = %+v", ovrPreview)
	}
	if len(ovrPreview.PromptBefore) != 1 || ovrPreview.PromptBefore[0].FallbackLabel != "林夏" {
		t.Fatalf("prompt_before should resolve live sheet name, got %+v", ovrPreview.PromptBefore)
	}
	wireSrc, err := f.nodes.CreateNodeForTest(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(ctx, wireSrc.ID, defaultImg.ID); err != nil {
		t.Fatal(err)
	}
	ovrPreview2, err := f.nodes.PreviewConfigOverwrite(ctx, defaultImg.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetSavedPrompt, SavedPromptID: "sp-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	applied, err := f.nodes.ApplySavedPrompt(ctx, defaultImg.ID, ovrPreview2.Basis.Revision, ovrPreview2.Basis.WireSignature, "sp-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(applied.References) != 1 || applied.References[0].Kind != "node_reference" || applied.References[0].SourceNodeID != wireSrc.ID {
		t.Fatalf("ApplySavedPrompt must replace design_sheet while keeping wire: %+v", applied.References)
	}
}

type fakeSavedPromptReader struct {
	recipe node.SavedPromptRecipe
}

func (r fakeSavedPromptReader) GetSavedPromptRecipe(context.Context, string, string) (node.SavedPromptRecipe, error) {
	return r.recipe, nil
}
