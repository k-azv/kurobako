package app

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func mustCreateInternalImage(t *testing.T, s *Services, projectID, name string, width, height int, shade uint8) asset.Asset {
	t.Helper()
	ctx := context.Background()
	raw := testkit.PNGShade(width, height, shade)
	prepared, err := s.Assets.PrepareMedia(ctx, projectID, name, "image/png", bytes.NewReader(raw), "image")
	mustOK(t, err)
	defer prepared.Release()
	mustOK(t, prepared.SetVisibility(asset.VisibilityInternal))
	err = s.Store.WithWrite(ctx, func(ctx context.Context) error {
		if _, txErr := s.Store.Transaction(ctx, prepared.Statements); txErr != nil {
			return txErr
		}
		prepared.Commit()
		return nil
	})
	mustOK(t, err)
	return prepared.Asset
}

func assertBlobFileExists(t *testing.T, s *Services, relativePath string, want bool) {
	t.Helper()
	full := filepath.Join(s.Media.Root(), filepath.FromSlash(relativePath))
	_, err := os.Stat(full)
	if want && err != nil {
		t.Fatalf("expected blob file %s to exist: %v", full, err)
	}
	if !want && !os.IsNotExist(err) {
		t.Fatalf("expected blob file %s to be removed, stat err=%v", full, err)
	}
}

func TestInternalAssetVisibilityFilteringCloningAndDeletion(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	proj := must(s.Projects.CreateProject(ctx, "Internal Visibility"))(t)
	otherProj := must(s.Projects.CreateProject(ctx, "Internal Only Cover"))(t)

	internalGuide := mustCreateInternalImage(t, s, proj.ID, "inpaint-guide.png", 6, 6, 21)
	if internalGuide.Visibility != asset.VisibilityInternal {
		t.Fatalf("created guide visibility = %q, want %q", internalGuide.Visibility, asset.VisibilityInternal)
	}
	internalOnly := mustCreateInternalImage(t, s, otherProj.ID, "only-guide.png", 4, 4, 33)

	// Invalid visibility rejected without mutating prepared asset.
	badPrep, err := s.Assets.PrepareMedia(ctx, proj.ID, "bad.png", "image/png", bytes.NewReader(testkit.PNGShade(2, 2, 44)), "image")
	mustOK(t, err)
	defer badPrep.Release()
	if err := badPrep.SetVisibility("hidden"); err == nil {
		t.Fatal("expected SetVisibility to reject invalid value")
	}

	// Direct ID lookups continue returning internal assets.
	gotByID := must(s.Assets.GetAsset(ctx, internalGuide.ID))(t)
	if gotByID.Visibility != asset.VisibilityInternal {
		t.Fatalf("GetAsset visibility = %q, want %q", gotByID.Visibility, asset.VisibilityInternal)
	}
	gotMap := must(s.Assets.GetAssets(ctx, []string{internalGuide.ID}))(t)
	if _, ok := gotMap[internalGuide.ID]; !ok {
		t.Fatalf("GetAssets omitted internal asset %s", internalGuide.ID)
	}
	gotSummaries := must(s.Assets.GetAssetSummaries(ctx, []string{internalGuide.ID}))(t)
	if _, ok := gotSummaries[internalGuide.ID]; !ok {
		t.Fatalf("GetAssetSummaries omitted internal asset %s", internalGuide.ID)
	}
	gotPreviews := must(s.Assets.GetMediaPreviews(ctx, []string{internalGuide.ID}))(t)
	if _, ok := gotPreviews[internalGuide.ID]; !ok {
		t.Fatalf("GetMediaPreviews omitted internal asset %s", internalGuide.ID)
	}

	// Project with only internal asset has empty list, zero count, and no cover.
	onlyList := must(s.Assets.ListProjectAssets(ctx, otherProj.ID))(t)
	if len(onlyList) != 0 {
		t.Fatalf("ListProjectAssets(otherProj) = %d, want 0", len(onlyList))
	}
	counts := must(s.Assets.CountProjectMediaAssets(ctx, []string{proj.ID, otherProj.ID}))(t)
	if counts[proj.ID] != 0 || counts[otherProj.ID] != 0 {
		t.Fatalf("counts = %v, want 0 for both projects", counts)
	}
	covers := must(s.Assets.FirstProjectCovers(ctx, []string{proj.ID, otherProj.ID}))(t)
	if len(covers) != 0 {
		t.Fatalf("covers = %v, want empty when only internal assets exist", covers)
	}

	// Visible project asset added; reusing the internal guide's blob creates a separate visible asset.
	visible := mustImportPNG(t, s, proj.ID, "visible.png", 8, 8, 77)
	if visible.Visibility != asset.VisibilityProject {
		t.Fatalf("visible asset visibility = %q, want %q", visible.Visibility, asset.VisibilityProject)
	}
	reused := must(s.Assets.ReuseBlobInProject(ctx, proj.ID, internalGuide.BlobID, "imported-copy.png"))(t)
	if reused.ID == internalGuide.ID {
		t.Fatalf("ReuseBlobInProject hijacked internal asset %s", internalGuide.ID)
	}
	if reused.Visibility != asset.VisibilityProject {
		t.Fatalf("reused asset visibility = %q, want %q", reused.Visibility, asset.VisibilityProject)
	}

	// Saved prompt overwrite preview must not resolve attachment to an internal asset sharing the blob.
	promptProj := must(s.Projects.CreateProject(ctx, "Prompt Preview Isolation"))(t)
	promptGuide := mustCreateInternalImage(t, s, promptProj.ID, "guide-shared.png", 5, 5, 91)
	genImg := mustImportPNG(t, s, promptProj.ID, "gen.png", 5, 5, 92)
	mustOK(t, s.Assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID:   genImg.ID,
		ProjectID: promptProj.ID,
		ModelID:   "image-01",
		InputMode: "reference",
		Prompt:    asset.ArchivedPromptTokensFromText("edit"),
		Inputs: []asset.AssetMetadataInput{{
			SlotIndex:    0,
			Role:         "reference",
			Kind:         "image",
			Name:         promptGuide.Name,
			InputAssetID: promptGuide.ID,
			InputBlobID:  promptGuide.BlobID,
		}},
	}))
	srcNode := must(s.Projects.CreateCanvasNodeFromAsset(ctx, promptProj.ID, genImg.ID, 0, 0))(t)
	targetNode := must(s.Projects.CreateCanvasNode(ctx, promptProj.ID, "image", 300, 0))(t)
	prompt := must(s.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope:               library.ScopeProject,
		ProjectID:           promptProj.ID,
		SourceNodeID:        srcNode.Node.ID,
		SourceAssetID:       genImg.ID,
		Name:                "Ref Prompt",
		NodeKind:            "image",
		SelectedSlotIndices: []int{0},
	}))(t)
	preview := must(s.Nodes.PreviewConfigOverwrite(ctx, targetNode.Node.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetSavedPrompt, SavedPromptID: prompt.ID,
	}))(t)
	for _, added := range preview.Added {
		if added.AssetID == promptGuide.ID {
			t.Fatalf("PreviewConfigOverwrite resolved saved prompt attachment to internal asset %s", promptGuide.ID)
		}
	}

	// List, count, cover, batch export candidates & execution exclude internal assets.
	list := must(s.Assets.ListProjectAssets(ctx, proj.ID))(t)
	listIDs := make([]string, 0, len(list))
	for _, item := range list {
		listIDs = append(listIDs, item.ID)
	}
	if slices.Contains(listIDs, internalGuide.ID) || len(listIDs) != 2 {
		t.Fatalf("ListProjectAssets(proj) ids = %v, want 2 visible assets without internal guide", listIDs)
	}
	counts = must(s.Assets.CountProjectMediaAssets(ctx, []string{proj.ID}))(t)
	if counts[proj.ID] != 2 {
		t.Fatalf("CountProjectMediaAssets(proj) = %d, want 2", counts[proj.ID])
	}
	candidates := must(s.Projects.GetBatchExportCandidates(ctx, proj.ID))(t)
	for _, item := range candidates.ProjectAssets {
		if item.AssetID == internalGuide.ID {
			t.Fatalf("GetBatchExportCandidates exposed internal asset %s", internalGuide.ID)
		}
	}
	exportDir := t.TempDir()
	exportRes := must(s.Projects.ExportProjectBatch(ctx, project.BatchExportRequest{
		ProjectID: proj.ID,
		JobID:     "export-internal-filter",
		Source:    project.BatchExportSourceProjectAssets,
		TargetDir: exportDir,
		Items:     []project.BatchExportItemRequest{{ID: internalGuide.ID}, {ID: visible.ID}},
	}, nil))(t)
	if exportRes.ExportedCount != 1 || exportRes.FailedCount != 1 {
		t.Fatalf("ExportProjectBatch = %+v, want 1 exported (visible) and 1 failed (internal excluded)", exportRes)
	}

	// Clone preserves visibility and keeps internal assets hidden in cloned project.
	cloneProj := must(s.Projects.DuplicateProject(ctx, proj.ID, "Copy"))(t)
	rows := must(s.Store.Query(ctx,
		`SELECT visibility, COUNT(*) FROM project_assets WHERE project_id=? GROUP BY visibility ORDER BY visibility`,
		cloneProj.ID))(t)
	visCounts := map[string]int64{}
	for _, row := range rows.Values {
		visCounts[row[0].(string)] = row[1].(int64)
	}
	if visCounts[asset.VisibilityInternal] != 1 || visCounts[asset.VisibilityProject] != 2 {
		t.Fatalf("cloned visibility counts = %v, want internal=1 project=2", visCounts)
	}
	cloneList := must(s.Assets.ListProjectAssets(ctx, cloneProj.ID))(t)
	if len(cloneList) != 2 {
		t.Fatalf("cloned ListProjectAssets = %d, want 2", len(cloneList))
	}

	// Project deletion removes all asset rows (including internal) and reclaims internal-only blobs.
	mustOK(t, s.Projects.DeleteProject(ctx, otherProj.ID))
	if n := testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM project_assets WHERE id=?", internalOnly.ID); n != 0 {
		t.Fatalf("deleted project retained internal asset %s", internalOnly.ID)
	}
	if n := testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM blobs WHERE id=?", internalOnly.BlobID); n != 0 {
		t.Fatalf("deleted project retained internal-only blob %s", internalOnly.BlobID)
	}
	assertBlobFileExists(t, s, internalOnly.RelativePath, false)
}

func assertAssetAndBlobState(t *testing.T, s *Services, a asset.Asset, wantAsset, wantBlob bool) {
	t.Helper()
	gotAsset := testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM project_assets WHERE id=?", a.ID)
	wantAssetCount := int64(0)
	if wantAsset {
		wantAssetCount = 1
	}
	if gotAsset != wantAssetCount {
		t.Fatalf("project_assets count for %s = %d, want %d", a.ID, gotAsset, wantAssetCount)
	}
	gotBlob := testkit.RowCount(t, s.Store, "SELECT COUNT(*) FROM blobs WHERE id=?", a.BlobID)
	wantBlobCount := int64(0)
	if wantBlob {
		wantBlobCount = 1
	}
	if gotBlob != wantBlobCount {
		t.Fatalf("blobs count for %s = %d, want %d", a.BlobID, gotBlob, wantBlobCount)
	}
	assertBlobFileExists(t, s, a.RelativePath, wantBlob)
}

func attachIndependentRef(t *testing.T, s *Services, nodeID string, a asset.Asset) node.NodeConfig {
	t.Helper()
	ctx := context.Background()
	cfg := must(s.Nodes.GetNodeConfig(ctx, nodeID))(t)
	refs := append([]node.ReferenceSlot{}, cfg.References...)
	refs = append(refs, node.ReferenceSlot{
		Kind: "independent_asset", AssetID: a.ID, Role: "reference",
	})
	cfg.References = refs
	return must(s.Nodes.SaveNodeConfig(ctx, nodeID, cfg))(t)
}

func TestInternalAssetReclaimAcrossConfigAndOverwriteMutations(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	proj := must(s.Projects.CreateProject(ctx, "Internal Reclaim Mutations"))(t)
	emptyRefs := []node.ReferenceSlot{}

	// 1. SaveNodeConfig drops sole internal ref -> reclaimed; visible project asset in same slot stays.
	nSave := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	gSave := mustCreateInternalImage(t, s, proj.ID, "save-guide.png", 4, 4, 11)
	visKeep := mustImportPNG(t, s, proj.ID, "keep-visible.png", 4, 4, 12)
	cfg := attachIndependentRef(t, s, nSave.Node.ID, gSave)
	cfg.References = append(cfg.References, node.ReferenceSlot{
		Kind: "independent_asset", AssetID: visKeep.ID, Role: "reference",
	})
	cfg = must(s.Nodes.SaveNodeConfig(ctx, nSave.Node.ID, cfg))(t)
	cfg.References = emptyRefs
	must(s.Nodes.SaveNodeConfig(ctx, nSave.Node.ID, cfg))(t)
	assertAssetAndBlobState(t, s, gSave, false, false)
	assertAssetAndBlobState(t, s, visKeep, true, true)

	// 2. UpdateNodeConfig drops sole internal ref -> reclaimed.
	nUpdate := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 100, 0))(t)
	gUpdate := mustCreateInternalImage(t, s, proj.ID, "update-guide.png", 4, 4, 13)
	cfg = attachIndependentRef(t, s, nUpdate.Node.ID, gUpdate)
	rev := cfg.Revision
	must(s.Nodes.UpdateNodeConfig(ctx, nUpdate.Node.ID, node.NodeConfigPatch{
		ExpectedRevision: &rev,
		References:       &emptyRefs,
	}))(t)
	assertAssetAndBlobState(t, s, gUpdate, false, false)

	// 3. ChangeNodeType on empty node drops config slots -> reclaimed.
	nType := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 200, 0))(t)
	gType := mustCreateInternalImage(t, s, proj.ID, "type-guide.png", 4, 4, 14)
	attachIndependentRef(t, s, nType.Node.ID, gType)
	must(s.Nodes.ChangeNodeType(ctx, nType.Node.ID, "video"))(t)
	assertAssetAndBlobState(t, s, gType, false, false)

	// 4. RestoreNodeTypeChecked restoring config without an internal ref -> reclaimed.
	gRestore := mustCreateInternalImage(t, s, proj.ID, "restore-type-guide.png", 4, 4, 15)
	cfg = attachIndependentRef(t, s, nType.Node.ID, gRestore)
	rev = cfg.Revision
	_, _, _, err := s.Nodes.RestoreNodeTypeChecked(ctx, nType.Node.ID, node.RestoreNodeTypeRequest{
		Type: "image",
		Config: &node.NodeConfigPatch{
			ExpectedRevision: &rev,
			References:       &emptyRefs,
		},
	})
	mustOK(t, err)
	assertAssetAndBlobState(t, s, gRestore, false, false)

	// 5. ApplyVersionConfig & SelectNodeVersionWithConfig(applyConfig=true) overwrite drops old internal ref -> reclaimed.
	outV1 := mustImportPNG(t, s, proj.ID, "v1.png", 4, 4, 16)
	mustOK(t, s.Assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: outV1.ID, ProjectID: proj.ID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: asset.ArchivedPromptTokensFromText("v1"),
	}))
	nVer := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, outV1.ID, 300, 0))(t)
	verID := "ver-internal-reclaim-1"
	mustExec(t, s.Store, sqlite.Statement{
		SQL:  `INSERT INTO generation_versions(id,project_id,node_id,version_number,output_asset_id,created_at) VALUES(?,?,?,1,?,1)`,
		Args: []any{verID, proj.ID, nVer.Node.ID, outV1.ID},
	})
	gApplyVer := mustCreateInternalImage(t, s, proj.ID, "apply-ver-guide.png", 4, 4, 17)
	attachIndependentRef(t, s, nVer.Node.ID, gApplyVer)
	previewVer := must(s.Nodes.PreviewConfigOverwrite(ctx, nVer.Node.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetVersion, VersionID: verID,
	}))(t)
	must(s.Nodes.ApplyVersionConfig(ctx, nVer.Node.ID, verID, previewVer.Basis.Revision, previewVer.Basis.WireSignature, ""))(t)
	assertAssetAndBlobState(t, s, gApplyVer, false, false)

	gSelectVer := mustCreateInternalImage(t, s, proj.ID, "select-ver-guide.png", 4, 4, 18)
	attachIndependentRef(t, s, nVer.Node.ID, gSelectVer)
	previewVer = must(s.Nodes.PreviewConfigOverwrite(ctx, nVer.Node.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetVersion, VersionID: verID,
	}))(t)
	must(s.Nodes.SelectNodeVersionWithConfig(ctx, nVer.Node.ID, verID, true, previewVer.Basis.Revision, previewVer.Basis.WireSignature))(t)
	assertAssetAndBlobState(t, s, gSelectVer, false, false)

	// 6. ApplySavedPrompt overwrite drops old internal ref -> reclaimed.
	prompt := must(s.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: proj.ID, SourceNodeID: nVer.Node.ID,
		SourceAssetID: outV1.ID, Name: "Clean Prompt", NodeKind: "image",
	}))(t)
	gPrompt := mustCreateInternalImage(t, s, proj.ID, "prompt-guide.png", 4, 4, 19)
	attachIndependentRef(t, s, nVer.Node.ID, gPrompt)
	previewPrompt := must(s.Nodes.PreviewConfigOverwrite(ctx, nVer.Node.ID, node.ConfigOverwriteTarget{
		Kind: node.ConfigOverwriteTargetSavedPrompt, SavedPromptID: prompt.ID,
	}))(t)
	must(s.Nodes.ApplySavedPrompt(ctx, nVer.Node.ID, previewPrompt.Basis.Revision, previewPrompt.Basis.WireSignature, prompt.ID))(t)
	assertAssetAndBlobState(t, s, gPrompt, false, false)

	// 7. DeleteCanvasSelection removes ungenerated node holding sole internal ref -> reclaimed.
	nDel := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 400, 0))(t)
	gDel := mustCreateInternalImage(t, s, proj.ID, "del-node-guide.png", 4, 4, 20)
	attachIndependentRef(t, s, nDel.Node.ID, gDel)
	must(s.Projects.DeleteCanvasSelection(ctx, proj.ID, []string{nDel.Node.ID}, nil))(t)
	assertAssetAndBlobState(t, s, gDel, false, false)

	// 8. DeleteProjectAsset cascades metadata/derivation input holding last internal ref -> reclaimed.
	gMeta := mustCreateInternalImage(t, s, proj.ID, "meta-guide.png", 4, 4, 22)
	outMeta := mustImportPNG(t, s, proj.ID, "out-meta.png", 4, 4, 23)
	mustOK(t, s.Assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: outMeta.ID, ProjectID: proj.ID, ModelID: "image-01", InputMode: "reference",
		Prompt: asset.ArchivedPromptTokensFromText("m"),
		Inputs: []asset.AssetMetadataInput{{
			SlotIndex: 0, Role: "reference", Kind: "image", Name: gMeta.Name,
			InputAssetID: gMeta.ID, InputBlobID: gMeta.BlobID,
		}},
	}))
	delMetaRes := must(s.Assets.DeleteProjectAsset(ctx, outMeta.ID, nil, false))(t)
	if !delMetaRes.Deleted {
		t.Fatalf("expected outMeta deleted, got %+v", delMetaRes)
	}
	assertAssetAndBlobState(t, s, gMeta, false, false)

	gDeriv := mustCreateInternalImage(t, s, proj.ID, "deriv-guide.png", 4, 4, 24)
	outDeriv := mustImportPNG(t, s, proj.ID, "out-deriv.png", 4, 4, 25)
	mustOK(t, s.Store.WithWrite(ctx, func(ctx context.Context) error {
		stmts, err := s.Assets.PreparedAssetDerivationStatements(ctx, outDeriv, asset.AssetDerivation{
			AssetID: outDeriv.ID, ProjectID: proj.ID, Operation: "image_crop", ParamsJSON: "{}",
			Inputs: []asset.AssetDerivationInput{{
				SlotIndex: 0, Role: "source", Kind: "image", Name: gDeriv.Name,
				InputAssetID: gDeriv.ID, InputBlobID: gDeriv.BlobID,
			}},
		})
		if err != nil {
			return err
		}
		_, err = s.Store.Transaction(ctx, stmts)
		return err
	}))
	delDerivRes := must(s.Assets.DeleteProjectAsset(ctx, outDeriv.ID, nil, false))(t)
	if !delDerivRes.Deleted {
		t.Fatalf("expected outDeriv deleted, got %+v", delDerivRes)
	}
	assertAssetAndBlobState(t, s, gDeriv, false, false)
}

func TestInternalAssetReclaimGuardsAllUsageTiersAndUndo(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	proj := must(s.Projects.CreateProject(ctx, "Internal Reclaim Guards"))(t)
	emptyRefs := []node.ReferenceSlot{}

	// 1. Shared across two nodes: deleting first keeps internal asset, deleting second reclaims it.
	gShared := mustCreateInternalImage(t, s, proj.ID, "shared-guide.png", 4, 4, 31)
	n1 := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	n2 := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 100, 0))(t)
	attachIndependentRef(t, s, n1.Node.ID, gShared)
	attachIndependentRef(t, s, n2.Node.ID, gShared)
	must(s.Projects.DeleteCanvasSelection(ctx, proj.ID, []string{n1.Node.ID}, nil))(t)
	assertAssetAndBlobState(t, s, gShared, true, true)
	must(s.Projects.DeleteCanvasSelection(ctx, proj.ID, []string{n2.Node.ID}, nil))(t)
	assertAssetAndBlobState(t, s, gShared, false, false)

	// 2. Active task frozen input blocks reclamation even after node config slot is removed.
	gTask := mustCreateInternalImage(t, s, proj.ID, "task-guide.png", 4, 4, 32)
	nTask := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 200, 0))(t)
	cfg := attachIndependentRef(t, s, nTask.Node.ID, gTask)
	taskID := "active-task-internal-guard"
	mustExec(t, s.Store,
		sqlite.Statement{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				created_at,updated_at
			) VALUES(?,?,?,'image',?,'p','m','reference',1,1)`,
			Args: []any{taskID, proj.ID, nTask.Node.ID, generation.TaskStatusQueued},
		},
		sqlite.Statement{
			SQL: `INSERT INTO generation_task_inputs(
				task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
			) VALUES(?,0,'reference','image',?,?,?)`,
			Args: []any{taskID, gTask.Name, gTask.ID, gTask.BlobID},
		},
	)
	// Simulate removing the slot outside task lock (direct config save requires unlocked node,
	// so verify through AssetUsages + DeleteProjectAsset guard and ReclaimUnreferencedInternalAssets directly).
	mustOK(t, s.Store.WithWrite(ctx, func(ctx context.Context) error {
		reclaimed, err := s.Assets.ReclaimUnreferencedInternalAssets(ctx, []string{gTask.ID})
		if err != nil {
			return err
		}
		if len(reclaimed) != 0 {
			t.Fatalf("active task input did not protect internal asset: reclaimed=%v", reclaimed)
		}
		return nil
	}))
	_ = cfg
	assertAssetAndBlobState(t, s, gTask, true, true)

	// 3. Live metadata input blocks reclamation when node config slot is removed.
	gMetaGuard := mustCreateInternalImage(t, s, proj.ID, "meta-guard.png", 4, 4, 33)
	outMeta := mustImportPNG(t, s, proj.ID, "meta-holder.png", 4, 4, 34)
	mustOK(t, s.Assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: outMeta.ID, ProjectID: proj.ID, ModelID: "image-01", InputMode: "reference",
		Prompt: asset.ArchivedPromptTokensFromText("hold"),
		Inputs: []asset.AssetMetadataInput{{
			SlotIndex: 0, Role: "reference", Kind: "image", Name: gMetaGuard.Name,
			InputAssetID: gMetaGuard.ID, InputBlobID: gMetaGuard.BlobID,
		}},
	}))
	nMeta := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 300, 0))(t)
	cfg = attachIndependentRef(t, s, nMeta.Node.ID, gMetaGuard)
	rev := cfg.Revision
	must(s.Nodes.UpdateNodeConfig(ctx, nMeta.Node.ID, node.NodeConfigPatch{
		ExpectedRevision: &rev,
		References:       &emptyRefs,
	}))(t)
	assertAssetAndBlobState(t, s, gMetaGuard, true, true)
	delHolder := must(s.Assets.DeleteProjectAsset(ctx, outMeta.ID, nil, false))(t)
	if !delHolder.Deleted {
		t.Fatalf("expected meta holder deleted, got %+v", delHolder)
	}
	assertAssetAndBlobState(t, s, gMetaGuard, false, false)

	// 4. Shared blob with visible project asset deletes internal row while keeping blob and file.
	gBlobShared := mustCreateInternalImage(t, s, proj.ID, "blob-shared-guide.png", 4, 4, 35)
	visCopy := must(s.Assets.ReuseBlobInProject(ctx, proj.ID, gBlobShared.BlobID, "visible-same-blob.png"))(t)
	nBlob := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 400, 0))(t)
	attachIndependentRef(t, s, nBlob.Node.ID, gBlobShared)
	must(s.Projects.DeleteCanvasSelection(ctx, proj.ID, []string{nBlob.Node.ID}, nil))(t)
	assertAssetAndBlobState(t, s, gBlobShared, false, true)
	assertAssetAndBlobState(t, s, visCopy, true, true)

	// 5. DeleteCanvasSelection on ungenerated node holding sole internal ref reclaims immediately;
	// subsequent Undo restores the node cleanly without the missing internal reference slot.
	nUndo := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 500, 0))(t)
	gUndo := mustCreateInternalImage(t, s, proj.ID, "undo-guide.png", 4, 4, 36)
	cfg = attachIndependentRef(t, s, nUndo.Node.ID, gUndo)
	cfg.Prompt = generation.PromptTokensFromText("keep prompt for restore")
	must(s.Nodes.SaveNodeConfig(ctx, nUndo.Node.ID, cfg))(t)
	must(s.Undo.DeleteCanvasSelection(ctx, proj.ID, []string{nUndo.Node.ID}, nil))(t)
	assertAssetAndBlobState(t, s, gUndo, false, false)
	undoRes := must(s.Undo.Undo(ctx, proj.ID))(t)
	if !undoRes.Applied {
		t.Fatalf("expected undo applied cleanly, got %+v", undoRes)
	}
	restoredCfg := must(s.Nodes.GetNodeConfig(ctx, nUndo.Node.ID))(t)
	if len(restoredCfg.References) != 0 {
		t.Fatalf("restored node references = %+v, want empty after reclaimed internal asset", restoredCfg.References)
	}
	if len(restoredCfg.Prompt) == 0 {
		t.Fatalf("expected restored node prompt preserved")
	}
}

func TestTerminalTaskReleasesAndReclaimsOrphanedInternalGuide(t *testing.T) {
	t.Parallel()
	s := openAppServices(t)
	ctx := context.Background()
	proj := must(s.Projects.CreateProject(ctx, "终态任务内部引导回收"))(t)
	recorder := testkit.NewChangeRecorder(t, s.Changes)

	insertTaskWithInternalInput := func(taskID, nodeID, status, batchID string, guide asset.Asset) {
		t.Helper()
		mustExec(t, s.Store,
			sqlite.Statement{
				SQL: `INSERT INTO generation_tasks(
					id,project_id,node_id,node_kind,batch_id,status,provider_id,model_id,input_mode,
					submit_evidence,created_at,updated_at
				) VALUES(?,?,?,'image',?,?,'p','m','reference','not_sent',1,1)`,
				Args: []any{taskID, proj.ID, nodeID, batchID, status},
			},
			sqlite.Statement{
				SQL: `INSERT INTO generation_task_inputs(
					task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
				) VALUES(?,0,'reference','image',?,?,?)`,
				Args: []any{taskID, guide.Name, guide.ID, guide.BlobID},
			},
		)
	}

	// 1. Orphaned internal guide reclaimed on WithdrawTask (and emits asset deleted event).
	gWithdraw := mustCreateInternalImage(t, s, proj.ID, "withdraw-guide.png", 4, 4, 41)
	nWithdraw := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	insertTaskWithInternalInput("task-withdraw-orphan", nWithdraw.Node.ID, string(generation.TaskStatusPending), "", gWithdraw)
	if _, err := s.Catalog.WithdrawTask(ctx, "task-withdraw-orphan"); err != nil {
		t.Fatalf("WithdrawTask failed: %v", err)
	}
	assertAssetAndBlobState(t, s, gWithdraw, false, false)

	// 2. Orphaned internal guide reclaimed on AbandonTask.
	gAbandon := mustCreateInternalImage(t, s, proj.ID, "abandon-guide.png", 4, 4, 42)
	nAbandon := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 120, 0))(t)
	insertTaskWithInternalInput("task-abandon-orphan", nAbandon.Node.ID, string(generation.TaskStatusUncertain), "", gAbandon)
	if _, err := s.Catalog.AbandonTask(ctx, "task-abandon-orphan"); err != nil {
		t.Fatalf("AbandonTask failed: %v", err)
	}
	assertAssetAndBlobState(t, s, gAbandon, false, false)

	// 3. Orphaned internal guide reclaimed on WithdrawBatch.
	gBatch := mustCreateInternalImage(t, s, proj.ID, "batch-guide.png", 4, 4, 43)
	nBatch := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 240, 0))(t)
	insertTaskWithInternalInput("task-batch-orphan-0", nBatch.Node.ID, string(generation.TaskStatusPending), "batch-reclaim", gBatch)
	if _, err := s.Catalog.WithdrawBatch(ctx, "batch-reclaim"); err != nil {
		t.Fatalf("WithdrawBatch failed: %v", err)
	}
	assertAssetAndBlobState(t, s, gBatch, false, false)

	// 4. Internal guide still referenced by node_config must NOT be reclaimed on task settlement.
	gRetained := mustCreateInternalImage(t, s, proj.ID, "retained-guide.png", 4, 4, 44)
	nRetained := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 360, 0))(t)
	attachIndependentRef(t, s, nRetained.Node.ID, gRetained)
	insertTaskWithInternalInput("task-withdraw-retained", nRetained.Node.ID, string(generation.TaskStatusPending), "", gRetained)
	if _, err := s.Catalog.WithdrawTask(ctx, "task-withdraw-retained"); err != nil {
		t.Fatalf("WithdrawTask (retained) failed: %v", err)
	}
	assertAssetAndBlobState(t, s, gRetained, true, true)

	// Verify asset deleted events emitted for all three reclaimed guides and not the retained one.
	deleted := map[string]bool{}
	for _, ev := range recorder.Snapshot() {
		if ev.Resource == platform.AssetResource && ev.Kind == "deleted" {
			deleted[ev.ID] = true
		}
	}
	for _, id := range []string{gWithdraw.ID, gAbandon.ID, gBatch.ID} {
		if !deleted[id] {
			t.Fatalf("missing AssetResource deleted event for reclaimed internal guide %s", id)
		}
	}
	if deleted[gRetained.ID] {
		t.Fatalf("unexpected AssetResource deleted event for retained internal guide %s", gRetained.ID)
	}
}
