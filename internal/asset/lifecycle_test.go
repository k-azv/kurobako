package asset_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/rs/zerolog/log"
)

type usageCheckerFunc func(context.Context, string) ([]asset.AssetUsage, error)

func (checker usageCheckerFunc) AssetUsages(ctx context.Context, id string) ([]asset.AssetUsage, error) {
	return checker(ctx, id)
}

type blobHolderCheckerFunc func(context.Context, string) ([]asset.BlobHolder, error)

func (checker blobHolderCheckerFunc) BlobHolders(ctx context.Context, blobID string) ([]asset.BlobHolder, error) {
	return checker(ctx, blobID)
}

func managedMediaPath(fixture *mediaFixture, relativePath string) string {
	return filepath.Join(fixture.media.Root(), filepath.FromSlash(relativePath))
}

func removeProjectAssetHolder(test *testing.T, fixture *mediaFixture, assetID string) {
	test.Helper()
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: "DELETE FROM project_assets WHERE id=?", Args: []any{assetID},
	}}); err != nil {
		test.Fatal(err)
	}
}

func uploadUnreferencedImage(test *testing.T, fixture *mediaFixture, fileName string) asset.Asset {
	test.Helper()
	record, err := uploadImage(
		fixture.service,
		fixture.ctx,
		"project",
		fileName,
		"image/png",
		imageBytes(test, 3, 2, "png"),
	)
	if err != nil {
		test.Fatal(err)
	}
	removeProjectAssetHolder(test, fixture, record.ID)
	return record
}

func recordInputReference(test *testing.T, fixture *mediaFixture, output, input asset.Asset) {
	test.Helper()
	if err := fixture.service.RecordAssetMetadata(fixture.ctx, asset.AssetMetadata{
		AssetID: output.ID, ProjectID: "project", ModelID: "model", InputMode: "reference",
		Inputs: []asset.AssetMetadataInput{{
			SlotIndex: 0, Role: "reference", Kind: "image", Name: input.Name,
			InputAssetID: input.ID, InputBlobID: input.BlobID,
		}},
	}); err != nil {
		test.Fatal(err)
	}
}

func requirePathMissing(test *testing.T, path string) {
	test.Helper()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		test.Fatalf("path %s exists or cannot be inspected: %v", path, err)
	}
}

func captureDefaultLogger(test *testing.T) *bytes.Buffer {
	test.Helper()
	previousLogger := log.Logger
	output := &bytes.Buffer{}
	log.Logger = previousLogger.Output(output)
	test.Cleanup(func() { log.Logger = previousLogger })
	return output
}

func requireManagedBlobRemovalLog(test *testing.T, output *bytes.Buffer, contextLabel, path string) {
	test.Helper()
	for _, line := range bytes.Split(output.Bytes(), []byte("\n")) {
		var event struct {
			Message string `json:"message"`
			Context string `json:"context"`
			Path    string `json:"path"`
		}
		if json.Unmarshal(line, &event) == nil && event.Message == "asset: remove managed blob" &&
			event.Context == contextLabel && event.Path == path {
			return
		}
	}
	test.Fatalf("managed file removal for %s %q was not logged: %q", contextLabel, path, output.String())
}

func createCleanupOrphans(test *testing.T, root string) []string {
	test.Helper()
	nested := filepath.Join(root, "nested")
	if err := os.MkdirAll(nested, 0o700); err != nil {
		test.Fatal(err)
	}
	paths := []string{
		filepath.Join(root, "orphaned.png"),
		filepath.Join(root, "interrupted.tmp"),
		filepath.Join(nested, "orphaned.jpg"),
		filepath.Join(nested, "interrupted.tmp"),
	}
	for _, path := range paths {
		if err := os.WriteFile(path, []byte("partial"), 0o600); err != nil {
			test.Fatal(err)
		}
	}
	return paths
}

func openCleanupFixture(test *testing.T) *mediaFixture {
	test.Helper()
	fixture := openMediaFixture(test)
	if err := fixture.store.Close(); err != nil {
		test.Fatal(err)
	}
	if err := fixture.media.Close(); err != nil {
		test.Fatal(err)
	}
	media, err := platform.NewMediaServer(filepath.Join(test.TempDir(), "managed-media"))
	if err != nil {
		test.Fatal(err)
	}
	store, err := platform.OpenStore(fixture.ctx, fixture.dbPath)
	if err != nil {
		_ = media.Close()
		test.Fatal(err)
	}
	fixture.store = store
	fixture.media = media
	fixture.service = asset.New(store, fixture.changes, media)
	return fixture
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

func TestReclaimUnreferencedBlobsSkipsEmptyDuplicateAndMissingIDs(test *testing.T) {
	fixture := openMediaFixture(test)
	for _, blobIDs := range [][]string{nil, {}, {""}, {"missing-blob"}} {
		if err := fixture.service.ReclaimUnreferencedBlobs(fixture.ctx, blobIDs); err != nil {
			test.Fatalf("reclaim %#v = %v", blobIDs, err)
		}
	}
	held, err := uploadImage(fixture.service, fixture.ctx, "project", "held.png", "image/png", imageBytes(test, 3, 2, "png"))
	if err != nil {
		test.Fatal(err)
	}
	unreferenced := uploadUnreferencedImage(test, fixture, "unreferenced.png")
	batch := []string{"", unreferenced.BlobID, unreferenced.BlobID, "missing-blob", held.BlobID}
	if err := fixture.service.ReclaimUnreferencedBlobs(fixture.ctx, batch); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.service.GetBlob(fixture.ctx, unreferenced.BlobID); !errors.Is(err, asset.ErrBlobNotFound) {
		test.Fatalf("unreferenced blob lookup = %v", err)
	}
	requirePathMissing(test, managedMediaPath(fixture, unreferenced.RelativePath))
	if _, err := fixture.service.GetBlob(fixture.ctx, held.BlobID); err != nil {
		test.Fatalf("held blob was removed: %v", err)
	}
	if _, err := os.Stat(managedMediaPath(fixture, held.RelativePath)); err != nil {
		test.Fatalf("held blob file was removed: %v", err)
	}
	if err := fixture.service.ReclaimUnreferencedBlobs(fixture.ctx, batch); err != nil {
		test.Fatalf("idempotent reclaim = %v", err)
	}
	if _, err := fixture.service.GetBlob(fixture.ctx, held.BlobID); err != nil {
		test.Fatalf("held blob was removed by the second reclaim: %v", err)
	}
}

func TestReclaimUnreferencedBlobsAbortsBatchOnErrors(test *testing.T) {
	checkerErr := errors.New("blob holder checker failed")

	test.Run("holder checker", func(test *testing.T) {
		fixture := openMediaFixture(test)
		held, err := uploadImage(fixture.service, fixture.ctx, "project", "held.png", "image/png", imageBytes(test, 3, 2, "png"))
		if err != nil {
			test.Fatal(err)
		}
		reclaimable := uploadUnreferencedImage(test, fixture, "reclaimable.png")
		errorBlob := uploadUnreferencedImage(test, fixture, "checker-error.png")
		var firstSawErrorBlob bool
		var secondSawErrorBlob bool
		fixture.service.RegisterBlobHolderChecker(blobHolderCheckerFunc(func(_ context.Context, blobID string) ([]asset.BlobHolder, error) {
			if blobID == errorBlob.BlobID {
				firstSawErrorBlob = true
				return []asset.BlobHolder{{Scope: "test_holder", HolderID: "checker-holder"}}, nil
			}
			return nil, nil
		}))
		fixture.service.RegisterBlobHolderChecker(blobHolderCheckerFunc(func(_ context.Context, blobID string) ([]asset.BlobHolder, error) {
			if blobID == errorBlob.BlobID {
				secondSawErrorBlob = true
				return nil, checkerErr
			}
			return nil, nil
		}))

		err = fixture.service.ReclaimUnreferencedBlobs(fixture.ctx, []string{
			held.BlobID, reclaimable.BlobID, errorBlob.BlobID,
		})
		if !errors.Is(err, checkerErr) {
			test.Fatalf("reclaim error = %v", err)
		}
		if !firstSawErrorBlob || !secondSawErrorBlob {
			test.Fatalf("checker calls = first:%v second:%v", firstSawErrorBlob, secondSawErrorBlob)
		}
		for _, record := range []asset.Asset{held, reclaimable, errorBlob} {
			if _, err := fixture.service.GetBlob(fixture.ctx, record.BlobID); err != nil {
				test.Fatalf("blob %s was removed after checker failure: %v", record.BlobID, err)
			}
			if _, err := os.Stat(managedMediaPath(fixture, record.RelativePath)); err != nil {
				test.Fatalf("managed file %s was removed after checker failure: %v", record.RelativePath, err)
			}
		}
	})

	test.Run("stored relative path type", func(test *testing.T) {
		fixture := openMediaFixture(test)
		reclaimable := uploadUnreferencedImage(test, fixture, "reclaimable.png")
		corrupt := uploadUnreferencedImage(test, fixture, "corrupt-path.png")
		if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
			SQL:  "UPDATE blobs SET relative_path=? WHERE id=?",
			Args: []any{[]byte("not-a-path"), corrupt.BlobID},
		}}); err != nil {
			test.Fatal(err)
		}

		err := fixture.service.ReclaimUnreferencedBlobs(fixture.ctx, []string{reclaimable.BlobID, corrupt.BlobID})
		if err == nil || !strings.Contains(err.Error(), "unexpected type") {
			test.Fatalf("reclaim with corrupt path = %v", err)
		}
		if _, err := fixture.service.GetBlob(fixture.ctx, reclaimable.BlobID); err != nil {
			test.Fatalf("valid blob was removed after a read error: %v", err)
		}
		if _, err := fixture.service.GetBlob(fixture.ctx, corrupt.BlobID); err == nil {
			test.Fatal("corrupt blob unexpectedly remained readable")
		}
		rows, err := fixture.store.Query(fixture.ctx, "SELECT COUNT(*) FROM blobs")
		if err != nil {
			test.Fatal(err)
		}
		if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 2 {
			test.Fatalf("blob rows after read error = %#v", rows.Values)
		}
		for _, record := range []asset.Asset{reclaimable, corrupt} {
			if _, err := os.Stat(managedMediaPath(fixture, record.RelativePath)); err != nil {
				test.Fatalf("managed file %s was removed after a read error: %v", record.RelativePath, err)
			}
		}
	})

	test.Run("delete transaction", func(test *testing.T) {
		fixture := openMediaFixture(test)
		first := uploadUnreferencedImage(test, fixture, "first.png")
		second := uploadUnreferencedImage(test, fixture, "second.png")
		triggerSQL := fmt.Sprintf(`CREATE TRIGGER reject_reclaim_blob_delete
			BEFORE DELETE ON blobs
			WHEN OLD.id = '%s'
			BEGIN
				SELECT RAISE(ABORT,'reclaim rollback sentinel');
			END`, second.BlobID)
		if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
			SQL: triggerSQL,
		}}); err != nil {
			test.Fatal(err)
		}

		err := fixture.service.ReclaimUnreferencedBlobs(fixture.ctx, []string{first.BlobID, second.BlobID})
		if err == nil || !strings.Contains(err.Error(), "reclaim rollback sentinel") {
			test.Fatalf("reclaim with rejected delete = %v", err)
		}
		for _, record := range []asset.Asset{first, second} {
			if _, err := fixture.service.GetBlob(fixture.ctx, record.BlobID); err != nil {
				test.Fatalf("blob %s was removed after transaction failure: %v", record.BlobID, err)
			}
			if _, err := os.Stat(managedMediaPath(fixture, record.RelativePath)); err != nil {
				test.Fatalf("managed file %s was removed after transaction failure: %v", record.RelativePath, err)
			}
		}
	})
}

func TestReclaimUnreferencedBlobsIgnoresManagedFileRemovalErrors(test *testing.T) {
	fixture := openMediaFixture(test)
	blocked := uploadUnreferencedImage(test, fixture, "blocked.png")
	healthy := uploadUnreferencedImage(test, fixture, "healthy.png")
	blockedPath := managedMediaPath(fixture, blocked.RelativePath)
	healthyPath := managedMediaPath(fixture, healthy.RelativePath)
	if err := os.Remove(blockedPath); err != nil {
		test.Fatal(err)
	}
	if err := os.Mkdir(blockedPath, 0o700); err != nil {
		test.Fatal(err)
	}
	childPath := filepath.Join(blockedPath, "child.bin")
	if err := os.WriteFile(childPath, []byte("retained"), 0o600); err != nil {
		test.Fatal(err)
	}
	logOutput := captureDefaultLogger(test)

	if err := fixture.service.ReclaimUnreferencedBlobs(fixture.ctx, []string{blocked.BlobID, healthy.BlobID}); err != nil {
		test.Fatal(err)
	}
	for _, record := range []asset.Asset{blocked, healthy} {
		if _, err := fixture.service.GetBlob(fixture.ctx, record.BlobID); !errors.Is(err, asset.ErrBlobNotFound) {
			test.Fatalf("reclaimed blob lookup for %s = %v", record.BlobID, err)
		}
	}
	info, err := os.Stat(blockedPath)
	if err != nil {
		test.Fatalf("blocked managed path was removed: %v", err)
	}
	if !info.IsDir() {
		test.Fatalf("blocked managed path mode = %v", info.Mode())
	}
	if _, err := os.Stat(childPath); err != nil {
		test.Fatalf("blocked managed path child was removed: %v", err)
	}
	requirePathMissing(test, healthyPath)
	requireManagedBlobRemovalLog(test, logOutput, "reclaimed blob", blockedPath)
}

func TestReclaimUnreferencedBlobsEmptyRelativePathLogsRootRemovalError(test *testing.T) {
	fixture := openMediaFixture(test)
	held, err := uploadImage(fixture.service, fixture.ctx, "project", "held.png", "image/png", imageBytes(test, 3, 2, "png"))
	if err != nil {
		test.Fatal(err)
	}
	emptyPathID := "empty-relative-path-blob"
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO blobs(
			id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at
		) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		Args: []any{
			emptyPathID, "image", "image/png", "", int64(0), 0, 0, 0, 0.0, 1,
		},
	}}); err != nil {
		test.Fatal(err)
	}
	logOutput := captureDefaultLogger(test)

	if err := fixture.service.ReclaimUnreferencedBlobs(fixture.ctx, []string{emptyPathID}); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.service.GetBlob(fixture.ctx, emptyPathID); !errors.Is(err, asset.ErrBlobNotFound) {
		test.Fatalf("empty-path blob lookup = %v", err)
	}
	if _, err := os.Stat(managedMediaPath(fixture, held.RelativePath)); err != nil {
		test.Fatalf("held managed file was removed: %v", err)
	}
	requireManagedBlobRemovalLog(test, logOutput, "reclaimed blob", fixture.media.Root())
}

func TestDeleteProjectAssetRequiresExistingBlobRow(test *testing.T) {
	fixture := openMediaFixture(test)
	input, err := uploadImage(fixture.service, fixture.ctx, "project", "input.png", "image/png", imageBytes(test, 4, 3, "png"))
	if err != nil {
		test.Fatal(err)
	}
	output, err := uploadImage(fixture.service, fixture.ctx, "project", "output.png", "image/png", imageBytes(test, 5, 4, "png"))
	if err != nil {
		test.Fatal(err)
	}
	recordInputReference(test, fixture, output, input)
	inputPath := managedMediaPath(fixture, input.RelativePath)
	if err := fixture.store.Close(); err != nil {
		test.Fatal(err)
	}
	raw, err := sqlite.Open(fixture.ctx, fixture.dbPath, sqlite.OpenOptions{})
	if err != nil {
		test.Fatal(err)
	}
	defer func() { _ = raw.Close() }()
	if _, err := raw.Execute(fixture.ctx, "PRAGMA foreign_keys=OFF"); err != nil {
		test.Fatal(err)
	}
	rows, err := raw.Query(fixture.ctx, "PRAGMA foreign_keys")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
		test.Fatalf("foreign keys pragma = %#v", rows.Values)
	}
	if _, err := raw.Execute(fixture.ctx, "DELETE FROM blobs WHERE id=?", input.BlobID); err != nil {
		test.Fatal(err)
	}
	if err := raw.Close(); err != nil {
		test.Fatal(err)
	}
	store, err := platform.OpenStore(fixture.ctx, fixture.dbPath)
	if err != nil {
		test.Fatal(err)
	}
	fixture.store = store
	fixture.service = asset.New(store, fixture.changes, fixture.media)
	rows, err = fixture.store.Query(fixture.ctx, "PRAGMA foreign_keys")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 1 {
		test.Fatalf("reopened foreign keys pragma = %#v", rows.Values)
	}

	result, err := fixture.service.DeleteProjectAsset(fixture.ctx, input.ID, []string{output.ID}, true)
	if !errors.Is(err, asset.ErrBlobNotFound) {
		test.Fatalf("delete with missing blob row = %v", err)
	}
	if result.Deleted {
		test.Fatal("delete with missing blob row reported success")
	}
	if _, err := fixture.service.GetAsset(fixture.ctx, input.ID); err != nil {
		test.Fatalf("input asset was removed: %v", err)
	}
	metadata, err := fixture.service.GetAssetMetadata(fixture.ctx, output.ID)
	if err != nil {
		test.Fatal(err)
	}
	if metadata == nil || len(metadata.Inputs) != 1 ||
		metadata.Inputs[0].Removed ||
		metadata.Inputs[0].InputAssetID != input.ID ||
		metadata.Inputs[0].InputBlobID != input.BlobID {
		test.Fatalf("metadata after missing blob failure = %#v", metadata)
	}
	if _, err := os.Stat(inputPath); err != nil {
		test.Fatalf("managed file was removed after missing blob failure: %v", err)
	}
}

func TestDeleteProjectAssetRollsBackOnBlobDeleteFailure(test *testing.T) {
	fixture := openMediaFixture(test)
	data := imageBytes(test, 4, 3, "png")
	input, err := uploadImage(fixture.service, fixture.ctx, "project", "input.png", "image/png", data)
	if err != nil {
		test.Fatal(err)
	}
	output, err := uploadImage(fixture.service, fixture.ctx, "project", "output.png", "image/png", imageBytes(test, 5, 4, "png"))
	if err != nil {
		test.Fatal(err)
	}
	recordInputReference(test, fixture, output, input)
	inputPath := managedMediaPath(fixture, input.RelativePath)
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: `CREATE TRIGGER reject_asset_blob_delete
			BEFORE DELETE ON blobs
			BEGIN
				SELECT RAISE(ABORT,'detach rollback sentinel');
			END`,
	}}); err != nil {
		test.Fatal(err)
	}
	var events []platform.Change
	unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
		events = append(events, change)
	})
	defer unsubscribe()

	result, err := fixture.service.DeleteProjectAsset(fixture.ctx, input.ID, []string{output.ID}, true)
	if err == nil || !strings.Contains(err.Error(), "detach rollback sentinel") {
		test.Fatalf("delete with rejected blob delete = %v", err)
	}
	if result.Deleted {
		test.Fatal("rolled-back delete reported success")
	}
	if len(events) != 0 {
		test.Fatalf("rolled-back delete notifications = %#v", events)
	}
	if _, err := fixture.service.GetAsset(fixture.ctx, input.ID); err != nil {
		test.Fatalf("input asset was removed after rollback: %v", err)
	}
	if _, err := fixture.service.GetBlob(fixture.ctx, input.BlobID); err != nil {
		test.Fatalf("input blob was removed after rollback: %v", err)
	}
	metadata, err := fixture.service.GetAssetMetadata(fixture.ctx, output.ID)
	if err != nil {
		test.Fatal(err)
	}
	if metadata == nil || len(metadata.Inputs) != 1 ||
		metadata.Inputs[0].Removed ||
		metadata.Inputs[0].InputAssetID != input.ID ||
		metadata.Inputs[0].InputBlobID != input.BlobID {
		test.Fatalf("metadata after rollback = %#v", metadata)
	}
	managedBytes, err := os.ReadFile(inputPath)
	if err != nil {
		test.Fatal(err)
	}
	if !bytes.Equal(managedBytes, data) {
		test.Fatal("managed file changed after rollback")
	}
}

func TestDeleteProjectAssetCommitsWhenManagedFileCannotBeRemoved(test *testing.T) {
	test.Run("missing file", func(test *testing.T) {
		fixture := openMediaFixture(test)
		input, err := uploadImage(fixture.service, fixture.ctx, "project", "input.png", "image/png", imageBytes(test, 4, 3, "png"))
		if err != nil {
			test.Fatal(err)
		}
		firstOutput, err := uploadImage(fixture.service, fixture.ctx, "project", "first-output.png", "image/png", imageBytes(test, 5, 4, "png"))
		if err != nil {
			test.Fatal(err)
		}
		secondOutput, err := uploadImage(fixture.service, fixture.ctx, "project", "second-output.png", "image/png", imageBytes(test, 6, 5, "png"))
		if err != nil {
			test.Fatal(err)
		}
		recordInputReference(test, fixture, firstOutput, input)
		recordInputReference(test, fixture, secondOutput, input)
		if err := os.Remove(managedMediaPath(fixture, input.RelativePath)); err != nil {
			test.Fatal(err)
		}
		outputIDs := []string{firstOutput.ID, secondOutput.ID}
		slices.Sort(outputIDs)
		var events []platform.Change
		unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
			events = append(events, change)
		})
		defer unsubscribe()

		result, err := fixture.service.DeleteProjectAsset(fixture.ctx, input.ID, outputIDs, true)
		if err != nil {
			test.Fatal(err)
		}
		if !result.Deleted {
			test.Fatalf("delete result = %#v", result)
		}
		if _, err := fixture.service.GetAsset(fixture.ctx, input.ID); !errors.Is(err, asset.ErrAssetNotFound) {
			test.Fatalf("deleted asset lookup = %v", err)
		}
		if _, err := fixture.service.GetBlob(fixture.ctx, input.BlobID); !errors.Is(err, asset.ErrBlobNotFound) {
			test.Fatalf("deleted blob lookup = %v", err)
		}
		expectedEvents := []platform.Change{{
			Resource: platform.AssetResource, ID: input.ID, Kind: "deleted",
		}}
		for _, outputID := range outputIDs {
			expectedEvents = append(expectedEvents, platform.Change{
				Resource: platform.AssetResource, ID: outputID, Kind: "updated",
			})
		}
		if !slices.Equal(events, expectedEvents) {
			test.Fatalf("delete notifications = %#v, want %#v", events, expectedEvents)
		}
		for _, output := range []asset.Asset{firstOutput, secondOutput} {
			metadata, err := fixture.service.GetAssetMetadata(fixture.ctx, output.ID)
			if err != nil {
				test.Fatal(err)
			}
			if metadata == nil || len(metadata.Inputs) != 1 ||
				!metadata.Inputs[0].Removed ||
				metadata.Inputs[0].InputAssetID != "" ||
				metadata.Inputs[0].InputBlobID != "" {
				test.Fatalf("detached metadata for %s = %#v", output.ID, metadata)
			}
		}
	})

	test.Run("nonempty directory", func(test *testing.T) {
		fixture := openMediaFixture(test)
		input, err := uploadImage(fixture.service, fixture.ctx, "project", "input.png", "image/png", imageBytes(test, 4, 3, "png"))
		if err != nil {
			test.Fatal(err)
		}
		inputPath := managedMediaPath(fixture, input.RelativePath)
		if err := os.Remove(inputPath); err != nil {
			test.Fatal(err)
		}
		if err := os.Mkdir(inputPath, 0o700); err != nil {
			test.Fatal(err)
		}
		childPath := filepath.Join(inputPath, "child.bin")
		if err := os.WriteFile(childPath, []byte("retained"), 0o600); err != nil {
			test.Fatal(err)
		}
		logOutput := captureDefaultLogger(test)
		var events []platform.Change
		unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
			events = append(events, change)
		})
		defer unsubscribe()

		result, err := fixture.service.DeleteProjectAsset(fixture.ctx, input.ID, nil, false)
		if err != nil {
			test.Fatal(err)
		}
		if !result.Deleted {
			test.Fatalf("delete result = %#v", result)
		}
		if _, err := fixture.service.GetAsset(fixture.ctx, input.ID); !errors.Is(err, asset.ErrAssetNotFound) {
			test.Fatalf("deleted asset lookup = %v", err)
		}
		if _, err := fixture.service.GetBlob(fixture.ctx, input.BlobID); !errors.Is(err, asset.ErrBlobNotFound) {
			test.Fatalf("deleted blob lookup = %v", err)
		}
		expectedEvents := []platform.Change{{
			Resource: platform.AssetResource, ID: input.ID, Kind: "deleted",
		}}
		if !slices.Equal(events, expectedEvents) {
			test.Fatalf("delete notifications = %#v, want %#v", events, expectedEvents)
		}
		info, err := os.Stat(inputPath)
		if err != nil {
			test.Fatalf("blocked managed path was removed: %v", err)
		}
		if !info.IsDir() {
			test.Fatalf("blocked managed path mode = %v", info.Mode())
		}
		if _, err := os.Stat(childPath); err != nil {
			test.Fatalf("blocked managed path child was removed: %v", err)
		}
		requireManagedBlobRemovalLog(test, logOutput, "deleted blob", inputPath)
	})
}

func TestDeleteProjectAssetPropagatesBlobHolderCheckerErrors(test *testing.T) {
	checkerErr := errors.New("blob holder checker failed")

	test.Run("existing project asset holder", func(test *testing.T) {
		fixture := openMediaFixture(test)
		input, err := uploadImage(fixture.service, fixture.ctx, "project", "input.png", "image/png", imageBytes(test, 4, 3, "png"))
		if err != nil {
			test.Fatal(err)
		}
		shared, err := fixture.service.ReuseBlobInProject(fixture.ctx, "other-project", input.BlobID, "shared.png")
		if err != nil {
			test.Fatal(err)
		}
		fixture.service.RegisterBlobHolderChecker(blobHolderCheckerFunc(func(_ context.Context, blobID string) ([]asset.BlobHolder, error) {
			if blobID == input.BlobID {
				return nil, checkerErr
			}
			return nil, nil
		}))
		var events []platform.Change
		unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
			events = append(events, change)
		})
		defer unsubscribe()

		result, err := fixture.service.DeleteProjectAsset(fixture.ctx, input.ID, nil, true)
		if !errors.Is(err, checkerErr) {
			test.Fatalf("delete with existing holder and checker error = %v", err)
		}
		if result.Deleted || len(events) != 0 {
			test.Fatalf("delete result/notifications = %#v/%#v", result, events)
		}
		if _, err := fixture.service.GetAsset(fixture.ctx, input.ID); err != nil {
			test.Fatalf("input asset was removed: %v", err)
		}
		if _, err := fixture.service.GetAsset(fixture.ctx, shared.ID); err != nil {
			test.Fatalf("shared asset was removed: %v", err)
		}
		if _, err := fixture.service.GetBlob(fixture.ctx, input.BlobID); err != nil {
			test.Fatalf("blob was removed: %v", err)
		}
		if _, err := os.Stat(managedMediaPath(fixture, input.RelativePath)); err != nil {
			test.Fatalf("managed file was removed: %v", err)
		}
	})

	test.Run("checker holder before error", func(test *testing.T) {
		fixture := openMediaFixture(test)
		input, err := uploadImage(fixture.service, fixture.ctx, "project", "input.png", "image/png", imageBytes(test, 4, 3, "png"))
		if err != nil {
			test.Fatal(err)
		}
		var firstChecked bool
		var secondChecked bool
		fixture.service.RegisterBlobHolderChecker(blobHolderCheckerFunc(func(_ context.Context, blobID string) ([]asset.BlobHolder, error) {
			if blobID == input.BlobID {
				firstChecked = true
				return []asset.BlobHolder{{Scope: "test_holder", HolderID: "first-checker"}}, nil
			}
			return nil, nil
		}))
		fixture.service.RegisterBlobHolderChecker(blobHolderCheckerFunc(func(_ context.Context, blobID string) ([]asset.BlobHolder, error) {
			if blobID == input.BlobID {
				secondChecked = true
				return nil, checkerErr
			}
			return nil, nil
		}))
		var events []platform.Change
		unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
			events = append(events, change)
		})
		defer unsubscribe()

		result, err := fixture.service.DeleteProjectAsset(fixture.ctx, input.ID, nil, true)
		if !errors.Is(err, checkerErr) {
			test.Fatalf("delete with checker holder and checker error = %v", err)
		}
		if !firstChecked || !secondChecked {
			test.Fatalf("checker calls = first:%v second:%v", firstChecked, secondChecked)
		}
		if result.Deleted || len(events) != 0 {
			test.Fatalf("delete result/notifications = %#v/%#v", result, events)
		}
		if _, err := fixture.service.GetAsset(fixture.ctx, input.ID); err != nil {
			test.Fatalf("input asset was removed: %v", err)
		}
		if _, err := fixture.service.GetBlob(fixture.ctx, input.BlobID); err != nil {
			test.Fatalf("blob was removed: %v", err)
		}
		if _, err := os.Stat(managedMediaPath(fixture, input.RelativePath)); err != nil {
			test.Fatalf("managed file was removed: %v", err)
		}
	})
}

func TestCleanupIncompleteArchivesAlwaysWalksManagedFiles(test *testing.T) {
	test.Run("empty blob table", func(test *testing.T) {
		fixture := openCleanupFixture(test)
		orphans := createCleanupOrphans(test, fixture.media.Root())
		if err := fixture.service.CleanupIncompleteArchives(fixture.ctx); err != nil {
			test.Fatal(err)
		}
		for _, path := range orphans {
			requirePathMissing(test, path)
		}
	})

	test.Run("held blobs only", func(test *testing.T) {
		fixture := openCleanupFixture(test)
		held, err := uploadImage(fixture.service, fixture.ctx, "project", "held.png", "image/png", imageBytes(test, 3, 2, "png"))
		if err != nil {
			test.Fatal(err)
		}
		orphans := createCleanupOrphans(test, fixture.media.Root())
		if err := fixture.service.CleanupIncompleteArchives(fixture.ctx); err != nil {
			test.Fatal(err)
		}
		for _, path := range orphans {
			requirePathMissing(test, path)
		}
		if _, err := fixture.service.GetBlob(fixture.ctx, held.BlobID); err != nil {
			test.Fatalf("held blob was removed: %v", err)
		}
		if _, err := os.Stat(managedMediaPath(fixture, held.RelativePath)); err != nil {
			test.Fatalf("held managed file was removed: %v", err)
		}
	})
}

func TestCleanupIncompleteArchivesStopsAtUndeletableOrphan(test *testing.T) {
	if os.Geteuid() == 0 {
		test.Skip("permission failure is not reproducible as root")
	}
	fixture := openCleanupFixture(test)
	staged := uploadUnreferencedImage(test, fixture, "staged.png")
	root := fixture.media.Root()
	beforePath := filepath.Join(root, "a_before.tmp")
	if err := os.WriteFile(beforePath, []byte("before"), 0o600); err != nil {
		test.Fatal(err)
	}
	lockedDir := filepath.Join(root, "b_locked")
	if err := os.Mkdir(lockedDir, 0o700); err != nil {
		test.Fatal(err)
	}
	orphanPath := filepath.Join(lockedDir, "orphan.bin")
	if err := os.WriteFile(orphanPath, []byte("orphan"), 0o600); err != nil {
		test.Fatal(err)
	}
	if err := os.Chmod(lockedDir, 0o500); err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() {
		_ = os.Chmod(lockedDir, 0o700)
	})
	afterPath := filepath.Join(root, "c_after.tmp")
	if err := os.WriteFile(afterPath, []byte("after"), 0o600); err != nil {
		test.Fatal(err)
	}

	err := fixture.service.CleanupIncompleteArchives(fixture.ctx)
	if err == nil || !strings.Contains(err.Error(), "asset: remove orphaned media file") {
		test.Fatalf("cleanup with undeletable orphan = %v", err)
	}
	if _, err := fixture.service.GetBlob(fixture.ctx, staged.BlobID); !errors.Is(err, asset.ErrBlobNotFound) {
		test.Fatalf("staged zero-holder blob lookup = %v", err)
	}
	requirePathMissing(test, beforePath)
	if _, err := os.Stat(afterPath); err != nil {
		test.Fatalf("cleanup did not stop at the undeletable orphan: %v", err)
	}

	if err := os.Chmod(lockedDir, 0o700); err != nil {
		test.Fatal(err)
	}
	if err := fixture.service.CleanupIncompleteArchives(fixture.ctx); err != nil {
		test.Fatalf("cleanup after restoring permissions = %v", err)
	}
	requirePathMissing(test, orphanPath)
	requirePathMissing(test, afterPath)
}
