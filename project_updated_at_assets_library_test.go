package main

import (
	"bytes"
	"context"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestAssembledProjectUpdatedAtReadyAssetsAndPendingUploads(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	proj := must(s.projects.CreateProject(ctx, "更新时间-素材"))(t)
	projectID := proj.ID

	assertUpdatedAtAdvances(t, "ImportImageFile", s, projectID, func() {
		must(s.assets.ImportImageFile(ctx, projectID, testkit.WritePNG(t, "", "asset-image.png", 4, 4)))(t)
	})
	assertUpdatedAtAdvances(t, "ImportMediaFile", s, projectID, func() {
		must(s.assets.ImportMediaFile(ctx, projectID, testkit.WritePNG(t, "", "asset-media.png", 4, 4)))(t)
	})
	assertUpdatedAtAdvances(t, "CreateText", s, projectID, func() {
		must(s.assets.CreateText(ctx, projectID, "文本素材"))(t)
	})

	textNode := must(s.projects.CreateCanvasNode(ctx, projectID, "text", 0, 0))(t)
	updatedTextNode := must(s.nodes.UpdateTextNodeBody(ctx, textNode.Node.ID, "初稿"))(t)
	textAssetID := updatedTextNode.CurrentAssetID
	assertUpdatedAtAdvances(t, "EditText exclusive", s, projectID, func() {
		must(s.assets.EditText(ctx, textAssetID, textNode.Node.ID, "修订正文"))(t)
	})
	standaloneText := must(s.assets.CreateText(ctx, projectID, "独立初稿"))(t)
	assertUpdatedAtAdvances(t, "EditText copy-on-write", s, projectID, func() {
		edited := must(s.assets.EditText(ctx, standaloneText.ID, "unrelated-node", "独立修订"))(t)
		if edited.ID == standaloneText.ID {
			t.Fatalf("copy-on-write edit reused %s", edited.ID)
		}
	})

	existing := mustImportPNG(t, s, projectID, "existing-reuse.png", 4, 4, 5)
	assertUpdatedAtUnchanged(t, "ReuseBlobInProject existing", s, projectID, func() {
		reused := must(s.assets.ReuseBlobInProject(ctx, projectID, existing.BlobID, "重复复用"))(t)
		if reused.ID != existing.ID {
			t.Fatalf("reused asset = %s, want %s", reused.ID, existing.ID)
		}
	})
	reuseProject := must(s.projects.CreateProject(ctx, "更新时间-复用"))(t)
	assertUpdatedAtAdvances(t, "ReuseBlobInProject created", s, reuseProject.ID, func() {
		reused := must(s.assets.ReuseBlobInProject(ctx, reuseProject.ID, existing.BlobID, "跨项目复用"))(t)
		if reused.ProjectID != reuseProject.ID {
			t.Fatalf("reused asset project = %s, want %s", reused.ProjectID, reuseProject.ID)
		}
	})

	pending := must(s.assets.BeginPendingUpload(ctx, projectID, "image", "pending.png"))(t)
	resetProjectUpdatedAt(t, s, projectID)
	ready := must(s.assets.CompletePendingUpload(ctx, pending.ID, "completed.png", "image/png", bytes.NewReader(testkit.PNG(4, 4))))(t)
	if ready.Status != asset.StatusReady {
		t.Fatalf("completed pending asset = %#v", ready)
	}
	if got := projectUpdatedAt(t, s, projectID); got <= pastProjectUpdatedAt {
		t.Fatalf("CompletePendingUpload updated_at = %d, want > %d", got, pastProjectUpdatedAt)
	}

	failedPending := must(s.assets.BeginPendingUpload(ctx, projectID, "image", "fail.png"))(t)
	assertUpdatedAtUnchanged(t, "FailPendingUpload", s, projectID, func() {
		failed := must(s.assets.FailPendingUpload(ctx, failedPending.ID))(t)
		if failed.Status != asset.StatusFailed {
			t.Fatalf("failed pending asset = %#v", failed)
		}
	})
	assertUpdatedAtUnchanged(t, "CleanupFailedUpload", s, projectID, func() {
		mustOK(t, s.assets.CleanupFailedUpload(ctx, failedPending.ID))
	})

	invalidPending := must(s.assets.BeginPendingUpload(ctx, projectID, "image", "invalid.png"))(t)
	assertUpdatedAtUnchanged(t, "CompletePendingUpload invalid", s, projectID, func() {
		if _, err := s.assets.CompletePendingUpload(ctx, invalidPending.ID, "invalid.png", "image/png", bytes.NewReader([]byte("not an image"))); err == nil {
			t.Fatal("invalid pending upload succeeded")
		}
	})
	assertUpdatedAtUnchanged(t, "DeleteProjectAsset pending", s, projectID, func() {
		result := must(s.assets.DeleteProjectAsset(ctx, invalidPending.ID, nil, true))(t)
		if !result.Deleted {
			t.Fatalf("pending asset deletion = %#v", result)
		}
	})

	deletable := mustImportPNG(t, s, projectID, "deletable.png", 4, 4, 6)
	assertUpdatedAtAdvances(t, "DeleteProjectAsset ready", s, projectID, func() {
		result := must(s.assets.DeleteProjectAsset(ctx, deletable.ID, nil, false))(t)
		if !result.Deleted {
			t.Fatalf("delete ready asset = %#v", result)
		}
	})
	deletableViaWrapper := mustImportPNG(t, s, projectID, "deletable-wrapper.png", 4, 4, 7)
	assertUpdatedAtAdvances(t, "DeleteAsset ready", s, projectID, func() {
		mustOK(t, s.assets.DeleteAsset(ctx, deletableViaWrapper.ID))
	})
}

func seedLibraryPromptSource(t *testing.T, s *appServices, projectID, name string, shade uint8) (asset.Asset, string) {
	t.Helper()
	ctx := context.Background()
	output := mustImportPNG(t, s, projectID, name+".png", 4, 4, shade)
	sourceNode := must(s.projects.CreateCanvasNode(ctx, projectID, "image", 0, 0))(t)
	must(s.nodes.SetNodeContent(ctx, sourceNode.Node.ID, output.ID))(t)
	mustOK(t, s.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: output.ID, ProjectID: projectID, ProviderID: "provider", ModelID: "model",
		InputMode: "reference", Prompt: asset.ArchivedPromptTokensFromText("库提示词"), ParamsJSON: "{}",
	}))
	return output, sourceNode.Node.ID
}

func TestAssembledProjectUpdatedAtLibraryProjectScopeAndGlobalIsolation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	proj := must(s.projects.CreateProject(ctx, "更新时间-资源库"))(t)
	projectID := proj.ID
	otherProj := must(s.projects.CreateProject(ctx, "更新时间-资源库其他"))(t)
	sourceAsset, sourceNodeID := seedLibraryPromptSource(t, s, projectID, "library-source", 20)
	globalSourceAsset, globalSourceNodeID := seedLibraryPromptSource(t, s, otherProj.ID, "library-global-source", 21)
	globalParent := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeGlobal, Name: "全局父目录"}))(t)
	projectParent := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: projectID, Name: "项目父目录"}))(t)
	projectFolder := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: projectID, Name: "项目目录"}))(t)
	globalFolder := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeGlobal, Name: "全局目录"}))(t)
	globalEmptyFolder := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeGlobal, Name: "全局空目录"}))(t)

	assertUpdatedAtAdvances(t, "CreateFolder project", s, projectID, func() {
		created := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: projectID, Name: "新建目录"}))(t)
		projectFolder = created
	})
	assertUpdatedAtAdvances(t, "RenameFolder project", s, projectID, func() {
		must(s.libraries.RenameFolder(ctx, projectFolder.ID, "改名目录"))(t)
	})
	assertUpdatedAtAdvances(t, "MoveFolder project", s, projectID, func() {
		must(s.libraries.MoveFolder(ctx, projectFolder.ID, projectParent.ID))(t)
	})
	emptyProjectFolder := must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: projectID, Name: "待删目录"}))(t)
	assertUpdatedAtAdvances(t, "DeleteFolder project", s, projectID, func() {
		mustOK(t, s.libraries.DeleteFolder(ctx, emptyProjectFolder.ID))
	})

	assertUpdatedAtAdvances(t, "SaveProjectAssetToLibrary project", s, projectID, func() {
		must(s.libraries.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
			Scope: library.ScopeProject, ProjectID: projectID, AssetID: sourceAsset.ID, Name: "保存素材",
		}))(t)
	})
	assertUpdatedAtAdvances(t, "SaveTextToLibrary project", s, projectID, func() {
		must(s.libraries.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
			Scope: library.ScopeProject, ProjectID: projectID, Name: "保存文本", TextBody: "正文",
		}))(t)
	})
	assertUpdatedAtAdvances(t, "ImportMediaFile project", s, projectID, func() {
		must(s.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
			Scope: library.ScopeProject, ProjectID: projectID, Name: "导入媒体",
			SourcePath: testkit.WritePNG(t, "", "lib-import.png", 4, 4),
		}))(t)
	})

	projectItem := must(s.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeProject, ProjectID: projectID, Name: "项目条目",
		SourcePath: testkit.WritePNG(t, "", "lib-item.png", 4, 4),
	}))(t)
	assertUpdatedAtAdvances(t, "RenameAssetItem project", s, projectID, func() {
		must(s.libraries.RenameAssetItem(ctx, projectItem.ID, "重命名条目"))(t)
	})
	assertUpdatedAtAdvances(t, "MoveAssetItem project", s, projectID, func() {
		must(s.libraries.MoveAssetItem(ctx, projectItem.ID, projectFolder.ID))(t)
	})
	assertUpdatedAtAdvances(t, "DeleteAssetItem project", s, projectID, func() {
		mustOK(t, s.libraries.DeleteAssetItem(ctx, projectItem.ID))
	})

	projectSavedPrompt := must(s.libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: projectID, SourceNodeID: sourceNodeID,
		SourceAssetID: sourceAsset.ID, Name: "保存配方", NodeKind: "image",
	}))(t)
	assertUpdatedAtAdvances(t, "SavePromptFromAsset project", s, projectID, func() {
		must(s.libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
			Scope: library.ScopeProject, ProjectID: projectID, SourceNodeID: sourceNodeID,
			SourceAssetID: sourceAsset.ID, Name: "新保存配方", NodeKind: "image",
		}))(t)
	})
	assertUpdatedAtAdvances(t, "RenameSavedPrompt project", s, projectID, func() {
		must(s.libraries.RenameSavedPrompt(ctx, projectSavedPrompt.ID, "重命名配方"))(t)
	})
	assertUpdatedAtAdvances(t, "MoveSavedPrompt project", s, projectID, func() {
		must(s.libraries.MoveSavedPrompt(ctx, projectSavedPrompt.ID, projectFolder.ID))(t)
	})
	assertUpdatedAtAdvances(t, "DeleteSavedPrompt project", s, projectID, func() {
		mustOK(t, s.libraries.DeleteSavedPrompt(ctx, projectSavedPrompt.ID))
	})

	assertUpdatedAtUnchanged(t, "CreateFolder global", s, projectID, func() {
		must(s.libraries.CreateFolder(ctx, library.CreateFolderInput{Scope: library.ScopeGlobal, Name: "全局新建"}))(t)
	})
	assertUpdatedAtUnchanged(t, "RenameFolder global", s, projectID, func() {
		must(s.libraries.RenameFolder(ctx, globalFolder.ID, "全局改名"))(t)
	})
	assertUpdatedAtUnchanged(t, "MoveFolder global", s, projectID, func() {
		must(s.libraries.MoveFolder(ctx, globalFolder.ID, globalParent.ID))(t)
	})
	assertUpdatedAtUnchanged(t, "DeleteFolder global", s, projectID, func() {
		mustOK(t, s.libraries.DeleteFolder(ctx, globalEmptyFolder.ID))
	})
	assertUpdatedAtUnchanged(t, "SaveProjectAssetToLibrary global", s, projectID, func() {
		must(s.libraries.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
			Scope: library.ScopeGlobal, AssetID: sourceAsset.ID, Name: "全局保存素材",
		}))(t)
	})
	assertUpdatedAtUnchanged(t, "SaveTextToLibrary global", s, projectID, func() {
		must(s.libraries.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
			Scope: library.ScopeGlobal, Name: "全局保存文本", TextBody: "正文",
		}))(t)
	})
	assertUpdatedAtUnchanged(t, "ImportMediaFile global", s, projectID, func() {
		must(s.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
			Scope: library.ScopeGlobal, Name: "全局导入媒体",
			SourcePath: testkit.WritePNG(t, "", "lib-global-import.png", 4, 4),
		}))(t)
	})
	globalItem := must(s.libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, Name: "全局条目",
		SourcePath: testkit.WritePNG(t, "", "lib-global-item.png", 4, 4),
	}))(t)
	assertUpdatedAtUnchanged(t, "RenameAssetItem global", s, projectID, func() {
		must(s.libraries.RenameAssetItem(ctx, globalItem.ID, "全局重命名"))(t)
	})
	assertUpdatedAtUnchanged(t, "MoveAssetItem global", s, projectID, func() {
		must(s.libraries.MoveAssetItem(ctx, globalItem.ID, globalParent.ID))(t)
	})
	assertUpdatedAtUnchanged(t, "DeleteAssetItem global", s, projectID, func() {
		mustOK(t, s.libraries.DeleteAssetItem(ctx, globalItem.ID))
	})

	globalSavedPrompt := must(s.libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeGlobal, SourceNodeID: globalSourceNodeID,
		SourceAssetID: globalSourceAsset.ID, Name: "全局配方", NodeKind: "image",
	}))(t)
	assertUpdatedAtUnchanged(t, "SavePromptFromAsset global", s, projectID, func() {
		must(s.libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
			Scope: library.ScopeGlobal, SourceNodeID: globalSourceNodeID,
			SourceAssetID: globalSourceAsset.ID, Name: "全局新配方", NodeKind: "image",
		}))(t)
	})
	assertUpdatedAtUnchanged(t, "RenameSavedPrompt global", s, projectID, func() {
		must(s.libraries.RenameSavedPrompt(ctx, globalSavedPrompt.ID, "全局改名配方"))(t)
	})
	assertUpdatedAtUnchanged(t, "MoveSavedPrompt global", s, projectID, func() {
		must(s.libraries.MoveSavedPrompt(ctx, globalSavedPrompt.ID, globalParent.ID))(t)
	})
	assertUpdatedAtUnchanged(t, "DeleteSavedPrompt global", s, projectID, func() {
		mustOK(t, s.libraries.DeleteSavedPrompt(ctx, globalSavedPrompt.ID))
	})
}
