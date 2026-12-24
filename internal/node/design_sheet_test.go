package node_test

import (
	"context"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

type fakeDesignSheetStore struct {
	mu     sync.RWMutex
	sheets map[string]node.DesignSheetData
}

func newFakeDesignSheetStore() *fakeDesignSheetStore {
	return &fakeDesignSheetStore{sheets: map[string]node.DesignSheetData{}}
}

func (s *fakeDesignSheetStore) put(sheet node.DesignSheetData) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sheets[sheet.ID] = sheet
}

func (s *fakeDesignSheetStore) delete(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.sheets, id)
}

func (s *fakeDesignSheetStore) authorized(sheet node.DesignSheetData, targetProjectID string) bool {
	if sheet.Scope == "global" {
		return true
	}
	return sheet.Scope == "project" && sheet.ProjectID == targetProjectID
}

func (s *fakeDesignSheetStore) GetAuthorizedDesignSheet(_ context.Context, id, targetProjectID string) (node.DesignSheetData, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	sheet, ok := s.sheets[id]
	if !ok {
		return node.DesignSheetData{}, platform.NewAppError("design_sheet_not_found", nil)
	}
	if !s.authorized(sheet, targetProjectID) {
		return node.DesignSheetData{}, platform.NewAppError("library_scope_mismatch", nil)
	}
	return sheet, nil
}

func (s *fakeDesignSheetStore) GetAuthorizedDesignSheets(_ context.Context, ids []string, targetProjectID string) (map[string]node.DesignSheetData, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make(map[string]node.DesignSheetData, len(ids))
	for _, id := range ids {
		sheet, ok := s.sheets[id]
		if !ok || !s.authorized(sheet, targetProjectID) {
			continue
		}
		out[id] = sheet
	}
	return out, nil
}

func newDesignSheetFixture(t *testing.T) (*configPlanFixture, *fakeDesignSheetStore) {
	t.Helper()
	f := newConfigPlanFixture(t)
	store := newFakeDesignSheetStore()
	f.nodes.AttachDesignSheets(store)
	return f, store
}

func firstProviderID(t *testing.T, f *configPlanFixture, nodeKind, modelID string) string {
	t.Helper()
	models, err := f.catalog.ListModels(f.ctx, nodeKind)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range models {
		if m.ModelID == modelID {
			return m.ProviderID
		}
	}
	t.Fatalf("model %s (%s) not found", modelID, nodeKind)
	return ""
}

func makeDesignSheetImageItem(id string, index int, name string, rec asset.Asset) node.DesignSheetMediaItem {
	return node.DesignSheetMediaItem{
		ID: id, ItemIndex: index, Kind: "image", Name: name, BlobID: rec.BlobID,
		Media: &asset.MediaPreview{Name: name, MIMEType: rec.MIMEType, MediaURL: rec.MediaURL},
	}
}

func makeDesignSheetMediaItem(id string, index int, kind, name, blobID, mime string) node.DesignSheetMediaItem {
	return node.DesignSheetMediaItem{
		ID: id, ItemIndex: index, Kind: kind, Name: name, BlobID: blobID,
		Media: &asset.MediaPreview{Name: name, MIMEType: mime, MediaURL: "/media/" + blobID},
	}
}

func TestDesignSheetHydrationMissingAndPersistenceBoundary(t *testing.T) {
	t.Parallel()
	f, sheets := newDesignSheetFixture(t)
	img1 := f.importImage(t, "front.png")
	img2 := f.importImage(t, "side.png")
	sheets.put(node.DesignSheetData{
		ID: "ds-linxia", Scope: "project", ProjectID: "project",
		Name: "林夏", Description: "银发红瞳",
		Items: []node.DesignSheetMediaItem{
			makeDesignSheetImageItem("i1", 0, "front.png", img1),
			makeDesignSheetImageItem("i2", 1, "side.png", img2),
		},
	})

	imgNode := f.createNode(t, "image")
	providerID := firstProviderID(t, f, "image", "MiniMax-H3-Image")
	cfg, err := f.nodes.GetNodeConfig(f.ctx, imgNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ProviderID = providerID
	cfg.ModelID = "MiniMax-H3-Image"
	cfg.InputMode = "reference"
	cfg.Params = map[string]string{}
	saved, err := f.nodes.SaveNodeConfig(f.ctx, imgNode.ID, cfg)
	if err != nil {
		t.Fatal(err)
	}

	attached, err := f.nodes.AddConfigDesignSheetReference(f.ctx, imgNode.ID, "ds-linxia", saved.Revision)
	if err != nil {
		t.Fatal(err)
	}
	if attached.SlotID == "" || len(attached.Config.References) != 1 {
		t.Fatalf("attached = %+v", attached)
	}
	slot := attached.Config.References[0]
	if slot.Kind != "design_sheet" || slot.DesignSheetID != "ds-linxia" || slot.Role != "reference" {
		t.Fatalf("slot = %+v", slot)
	}
	if slot.DesignSheet == nil || slot.DesignSheet.Missing || slot.DesignSheet.Name != "林夏" || len(slot.DesignSheet.Items) != 2 {
		t.Fatalf("hydrated design sheet = %+v", slot.DesignSheet)
	}

	// Verify persisted JSON never caches mutable name, description, or items.
	rows, err := f.store.Query(f.ctx, "SELECT config FROM node_config WHERE node_id=?", imgNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	rawJSON := rows.Values[0][0].(string)
	for _, forbidden := range []string{"林夏", "银发红瞳", "front.png", "design_sheet\":{"} {
		if strings.Contains(rawJSON, forbidden) {
			t.Fatalf("persisted node_config JSON leaked %q: %s", forbidden, rawJSON)
		}
	}

	// Design sheets must not be indexed in node_config_assets.
	idxRows, err := f.store.Query(f.ctx, "SELECT COUNT(*) FROM node_config_assets WHERE node_id=?", imgNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	if idxRows.Values[0][0].(int64) != 0 {
		t.Fatalf("node_config_assets must exclude design_sheet slots, got %v", idxRows.Values[0][0])
	}

	// Editing the sheet propagates live on next GetNodeConfig.
	sheets.put(node.DesignSheetData{
		ID: "ds-linxia", Scope: "project", ProjectID: "project",
		Name: "林夏・定妆", Description: "短发风衣",
		Items: []node.DesignSheetMediaItem{makeDesignSheetImageItem("i1", 0, "front.png", img1)},
	})
	reloaded, err := f.nodes.GetNodeConfig(f.ctx, imgNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.References[0].DesignSheet.Name != "林夏・定妆" ||
		reloaded.References[0].DesignSheet.Description != "短发风衣" ||
		len(reloaded.References[0].DesignSheet.Items) != 1 {
		t.Fatalf("live reload did not sync: %+v", reloaded.References[0].DesignSheet)
	}

	// Deleting the sheet marks missing without dropping the slot and blocks submit.
	sheets.delete("ds-linxia")
	missingCfg, err := f.nodes.GetNodeConfig(f.ctx, imgNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(missingCfg.References) != 1 || missingCfg.References[0].DesignSheet == nil || !missingCfg.References[0].DesignSheet.Missing {
		t.Fatalf("deleted sheet should retain slot with missing=true: %+v", missingCfg.References)
	}
	if missingCfg.Evaluated.CanSubmit || !hasConfigIssue(missingCfg.Evaluated.SubmitErrors, "design_sheet_missing") {
		t.Fatalf("expected design_sheet_missing submit error, got %+v", missingCfg.Evaluated.SubmitErrors)
	}
	if issue := missingCfg.PromptSlotIssues[attached.SlotID]; issue.Code != "prompt_ref_invalid" || issue.Params["reason"] != "missing_design_sheet" {
		t.Fatalf("expected missing_design_sheet slot issue, got %+v", missingCfg.PromptSlotIssues)
	}
}

func TestDesignSheetCrossModalFilteringDedicatedBlockAndImplicitPrompt(t *testing.T) {
	t.Parallel()
	f, sheets := newDesignSheetFixture(t)
	img1 := f.importImage(t, "c1.png")
	img2 := f.importImage(t, "c2.png")
	sheets.put(node.DesignSheetData{
		ID: "ds-multi", Scope: "global",
		Name: "角色A", Description: "银发红瞳，左眼泪痣",
		Items: []node.DesignSheetMediaItem{
			makeDesignSheetImageItem("i1", 0, "c1.png", img1),
			makeDesignSheetImageItem("i2", 1, "c2.png", img2),
			makeDesignSheetMediaItem("v1", 2, "video", "walk.mp4", "blob-vid", "video/mp4"),
			makeDesignSheetMediaItem("a1", 3, "audio", "voice.wav", "blob-aud", "audio/wav"),
		},
	})
	sheets.put(node.DesignSheetData{
		ID: "ds-desc", Scope: "global",
		Name: "纯描述", Description: "冷峻科幻雨夜氛围",
		Items: []node.DesignSheetMediaItem{},
	})

	// 1. MiniMax-H3-Image reference mode filters to 2 images only, counts 2/16, satisfies prompt_required.
	imgNode := f.createNode(t, "image")
	imgProvider := firstProviderID(t, f, "image", "MiniMax-H3-Image")
	cfg, err := f.nodes.GetNodeConfig(f.ctx, imgNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ProviderID = imgProvider
	cfg.ModelID = "MiniMax-H3-Image"
	cfg.InputMode = "reference"
	cfg.Prompt = []generation.PromptToken{}
	cfg.Params = map[string]string{}
	saved, err := f.nodes.SaveNodeConfig(f.ctx, imgNode.ID, cfg)
	if err != nil {
		t.Fatal(err)
	}
	res, err := f.nodes.AddConfigDesignSheetReference(f.ctx, imgNode.ID, "ds-multi", saved.Revision)
	if err != nil {
		t.Fatal(err)
	}
	ds := res.Config.References[0].DesignSheet
	if !ds.Items[0].Compatible || !ds.Items[1].Compatible || ds.Items[2].Compatible || ds.Items[3].Compatible {
		t.Fatalf("unexpected compatibility flags on H3-Image reference: %+v", ds.Items)
	}
	if res.Config.ReferenceAdmission.MediaUsed != 2 || res.Config.ReferenceAdmission.Kinds["image"].Used != 2 ||
		res.Config.ReferenceAdmission.Kinds["video"].Used != 0 || res.Config.ReferenceAdmission.Kinds["audio"].Used != 0 {
		t.Fatalf("unexpected quota counts: %+v", res.Config.ReferenceAdmission)
	}
	if !res.Config.ReferenceAdmission.DesignSheetAccepted {
		t.Fatalf("expected DesignSheetAccepted=true on H3-Image reference")
	}
	if !res.Config.Evaluated.HasImplicitPromptContent {
		t.Fatalf("expected HasImplicitPromptContent=true when valid sheet has description")
	}
	if !res.Config.Evaluated.CanSubmit {
		t.Fatalf("empty prompt + image+description sheet should satisfy prompt_required, errors=%+v", res.Config.Evaluated.SubmitErrors)
	}

	// 2. MiniMax-H3 omni-reference counts all 4 items; first-frame / first-last-frame block even with description.
	vidNode := f.createNode(t, "video")
	vidProvider := firstProviderID(t, f, "video", "MiniMax-H3")
	vcfg, err := f.nodes.GetNodeConfig(f.ctx, vidNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	vcfg.ProviderID = vidProvider
	vcfg.ModelID = "MiniMax-H3"
	vcfg.InputMode = "omni-reference"
	vcfg.Params = map[string]string{}
	vsaved, err := f.nodes.SaveNodeConfig(f.ctx, vidNode.ID, vcfg)
	if err != nil {
		t.Fatal(err)
	}
	vres, err := f.nodes.AddConfigDesignSheetReference(f.ctx, vidNode.ID, "ds-multi", vsaved.Revision)
	if err != nil {
		t.Fatal(err)
	}
	if vres.Config.ReferenceAdmission.MediaUsed != 4 {
		t.Fatalf("omni-reference MediaUsed = %d, want 4", vres.Config.ReferenceAdmission.MediaUsed)
	}
	for _, modeID := range []string{"first-frame", "first-last-frame"} {
		mode := modeID
		switched, err := f.nodes.UpdateNodeConfig(f.ctx, vidNode.ID, node.NodeConfigPatch{
			ExpectedRevision: &vres.Config.Revision,
			InputMode:        &mode,
		})
		if err != nil {
			t.Fatal(err)
		}
		vres.Config = switched
		if len(switched.References) != 1 {
			t.Fatalf("same-model switch to %s must retain slot: %+v", modeID, switched.References)
		}
		if switched.ReferenceAdmission.DesignSheetAccepted {
			t.Fatalf("mode %s must set DesignSheetAccepted=false", modeID)
		}
		if switched.Evaluated.CanSubmit || !hasConfigIssue(switched.Evaluated.SubmitErrors, "design_sheet_unavailable_in_mode") {
			t.Fatalf("mode %s must reject sheet even with description, errors=%+v", modeID, switched.Evaluated.SubmitErrors)
		}
		if issue := switched.PromptSlotIssues[vres.SlotID]; issue.Params["reason"] != "unavailable_in_mode" {
			t.Fatalf("mode %s slot issue = %+v", modeID, switched.PromptSlotIssues)
		}
		if switched.References[0].Role != "reference" {
			t.Fatalf("design sheet must never steal dedicated image role in %s, got %q", modeID, switched.References[0].Role)
		}
		// Attempting to attach in dedicated mode must also fail atomically.
		_, err = f.nodes.AddConfigDesignSheetReference(f.ctx, vidNode.ID, "ds-desc", switched.Revision)
		if appErrorCode(t, err).Code != "design_sheet_unavailable_in_mode" {
			t.Fatalf("attach in %s err = %v", modeID, err)
		}
	}

	// 3. music-2.5 lyrics must NOT be satisfied by a pure-description design sheet.
	audNode := f.createNode(t, "audio")
	audProvider := firstProviderID(t, f, "audio", "music-2.5")
	acfg, err := f.nodes.GetNodeConfig(f.ctx, audNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	acfg.ProviderID = audProvider
	acfg.ModelID = "music-2.5"
	acfg.InputMode = "music"
	acfg.Params = map[string]string{}
	asaved, err := f.nodes.SaveNodeConfig(f.ctx, audNode.ID, acfg)
	if err != nil {
		t.Fatal(err)
	}
	ares, err := f.nodes.AddConfigDesignSheetReference(f.ctx, audNode.ID, "ds-desc", asaved.Revision)
	if err != nil {
		t.Fatal(err)
	}
	if !ares.Config.Evaluated.HasImplicitPromptContent {
		t.Fatalf("expected HasImplicitPromptContent=true for pure-desc sheet on music-2.5")
	}
	if ares.Config.Evaluated.CanSubmit || !hasConfigIssue(ares.Config.Evaluated.SubmitErrors, "music_lyrics_required_for_model") {
		t.Fatalf("pure-desc sheet must not satisfy music-2.5 lyrics, errors=%+v", ares.Config.Evaluated.SubmitErrors)
	}
}

func TestDesignSheetAllOrNothingOverflowDuplicateAdmissionAndModelSwitch(t *testing.T) {
	t.Parallel()
	f, sheets := newDesignSheetFixture(t)
	vidNode := f.createNode(t, "video")
	vidProvider := firstProviderID(t, f, "video", "MiniMax-H3")
	vcfg, err := f.nodes.GetNodeConfig(f.ctx, vidNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	vcfg.ProviderID = vidProvider
	vcfg.ModelID = "MiniMax-H3"
	vcfg.InputMode = "omni-reference"
	vcfg.Params = map[string]string{}
	// Seed 8 independent image refs (omni-reference image limit is 9, total media limit is 12).
	refs := make([]node.ReferenceSlot, 0, 8)
	for i := 0; i < 8; i++ {
		img := f.importImage(t, "seed.png")
		refs = append(refs, node.ReferenceSlot{Kind: "independent_asset", AssetID: img.ID, Role: "reference"})
	}
	vcfg.References = refs
	saved, err := f.nodes.SaveNodeConfig(f.ctx, vidNode.ID, vcfg)
	if err != nil {
		t.Fatal(err)
	}

	sheets.put(node.DesignSheetData{
		ID: "ds-overflow", Scope: "global", Name: "混合卡",
		Items: []node.DesignSheetMediaItem{
			makeDesignSheetMediaItem("i1", 0, "image", "a.png", "blob-a", "image/png"),
			makeDesignSheetMediaItem("i2", 1, "image", "b.png", "blob-b", "image/png"),
			makeDesignSheetMediaItem("v1", 2, "video", "c.mp4", "blob-c", "video/mp4"),
		},
	})
	sheets.put(node.DesignSheetData{
		ID: "ds-fit", Scope: "global", Name: "单图卡",
		Items: []node.DesignSheetMediaItem{
			makeDesignSheetMediaItem("i3", 0, "image", "fit.png", "blob-fit", "image/png"),
		},
	})

	// Atomic attach rejects overflowing mixed sheet without mutating revision.
	if _, err := f.nodes.AddConfigDesignSheetReference(f.ctx, vidNode.ID, "ds-overflow", saved.Revision); appErrorCode(t, err).Code != "reference_kind_limit_exceeded" {
		t.Fatalf("expected reference_kind_limit_exceeded, got %v", err)
	}

	// Attach fitting single-image sheet (total images now 9/9).
	attached, err := f.nodes.AddConfigDesignSheetReference(f.ctx, vidNode.ID, "ds-fit", saved.Revision)
	if err != nil {
		t.Fatal(err)
	}
	// Duplicate attach rejected.
	if _, err := f.nodes.AddConfigDesignSheetReference(f.ctx, vidNode.ID, "ds-fit", attached.Config.Revision); appErrorCode(t, err).Code != "design_sheet_already_referenced" {
		t.Fatalf("expected design_sheet_already_referenced, got %v", err)
	}
	// PlanNodeConfigEdit rejects duplicate design_sheet_id with the same contract error.
	dupPlanCfg := attached.Config
	dupPlanCfg.References = append(slices.Clone(attached.Config.References), node.ReferenceSlot{
		ID: "slot-dup-ds", Kind: "design_sheet", DesignSheetID: "ds-fit", Role: "reference",
	})
	for _, op := range []string{node.ConfigEditRefreshView, node.ConfigEditSwitchInputMode} {
		req := node.PlanNodeConfigEditRequest{Operation: op, Config: dupPlanCfg}
		if op == node.ConfigEditSwitchInputMode {
			req.TargetModeID = "omni-reference"
		}
		if _, err := f.nodes.PlanNodeConfigEdit(f.ctx, vidNode.ID, req); appErrorCode(t, err).Code != "design_sheet_already_referenced" {
			t.Fatalf("PlanNodeConfigEdit(%s) expected design_sheet_already_referenced, got %v", op, err)
		}
	}
	// Revision conflict rejected.
	if _, err := f.nodes.AddConfigDesignSheetReference(f.ctx, vidNode.ID, "ds-overflow", saved.Revision); appErrorCode(t, err).Code != "config_revision_conflict" {
		t.Fatalf("expected config_revision_conflict, got %v", err)
	}
	// Ordinary reference admission sees the image slot consumed by the design sheet (9/9).
	adm, err := f.nodes.AssessConfigReferenceAdmission(f.ctx, vidNode.ID, node.AssessConfigReferenceAdmissionRequest{
		Config: attached.Config, Kind: "image",
	})
	if err != nil {
		t.Fatal(err)
	}
	if adm.Allowed || adm.ReasonCode != "kind_limit_reached" {
		t.Fatalf("ordinary image admission should see design sheet quota, got %+v", adm)
	}

	// Expanding ds-fit in library to 2 images + 1 video triggers all-or-nothing rejection on the whole SlotID.
	sheets.put(node.DesignSheetData{
		ID: "ds-fit", Scope: "global", Name: "单图卡",
		Items: []node.DesignSheetMediaItem{
			makeDesignSheetMediaItem("i3", 0, "image", "fit.png", "blob-fit", "image/png"),
			makeDesignSheetMediaItem("i4", 1, "image", "fit2.png", "blob-fit2", "image/png"),
			makeDesignSheetMediaItem("v2", 2, "video", "v.mp4", "blob-v2", "video/mp4"),
		},
	})
	overflowView, err := f.nodes.GetNodeConfig(f.ctx, vidNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	if overflowView.Evaluated.CanSubmit || !hasConfigIssue(overflowView.Evaluated.SubmitErrors, "limit_exceeded") {
		t.Fatalf("expected limit_exceeded after library update, got %+v", overflowView.Evaluated.SubmitErrors)
	}
	if issue := overflowView.PromptSlotIssues[attached.SlotID]; issue.Code != "prompt_ref_invalid" || issue.Params["reason"] != "unavailable_in_mode" {
		t.Fatalf("expected whole sheet SlotID red, got %+v", overflowView.PromptSlotIssues)
	}

	// Cross-model switch to Hailuo-02 (no omni-reference) prunes the design sheet slot cleanly.
	hailuoProvider := firstProviderID(t, f, "video", "MiniMax-Hailuo-02")
	hailuoModel := "MiniMax-Hailuo-02"
	switched, err := f.nodes.PlanNodeConfigEdit(f.ctx, vidNode.ID, node.PlanNodeConfigEditRequest{
		Operation:  node.ConfigEditSwitchModel,
		Config:     overflowView,
		ProviderID: hailuoProvider,
		ModelID:    hailuoModel,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, slot := range switched.References {
		if slot.Kind == "design_sheet" {
			t.Fatalf("cross-model switch to Hailuo-02 should prune design_sheet slot, got %+v", switched.References)
		}
	}
	// Cross-model switch to MiniMax-H3-Max (omni-reference) also prunes ds-fit because it overflows 8+2 > 9.
	h3MaxProvider := firstProviderID(t, f, "video", "MiniMax-H3-Max")
	switchedMax, err := f.nodes.PlanNodeConfigEdit(f.ctx, vidNode.ID, node.PlanNodeConfigEditRequest{
		Operation:    node.ConfigEditSwitchModel,
		Config:       overflowView,
		ProviderID:   h3MaxProvider,
		ModelID:      "MiniMax-H3-Max",
		TargetModeID: "omni-reference",
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, slot := range switchedMax.References {
		if slot.Kind == "design_sheet" {
			t.Fatalf("cross-model switch to H3-Max should prune overflowing design_sheet whole, got %+v", switchedMax.References)
		}
	}
}
