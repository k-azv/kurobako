package project_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

type testSavedPromptReader struct {
	library *library.Service
}

func (reader testSavedPromptReader) GetSavedPromptRecipe(ctx context.Context, id, targetProjectID string) (node.SavedPromptRecipe, error) {
	prompt, err := reader.library.GetSavedPrompt(ctx, id)
	if err != nil {
		return node.SavedPromptRecipe{}, err
	}
	if prompt.Scope != library.ScopeGlobal &&
		(prompt.Scope != library.ScopeProject || prompt.ProjectID != targetProjectID) {
		return node.SavedPromptRecipe{}, library.ErrScopeMismatch
	}
	recipe := node.SavedPromptRecipe{
		ID: prompt.ID, Scope: prompt.Scope, ProjectID: prompt.ProjectID,
		NodeKind: prompt.NodeKind, ProviderID: prompt.ProviderID,
		ModelID: prompt.ModelID, InputMode: prompt.InputMode,
		Prompt: prompt.Prompt, ParamsJSON: prompt.ParamsJSON,
	}
	for _, attachment := range prompt.Attachments {
		recipe.Attachments = append(recipe.Attachments, node.SavedPromptAttachmentRecipe{
			SlotIndex: attachment.SlotIndex, Role: attachment.Role,
			Kind: attachment.Kind, Name: attachment.Name, BlobID: attachment.BlobID,
		})
	}
	return recipe, nil
}

func TestLibraryPromptReuseSurvivesSourceDeletionUntilLastHolder(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "library-reuse.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	if err := store.Migrate(ctx, allMigrations()...); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	media := testMediaServer(test)
	assets := asset.New(store, changes, media)
	nodes := node.New(store, assets, changes, generation.New(nil, nil, ""))
	projects := project.New(store, changes)
	projects.AttachNodes(nodes)
	libraries := library.New(store, assets, changes)
	libraries.AttachNodeContent(nodes)
	nodes.AttachSavedPrompts(testSavedPromptReader{library: libraries})
	assets.RegisterUsageChecker(nodes)
	assets.RegisterBlobHolderChecker(libraries)
	assets.RegisterProjectChecker(projects)
	projects.RegisterCleanupHook(testGenerationHook{})
	projects.RegisterCleanupHook(testLibraryHook{library: libraries, assets: assets})
	projects.RegisterCleanupHook(testAssetHook{assets: assets})

	sourceProject, err := projects.CreateProject(ctx, "来源项目")
	if err != nil {
		test.Fatal(err)
	}
	targetProject, err := projects.CreateProject(ctx, "目标项目")
	if err != nil {
		test.Fatal(err)
	}
	sourcePath := filepath.Join(test.TempDir(), "source-library.png")
	if err := os.WriteFile(sourcePath, projectPNG(test, 10, 6), 0o600); err != nil {
		test.Fatal(err)
	}
	sourceAsset, err := assets.ImportImageFile(ctx, sourceProject.ID, sourcePath)
	if err != nil {
		test.Fatal(err)
	}
	sourceNode, err := projects.CreateCanvasNode(ctx, sourceProject.ID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.SetNodeContent(ctx, sourceNode.Node.ID, sourceAsset.ID); err != nil {
		test.Fatal(err)
	}
	outputPath := filepath.Join(test.TempDir(), "output.png")
	if err := os.WriteFile(outputPath, projectPNG(test, 5, 4), 0o600); err != nil {
		test.Fatal(err)
	}
	output, err := assets.ImportImageFile(ctx, sourceProject.ID, outputPath)
	if err != nil {
		test.Fatal(err)
	}
	if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: output.ID, ProjectID: sourceProject.ID, ProviderID: "provider",
		ModelID: "model", InputMode: "reference", Prompt: "保留完整配方",
		ParamsJSON: `{"seed":"42"}`,
		Inputs: []asset.AssetMetadataInput{{
			SlotIndex: 0, Role: "reference", Kind: "image", Name: "来源图片",
			InputAssetID: sourceAsset.ID, InputBlobID: sourceAsset.BlobID,
		}},
	}); err != nil {
		test.Fatal(err)
	}
	outputNode, err := projects.CreateCanvasNode(ctx, sourceProject.ID, "image", 50, 0)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.SetNodeContent(ctx, outputNode.Node.ID, output.ID); err != nil {
		test.Fatal(err)
	}
	globalItem, err := libraries.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: library.ScopeGlobal, AssetID: sourceAsset.ID, Name: "全局共享图片",
	})
	if err != nil {
		test.Fatal(err)
	}
	savedPrompt, err := libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeGlobal, SourceNodeID: outputNode.Node.ID, SourceAssetID: output.ID,
		Name: "全局提示词", SelectedSlotIndices: []int{0},
	})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := nodes.SetNodeContent(ctx, outputNode.Node.ID, sourceAsset.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeGlobal, SourceNodeID: outputNode.Node.ID, SourceAssetID: output.ID,
		Name: "过期节点成果", SelectedSlotIndices: []int{0},
	}); err == nil {
		test.Fatal("expected SavePromptFromAsset to reject stale non-current Node Content")
	}

	target, err := projects.CreateCanvasNode(ctx, targetProject.ID, "image", 200, 100)
	if err != nil {
		test.Fatal(err)
	}
	applied, err := nodes.ApplySavedPrompt(ctx, target.Node.ID, 0, savedPrompt.ID)
	if err != nil {
		test.Fatal(err)
	}
	if applied.Prompt != "保留完整配方" || applied.Params["seed"] != "42" ||
		len(applied.References) != 1 || applied.References[0].Media == nil {
		test.Fatalf("applied global prompt = %#v", applied)
	}
	targetAssetID := applied.References[0].AssetID
	targetAsset, err := assets.GetAsset(ctx, targetAssetID)
	if err != nil {
		test.Fatal(err)
	}
	if targetAsset.ProjectID != targetProject.ID || targetAsset.BlobID != sourceAsset.BlobID {
		test.Fatalf("target project asset = %#v", targetAsset)
	}

	if err := projects.DeleteCanvasNodes(ctx, sourceProject.ID, []string{sourceNode.Node.ID, outputNode.Node.ID}); err != nil {
		test.Fatal(err)
	}
	blocked, err := assets.DeleteProjectAsset(ctx, sourceAsset.ID, nil, false)
	if err != nil {
		test.Fatal(err)
	}
	if blocked.Deleted || blocked.BlockedTier != asset.UsageTierDetachable {
		test.Fatalf("source asset deletion report = %#v", blocked)
	}
	deleted, err := assets.DeleteProjectAsset(ctx, sourceAsset.ID, []string{output.ID}, true)
	if err != nil || !deleted.Deleted {
		test.Fatalf("confirmed source asset deletion = %#v, %v", deleted, err)
	}
	if err := projects.DeleteProject(ctx, sourceProject.ID); err != nil {
		test.Fatal(err)
	}

	global, err := libraries.ListLibrary(ctx, library.ScopeGlobal, "")
	if err != nil {
		test.Fatal(err)
	}
	if len(global.AssetItems) != 1 || global.AssetItems[0].ID != globalItem.ID ||
		global.AssetItems[0].Media == nil {
		test.Fatalf("global library after source deletion = %#v", global)
	}
	restored, err := libraries.GetSavedPrompt(ctx, savedPrompt.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(restored.Attachments) != 1 || restored.Attachments[0].Media == nil {
		test.Fatalf("saved prompt after source deletion = %#v", restored)
	}
	targetDraft, err := nodes.GetNodeDraft(ctx, target.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	if targetDraft.Prompt != "保留完整配方" || len(targetDraft.References) != 1 ||
		targetDraft.References[0].Media == nil {
		test.Fatalf("target node after source deletion = %#v", targetDraft)
	}
	blob, err := assets.GetBlob(ctx, sourceAsset.BlobID)
	if err != nil {
		test.Fatalf("blob after source project deletion: %v", err)
	}
	managedPath := filepath.Join(media.Root(), filepath.FromSlash(blob.RelativePath))

	if err := projects.DeleteCanvasNodes(ctx, targetProject.ID, []string{target.Node.ID}); err != nil {
		test.Fatal(err)
	}
	if detail, err := assets.DeleteProjectAsset(ctx, targetAssetID, nil, true); err != nil || !detail.Deleted {
		test.Fatalf("target asset deletion = %#v, %v", detail, err)
	}
	if err := libraries.DeleteAssetItem(ctx, globalItem.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := assets.GetBlob(ctx, sourceAsset.BlobID); err != nil {
		test.Fatalf("saved prompt stopped holding the blob: %v", err)
	}
	if err := libraries.DeleteSavedPrompt(ctx, savedPrompt.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := assets.GetBlob(ctx, sourceAsset.BlobID); err == nil {
		test.Fatal("blob remains after its last explicit holder was deleted")
	}
	if _, err := os.Stat(managedPath); !errors.Is(err, os.ErrNotExist) {
		test.Fatalf("managed blob file remains after last holder deletion: %v", err)
	}
}
