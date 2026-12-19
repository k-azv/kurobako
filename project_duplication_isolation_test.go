package main

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

type projectCloneState struct {
	Project  project.Project
	Canvas   project.Canvas
	Nodes    map[string]node.Node
	Configs  map[string]node.NodeConfig
	Versions map[string][]node.NodeVersion
	Assets   []asset.Asset
	Library  library.LibrarySnapshot
	Metadata map[string]*asset.AssetMetadata
}

func captureProjectState(t *testing.T, s *appServices, projectID string) projectCloneState {
	t.Helper()
	ctx := context.Background()
	state := projectCloneState{
		Project:  must(s.projects.GetProject(ctx, projectID))(t),
		Canvas:   must(s.projects.GetCanvas(ctx, projectID))(t),
		Nodes:    map[string]node.Node{},
		Configs:  map[string]node.NodeConfig{},
		Versions: map[string][]node.NodeVersion{},
		Assets:   must(s.assets.ListProjectAssets(ctx, projectID))(t),
		Library:  must(s.libraries.ListLibrary(ctx, library.ScopeProject, projectID))(t),
		Metadata: map[string]*asset.AssetMetadata{},
	}
	for _, layout := range state.Canvas.Nodes {
		nodeID := layout.Node.ID
		state.Nodes[nodeID] = must(s.nodes.GetNode(ctx, nodeID))(t)
		state.Configs[nodeID] = must(s.nodes.GetNodeConfig(ctx, nodeID))(t)
		state.Versions[nodeID] = must(s.nodes.ListNodeVersions(ctx, nodeID))(t)
	}
	for _, item := range state.Assets {
		state.Metadata[item.ID] = must(s.assets.GetAssetMetadata(ctx, item.ID))(t)
	}
	return state
}

func cloneNodeIDMap(t *testing.T, s *appServices, srcCanvas, cloneCanvas project.Canvas) map[string]string {
	t.Helper()
	if len(srcCanvas.Nodes) != len(cloneCanvas.Nodes) {
		t.Fatalf("canvas node count mismatch: source=%d clone=%d", len(srcCanvas.Nodes), len(cloneCanvas.Nodes))
	}
	nodeMap := make(map[string]string, len(srcCanvas.Nodes))
	for index := range srcCanvas.Nodes {
		nodeMap[srcCanvas.Nodes[index].Node.ID] = cloneCanvas.Nodes[index].Node.ID
	}
	return nodeMap
}

func TestAssembledProjectDuplicationIndependentEvolutionAndVersionContinuation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t, withFastEngine)
	prov := createMediaProvider(t, s, "演进账号")
	src := must(s.projects.CreateProject(ctx, "演进项目"))(t)
	textNode := must(s.projects.CreateCanvasNodeWithText(ctx, src.ID, "源正文", 0, 0))(t)
	genNode := must(s.projects.CreateCanvasNode(ctx, src.ID, "image", 240, 0))(t)
	imageModel := s.catalog.ResolveModelForNode(ctx, prov.ID, "image-01", generation.NodeKindImage)
	if imageModel.Status != generation.ResolvedModelStatusAvailable {
		t.Fatalf("image model = %#v", imageModel)
	}
	genConfig := must(s.nodes.GetNodeConfig(ctx, genNode.Node.ID))(t)
	genConfig.ProviderID, genConfig.ModelID, genConfig.InputMode = prov.ID, "image-01", "text-to-image"
	genConfig.Params = generation.DefaultParamValues(imageModel.Capabilities, "text-to-image")
	genConfig.References = []node.ReferenceSlot{{ID: "gen-slot-text", Kind: "node_reference", SourceNodeID: textNode.Node.ID, Role: "reference"}}
	genConfig.Prompt = []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "生成版本 "},
		{Type: generation.PromptTokenTypeRef, SlotID: "gen-slot-text", FallbackLabel: "源正文"},
	}
	must(s.nodes.SaveNodeConfig(ctx, genNode.Node.ID, genConfig))(t)
	verOut1 := mustImportPNG(t, s, src.ID, "evo-ver-1.png", 4, 4, 41)
	verOut2 := mustImportPNG(t, s, src.ID, "evo-ver-2.png", 4, 4, 42)
	mustExec(t, s.store,
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at) VALUES('evo-task-1',?,?,'image','succeeded','p','m','text-to-image','','{}',1,1)`, Args: []any{src.ID, genNode.Node.ID}},
		sqlite.Statement{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at) VALUES('evo-task-2',?,?,'image','succeeded','p','m','text-to-image','','{}',2,2)`, Args: []any{src.ID, genNode.Node.ID}},
		sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('evo-version-1',?,?,'evo-task-1',1,?,2001)`, Args: []any{src.ID, genNode.Node.ID, verOut1.ID}},
		sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('evo-version-2',?,?,'evo-task-2',2,?,2002)`, Args: []any{src.ID, genNode.Node.ID, verOut2.ID}},
		sqlite.Statement{SQL: `UPDATE nodes SET current_asset_id=?,selected_version_id='evo-version-2',type_locked=1,next_version_number=3 WHERE id=?`, Args: []any{verOut2.ID, genNode.Node.ID}},
	)
	folder := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: src.ID, Name: "演进文件夹"}))(t)
	must(s.libraries.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeProject, ProjectID: src.ID, FolderID: folder.ID, Name: "演进条目", TextBody: "库正文",
	}))(t)

	srcBefore := captureProjectState(t, s, src.ID)
	clone := must(s.projects.DuplicateProject(ctx, src.ID, "Copy"))(t)
	if after := captureProjectState(t, s, src.ID); !reflect.DeepEqual(after, srcBefore) {
		t.Fatal("duplicate mutated source project state")
	}
	cloneCanvas := must(s.projects.GetCanvas(ctx, clone.ID))(t)
	nodeMap := cloneNodeIDMap(t, s, srcBefore.Canvas, cloneCanvas)
	cloneTextNodeID, cloneGenNodeID := nodeMap[textNode.Node.ID], nodeMap[genNode.Node.ID]

	must(s.projects.RenameProject(ctx, clone.ID, "副本项目"))(t)
	must(s.nodes.RenameNode(ctx, cloneTextNodeID, "副本文本节点"))(t)
	updatedText := must(s.nodes.UpdateTextNodeBody(ctx, cloneTextNodeID, "副本修改正文"))(t)
	if updatedText.TextBody != "副本修改正文" {
		t.Fatalf("clone text node = %+v", updatedText)
	}
	mustOK(t, s.nodes.RemoveNodeReference(ctx, cloneTextNodeID, cloneGenNodeID))
	cloneConfig := must(s.nodes.GetNodeConfig(ctx, cloneGenNodeID))(t)
	cloneConfig.Prompt = generation.PromptTokensFromText("副本生成新版本")
	cloneConfig.Params["aspect_ratio"] = "1:1"
	savedCloneConfig := must(s.nodes.SaveNodeConfig(ctx, cloneGenNodeID, cloneConfig))(t)
	if len(savedCloneConfig.References) != 0 ||
		!generation.PromptTokensEqual(savedCloneConfig.Prompt, generation.PromptTokensFromText("副本生成新版本")) ||
		savedCloneConfig.Params["aspect_ratio"] != "1:1" {
		t.Fatalf("clone config mutation = %+v", savedCloneConfig)
	}
	cloneLibrary := must(s.libraries.ListLibrary(ctx, library.ScopeProject, clone.ID))(t)
	if len(cloneLibrary.AssetItems) != 1 {
		t.Fatalf("clone library items = %+v", cloneLibrary.AssetItems)
	}
	renamedItem := must(s.libraries.RenameAssetItem(ctx, cloneLibrary.AssetItems[0].ID, "副本改名条目"))(t)
	if renamedItem.Name != "副本改名条目" {
		t.Fatalf("renamed clone item = %+v", renamedItem)
	}
	must(s.libraries.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeProject, ProjectID: clone.ID, Name: "副本新增条目", TextBody: "新增正文",
	}))(t)
	if after := captureProjectState(t, s, src.ID); !reflect.DeepEqual(after, srcBefore) {
		t.Fatal("clone mutations changed source project")
	}

	task := must(s.nodes.SubmitNodeTask(ctx, cloneGenNodeID))(t)
	finished := waitTask(t, s.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded
	})
	cloneVersions := must(s.nodes.ListNodeVersions(ctx, cloneGenNodeID))(t)
	if len(cloneVersions) != 3 || cloneVersions[0].VersionNumber != 1 || cloneVersions[1].VersionNumber != 2 ||
		cloneVersions[2].VersionNumber != 3 || cloneVersions[0].TaskID != "" || cloneVersions[1].TaskID != "" ||
		cloneVersions[2].TaskID != finished.ID || cloneVersions[2].OutputAssetID != finished.OutputAssetID {
		t.Fatalf("clone versions after generation = %+v", cloneVersions)
	}
	cloneNode := must(s.nodes.GetNode(ctx, cloneGenNodeID))(t)
	if cloneNode.NextVersionNumber != 4 || cloneNode.SelectedVersionID != cloneVersions[2].ID ||
		cloneNode.CurrentAssetID != finished.OutputAssetID || cloneNode.VersionCount != 3 {
		t.Fatalf("clone node after generation = %+v", cloneNode)
	}
	selected := must(s.nodes.SelectNodeVersion(ctx, cloneGenNodeID, cloneVersions[0].ID))(t)
	if selected.SelectedVersionID != cloneVersions[0].ID || selected.CurrentAssetID != cloneVersions[0].OutputAssetID ||
		!selected.TypeLocked {
		t.Fatalf("clone selected version = %+v", selected)
	}
	remaining := must(s.nodes.DeleteGenerationVersion(ctx, cloneGenNodeID, cloneVersions[1].ID))(t)
	if len(remaining) != 2 || remaining[0].VersionNumber != 1 || remaining[1].VersionNumber != 3 ||
		!remaining[0].Selected || remaining[1].TaskID != finished.ID {
		t.Fatalf("clone versions after delete = %+v", remaining)
	}
	if after := captureProjectState(t, s, src.ID); !reflect.DeepEqual(after, srcBefore) {
		t.Fatal("clone version lifecycle changed source project")
	}
}

type blobIsolationFixture struct {
	s             *appServices
	ctx           context.Context
	src           project.Project
	clone         project.Project
	mediaBlob     asset.Blob
	media2Blob    asset.Blob
	libBlob       asset.Blob
	globalBlob    asset.Blob
	globalItemID  string
	globalShareID string
	globalBefore  library.LibrarySnapshot
}

func setupBlobIsolationFixture(t *testing.T) *blobIsolationFixture {
	t.Helper()
	ctx := context.Background()
	s := openAppServices(t)
	globalItem := must(s.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, Name: "全局独立素材", SourcePath: testkit.WritePNG(t, "", "iso-global.png", 5, 5),
	}))(t)
	src := must(s.projects.CreateProject(ctx, "隔离源项目"))(t)
	mediaAsset := mustImportPNG(t, s, src.ID, "iso-media.png", 6, 4, 51)
	media2Asset := mustImportPNG(t, s, src.ID, "iso-media2.png", 4, 4, 52)
	mustOK(t, s.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: mediaAsset.ID, ProjectID: src.ID, ProviderID: "p", ModelID: "m", InputMode: "reference",
		Prompt: asset.ArchivedPromptTokensFromText("隔离"), ParamsJSON: "{}",
		Inputs: []asset.AssetMetadataInput{{SlotIndex: 0, Role: "reference", Kind: "image", Name: "iso-media2.png", InputAssetID: media2Asset.ID, InputBlobID: media2Asset.BlobID}},
	}))
	globalShared := must(s.libraries.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeGlobal, AssetID: mediaAsset.ID, Name: "全局共享素材",
	}))(t)
	verNode := must(s.projects.CreateCanvasNode(ctx, src.ID, "image", 0, 0))(t)
	must(s.nodes.SetNodeContent(ctx, verNode.Node.ID, mediaAsset.ID))(t)
	mustExec(t, s.store,
		sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('iso-version',?,?,NULL,1,?,1)`, Args: []any{src.ID, verNode.Node.ID, mediaAsset.ID}},
		sqlite.Statement{SQL: `UPDATE nodes SET selected_version_id='iso-version' WHERE id=?`, Args: []any{verNode.Node.ID}},
	)
	folder := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: src.ID, Name: "隔离文件夹"}))(t)
	projectItem := must(s.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeProject, ProjectID: src.ID, FolderID: folder.ID, Name: "项目独占素材",
		SourcePath: testkit.WritePNG(t, "", "iso-project-lib.png", 6, 6),
	}))(t)
	must(s.libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: src.ID, FolderID: folder.ID,
		SourceNodeID: verNode.Node.ID, SourceAssetID: mediaAsset.ID, Name: "隔离提示词",
		NodeKind: "image", SelectedSlotIndices: []int{0},
	}))(t)
	globalBefore := must(s.libraries.ListLibrary(ctx, library.ScopeGlobal, ""))(t)
	clone := must(s.projects.DuplicateProject(ctx, src.ID, "Copy"))(t)
	fixture := &blobIsolationFixture{
		s: s, ctx: ctx, src: src, clone: clone,
		mediaBlob:     must(s.assets.GetBlob(ctx, mediaAsset.BlobID))(t),
		media2Blob:    must(s.assets.GetBlob(ctx, media2Asset.BlobID))(t),
		libBlob:       must(s.assets.GetBlob(ctx, projectItem.BlobID))(t),
		globalBlob:    must(s.assets.GetBlob(ctx, globalItem.BlobID))(t),
		globalItemID:  globalItem.ID,
		globalShareID: globalShared.ID,
		globalBefore:  globalBefore,
	}
	srcAssets := must(s.assets.ListProjectAssets(ctx, src.ID))(t)
	cloneAssets := must(s.assets.ListProjectAssets(ctx, clone.ID))(t)
	if len(srcAssets) != 2 || len(cloneAssets) != 2 ||
		cloneAssets[0].BlobID != srcAssets[0].BlobID || cloneAssets[1].BlobID != srcAssets[1].BlobID {
		t.Fatalf("media assets not shared: src=%+v clone=%+v", srcAssets, cloneAssets)
	}
	cloneLibrary := must(s.libraries.ListLibrary(ctx, library.ScopeProject, clone.ID))(t)
	if len(cloneLibrary.AssetItems) != 1 || cloneLibrary.AssetItems[0].BlobID != projectItem.BlobID ||
		len(cloneLibrary.Prompts) != 1 || len(cloneLibrary.Prompts[0].Attachments) != 1 ||
		cloneLibrary.Prompts[0].Attachments[0].BlobID != media2Asset.BlobID {
		t.Fatalf("clone library blobs not shared: %+v", cloneLibrary)
	}
	if after := must(s.libraries.ListLibrary(ctx, library.ScopeGlobal, ""))(t); !reflect.DeepEqual(after, globalBefore) {
		t.Fatalf("global library changed on duplicate: before=%+v after=%+v", globalBefore, after)
	}
	return fixture
}

func assertRemainingProjectReadable(t *testing.T, fixture *blobIsolationFixture, projectID string) {
	t.Helper()
	s, ctx := fixture.s, fixture.ctx
	state := captureProjectState(t, s, projectID)
	if len(state.Canvas.Nodes) != 1 {
		t.Fatalf("remaining project canvas nodes = %d", len(state.Canvas.Nodes))
	}
	nodeID := state.Canvas.Nodes[0].Node.ID
	nodeRecord := state.Nodes[nodeID]
	if nodeRecord.CurrentAssetID == "" || state.Versions[nodeID][0].OutputAssetID == "" {
		t.Fatalf("remaining node = %+v versions=%+v", nodeRecord, state.Versions[nodeID])
	}
	currentAsset := must(s.assets.GetAsset(ctx, nodeRecord.CurrentAssetID))(t)
	versionAsset := must(s.assets.GetAsset(ctx, state.Versions[nodeID][0].OutputAssetID))(t)
	if currentAsset.BlobID != fixture.mediaBlob.ID || currentAsset.MediaURL == "" ||
		versionAsset.BlobID != fixture.mediaBlob.ID || versionAsset.MediaURL == "" {
		t.Fatalf("remaining project media unreadable: current=%+v version=%+v", currentAsset, versionAsset)
	}
	if len(state.Library.AssetItems) != 1 || state.Library.AssetItems[0].BlobID != fixture.libBlob.ID ||
		state.Library.AssetItems[0].Media == nil || state.Library.AssetItems[0].Media.MediaURL == "" {
		t.Fatalf("remaining project library item unreadable: %+v", state.Library.AssetItems)
	}
	if len(state.Library.Prompts) != 1 || len(state.Library.Prompts[0].Attachments) != 1 ||
		state.Library.Prompts[0].Attachments[0].BlobID != fixture.media2Blob.ID ||
		state.Library.Prompts[0].Attachments[0].Media == nil ||
		state.Library.Prompts[0].Attachments[0].Media.MediaURL == "" {
		t.Fatalf("remaining project prompt attachment unreadable: %+v", state.Library.Prompts)
	}
	for _, blob := range []asset.Blob{fixture.mediaBlob, fixture.media2Blob, fixture.libBlob} {
		if _, err := s.assets.GetBlob(ctx, blob.ID); err != nil {
			t.Fatalf("shared blob %s missing while holder remains: %v", blob.ID, err)
		}
		assertCleanupFile(t, s, blob.RelativePath, true)
	}
}

func TestAssembledProjectDuplicationBidirectionalDeleteIsolatesSharedBlobs(t *testing.T) {
	t.Parallel()
	for _, order := range []struct {
		name     string
		firstKey string
	}{
		{"source first", "source"},
		{"clone first", "clone"},
	} {
		t.Run(order.name, func(t *testing.T) {
			t.Parallel()
			fixture := setupBlobIsolationFixture(t)
			s, ctx := fixture.s, fixture.ctx
			first, remaining := fixture.src, fixture.clone
			if order.firstKey == "clone" {
				first, remaining = fixture.clone, fixture.src
			}
			mustOK(t, s.projects.DeleteProject(ctx, first.ID))
			if _, err := s.projects.GetProject(ctx, first.ID); !errors.Is(err, project.ErrProjectNotFound) {
				t.Fatalf("deleted project lookup = %v", err)
			}
			assertRemainingProjectReadable(t, fixture, remaining.ID)
			if after := must(s.libraries.ListLibrary(ctx, library.ScopeGlobal, ""))(t); !reflect.DeepEqual(after, fixture.globalBefore) {
				t.Fatalf("global library changed on first delete: %+v", after)
			}
			mustOK(t, s.projects.DeleteProject(ctx, remaining.ID))
			if _, err := s.projects.GetProject(ctx, remaining.ID); !errors.Is(err, project.ErrProjectNotFound) {
				t.Fatalf("remaining project lookup = %v", err)
			}
			for _, dead := range []asset.Blob{fixture.media2Blob, fixture.libBlob} {
				if _, err := s.assets.GetBlob(ctx, dead.ID); !errors.Is(err, asset.ErrBlobNotFound) {
					t.Fatalf("project-only blob %s = %v, want ErrBlobNotFound", dead.ID, err)
				}
				assertCleanupFile(t, s, dead.RelativePath, false)
			}
			for _, alive := range []asset.Blob{fixture.mediaBlob, fixture.globalBlob} {
				if _, err := s.assets.GetBlob(ctx, alive.ID); err != nil {
					t.Fatalf("global-held blob %s missing: %v", alive.ID, err)
				}
				assertCleanupFile(t, s, alive.RelativePath, true)
			}
			if after := must(s.libraries.ListLibrary(ctx, library.ScopeGlobal, ""))(t); !reflect.DeepEqual(after, fixture.globalBefore) {
				t.Fatalf("global library changed after final delete: %+v", after)
			}
			for _, globalID := range []string{fixture.globalItemID, fixture.globalShareID} {
				item := must(s.libraries.GetAssetItem(ctx, globalID))(t)
				if item.Media == nil || item.Media.MediaURL == "" {
					t.Fatalf("global item %s unreadable: %+v", globalID, item)
				}
			}
			testkit.AssertForeignKeys(t, s.store)
		})
	}
}
