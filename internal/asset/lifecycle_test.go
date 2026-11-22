package asset_test

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
)

type usageCheckerFunc func(context.Context, string) ([]asset.AssetUsage, error)

func (checker usageCheckerFunc) AssetUsages(ctx context.Context, id string) ([]asset.AssetUsage, error) {
	return checker(ctx, id)
}

type blobHolderCheckerFunc func(context.Context, string) ([]asset.BlobHolder, error)

func (checker blobHolderCheckerFunc) BlobHolders(ctx context.Context, blobID string) ([]asset.BlobHolder, error) {
	return checker(ctx, blobID)
}

func TestBlobSharingAndImmediateReclamation(test *testing.T) {
	fixture := openMediaFixture(test)
	first, err := uploadImage(fixture.service, fixture.ctx, "project", "first.png", "image/png", imageBytes(test, 4, 3, "png"))
	if err != nil {
		test.Fatal(err)
	}
	second, err := fixture.service.ReuseBlobInProject(fixture.ctx, "project", first.BlobID, "shared.png")
	if err != nil {
		test.Fatal(err)
	}
	if second.ID != first.ID || second.BlobID != first.BlobID {
		test.Fatalf("reused asset = %#v, first = %#v", second, first)
	}
	third, err := fixture.service.ReuseBlobInProject(fixture.ctx, "other-project", first.BlobID, "cross-project.png")
	if err != nil {
		test.Fatal(err)
	}
	if third.ID == first.ID || third.BlobID != first.BlobID {
		test.Fatalf("cross-project asset = %#v, first = %#v", third, first)
	}
	managed := filepath.Join(fixture.media.Root(), filepath.FromSlash(first.RelativePath))
	if err := fixture.service.DeleteAsset(fixture.ctx, first.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := os.Stat(managed); err != nil {
		test.Fatalf("shared blob file was removed too early: %v", err)
	}
	if err := fixture.service.DeleteAsset(fixture.ctx, third.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := os.Stat(managed); !os.IsNotExist(err) {
		test.Fatalf("shared blob file remains after the last holder: %v", err)
	}
	if _, err := fixture.service.GetBlob(fixture.ctx, first.BlobID); err == nil {
		test.Fatal("blob row remains after the last holder")
	}
}

func TestCleanupRemovesZeroHolderBlobsAndOrphans(test *testing.T) {
	fixture := openMediaFixture(test)
	kept, err := uploadImage(fixture.service, fixture.ctx, "project", "kept.png", "image/png", imageBytes(test, 3, 2, "png"))
	if err != nil {
		test.Fatal(err)
	}
	orphan, err := uploadImage(fixture.service, fixture.ctx, "project", "orphan.png", "image/png", imageBytes(test, 3, 2, "png"))
	if err != nil {
		test.Fatal(err)
	}
	orphanBlob, err := fixture.service.GetBlob(fixture.ctx, orphan.BlobID)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: "DELETE FROM project_assets WHERE id=?", Args: []any{orphan.ID},
	}}); err != nil {
		test.Fatal(err)
	}
	temporary := filepath.Join(fixture.media.Root(), "interrupted.tmp")
	if err := os.WriteFile(temporary, []byte("partial"), 0o600); err != nil {
		test.Fatal(err)
	}
	if err := fixture.service.CleanupIncompleteArchives(fixture.ctx); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.service.GetBlob(fixture.ctx, orphan.BlobID); err == nil {
		test.Fatal("zero-holder blob row remains after cleanup")
	}
	orphanPath := filepath.Join(fixture.media.Root(), filepath.FromSlash(orphanBlob.RelativePath))
	if _, err := os.Stat(orphanPath); !os.IsNotExist(err) {
		test.Fatalf("zero-holder blob file remains: %v", err)
	}
	if _, err := os.Stat(temporary); !os.IsNotExist(err) {
		test.Fatalf("temporary file remains: %v", err)
	}
	keptPath := filepath.Join(fixture.media.Root(), filepath.FromSlash(kept.RelativePath))
	if _, err := os.Stat(keptPath); err != nil {
		test.Fatalf("cleanup removed a held blob: %v", err)
	}
}

func TestCleanupHonorsExternalBlobHolders(test *testing.T) {
	fixture := openMediaFixture(test)
	record, err := uploadImage(fixture.service, fixture.ctx, "project", "held.png", "image/png", imageBytes(test, 2, 2, "png"))
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: "DELETE FROM project_assets WHERE id=?", Args: []any{record.ID},
	}}); err != nil {
		test.Fatal(err)
	}
	fixture.service.RegisterBlobHolderChecker(blobHolderCheckerFunc(func(_ context.Context, blobID string) ([]asset.BlobHolder, error) {
		if blobID == record.BlobID {
			return []asset.BlobHolder{{Scope: "test_holder", HolderID: "holder"}}, nil
		}
		return nil, nil
	}))
	if err := fixture.service.CleanupIncompleteArchives(fixture.ctx); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.service.GetBlob(fixture.ctx, record.BlobID); err != nil {
		test.Fatalf("externally held blob was removed: %v", err)
	}
}

func TestAssetMetadataRoundTripAndProjectValidation(test *testing.T) {
	fixture := openMediaFixture(test)
	output, err := uploadImage(fixture.service, fixture.ctx, "project", "output.png", "image/png", imageBytes(test, 8, 6, "png"))
	if err != nil {
		test.Fatal(err)
	}
	imageInput, err := uploadImage(fixture.service, fixture.ctx, "project", "input.png", "image/png", imageBytes(test, 4, 3, "png"))
	if err != nil {
		test.Fatal(err)
	}
	textInput, err := fixture.service.CreateText(fixture.ctx, "project", "提示文本")
	if err != nil {
		test.Fatal(err)
	}
	metadata := asset.AssetMetadata{
		AssetID: output.ID, ProjectID: "project", ProviderID: "provider",
		ModelID: "model", InputMode: "reference", Prompt: "生成提示词",
		ParamsJSON: `{"duration":"5"}`,
		Inputs: []asset.AssetMetadataInput{
			{SlotIndex: 1, Role: "reference", Kind: "text", Name: "脚本", InputAssetID: textInput.ID},
			{SlotIndex: 0, Role: "reference", Kind: "image", Name: "input.png", InputAssetID: imageInput.ID, InputBlobID: imageInput.BlobID},
		},
	}
	if err := fixture.service.RecordAssetMetadata(fixture.ctx, metadata); err != nil {
		test.Fatal(err)
	}
	got, err := fixture.service.GetAssetMetadata(fixture.ctx, output.ID)
	if err != nil {
		test.Fatal(err)
	}
	if got == nil || got.ModelID != "model" || len(got.Inputs) != 2 ||
		got.Inputs[0].SlotIndex != 0 || got.Inputs[1].SlotIndex != 1 {
		test.Fatalf("metadata = %#v", got)
	}
	outputRecord, err := fixture.service.GetAsset(fixture.ctx, output.ID)
	if err != nil {
		test.Fatal(err)
	}
	if !outputRecord.HasMetadata {
		test.Fatal("asset did not report metadata")
	}
	otherText, err := fixture.service.CreateText(fixture.ctx, "other", "跨项目")
	if err != nil {
		test.Fatal(err)
	}
	err = fixture.service.RecordAssetMetadata(fixture.ctx, asset.AssetMetadata{
		AssetID: output.ID, ProjectID: "project", ModelID: "model", InputMode: "reference",
		Inputs: []asset.AssetMetadataInput{{
			SlotIndex: 2, Role: "reference", Kind: "text", InputAssetID: otherText.ID,
		}},
	})
	if err == nil {
		test.Fatal("cross-project metadata input was accepted")
	}
	plain, err := fixture.service.CreateText(fixture.ctx, "project", "无元数据")
	if err != nil {
		test.Fatal(err)
	}
	empty, err := fixture.service.GetAssetMetadata(fixture.ctx, plain.ID)
	if err != nil || empty != nil {
		test.Fatalf("metadata for plain asset = %#v, %v", empty, err)
	}
}

func TestTwoTierDeletionDetachesMetadataAndReclaimsBlob(test *testing.T) {
	fixture := openMediaFixture(test)
	input, err := uploadImage(fixture.service, fixture.ctx, "project", "input.png", "image/png", imageBytes(test, 5, 4, "png"))
	if err != nil {
		test.Fatal(err)
	}
	firstOutput, err := uploadImage(fixture.service, fixture.ctx, "project", "first-output.png", "image/png", imageBytes(test, 6, 5, "png"))
	if err != nil {
		test.Fatal(err)
	}
	secondOutput, err := uploadImage(fixture.service, fixture.ctx, "project", "second-output.png", "image/png", imageBytes(test, 7, 6, "png"))
	if err != nil {
		test.Fatal(err)
	}
	recordMetadata := func(output asset.Asset) {
		test.Helper()
		if err := fixture.service.RecordAssetMetadata(fixture.ctx, asset.AssetMetadata{
			AssetID: output.ID, ProjectID: "project", ModelID: "model", InputMode: "reference",
			Prompt: "保留配方",
			Inputs: []asset.AssetMetadataInput{{
				SlotIndex: 0, Role: "reference", Kind: "image", Name: "input.png",
				InputAssetID: input.ID, InputBlobID: input.BlobID,
			}},
		}); err != nil {
			test.Fatal(err)
		}
	}
	recordMetadata(firstOutput)
	result, err := fixture.service.DeleteProjectAsset(fixture.ctx, input.ID, nil, false)
	if err != nil {
		test.Fatal(err)
	}
	if result.BlockedTier != asset.UsageTierDetachable || len(result.Usages) != 1 || result.Usages[0].OutputName != "first-output.png" {
		test.Fatalf("first block = %#v", result)
	}
	result, err = fixture.service.DeleteProjectAsset(fixture.ctx, input.ID, nil, true)
	if err != nil {
		test.Fatal(err)
	}
	if !result.ScopeExpanded || result.BlockedTier != asset.UsageTierDetachable {
		test.Fatalf("scope expansion = %#v", result)
	}
	recordMetadata(secondOutput)
	result, err = fixture.service.DeleteProjectAsset(fixture.ctx, input.ID, []string{firstOutput.ID}, true)
	if err != nil {
		test.Fatal(err)
	}
	if !result.ScopeExpanded || len(result.Usages) != 2 {
		test.Fatalf("second scope expansion = %#v", result)
	}
	result, err = fixture.service.DeleteProjectAsset(fixture.ctx, input.ID, []string{firstOutput.ID, secondOutput.ID}, true)
	if err != nil {
		test.Fatal(err)
	}
	if !result.Deleted {
		test.Fatalf("confirmed deletion = %#v", result)
	}
	metadata, err := fixture.service.GetAssetMetadata(fixture.ctx, firstOutput.ID)
	if err != nil {
		test.Fatal(err)
	}
	if metadata == nil || len(metadata.Inputs) != 1 || !metadata.Inputs[0].Removed ||
		metadata.Inputs[0].Name != "input.png" || metadata.Inputs[0].Kind != "image" ||
		metadata.Inputs[0].Role != "reference" || metadata.Inputs[0].InputAssetID != "" ||
		metadata.Inputs[0].InputBlobID != "" {
		test.Fatalf("detached metadata = %#v", metadata)
	}
	if _, err := fixture.service.GetBlob(fixture.ctx, input.BlobID); err == nil {
		test.Fatal("detached input blob remains")
	}
}

func TestTierOneUsageBlocksEvenWithConfirmation(test *testing.T) {
	fixture := openMediaFixture(test)
	record, err := uploadImage(fixture.service, fixture.ctx, "project", "node.png", "image/png", imageBytes(test, 3, 3, "png"))
	if err != nil {
		test.Fatal(err)
	}
	fixture.service.RegisterUsageChecker(usageCheckerFunc(func(_ context.Context, id string) ([]asset.AssetUsage, error) {
		if id != record.ID {
			return nil, nil
		}
		return []asset.AssetUsage{{
			Tier: asset.UsageTierBlocking, Kind: "node_content", NodeID: "node", Location: "current_asset_id",
		}}, nil
	}))
	result, err := fixture.service.DeleteProjectAsset(fixture.ctx, record.ID, nil, true)
	if err != nil {
		test.Fatal(err)
	}
	if result.Deleted || result.BlockedTier != asset.UsageTierBlocking || len(result.Usages) != 1 {
		test.Fatalf("tier-one result = %#v", result)
	}
	if _, err := fixture.service.GetAsset(fixture.ctx, record.ID); err != nil {
		test.Fatalf("blocked asset disappeared: %v", err)
	}
}

type projectCheckerFunc func(context.Context, string) (bool, error)

func (checker projectCheckerFunc) ProjectExists(ctx context.Context, projectID string) (bool, error) {
	return checker(ctx, projectID)
}

func TestProjectCheckerRejectsMissingProjectWithoutOrphans(test *testing.T) {
	fixture := openMediaFixture(test)
	existing, err := uploadImage(fixture.service, fixture.ctx, "existing", "keep.png", "image/png", imageBytes(test, 2, 2, "png"))
	if err != nil {
		test.Fatal(err)
	}
	fixture.service.RegisterProjectChecker(projectCheckerFunc(func(_ context.Context, projectID string) (bool, error) {
		return projectID == "existing", nil
	}))
	imagePath := filepath.Join(test.TempDir(), "orphan.png")
	if err := os.WriteFile(imagePath, imageBytes(test, 3, 2, "png"), 0o600); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.service.ImportImageFile(fixture.ctx, "missing", imagePath); err == nil {
		test.Fatal("ImportImageFile succeeded for missing project")
	}
	if _, err := fixture.service.ReuseBlobInProject(fixture.ctx, "missing", existing.BlobID, "copy.png"); err == nil {
		test.Fatal("ReuseBlobInProject succeeded for missing project")
	}
	if _, err := fixture.service.CreateText(fixture.ctx, "missing", "orphan text"); err == nil {
		test.Fatal("CreateText succeeded for missing project")
	}
	rows, err := fixture.store.Query(fixture.ctx, "SELECT COUNT(*) FROM project_assets WHERE project_id='missing'")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
		test.Fatalf("missing project rows = %#v", rows.Values)
	}
	blobRows, err := fixture.store.Query(fixture.ctx, "SELECT COUNT(*) FROM blobs")
	if err != nil {
		test.Fatal(err)
	}
	if len(blobRows.Values) != 1 || blobRows.Values[0][0].(int64) != 1 {
		test.Fatalf("blob rows = %#v, want 1", blobRows.Values)
	}
}

func TestGetBlobsDeduplicatesAndHydratesMediaURLs(test *testing.T) {
	fixture := openMediaFixture(test)
	record, err := uploadImage(fixture.service, fixture.ctx, "project", "batch.png", "image/png", imageBytes(test, 3, 2, "png"))
	if err != nil {
		test.Fatal(err)
	}
	blobs, err := fixture.service.GetBlobs(fixture.ctx, []string{
		record.BlobID, record.BlobID, "", "missing",
	})
	if err != nil {
		test.Fatal(err)
	}
	blob, ok := blobs[record.BlobID]
	if len(blobs) != 1 || !ok {
		test.Fatalf("blobs = %#v", blobs)
	}
	if blob.RelativePath != record.RelativePath || blob.MediaURL == "" {
		test.Fatalf("hydrated blob = %#v", blob)
	}
}

func TestExportBlobToFileCopiesManagedFile(test *testing.T) {
	fixture := openMediaFixture(test)
	data := imageBytes(test, 3, 2, "png")
	record, err := uploadImage(fixture.service, fixture.ctx, "project", "export-blob.png", "image/png", data)
	if err != nil {
		test.Fatal(err)
	}
	target := filepath.Join(test.TempDir(), "blob-export.png")
	if err := fixture.service.ExportBlobToFile(fixture.ctx, record.BlobID, target); err != nil {
		test.Fatal(err)
	}
	exported, err := os.ReadFile(target)
	if err != nil {
		test.Fatal(err)
	}
	if !bytes.Equal(exported, data) {
		test.Fatal("exported bytes differ from the managed blob")
	}
}

func TestPrepareBlobFromFileArchivesAndCleansUp(test *testing.T) {
	fixture := openMediaFixture(test)
	sourcePath := filepath.Join(test.TempDir(), "prepared.png")
	if err := os.WriteFile(sourcePath, imageBytes(test, 4, 3, "png"), 0o600); err != nil {
		test.Fatal(err)
	}
	prepared, err := fixture.service.PrepareBlobFromFile(fixture.ctx, sourcePath)
	if err != nil {
		test.Fatal(err)
	}
	if prepared.Blob.ID == "" || prepared.Blob.MediaURL == "" || len(prepared.Statements) != 1 {
		test.Fatalf("prepared blob = %#v", prepared)
	}
	managedPath := filepath.Join(fixture.media.Root(), filepath.FromSlash(prepared.Blob.RelativePath))
	if _, err := os.Stat(managedPath); err != nil {
		test.Fatalf("managed file was not archived: %v", err)
	}
	if _, err := fixture.service.GetBlob(fixture.ctx, prepared.Blob.ID); err == nil {
		test.Fatal("prepared blob was committed before its insert statement ran")
	}
	prepared.Cleanup()
	prepared.Cleanup()
	if _, err := os.Stat(managedPath); !os.IsNotExist(err) {
		test.Fatalf("prepared cleanup left the managed file: %v", err)
	}
}

func TestPreparedBlobStatementCommitsBlobRecord(test *testing.T) {
	fixture := openMediaFixture(test)
	sourcePath := filepath.Join(test.TempDir(), "committed.png")
	if err := os.WriteFile(sourcePath, imageBytes(test, 3, 3, "png"), 0o600); err != nil {
		test.Fatal(err)
	}
	prepared, err := fixture.service.PrepareBlobFromFile(fixture.ctx, sourcePath)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.store.Transaction(fixture.ctx, prepared.Statements); err != nil {
		test.Fatal(err)
	}
	prepared.Commit()
	prepared.Cleanup()
	managedPath := filepath.Join(fixture.media.Root(), filepath.FromSlash(prepared.Blob.RelativePath))
	if _, err := os.Stat(managedPath); err != nil {
		test.Fatalf("committed file was removed by cleanup: %v", err)
	}
	blob, err := fixture.service.GetBlob(fixture.ctx, prepared.Blob.ID)
	if err != nil {
		test.Fatal(err)
	}
	if blob.Kind != "image" || blob.Width != 3 || blob.Height != 3 || blob.MediaURL == "" {
		test.Fatalf("committed blob = %#v", blob)
	}
}

func TestReuseBlobInProjectStatementsUsesOneWriteScope(test *testing.T) {
	fixture := openMediaFixture(test)
	first, err := uploadImage(fixture.service, fixture.ctx, "other-project", "source.png", "image/png", imageBytes(test, 5, 4, "png"))
	if err != nil {
		test.Fatal(err)
	}
	var created asset.Asset
	err = fixture.store.WithWrite(fixture.ctx, func(ctx context.Context) error {
		record, statements, wasCreated, err := fixture.service.ReuseBlobInProjectStatements(ctx, "project", first.BlobID, "library.png")
		if err != nil {
			return err
		}
		if !wasCreated || len(statements) != 1 {
			test.Fatalf("created = %v, statements = %#v", wasCreated, statements)
		}
		created = record
		_, err = fixture.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		test.Fatal(err)
	}
	if created.ID == first.ID || created.ProjectID != "project" || created.Name != "library.png" || created.BlobID != first.BlobID {
		test.Fatalf("created asset = %#v", created)
	}
	var reused asset.Asset
	err = fixture.store.WithWrite(fixture.ctx, func(ctx context.Context) error {
		var statements []sqlite.Statement
		var wasCreated bool
		reused, statements, wasCreated, err = fixture.service.ReuseBlobInProjectStatements(ctx, "project", first.BlobID, "again.png")
		if err != nil {
			return err
		}
		if wasCreated || statements != nil {
			test.Fatalf("second reuse created = %v, statements = %#v", wasCreated, statements)
		}
		return nil
	})
	if err != nil {
		test.Fatal(err)
	}
	if reused.ID != created.ID {
		test.Fatalf("reused asset = %#v, want %#v", reused, created)
	}
}
