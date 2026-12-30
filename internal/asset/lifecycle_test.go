package asset_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/rs/zerolog/log"
)

type usageCheckerFunc func(context.Context, string) ([]asset.AssetUsage, error)

func (fn usageCheckerFunc) AssetUsages(ctx context.Context, id string) ([]asset.AssetUsage, error) {
	return fn(ctx, id)
}

type blobHolderCheckerFunc func(context.Context, string) ([]asset.BlobHolder, error)

func (fn blobHolderCheckerFunc) BlobHolders(ctx context.Context, id string) ([]asset.BlobHolder, error) {
	return fn(ctx, id)
}

type projectCheckerFunc func(context.Context, string) (bool, error)

func (fn projectCheckerFunc) ProjectExists(ctx context.Context, id string) (bool, error) {
	return fn(ctx, id)
}

func managedPath(f *mediaFixture, rel string) string {
	return filepath.Join(f.media.Root(), filepath.FromSlash(rel))
}

func uploadTestPNG(t *testing.T, f *mediaFixture, projectID, name string, shade uint8) asset.Asset {
	t.Helper()
	rec, err := uploadImage(f.service, f.ctx, projectID, name, "image/png", testkit.PNGShade(4, 3, shade))
	if err != nil {
		t.Fatal(err)
	}
	return rec
}

func uploadOrphanBlob(t *testing.T, f *mediaFixture, name string, shade uint8) asset.Asset {
	t.Helper()
	rec := uploadTestPNG(t, f, "project", name, shade)
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{SQL: "DELETE FROM project_assets WHERE id=?", Args: []any{rec.ID}}}); err != nil {
		t.Fatal(err)
	}
	return rec
}

func recordInputRef(t *testing.T, f *mediaFixture, out, in asset.Asset) {
	t.Helper()
	if err := f.service.RecordAssetMetadata(f.ctx, asset.AssetMetadata{
		AssetID: out.ID, ProjectID: "project", ModelID: "model", InputMode: "reference",
		Prompt: asset.ArchivedPromptTokensFromText("保留配方"),
		Inputs: []asset.AssetMetadataInput{{SlotIndex: 0, Role: "reference", Kind: "image", Name: in.Name, InputAssetID: in.ID, InputBlobID: in.BlobID}},
	}); err != nil {
		t.Fatal(err)
	}
}

func requireMissing(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("path %s exists: %v", path, err)
	}
}

func captureLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	prev := log.Logger
	buf := &bytes.Buffer{}
	log.Logger = prev.Output(buf)
	t.Cleanup(func() { log.Logger = prev })
	return buf
}

func requireBlobRemovalLog(t *testing.T, out *bytes.Buffer, ctxLabel, path string) {
	t.Helper()
	for _, line := range bytes.Split(out.Bytes(), []byte("\n")) {
		var ev struct{ Message, Context, Path string }
		if json.Unmarshal(line, &ev) == nil && ev.Message == "asset: remove managed blob" && ev.Context == ctxLabel && ev.Path == path {
			return
		}
	}
	t.Fatalf("removal log (%s, %q) not found in %q", ctxLabel, path, out.String())
}

func TestBlobSharingReclaimAndExternalHolders(t *testing.T) {
	t.Parallel()
	t.Run("sharing_and_reclaim", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		first := uploadTestPNG(t, f, "project", "first.png", 10)
		if same, err := f.service.ReuseBlobInProject(f.ctx, "project", first.BlobID, "shared.png"); err != nil || same.ID != first.ID {
			t.Fatalf("same reuse = %#v, err=%v", same, err)
		}
		other, err := f.service.ReuseBlobInProject(f.ctx, "other-project", first.BlobID, "cross.png")
		if err != nil || other.ID == first.ID || other.BlobID != first.BlobID {
			t.Fatalf("cross reuse = %#v, err=%v", other, err)
		}
		if err := f.service.DeleteAsset(f.ctx, first.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(managedPath(f, first.RelativePath)); err != nil {
			t.Fatalf("shared blob deleted early: %v", err)
		}
		if err := f.service.DeleteAsset(f.ctx, other.ID); err != nil {
			t.Fatal(err)
		}
		requireMissing(t, managedPath(f, first.RelativePath))
		if _, err := f.service.GetBlob(f.ctx, first.BlobID); err == nil {
			t.Fatal("blob row survived last holder")
		}
	})

	t.Run("cleanup_and_external_holder_guard", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		kept := uploadTestPNG(t, f, "project", "kept.png", 20)
		orphan := uploadOrphanBlob(t, f, "orphan.png", 30)
		extHeld := uploadOrphanBlob(t, f, "ext-held.png", 40)
		f.service.RegisterBlobHolderChecker(blobHolderCheckerFunc(func(_ context.Context, id string) ([]asset.BlobHolder, error) {
			if id == extHeld.BlobID {
				return []asset.BlobHolder{{Scope: "external", HolderID: "h1"}}, nil
			}
			return nil, nil
		}))
		tmp := filepath.Join(f.media.Root(), "interrupted.tmp")
		if err := os.WriteFile(tmp, []byte("partial"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := f.service.CleanupIncompleteArchives(f.ctx); err != nil {
			t.Fatal(err)
		}
		requireMissing(t, managedPath(f, orphan.RelativePath))
		requireMissing(t, tmp)
		if _, err := f.service.GetBlob(f.ctx, orphan.BlobID); err == nil {
			t.Fatal("orphan blob survived")
		}
		if _, err := f.service.GetBlob(f.ctx, extHeld.BlobID); err != nil {
			t.Fatalf("externally held blob removed: %v", err)
		}
		if _, err := os.Stat(managedPath(f, kept.RelativePath)); err != nil {
			t.Fatalf("kept blob removed: %v", err)
		}
	})

	t.Run("reclaim_skips_empty_dup_missing_and_is_idempotent", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		for _, ids := range [][]string{nil, {}, {""}, {"missing-blob"}} {
			if err := f.service.ReclaimUnreferencedBlobs(f.ctx, ids); err != nil {
				t.Fatalf("reclaim %v = %v", ids, err)
			}
		}
		held := uploadTestPNG(t, f, "project", "held.png", 50)
		unref := uploadOrphanBlob(t, f, "unref.png", 60)
		batch := []string{"", unref.BlobID, unref.BlobID, "missing-blob", held.BlobID}
		if err := f.service.ReclaimUnreferencedBlobs(f.ctx, batch); err != nil {
			t.Fatal(err)
		}
		if _, err := f.service.GetBlob(f.ctx, unref.BlobID); !errors.Is(err, asset.ErrBlobNotFound) {
			t.Fatalf("unref lookup = %v", err)
		}
		requireMissing(t, managedPath(f, unref.RelativePath))
		if err := f.service.ReclaimUnreferencedBlobs(f.ctx, batch); err != nil {
			t.Fatal(err)
		}
		if _, err := f.service.GetBlob(f.ctx, held.BlobID); err != nil {
			t.Fatalf("held blob removed: %v", err)
		}
	})
}

func TestMetadataTwoTierDeletionAndUsageGuards(t *testing.T) {
	t.Parallel()
	t.Run("metadata_roundtrip_and_cross_project_reject", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		out := uploadTestPNG(t, f, "project", "out.png", 11)
		in := uploadTestPNG(t, f, "project", "in.png", 12)
		txt, err := f.service.CreateText(f.ctx, "project", "提示文本")
		if err != nil {
			t.Fatal(err)
		}
		promptTokens := []asset.ArchivedPromptToken{
			asset.NewArchivedTextToken("生成 "),
			asset.NewArchivedRefToken(0, "in"),
			asset.NewArchivedTextToken(" 并参考 "),
			asset.NewArchivedRefToken(1, "脚本"),
		}
		if err := f.service.RecordAssetMetadata(f.ctx, asset.AssetMetadata{
			AssetID: out.ID, ProjectID: "project", ProviderID: "provider", ModelID: "model",
			InputMode: "reference", Prompt: promptTokens, ParamsJSON: `{"duration":"5"}`,
			Inputs: []asset.AssetMetadataInput{
				{SlotIndex: 1, Role: "reference", Kind: "text", Name: "脚本", InputAssetID: txt.ID},
				{SlotIndex: 0, Role: "reference", Kind: "image", Name: "in.png", InputAssetID: in.ID, InputBlobID: in.BlobID},
			},
		}); err != nil {
			t.Fatal(err)
		}
		if got, err := f.service.GetAssetMetadata(f.ctx, out.ID); err != nil || got == nil || len(got.Inputs) != 2 || got.Inputs[0].SlotIndex != 0 || !asset.ArchivedPromptTokensEqual(got.Prompt, promptTokens) {
			t.Fatalf("metadata = %#v, err=%v", got, err)
		}
		if rec, err := f.service.GetAsset(f.ctx, out.ID); err != nil || !rec.HasMetadata {
			t.Fatalf("asset = %#v, err=%v", rec, err)
		}
		otherTxt, err := f.service.CreateText(f.ctx, "other", "跨项目")
		if err != nil {
			t.Fatal(err)
		}
		if err := f.service.RecordAssetMetadata(f.ctx, asset.AssetMetadata{
			AssetID: out.ID, ProjectID: "project", ModelID: "model", InputMode: "reference",
			Inputs: []asset.AssetMetadataInput{{SlotIndex: 2, Role: "reference", Kind: "text", InputAssetID: otherTxt.ID}},
		}); err == nil {
			t.Fatal("cross-project input accepted")
		}
		if empty, err := f.service.GetAssetMetadata(f.ctx, txt.ID); err != nil || empty != nil {
			t.Fatalf("plain metadata = %#v, err=%v", empty, err)
		}
	})

	t.Run("two_tier_detach_and_tier_one_block", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		in := uploadTestPNG(t, f, "project", "in.png", 21)
		out1 := uploadTestPNG(t, f, "project", "first-output.png", 22)
		out2 := uploadTestPNG(t, f, "project", "second-output.png", 23)
		recordInputRef(t, f, out1, in)

		if res, err := f.service.DeleteProjectAsset(f.ctx, in.ID, nil, false); err != nil || res.BlockedTier != asset.UsageTierDetachable || len(res.Usages) != 1 || res.Usages[0].OutputName != "first-output.png" {
			t.Fatalf("first block = %#v, err=%v", res, err)
		}
		if res, err := f.service.DeleteProjectAsset(f.ctx, in.ID, nil, true); err != nil || !res.ScopeExpanded || res.BlockedTier != asset.UsageTierDetachable {
			t.Fatalf("scope expansion = %#v, err=%v", res, err)
		}
		recordInputRef(t, f, out2, in)
		if res, err := f.service.DeleteProjectAsset(f.ctx, in.ID, []string{out1.ID}, true); err != nil || !res.ScopeExpanded || len(res.Usages) != 2 {
			t.Fatalf("second expansion = %#v, err=%v", res, err)
		}
		res, err := f.service.DeleteProjectAsset(f.ctx, in.ID, []string{out1.ID, out2.ID}, true)
		if err != nil || !res.Deleted {
			t.Fatalf("confirmed delete = %#v, err=%v", res, err)
		}
		if meta, err := f.service.GetAssetMetadata(f.ctx, out1.ID); err != nil || meta == nil || !meta.Inputs[0].Removed || meta.Inputs[0].InputAssetID != "" {
			t.Fatalf("detached metadata = %#v, err=%v", meta, err)
		}
		if _, err := f.service.GetBlob(f.ctx, in.BlobID); err == nil {
			t.Fatal("detached input blob remains")
		}

		blocked := uploadTestPNG(t, f, "project", "node.png", 24)
		f.service.RegisterUsageChecker(usageCheckerFunc(func(_ context.Context, id string) ([]asset.AssetUsage, error) {
			if id == blocked.ID {
				return []asset.AssetUsage{{Tier: asset.UsageTierBlocking, Kind: "node_content", NodeID: "n1"}}, nil
			}
			return nil, nil
		}))
		if bRes, err := f.service.DeleteProjectAsset(f.ctx, blocked.ID, nil, true); err != nil || bRes.Deleted || bRes.BlockedTier != asset.UsageTierBlocking {
			t.Fatalf("tier-1 block = %#v, err=%v", bRes, err)
		}
		if _, err := f.service.GetAsset(f.ctx, blocked.ID); err != nil {
			t.Fatalf("blocked asset disappeared: %v", err)
		}
	})
}

func TestProjectCheckerPreparedBlobsAndReuseStatements(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)
	existing := uploadTestPNG(t, f, "existing", "keep.png", 31)
	f.service.RegisterProjectChecker(projectCheckerFunc(func(_ context.Context, pid string) (bool, error) {
		return pid == "existing" || pid == "project", nil
	}))
	if _, err := f.service.ImportImageFile(f.ctx, "missing", testkit.WritePNG(t, "", "orphan.png", 3, 2)); err == nil {
		t.Fatal("ImportImageFile accepted missing project")
	}
	if _, err := f.service.ReuseBlobInProject(f.ctx, "missing", existing.BlobID, "copy.png"); err == nil {
		t.Fatal("ReuseBlobInProject accepted missing project")
	}
	if _, err := f.service.CreateText(f.ctx, "missing", "orphan"); err == nil {
		t.Fatal("CreateText accepted missing project")
	}
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs") != 1 {
		t.Fatal("orphan blob created for missing project")
	}

	if blobs, err := f.service.GetBlobs(f.ctx, []string{existing.BlobID, existing.BlobID, "", "missing"}); err != nil || len(blobs) != 1 || blobs[existing.BlobID].MediaURL == "" {
		t.Fatalf("GetBlobs = %#v, err=%v", blobs, err)
	}
	expTarget := filepath.Join(t.TempDir(), "blob-export.png")
	if err := f.service.ExportBlobToFile(f.ctx, existing.BlobID, expTarget); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(expTarget); err != nil || !bytes.Equal(got, testkit.PNGShade(4, 3, 31)) {
		t.Fatalf("ExportBlobToFile bytes mismatch: err=%v", err)
	}

	prep, err := f.service.PrepareBlobFromFile(f.ctx, testkit.WritePNG(t, "", "prep.png", 5, 4))
	if err != nil || len(prep.Statements) != 1 {
		t.Fatalf("PrepareBlobFromFile = %#v, err=%v", prep, err)
	}
	if _, err := f.service.GetBlob(f.ctx, prep.Blob.ID); err == nil {
		t.Fatal("prepared blob committed before transaction")
	}
	prepPath := managedPath(f, prep.Blob.RelativePath)
	prep.Cleanup()
	prep.Cleanup()
	requireMissing(t, prepPath)

	commitPrep, err := f.service.PrepareBlobFromFile(f.ctx, testkit.WritePNG(t, "", "commit.png", 3, 3))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, commitPrep.Statements); err != nil {
		t.Fatal(err)
	}
	commitPrep.Commit()
	commitPrep.Cleanup()
	if _, err := f.service.GetBlob(f.ctx, commitPrep.Blob.ID); err != nil {
		t.Fatalf("committed blob missing: %v", err)
	}

	var created asset.Asset
	if err := f.store.WithWrite(f.ctx, func(ctx context.Context) error {
		rec, stmts, wasNew, err := f.service.ReuseBlobInProjectStatements(ctx, "project", existing.BlobID, "lib.png")
		if err != nil || !wasNew || len(stmts) != 1 {
			return fmt.Errorf("reuse1 = %v %v %v", wasNew, len(stmts), err)
		}
		created = rec
		_, err = f.store.Transaction(ctx, stmts)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := f.store.WithWrite(f.ctx, func(ctx context.Context) error {
		reused, stmts, wasNew, err := f.service.ReuseBlobInProjectStatements(ctx, "project", existing.BlobID, "again.png")
		if err != nil || wasNew || stmts != nil || reused.ID != created.ID {
			return fmt.Errorf("reuse2 = %#v %v %v %v", reused, wasNew, stmts, err)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestReclaimAndDeleteErrorRollbacks(t *testing.T) {
	t.Parallel()
	checkerErr := errors.New("blob holder checker failed")

	t.Run("reclaim_aborts", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		held := uploadTestPNG(t, f, "project", "held.png", 41)
		reclaimable := uploadOrphanBlob(t, f, "reclaimable.png", 42)
		errBlob := uploadOrphanBlob(t, f, "err.png", 43)
		var saw1, saw2 bool
		f.service.RegisterBlobHolderChecker(blobHolderCheckerFunc(func(_ context.Context, id string) ([]asset.BlobHolder, error) {
			if id == errBlob.BlobID {
				saw1 = true
				return []asset.BlobHolder{{Scope: "s", HolderID: "h"}}, nil
			}
			return nil, nil
		}))
		f.service.RegisterBlobHolderChecker(blobHolderCheckerFunc(func(_ context.Context, id string) ([]asset.BlobHolder, error) {
			if id == errBlob.BlobID {
				saw2 = true
				return nil, checkerErr
			}
			return nil, nil
		}))
		if err := f.service.ReclaimUnreferencedBlobs(f.ctx, []string{held.BlobID, reclaimable.BlobID, errBlob.BlobID}); !errors.Is(err, checkerErr) || !saw1 || !saw2 {
			t.Fatalf("checker abort = %v saw=(%v,%v)", err, saw1, saw2)
		}
		if _, err := os.Stat(managedPath(f, reclaimable.RelativePath)); err != nil {
			t.Fatalf("reclaimable removed on checker error: %v", err)
		}

		f2 := openMediaFixture(t)
		r2 := uploadOrphanBlob(t, f2, "r2.png", 44)
		c2 := uploadOrphanBlob(t, f2, "c2.png", 45)
		if _, err := f2.store.Transaction(f2.ctx, []sqlite.Statement{{SQL: "UPDATE blobs SET relative_path=? WHERE id=?", Args: []any{[]byte("bad"), c2.BlobID}}}); err != nil {
			t.Fatal(err)
		}
		if err := f2.service.ReclaimUnreferencedBlobs(f2.ctx, []string{r2.BlobID, c2.BlobID}); err == nil || !strings.Contains(err.Error(), "unexpected type") {
			t.Fatalf("corrupt path err = %v", err)
		}
		if _, err := f2.service.GetBlob(f2.ctx, c2.BlobID); err == nil {
			t.Fatal("corrupt blob unexpectedly readable")
		}
		if testkit.RowCount(t, f2.store, "SELECT COUNT(*) FROM blobs") != 2 {
			t.Fatal("blob deleted on corrupt path error")
		}

		f3 := openMediaFixture(t)
		b1 := uploadOrphanBlob(t, f3, "b1.png", 46)
		b2 := uploadOrphanBlob(t, f3, "b2.png", 47)
		if _, err := f3.store.Transaction(f3.ctx, []sqlite.Statement{{
			SQL: fmt.Sprintf("CREATE TRIGGER rej_blob BEFORE DELETE ON blobs WHEN OLD.id='%s' BEGIN SELECT RAISE(ABORT,'reclaim rollback'); END", b2.BlobID),
		}}); err != nil {
			t.Fatal(err)
		}
		if err := f3.service.ReclaimUnreferencedBlobs(f3.ctx, []string{b1.BlobID, b2.BlobID}); err == nil || !strings.Contains(err.Error(), "reclaim rollback") {
			t.Fatalf("trigger abort = %v", err)
		}
		if _, err := f3.service.GetBlob(f3.ctx, b1.BlobID); err != nil {
			t.Fatalf("b1 removed on rollback: %v", err)
		}
	})

	t.Run("delete_aborts", func(t *testing.T) {
		t.Parallel()
		f := openMediaFixture(t)
		in := uploadTestPNG(t, f, "project", "in.png", 51)
		out := uploadTestPNG(t, f, "project", "out.png", 52)
		recordInputRef(t, f, out, in)
		if err := f.store.Close(); err != nil {
			t.Fatal(err)
		}
		raw, err := sqlite.Open(f.ctx, f.dbPath, sqlite.OpenOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := raw.Execute(f.ctx, "PRAGMA foreign_keys=OFF"); err != nil {
			t.Fatal(err)
		}
		if _, err := raw.Execute(f.ctx, "DELETE FROM blobs WHERE id=?", in.BlobID); err != nil {
			t.Fatal(err)
		}
		if err := raw.Close(); err != nil {
			t.Fatal(err)
		}
		f.store = testkit.OpenStoreAt(t, f.dbPath)
		f.service = asset.New(f.store, f.changes, f.media)
		if res, err := f.service.DeleteProjectAsset(f.ctx, in.ID, []string{out.ID}, true); !errors.Is(err, asset.ErrBlobNotFound) || res.Deleted {
			t.Fatalf("missing blob delete = %#v, err=%v", res, err)
		}

		f2 := openMediaFixture(t)
		in2 := uploadTestPNG(t, f2, "project", "in2.png", 53)
		out2 := uploadTestPNG(t, f2, "project", "out2.png", 54)
		recordInputRef(t, f2, out2, in2)
		if _, err := f2.store.Transaction(f2.ctx, []sqlite.Statement{{SQL: "CREATE TRIGGER rej_del BEFORE DELETE ON blobs BEGIN SELECT RAISE(ABORT,'detach rollback'); END"}}); err != nil {
			t.Fatal(err)
		}
		rec := testkit.NewChangeRecorder(t, f2.changes)
		if res, err := f2.service.DeleteProjectAsset(f2.ctx, in2.ID, []string{out2.ID}, true); err == nil || res.Deleted || len(rec.Snapshot()) != 0 {
			t.Fatalf("trigger delete = %#v, err=%v", res, err)
		}

		f3 := openMediaFixture(t)
		in3 := uploadTestPNG(t, f3, "project", "in3.png", 55)
		if _, err := f3.service.ReuseBlobInProject(f3.ctx, "other-project", in3.BlobID, "shared.png"); err != nil {
			t.Fatal(err)
		}
		f3.service.RegisterBlobHolderChecker(blobHolderCheckerFunc(func(_ context.Context, id string) ([]asset.BlobHolder, error) {
			if id == in3.BlobID {
				return nil, checkerErr
			}
			return nil, nil
		}))
		if res, err := f3.service.DeleteProjectAsset(f3.ctx, in3.ID, nil, true); !errors.Is(err, checkerErr) || res.Deleted {
			t.Fatalf("checker error delete = %#v, err=%v", res, err)
		}
	})
}

func TestManagedRemovalErrorsAndCleanupBoundaries(t *testing.T) {
	// serial: mutates global log.Logger; keep serial
	f := openMediaFixture(t)
	blocked := uploadOrphanBlob(t, f, "blocked.png", 61)
	healthy := uploadOrphanBlob(t, f, "healthy.png", 62)
	bPath := managedPath(f, blocked.RelativePath)
	if err := os.Remove(bPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(bPath, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bPath, "child.bin"), []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}

	held := uploadTestPNG(t, f, "project", "held.png", 63)
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: "INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at) VALUES('empty-rel','image','image/png','',0,0,0,0,0.0,1)",
	}}); err != nil {
		t.Fatal(err)
	}
	out := captureLog(t)
	if err := f.service.ReclaimUnreferencedBlobs(f.ctx, []string{blocked.BlobID, healthy.BlobID, "empty-rel"}); err != nil {
		t.Fatal(err)
	}
	requireMissing(t, managedPath(f, healthy.RelativePath))
	if _, err := os.Stat(managedPath(f, held.RelativePath)); err != nil {
		t.Fatalf("held file removed: %v", err)
	}
	requireBlobRemovalLog(t, out, "reclaimed blob", bPath)
	requireBlobRemovalLog(t, out, "reclaimed blob", f.media.Root())

	inMiss := uploadTestPNG(t, f, "project", "in-miss.png", 64)
	outA := uploadTestPNG(t, f, "project", "out-a.png", 65)
	recordInputRef(t, f, outA, inMiss)
	if err := os.Remove(managedPath(f, inMiss.RelativePath)); err != nil {
		t.Fatal(err)
	}
	rec := testkit.NewChangeRecorder(t, f.changes)
	if res, err := f.service.DeleteProjectAsset(f.ctx, inMiss.ID, []string{outA.ID}, true); err != nil || !res.Deleted {
		t.Fatalf("missing file delete = %#v, err=%v", res, err)
	}
	gotEvents := rec.Snapshot()
	if len(gotEvents) != 2 ||
		gotEvents[0].Resource != platform.AssetResource || gotEvents[0].ID != inMiss.ID || gotEvents[0].Kind != "deleted" ||
		gotEvents[1].Resource != platform.AssetResource || gotEvents[1].ID != outA.ID || gotEvents[1].Kind != "updated" ||
		gotEvents[0].Revision == 0 || gotEvents[1].Revision <= gotEvents[0].Revision {
		t.Fatalf("events = %#v", gotEvents)
	}

	inDir := uploadTestPNG(t, f, "project", "in-dir.png", 66)
	dirPath := managedPath(f, inDir.RelativePath)
	if err := os.Remove(dirPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(dirPath, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dirPath, "child.bin"), []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	out2 := captureLog(t)
	if res, err := f.service.DeleteProjectAsset(f.ctx, inDir.ID, nil, false); err != nil || !res.Deleted {
		t.Fatalf("dir delete = %#v, err=%v", res, err)
	}
	requireBlobRemovalLog(t, out2, "deleted blob", dirPath)

	// Empty blob table & undeletable orphan stop boundary.
	fEmpty := openMediaFixture(t)
	orphan := filepath.Join(fEmpty.media.Root(), "nested", "orphaned.jpg")
	if err := os.MkdirAll(filepath.Dir(orphan), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(orphan, []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := fEmpty.service.CleanupIncompleteArchives(fEmpty.ctx); err != nil {
		t.Fatal(err)
	}
	requireMissing(t, orphan)

	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		return
	}
	fLock := openMediaFixture(t)
	staged := uploadOrphanBlob(t, fLock, "staged.png", 67)
	root := fLock.media.Root()
	before, lockedDir := filepath.Join(root, "a_before.tmp"), filepath.Join(root, "b_locked")
	lockedOrphan, after := filepath.Join(lockedDir, "orphan.bin"), filepath.Join(root, "c_after.tmp")
	if err := os.WriteFile(before, []byte("b"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(lockedDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lockedOrphan, []byte("o"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(lockedDir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(lockedDir, 0o700) })
	if err := os.WriteFile(after, []byte("a"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := fLock.service.CleanupIncompleteArchives(fLock.ctx); err == nil || !strings.Contains(err.Error(), "asset: remove orphaned media file") {
		t.Fatalf("cleanup undeletable = %v", err)
	}
	if _, err := fLock.service.GetBlob(fLock.ctx, staged.BlobID); !errors.Is(err, asset.ErrBlobNotFound) {
		t.Fatalf("staged blob = %v", err)
	}
	requireMissing(t, before)
	if _, err := os.Stat(after); err != nil {
		t.Fatalf("cleanup did not stop at undeletable orphan: %v", err)
	}
	if err := os.Chmod(lockedDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := fLock.service.CleanupIncompleteArchives(fLock.ctx); err != nil {
		t.Fatal(err)
	}
	requireMissing(t, lockedOrphan)
	requireMissing(t, after)
}
