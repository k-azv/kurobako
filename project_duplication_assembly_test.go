package main

import (
	"context"
	"maps"
	"reflect"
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

type readyAssetRow struct {
	id        string
	kind      string
	blobID    string
	textBody  string
	name      string
	createdAt int64
}

func readyProjectAssets(t *testing.T, s *appServices, projectID string) []readyAssetRow {
	t.Helper()
	rows := must(s.store.Query(context.Background(), `SELECT id,kind,COALESCE(blob_id,''),text_body,name,created_at
		FROM project_assets WHERE project_id=? AND status='ready' ORDER BY id ASC`, projectID))(t)
	out := make([]readyAssetRow, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 6 {
			t.Fatalf("ready asset row has %d columns", len(row))
		}
		out = append(out, readyAssetRow{
			id: row[0].(string), kind: row[1].(string), blobID: row[2].(string),
			textBody: row[3].(string), name: row[4].(string), createdAt: row[5].(int64),
		})
	}
	return out
}

func pairedReadyAssets(t *testing.T, s *appServices, srcProjectID, cloneProjectID string) ([]readyAssetRow, map[string]string) {
	t.Helper()
	srcRows := readyProjectAssets(t, s, srcProjectID)
	cloneRows := readyProjectAssets(t, s, cloneProjectID)
	if len(cloneRows) != len(srcRows) {
		t.Fatalf("clone ready assets = %d, want %d", len(cloneRows), len(srcRows))
	}
	assetMap := make(map[string]string, len(srcRows))
	for index := range srcRows {
		srcRow, cloneRow := srcRows[index], cloneRows[index]
		if cloneRow.id == srcRow.id {
			t.Fatalf("clone asset reused source id %s", srcRow.id)
		}
		if cloneRow.kind != srcRow.kind || cloneRow.blobID != srcRow.blobID ||
			cloneRow.textBody != srcRow.textBody || cloneRow.name != srcRow.name || cloneRow.createdAt != srcRow.createdAt {
			t.Fatalf("clone asset %d = %+v, want content of %+v", index, cloneRow, srcRow)
		}
		if index > 0 && cloneRow.id <= cloneRows[index-1].id {
			t.Fatalf("clone asset ids lost relative order at %d", index)
		}
		assetMap[srcRow.id] = cloneRow.id
	}
	if count := testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM project_assets WHERE project_id=? AND status<>'ready'", cloneProjectID); count != 0 {
		t.Fatalf("clone project retained %d non-ready asset rows", count)
	}
	return srcRows, assetMap
}

func assertClonedMetadata(t *testing.T, s *appServices, assetMap map[string]string, outID, inID, cloneProjectID string, live bool) {
	t.Helper()
	ctx := context.Background()
	srcMeta := must(s.assets.GetAssetMetadata(ctx, outID))(t)
	cloneMeta := must(s.assets.GetAssetMetadata(ctx, assetMap[outID]))(t)
	if srcMeta == nil || cloneMeta == nil {
		t.Fatalf("metadata missing: src=%v clone=%v", srcMeta, cloneMeta)
	}
	if cloneMeta.AssetID != assetMap[outID] || cloneMeta.ProjectID != cloneProjectID ||
		cloneMeta.ProviderID != srcMeta.ProviderID || cloneMeta.ModelID != srcMeta.ModelID ||
		cloneMeta.InputMode != srcMeta.InputMode || cloneMeta.ParamsJSON != srcMeta.ParamsJSON ||
		cloneMeta.CreatedAt != srcMeta.CreatedAt || !asset.ArchivedPromptTokensEqual(cloneMeta.Prompt, srcMeta.Prompt) {
		t.Fatalf("clone metadata = %+v, want source %+v", cloneMeta, srcMeta)
	}
	if len(cloneMeta.Inputs) != len(srcMeta.Inputs) || len(cloneMeta.Inputs) != 1 {
		t.Fatalf("clone metadata inputs = %+v, want source %+v", cloneMeta.Inputs, srcMeta.Inputs)
	}
	srcInput, cloneInput := srcMeta.Inputs[0], cloneMeta.Inputs[0]
	if cloneInput.SlotIndex != srcInput.SlotIndex || cloneInput.Role != srcInput.Role ||
		cloneInput.Kind != srcInput.Kind || cloneInput.Name != srcInput.Name {
		t.Fatalf("clone metadata input = %+v, want source %+v", cloneInput, srcInput)
	}
	if live {
		if srcInput.Removed || cloneInput.Removed ||
			cloneInput.InputAssetID != assetMap[inID] || cloneInput.InputBlobID != srcInput.InputBlobID {
			t.Fatalf("live metadata input = %+v, want remapped asset %s", cloneInput, assetMap[inID])
		}
		return
	}
	if !srcInput.Removed || !cloneInput.Removed || cloneInput.InputAssetID != "" || cloneInput.InputBlobID != "" {
		t.Fatalf("detached metadata input = %+v, want removed detached input", cloneInput)
	}
}

func seedSourceGroupLibrary(t *testing.T, s *appServices, projectID, imageNodeID, outputAssetID string) library.LibrarySnapshot {
	t.Helper()
	ctx := context.Background()
	parentFolder := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: projectID, Name: "项目分镜"}))(t)
	childFolder := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: projectID, ParentID: parentFolder.ID, Name: "第一场"}))(t)
	grandFolder := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: projectID, ParentID: childFolder.ID, Name: "道具"}))(t)
	rootFolder := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: projectID, Name: "根目录"}))(t)
	must(s.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeProject, ProjectID: projectID, FolderID: childFolder.ID, Name: "场景图",
		SourcePath: testkit.WritePNG(t, "", "lib-scene.png", 8, 5),
	}))(t)
	must(s.libraries.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeProject, ProjectID: projectID, FolderID: grandFolder.ID, Name: "台词文本", TextBody: "资源库文本正文",
	}))(t)
	must(s.libraries.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeProject, ProjectID: projectID, FolderID: rootFolder.ID, AssetID: outputAssetID, Name: "产出归档",
	}))(t)
	must(s.libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: projectID, FolderID: childFolder.ID,
		SourceNodeID: imageNodeID, SourceAssetID: outputAssetID, Name: "项目保存提示词",
		NodeKind: "image", SelectedSlotIndices: []int{0},
	}))(t)
	return must(s.libraries.ListLibrary(ctx, library.ScopeProject, projectID))(t)
}

func assertCloneLibraryFidelity(t *testing.T, s *appServices, srcSnapshot, cloneSnapshot library.LibrarySnapshot, cloneID string, cloneCreatedAt int64) {
	t.Helper()
	if len(cloneSnapshot.Folders) != len(srcSnapshot.Folders) ||
		len(cloneSnapshot.AssetItems) != len(srcSnapshot.AssetItems) ||
		len(cloneSnapshot.Prompts) != len(srcSnapshot.Prompts) {
		t.Fatalf("clone library counts = (%d,%d,%d), want (%d,%d,%d)",
			len(cloneSnapshot.Folders), len(cloneSnapshot.AssetItems), len(cloneSnapshot.Prompts),
			len(srcSnapshot.Folders), len(srcSnapshot.AssetItems), len(srcSnapshot.Prompts))
	}
	srcFolderIDs := map[string]bool{}
	for _, folder := range srcSnapshot.Folders {
		srcFolderIDs[folder.ID] = true
	}
	cloneFoldersByName := map[string]library.Folder{}
	for _, folder := range cloneSnapshot.Folders {
		if srcFolderIDs[folder.ID] || folder.Scope != library.ScopeProject || folder.ProjectID != cloneID ||
			folder.CreatedAt != cloneCreatedAt || folder.UpdatedAt != cloneCreatedAt {
			t.Fatalf("clone folder = %+v", folder)
		}
		cloneFoldersByName[folder.Name] = folder
	}
	if len(cloneFoldersByName) != len(srcSnapshot.Folders) {
		t.Fatalf("clone folder names not unique/mapped: %#v", cloneFoldersByName)
	}
	if cloneFoldersByName["项目分镜"].ParentID != "" ||
		cloneFoldersByName["第一场"].ParentID != cloneFoldersByName["项目分镜"].ID ||
		cloneFoldersByName["道具"].ParentID != cloneFoldersByName["第一场"].ID ||
		cloneFoldersByName["根目录"].ParentID != "" {
		t.Fatalf("clone folder hierarchy = %#v", cloneFoldersByName)
	}
	srcFoldersByID := map[string]library.Folder{}
	for _, folder := range srcSnapshot.Folders {
		srcFoldersByID[folder.ID] = folder
	}
	srcItemsByName := map[string]library.AssetItem{}
	srcItemIDs := map[string]bool{}
	for _, item := range srcSnapshot.AssetItems {
		srcItemsByName[item.Name] = item
		srcItemIDs[item.ID] = true
	}
	for _, item := range cloneSnapshot.AssetItems {
		srcItem, ok := srcItemsByName[item.Name]
		if !ok || srcItemIDs[item.ID] || item.Scope != library.ScopeProject || item.ProjectID != cloneID ||
			item.Kind != srcItem.Kind || item.BlobID != srcItem.BlobID || item.TextBody != srcItem.TextBody ||
			item.CreatedAt != cloneCreatedAt || item.UpdatedAt != cloneCreatedAt {
			t.Fatalf("clone library item = %+v, source %+v", item, srcItem)
		}
		wantFolderID := ""
		if srcItem.FolderID != "" {
			wantFolderID = cloneFoldersByName[srcFoldersByID[srcItem.FolderID].Name].ID
		}
		if item.FolderID != wantFolderID {
			t.Fatalf("clone library item %s folder = %q, want %q", item.Name, item.FolderID, wantFolderID)
		}
		if (item.Media == nil) != (srcItem.Media == nil) ||
			(item.Media != nil && item.Media.MediaURL != srcItem.Media.MediaURL) {
			t.Fatalf("clone library item %s media = %+v, want %+v", item.Name, item.Media, srcItem.Media)
		}
	}
	if len(cloneSnapshot.Prompts) != 1 || len(srcSnapshot.Prompts) != 1 {
		t.Fatalf("library prompts = %d / %d, want 1 / 1", len(cloneSnapshot.Prompts), len(srcSnapshot.Prompts))
	}
	srcPrompt, clonePrompt := srcSnapshot.Prompts[0], cloneSnapshot.Prompts[0]
	if clonePrompt.ID == srcPrompt.ID || clonePrompt.Scope != library.ScopeProject || clonePrompt.ProjectID != cloneID ||
		clonePrompt.Name != srcPrompt.Name || clonePrompt.NodeKind != srcPrompt.NodeKind ||
		clonePrompt.ProviderID != srcPrompt.ProviderID || clonePrompt.ModelID != srcPrompt.ModelID ||
		clonePrompt.InputMode != srcPrompt.InputMode || clonePrompt.ParamsJSON != srcPrompt.ParamsJSON ||
		!asset.ArchivedPromptTokensEqual(clonePrompt.Prompt, srcPrompt.Prompt) ||
		clonePrompt.FolderID != cloneFoldersByName["第一场"].ID ||
		clonePrompt.CreatedAt != cloneCreatedAt || clonePrompt.UpdatedAt != cloneCreatedAt {
		t.Fatalf("clone prompt = %+v, source %+v", clonePrompt, srcPrompt)
	}
	if len(clonePrompt.Attachments) != 1 || len(srcPrompt.Attachments) != 1 {
		t.Fatalf("clone prompt attachments = %d, want 1", len(clonePrompt.Attachments))
	}
	srcAtt, cloneAtt := srcPrompt.Attachments[0], clonePrompt.Attachments[0]
	if cloneAtt.ID == srcAtt.ID || cloneAtt.SlotIndex != srcAtt.SlotIndex || cloneAtt.Role != srcAtt.Role ||
		cloneAtt.Kind != srcAtt.Kind || cloneAtt.Name != srcAtt.Name || cloneAtt.BlobID != srcAtt.BlobID ||
		(cloneAtt.Media == nil) != (srcAtt.Media == nil) ||
		(cloneAtt.Media != nil && cloneAtt.Media.MediaURL != srcAtt.Media.MediaURL) {
		t.Fatalf("clone prompt attachment = %+v, source %+v", cloneAtt, srcAtt)
	}
}

func TestAssembledProjectDuplicationFullCloneFidelity(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t, withFastEngine)
	prov := createMediaProvider(t, s, "复制账号")
	src := must(s.projects.CreateProject(ctx, "原项目"))(t)
	must(s.projects.UpdateViewport(ctx, src.ID, project.Viewport{X: 128.5, Y: -64.25, Zoom: 1.75}))(t)
	must(s.projects.SetProjectPinned(ctx, src.ID, true))(t)

	outDetached := mustImportPNG(t, s, src.ID, "detached-output.png", 6, 5, 11)
	inDetached := mustImportPNG(t, s, src.ID, "detached-input.png", 4, 4, 12)
	mustOK(t, s.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: outDetached.ID, ProjectID: src.ID, ProviderID: "prov-detached", ModelID: "model-detached", InputMode: "reference",
		Prompt:     []asset.ArchivedPromptToken{asset.NewArchivedTextToken("风格 "), asset.NewArchivedRefToken(0, "输入图")},
		ParamsJSON: `{"seed":"7"}`, CreatedAt: 1111,
		Inputs: []asset.AssetMetadataInput{{SlotIndex: 0, Role: "reference", Kind: "image", Name: "输入图.png", InputAssetID: inDetached.ID, InputBlobID: inDetached.BlobID}},
	}))
	detachedResult, err := s.assets.DeleteProjectAsset(ctx, inDetached.ID, []string{outDetached.ID}, true)
	if err != nil || !detachedResult.Deleted {
		t.Fatalf("detach metadata input = %#v, %v", detachedResult, err)
	}
	outLive := mustImportPNG(t, s, src.ID, "live-output.png", 7, 5, 13)
	inLive := mustImportPNG(t, s, src.ID, "live-input.png", 3, 3, 14)
	mustOK(t, s.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: outLive.ID, ProjectID: src.ID, ProviderID: "prov-live", ModelID: "model-live", InputMode: "reference",
		Prompt:     []asset.ArchivedPromptToken{asset.NewArchivedTextToken("参考 "), asset.NewArchivedRefToken(0, "活输入")},
		ParamsJSON: `{"seed":"9"}`, CreatedAt: 2222,
		Inputs: []asset.AssetMetadataInput{{SlotIndex: 0, Role: "reference", Kind: "image", Name: "活输入.png", InputAssetID: inLive.ID, InputBlobID: inLive.BlobID}},
	}))
	standaloneText := must(s.assets.CreateText(ctx, src.ID, "独立文本素材正文"))(t)
	pending := must(s.assets.BeginPendingUpload(ctx, src.ID, "image", "上传中.png"))(t)
	failedUpload := must(s.assets.BeginPendingUpload(ctx, src.ID, "video", "失败.mp4"))(t)
	must(s.assets.FailPendingUpload(ctx, failedUpload.ID))(t)

	textNodeView := must(s.projects.CreateCanvasNodeWithText(ctx, src.ID, "剧本初稿", 40, 50))(t)
	must(s.nodes.RenameNode(ctx, textNodeView.Node.ID, "剧本节点"))(t)
	must(s.nodes.UpdateTextNodeBody(ctx, textNodeView.Node.ID, "修订后的剧本正文"))(t)
	imageNodeView := must(s.projects.CreateCanvasNodeFromAsset(ctx, src.ID, outLive.ID, 260, 70))(t)
	emptyNodeView := must(s.projects.CreateCanvasNode(ctx, src.ID, "image", 500, 130))(t)
	videoNodeView := must(s.projects.CreateCanvasNode(ctx, src.ID, "video", 120, 240))(t)
	genNodeView := must(s.projects.CreateCanvasNode(ctx, src.ID, "image", 700, 260))(t)
	mustOK(t, s.nodes.AddNodeReference(ctx, imageNodeView.Node.ID, emptyNodeView.Node.ID))

	model := s.catalog.ResolveModelForNode(ctx, prov.ID, "MiniMax-H3", generation.NodeKindVideo)
	if model.Status != generation.ResolvedModelStatusAvailable {
		t.Fatalf("video model = %#v", model)
	}
	videoConfig := must(s.nodes.GetNodeConfig(ctx, videoNodeView.Node.ID))(t)
	videoConfig.ProviderID, videoConfig.ModelID, videoConfig.InputMode = prov.ID, "MiniMax-H3", "omni-reference"
	videoConfig.Params = generation.DefaultParamValues(model.Capabilities, "omni-reference")
	videoConfig.References = []node.ReferenceSlot{
		{ID: "slot-image", Kind: "independent_asset", AssetID: outLive.ID, Role: "reference"},
		{ID: "slot-text", Kind: "node_reference", SourceNodeID: textNodeView.Node.ID, Role: "reference"},
	}
	videoConfig.Prompt = []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "画面参考 "},
		{Type: generation.PromptTokenTypeRef, SlotID: "slot-image", FallbackLabel: "参考"},
		{Type: generation.PromptTokenTypeText, Text: " 与 "},
		{Type: generation.PromptTokenTypeRef, SlotID: "slot-text", FallbackLabel: "剧本"},
	}
	must(s.nodes.SaveNodeConfig(ctx, videoNodeView.Node.ID, videoConfig))(t)

	imageModel := s.catalog.ResolveModelForNode(ctx, prov.ID, "image-01", generation.NodeKindImage)
	if imageModel.Status != generation.ResolvedModelStatusAvailable {
		t.Fatalf("image model = %#v", imageModel)
	}
	genConfig := must(s.nodes.GetNodeConfig(ctx, genNodeView.Node.ID))(t)
	genConfig.ProviderID, genConfig.ModelID, genConfig.InputMode = prov.ID, "image-01", "text-to-image"
	genConfig.Params = generation.DefaultParamValues(imageModel.Capabilities, "text-to-image")
	genConfig.Prompt = generation.PromptTokensFromText("生成新分镜")
	must(s.nodes.SaveNodeConfig(ctx, genNodeView.Node.ID, genConfig))(t)
	verOut1 := mustImportPNG(t, s, src.ID, "version-output-1.png", 5, 5, 21)
	verOut2 := mustImportPNG(t, s, src.ID, "version-output-2.png", 5, 5, 22)
	mustExec(t, s.store,
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at) VALUES('dup-seed-task-1',?,?,'image','succeeded','p','m','text-to-image','','{}',1,1)`, Args: []any{src.ID, genNodeView.Node.ID}},
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at) VALUES('dup-seed-task-2',?,?,'image','succeeded','p','m','text-to-image','','{}',2,2)`, Args: []any{src.ID, genNodeView.Node.ID}},
		sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('dup-seed-version-1',?,?,'dup-seed-task-1',1,?,1001)`, Args: []any{src.ID, genNodeView.Node.ID, verOut1.ID}},
		sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('dup-seed-version-2',?,?,'dup-seed-task-2',2,?,1002)`, Args: []any{src.ID, genNodeView.Node.ID, verOut2.ID}},
		sqlite.Statement{SQL: `UPDATE nodes SET current_asset_id=?,selected_version_id='dup-seed-version-2',type_locked=1,next_version_number=3 WHERE id=?`, Args: []any{verOut2.ID, genNodeView.Node.ID}},
	)
	mustOK(t, s.projects.UpdateNodePositions(ctx, src.ID, []project.Position{
		{ID: genNodeView.Node.ID, X: 700, Y: 260, ZIndex: 1},
		{ID: videoNodeView.Node.ID, X: 120, Y: 240, ZIndex: 2},
		{ID: textNodeView.Node.ID, X: 40, Y: 50, ZIndex: 2},
		{ID: imageNodeView.Node.ID, X: 260, Y: 70, ZIndex: 3},
		{ID: emptyNodeView.Node.ID, X: 500, Y: 130, ZIndex: 5},
	}))
	mustExec(t, s.store, sqlite.Statement{
		SQL:  "UPDATE canvas_nodes SET width=?,height=? WHERE project_id=? AND node_id=?",
		Args: []any{300.5, 168.25, src.ID, emptyNodeView.Node.ID},
	})

	srcLibraryBefore := seedSourceGroupLibrary(t, s, src.ID, imageNodeView.Node.ID, outLive.ID)
	globalFolder := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeGlobal, Name: "全局文件夹"}))(t)
	globalItem := must(s.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, FolderID: globalFolder.ID, Name: "全局素材", SourcePath: testkit.WritePNG(t, "", "global-item.png", 6, 4),
	}))(t)
	globalPrompt := must(s.libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeGlobal, FolderID: globalFolder.ID,
		SourceNodeID: imageNodeView.Node.ID, SourceAssetID: outLive.ID, Name: "全局提示词",
		NodeKind: "image", SelectedSlotIndices: []int{0},
	}))(t)
	globalBefore := must(s.libraries.ListLibrary(ctx, library.ScopeGlobal, ""))(t)
	srcBefore := must(s.projects.GetProject(ctx, src.ID))(t)

	rec := testkit.NewChangeRecorder(t, s.changes)
	clone := must(s.projects.DuplicateProject(ctx, src.ID, "Copy"))(t)
	if clone.ID == src.ID || clone.Name != "原项目 Copy" || clone.PinnedAt != nil || clone.Viewport != srcBefore.Viewport ||
		clone.CreatedAt <= 0 || clone.CreatedAt != clone.UpdatedAt ||
		clone.NodeCount != srcBefore.NodeCount || clone.AssetCount != srcBefore.AssetCount ||
		clone.CoverMediaURL != srcBefore.CoverMediaURL || clone.CoverMediaKind != srcBefore.CoverMediaKind ||
		clone.CoverThumbnailURL != srcBefore.CoverThumbnailURL {
		t.Fatalf("cloned project = %+v, source = %+v", clone, srcBefore)
	}
	assertCleanupChanges(t, rec.Snapshot(), []platform.Change{{
		Resource: platform.ProjectResource, ID: clone.ID, Kind: "created",
	}})

	srcAssets, assetMap := pairedReadyAssets(t, s, src.ID, clone.ID)
	srcPendingCount := testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM project_assets WHERE project_id=? AND status<>'ready'", src.ID)
	cloneSkipped := testkit.RowCount(t, s.store, "SELECT COUNT(*) FROM project_assets WHERE project_id=? AND id IN (?,?)", clone.ID, pending.ID, failedUpload.ID)
	if len(srcAssets) == 0 || srcPendingCount != 2 || cloneSkipped != 0 {
		t.Fatalf("asset skip state = ready=%d pending=%d cloneSkipped=%d", len(srcAssets), srcPendingCount, cloneSkipped)
	}
	cloneStandalone := must(s.assets.GetAsset(ctx, assetMap[standaloneText.ID]))(t)
	if cloneStandalone.Kind != "text" || cloneStandalone.TextBody != "独立文本素材正文" || cloneStandalone.BlobID != "" || cloneStandalone.ProjectID != clone.ID {
		t.Fatalf("cloned standalone text asset = %+v", cloneStandalone)
	}
	srcLive := must(s.assets.GetAsset(ctx, inLive.ID))(t)
	cloneLive := must(s.assets.GetAsset(ctx, assetMap[inLive.ID]))(t)
	if cloneLive.BlobID != srcLive.BlobID || cloneLive.ProjectID != clone.ID {
		t.Fatalf("cloned live input asset = %+v, want shared blob %s", cloneLive, srcLive.BlobID)
	}
	assertClonedMetadata(t, s, assetMap, outDetached.ID, inDetached.ID, clone.ID, false)
	assertClonedMetadata(t, s, assetMap, outLive.ID, inLive.ID, clone.ID, true)
	if clonedOutLive := must(s.assets.GetAsset(ctx, assetMap[outLive.ID]))(t); !clonedOutLive.HasMetadata {
		t.Fatalf("cloned output asset metadata flag missing: %+v", clonedOutLive)
	}

	srcCanvas := must(s.projects.GetCanvas(ctx, src.ID))(t)
	cloneCanvas := must(s.projects.GetCanvas(ctx, clone.ID))(t)
	wantOrder := []string{genNodeView.Node.ID, textNodeView.Node.ID, videoNodeView.Node.ID, imageNodeView.Node.ID, emptyNodeView.Node.ID}
	sourceOrder := make([]string, 0, len(srcCanvas.Nodes))
	for _, layout := range srcCanvas.Nodes {
		sourceOrder = append(sourceOrder, layout.Node.ID)
	}
	if !slices.Equal(sourceOrder, wantOrder) {
		t.Fatalf("source canvas order = %v, want %v", sourceOrder, wantOrder)
	}
	if len(cloneCanvas.Nodes) != len(srcCanvas.Nodes) {
		t.Fatalf("clone canvas nodes = %d, want %d", len(cloneCanvas.Nodes), len(srcCanvas.Nodes))
	}
	nodeMap := make(map[string]string, len(srcCanvas.Nodes))
	for index := range srcCanvas.Nodes {
		srcLayout, cloneLayout := srcCanvas.Nodes[index], cloneCanvas.Nodes[index]
		if cloneLayout.Node.ID == "" || cloneLayout.Node.ID == srcLayout.Node.ID ||
			cloneLayout.X != srcLayout.X || cloneLayout.Y != srcLayout.Y ||
			cloneLayout.Width != srcLayout.Width || cloneLayout.Height != srcLayout.Height ||
			cloneLayout.ZIndex != srcLayout.ZIndex {
			t.Fatalf("clone canvas layout %d = %+v, want source %+v", index, cloneLayout, srcLayout)
		}
		nodeMap[srcLayout.Node.ID] = cloneLayout.Node.ID
	}

	versionMap := map[string]string{}
	for _, srcLayout := range srcCanvas.Nodes {
		srcNodeID, cloneNodeID := srcLayout.Node.ID, nodeMap[srcLayout.Node.ID]
		srcNode := must(s.nodes.GetNode(ctx, srcNodeID))(t)
		cloneNode := must(s.nodes.GetNode(ctx, cloneNodeID))(t)
		if cloneNode.ProjectID != clone.ID || cloneNode.ID == srcNode.ID ||
			cloneNode.Type != srcNode.Type || cloneNode.Name != srcNode.Name ||
			cloneNode.NameIsAuto != srcNode.NameIsAuto || cloneNode.TypeLocked != srcNode.TypeLocked ||
			cloneNode.NextVersionNumber != srcNode.NextVersionNumber || cloneNode.TextBody != srcNode.TextBody ||
			cloneNode.VersionCount != srcNode.VersionCount {
			t.Fatalf("clone node = %+v, want source %+v", cloneNode, srcNode)
		}
		if srcNode.CurrentAssetID == "" {
			if cloneNode.CurrentAssetID != "" {
				t.Fatalf("clone empty node has current asset %q", cloneNode.CurrentAssetID)
			}
		} else if cloneNode.CurrentAssetID != assetMap[srcNode.CurrentAssetID] {
			t.Fatalf("clone node current asset = %q, want %q", cloneNode.CurrentAssetID, assetMap[srcNode.CurrentAssetID])
		}
		srcVersions := must(s.nodes.ListNodeVersions(ctx, srcNodeID))(t)
		cloneVersions := must(s.nodes.ListNodeVersions(ctx, cloneNodeID))(t)
		if len(srcVersions) != len(cloneVersions) {
			t.Fatalf("clone node %s versions = %d, want %d", cloneNodeID, len(cloneVersions), len(srcVersions))
		}
		for index := range srcVersions {
			srcVersion, cloneVersion := srcVersions[index], cloneVersions[index]
			if cloneVersion.ProjectID != clone.ID || cloneVersion.ID == srcVersion.ID ||
				cloneVersion.VersionNumber != srcVersion.VersionNumber ||
				cloneVersion.CreatedAt != srcVersion.CreatedAt || cloneVersion.Selected != srcVersion.Selected ||
				cloneVersion.TaskID != "" || cloneVersion.OutputAssetID != assetMap[srcVersion.OutputAssetID] ||
				(cloneVersion.Media == nil) != (srcVersion.Media == nil) ||
				(cloneVersion.Media != nil && cloneVersion.Media.MediaURL != srcVersion.Media.MediaURL) {
				t.Fatalf("clone version = %+v, want source %+v", cloneVersion, srcVersion)
			}
			versionMap[srcVersion.ID] = cloneVersion.ID
		}
		wantSelected := ""
		if srcNode.SelectedVersionID != "" {
			wantSelected = versionMap[srcNode.SelectedVersionID]
		}
		if cloneNode.SelectedVersionID != wantSelected {
			t.Fatalf("clone node selected version = %q, want %q", cloneNode.SelectedVersionID, wantSelected)
		}
	}
	srcTextNode := must(s.nodes.GetNode(ctx, textNodeView.Node.ID))(t)
	if srcTextNode.Name != "剧本节点" || srcTextNode.NameIsAuto || srcTextNode.TextBody != "修订后的剧本正文" {
		t.Fatalf("source text node = %+v", srcTextNode)
	}
	srcGenVersions := must(s.nodes.ListNodeVersions(ctx, genNodeView.Node.ID))(t)
	cloneGenNode := must(s.nodes.GetNode(ctx, nodeMap[genNodeView.Node.ID]))(t)
	if len(srcGenVersions) != 2 || srcGenVersions[0].TaskID == "" || srcGenVersions[1].TaskID == "" ||
		cloneGenNode.NextVersionNumber != 3 || cloneGenNode.SelectedVersionID != versionMap["dup-seed-version-2"] ||
		cloneGenNode.CurrentAssetID != assetMap[verOut2.ID] {
		t.Fatalf("gen node state source=%+v versions=%+v clone=%+v", srcGenVersions, srcGenVersions, cloneGenNode)
	}

	srcVideoConfig := must(s.nodes.GetNodeConfig(ctx, videoNodeView.Node.ID))(t)
	cloneVideoConfig := must(s.nodes.GetNodeConfig(ctx, nodeMap[videoNodeView.Node.ID]))(t)
	if cloneVideoConfig.Revision != srcVideoConfig.Revision || cloneVideoConfig.ProviderID != srcVideoConfig.ProviderID ||
		cloneVideoConfig.ModelID != srcVideoConfig.ModelID || cloneVideoConfig.InputMode != srcVideoConfig.InputMode ||
		!maps.Equal(cloneVideoConfig.Params, srcVideoConfig.Params) ||
		!generation.PromptTokensEqual(cloneVideoConfig.Prompt, srcVideoConfig.Prompt) ||
		len(cloneVideoConfig.References) != 2 {
		t.Fatalf("clone video config = %+v, want source %+v", cloneVideoConfig, srcVideoConfig)
	}
	imageSlot, textSlot := cloneVideoConfig.References[0], cloneVideoConfig.References[1]
	if imageSlot.ID != "slot-image" || imageSlot.Kind != "independent_asset" || imageSlot.Role != "reference" ||
		imageSlot.AssetID != assetMap[outLive.ID] ||
		textSlot.ID != "slot-text" || textSlot.Kind != "node_reference" || textSlot.Role != "reference" ||
		textSlot.SourceNodeID != nodeMap[textNodeView.Node.ID] {
		t.Fatalf("clone video config slots = %+v / %+v", imageSlot, textSlot)
	}
	if len(cloneVideoConfig.Prompt) != 4 ||
		cloneVideoConfig.Prompt[1].Type != generation.PromptTokenTypeRef || cloneVideoConfig.Prompt[1].SlotID != "slot-image" ||
		cloneVideoConfig.Prompt[1].FallbackLabel != "参考" ||
		cloneVideoConfig.Prompt[3].Type != generation.PromptTokenTypeRef || cloneVideoConfig.Prompt[3].SlotID != "slot-text" ||
		cloneVideoConfig.Prompt[3].FallbackLabel != "剧本" {
		t.Fatalf("clone video config prompt = %+v", cloneVideoConfig.Prompt)
	}
	srcEmptyConfig := must(s.nodes.GetNodeConfig(ctx, emptyNodeView.Node.ID))(t)
	cloneEmptyConfig := must(s.nodes.GetNodeConfig(ctx, nodeMap[emptyNodeView.Node.ID]))(t)
	if len(srcEmptyConfig.References) != 1 || len(cloneEmptyConfig.References) != 1 ||
		cloneEmptyConfig.References[0].Kind != "node_reference" ||
		cloneEmptyConfig.References[0].SourceNodeID != nodeMap[imageNodeView.Node.ID] ||
		cloneEmptyConfig.References[0].ID != srcEmptyConfig.References[0].ID {
		t.Fatalf("clone empty node config = %+v, want source %+v", cloneEmptyConfig, srcEmptyConfig)
	}
	srcIndexRows := must(s.store.Query(ctx, "SELECT slot,asset_id FROM node_config_assets WHERE node_id=? ORDER BY slot", videoNodeView.Node.ID))(t)
	cloneIndexRows := must(s.store.Query(ctx, "SELECT slot,asset_id FROM node_config_assets WHERE node_id=? ORDER BY slot", nodeMap[videoNodeView.Node.ID]))(t)
	if len(srcIndexRows.Values) != 1 || len(cloneIndexRows.Values) != 1 ||
		cloneIndexRows.Values[0][0] != srcIndexRows.Values[0][0] ||
		cloneIndexRows.Values[0][1] != assetMap[srcIndexRows.Values[0][1].(string)] {
		t.Fatalf("clone node_config_assets = %+v, want mapped source %+v", cloneIndexRows.Values, srcIndexRows.Values)
	}

	edgeRows := func(projectID string) [][2]string {
		rows := must(s.store.Query(ctx, `SELECT r.source_node_id,r.target_node_id
			FROM node_references r JOIN nodes n ON n.id=r.source_node_id
			WHERE n.project_id=? ORDER BY r.source_node_id,r.target_node_id`, projectID))(t)
		edges := make([][2]string, 0, len(rows.Values))
		for _, row := range rows.Values {
			edges = append(edges, [2]string{row[0].(string), row[1].(string)})
		}
		return edges
	}
	srcEdges := edgeRows(src.ID)
	cloneEdges := edgeRows(clone.ID)
	mappedEdges := make([][2]string, 0, len(srcEdges))
	for _, edge := range srcEdges {
		mappedEdges = append(mappedEdges, [2]string{nodeMap[edge[0]], nodeMap[edge[1]]})
	}
	wantEdges := [][2]string{
		{nodeMap[textNodeView.Node.ID], nodeMap[videoNodeView.Node.ID]},
		{nodeMap[imageNodeView.Node.ID], nodeMap[emptyNodeView.Node.ID]},
	}
	sortEdges := func(edges [][2]string) {
		slices.SortFunc(edges, func(left, right [2]string) int {
			if left[0] != right[0] {
				if left[0] < right[0] {
					return -1
				}
				return 1
			}
			if left[1] < right[1] {
				return -1
			}
			if left[1] > right[1] {
				return 1
			}
			return 0
		})
	}
	sortEdges(mappedEdges)
	sortEdges(cloneEdges)
	sortEdges(wantEdges)
	if !slices.Equal(mappedEdges, wantEdges) || !slices.Equal(cloneEdges, wantEdges) {
		t.Fatalf("clone edges = %v, mapped source = %v, want %v", cloneEdges, mappedEdges, wantEdges)
	}

	globalAfter := must(s.libraries.ListLibrary(ctx, library.ScopeGlobal, ""))(t)
	if !reflect.DeepEqual(globalBefore, globalAfter) ||
		len(globalAfter.Folders) != 1 || globalAfter.Folders[0].ID != globalFolder.ID ||
		len(globalAfter.AssetItems) != 1 || globalAfter.AssetItems[0].ID != globalItem.ID ||
		len(globalAfter.Prompts) != 1 || globalAfter.Prompts[0].ID != globalPrompt.ID {
		t.Fatalf("global library changed during duplicate: before=%+v after=%+v", globalBefore, globalAfter)
	}
	srcLibraryAfter := must(s.libraries.ListLibrary(ctx, library.ScopeProject, src.ID))(t)
	if !reflect.DeepEqual(srcLibraryBefore, srcLibraryAfter) {
		t.Fatalf("source library changed during duplicate: before=%+v after=%+v", srcLibraryBefore, srcLibraryAfter)
	}
	cloneLibrary := must(s.libraries.ListLibrary(ctx, library.ScopeProject, clone.ID))(t)
	assertCloneLibraryFidelity(t, s, srcLibraryBefore, cloneLibrary, clone.ID, clone.CreatedAt)
	testkit.AssertForeignKeys(t, s.store)
}

func TestAssembledProjectDuplicationPreservesFallbackCoverParity(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	src := must(s.projects.CreateProject(ctx, "封面项目"))(t)
	for index, name := range []string{"cover-a.png", "cover-b.png", "cover-c.png"} {
		mustImportPNG(t, s, src.ID, name, 6, 4, uint8(30+index))
	}
	srcBefore := must(s.projects.GetProject(ctx, src.ID))(t)
	if srcBefore.NodeCount != 0 || srcBefore.AssetCount != 3 || srcBefore.CoverMediaURL == "" || srcBefore.CoverMediaKind != "image" {
		t.Fatalf("source fallback cover = %+v", srcBefore)
	}
	clone := must(s.projects.DuplicateProject(ctx, src.ID, "Copy"))(t)
	if clone.NodeCount != 0 || clone.AssetCount != 3 || clone.CoverMediaURL != srcBefore.CoverMediaURL ||
		clone.CoverMediaKind != srcBefore.CoverMediaKind || clone.CoverThumbnailURL != srcBefore.CoverThumbnailURL {
		t.Fatalf("clone fallback cover = %+v, want %+v", clone, srcBefore)
	}
	srcRows, assetMap := pairedReadyAssets(t, s, src.ID, clone.ID)
	cloneRows := readyProjectAssets(t, s, clone.ID)
	if len(srcRows) != 3 || srcRows[0].kind != "image" || assetMap[srcRows[0].id] != cloneRows[0].id {
		t.Fatalf("fallback cover asset order lost: src=%+v clone=%+v", srcRows, cloneRows)
	}
	if coverAsset := must(s.assets.GetAsset(ctx, srcRows[0].id))(t); coverAsset.ProjectID != src.ID || coverAsset.MediaURL == "" {
		t.Fatalf("source cover asset = %+v", coverAsset)
	}
	testkit.AssertForeignKeys(t, s.store)
}

// serial: 修改进程级 MYGO_LOCALE，验证绑定按当前界面语言读取副本后缀
func TestProjectsAPIDuplicateProjectUsesActiveLocaleSuffix(t *testing.T) {
	ctx := context.Background()
	s := openAppServices(t)
	api := projectsAPI{service: s.projects}
	for _, tc := range []struct {
		locale string
		want   string
	}{
		{locale: "en", want: "镜 Copy"},
		{locale: "zh-Hans", want: "镜 副本"},
	} {
		t.Run(tc.locale, func(t *testing.T) {
			t.Setenv("MYGO_LOCALE", tc.locale)
			src := must(s.projects.CreateProject(ctx, "镜"))(t)
			clone := must(api.DuplicateProject(ctx, src.ID))(t)
			if clone.Name != tc.want || clone.ID == src.ID || clone.PinnedAt != nil {
				t.Fatalf("DuplicateProject binding clone = %+v, want name %q unpinned with new id", clone, tc.want)
			}
		})
	}
}
