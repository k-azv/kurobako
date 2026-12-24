package asset_test

import (
	"context"
	"errors"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func recordDerivation(t *testing.T, f *mediaFixture, out asset.Asset, derivation asset.AssetDerivation) {
	t.Helper()
	err := f.store.WithWrite(f.ctx, func(ctx context.Context) error {
		stmts, err := f.service.PreparedAssetDerivationStatements(ctx, out, derivation)
		if err != nil {
			return err
		}
		_, err = f.store.Transaction(ctx, stmts)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestAssetDerivationSchemaProjectionAndIsolation(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)
	testkit.AssertForeignKeys(t, f.store)

	src := uploadTestPNG(t, f, "project", "source.png", 10)
	derived := uploadTestPNG(t, f, "project", "source-crop.png", 11)
	aiOut := uploadTestPNG(t, f, "project", "ai.png", 12)
	otherSrc := uploadTestPNG(t, f, "other", "other.png", 13)
	plain := uploadTestPNG(t, f, "project", "plain.png", 14)

	recordInputRef(t, f, aiOut, src)

	const cropParams = `{"x":1,"y":0,"width":2,"height":3,"source_width":4,"source_height":3,"aspect_ratio":"free"}`
	// Reject invalid params, missing operation, duplicate slots, cross-project input, mismatched blob, and empty role.
	for _, tc := range []struct {
		name string
		d    asset.AssetDerivation
	}{
		{"empty_operation", asset.AssetDerivation{AssetID: derived.ID, ProjectID: "project", ParamsJSON: cropParams}},
		{"invalid_json", asset.AssetDerivation{AssetID: derived.ID, ProjectID: "project", Operation: "image_crop", ParamsJSON: "{"}},
		{"non_object_json", asset.AssetDerivation{AssetID: derived.ID, ProjectID: "project", Operation: "image_crop", ParamsJSON: "[]"}},
		{"null_json", asset.AssetDerivation{AssetID: derived.ID, ProjectID: "project", Operation: "image_crop", ParamsJSON: "null"}},
		{"empty_role", asset.AssetDerivation{AssetID: derived.ID, ProjectID: "project", Operation: "image_crop", ParamsJSON: cropParams, Inputs: []asset.AssetDerivationInput{{SlotIndex: 0, Kind: "image", InputAssetID: src.ID, InputBlobID: src.BlobID}}}},
		{"duplicate_slot", asset.AssetDerivation{AssetID: derived.ID, ProjectID: "project", Operation: "image_crop", ParamsJSON: cropParams, Inputs: []asset.AssetDerivationInput{
			{SlotIndex: 0, Role: "source", Kind: "image", InputAssetID: src.ID, InputBlobID: src.BlobID},
			{SlotIndex: 0, Role: "mask", Kind: "image", InputAssetID: plain.ID, InputBlobID: plain.BlobID},
		}}},
		{"cross_project_input", asset.AssetDerivation{AssetID: derived.ID, ProjectID: "project", Operation: "image_crop", ParamsJSON: cropParams, Inputs: []asset.AssetDerivationInput{
			{SlotIndex: 0, Role: "source", Kind: "image", InputAssetID: otherSrc.ID, InputBlobID: otherSrc.BlobID},
		}}},
		{"mismatched_blob", asset.AssetDerivation{AssetID: derived.ID, ProjectID: "project", Operation: "image_crop", ParamsJSON: cropParams, Inputs: []asset.AssetDerivationInput{
			{SlotIndex: 0, Role: "source", Kind: "image", InputAssetID: src.ID, InputBlobID: plain.BlobID},
		}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := f.store.WithWrite(f.ctx, func(ctx context.Context) error {
				_, err := f.service.PreparedAssetDerivationStatements(ctx, derived, tc.d)
				return err
			})
			if err == nil {
				t.Fatalf("%s unexpectedly accepted", tc.name)
			}
		})
	}

	recordDerivation(t, f, derived, asset.AssetDerivation{
		AssetID:    derived.ID,
		ProjectID:  "project",
		Operation:  "image_crop",
		ParamsJSON: cropParams,
		Inputs: []asset.AssetDerivationInput{
			{SlotIndex: 1, Role: "mask", Kind: "image", Name: "mask.png", InputAssetID: plain.ID, InputBlobID: plain.BlobID},
			{SlotIndex: 0, Role: "source", Kind: "image", Name: src.Name, InputAssetID: src.ID, InputBlobID: src.BlobID},
		},
	})

	// Foreign key constraints enforce project_id alignment and cascade delete.
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO asset_derivation_inputs(id,output_asset_id,project_id,slot_index,role,kind,name,removed) VALUES('bad-fk',?,'other',2,'source','image','bad',0)`,
		Args: []any{derived.ID},
	}}); err == nil {
		t.Fatal("composite foreign key allowed mismatched project_id on asset_derivation_inputs")
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO asset_derivations(asset_id,project_id,operation,params_json,created_at) VALUES(?,'other','image_crop','{}',1)`,
		Args: []any{plain.ID},
	}}); err == nil {
		t.Fatal("composite foreign key allowed mismatched project_id on asset_derivations")
	}

	got, err := f.service.GetAssetDerivation(f.ctx, derived.ID)
	if err != nil || got == nil {
		t.Fatalf("GetAssetDerivation = %#v, err=%v", got, err)
	}
	if got.Operation != "image_crop" || got.ParamsJSON != cropParams || got.CreatedAt == 0 ||
		len(got.Inputs) != 2 || got.Inputs[0].SlotIndex != 0 || got.Inputs[0].Role != "source" ||
		got.Inputs[0].InputAssetID != src.ID || got.Inputs[0].InputBlobID != src.BlobID ||
		got.Inputs[1].SlotIndex != 1 || got.Inputs[1].Role != "mask" {
		t.Fatalf("unexpected derivation = %#v", got)
	}

	// Isolation across all asset/preview read paths.
	if meta, err := f.service.GetAssetMetadata(f.ctx, derived.ID); err != nil || meta != nil {
		t.Fatalf("derived GetAssetMetadata = %#v, err=%v", meta, err)
	}
	if empty, err := f.service.GetAssetDerivation(f.ctx, plain.ID); err != nil || empty != nil {
		t.Fatalf("plain GetAssetDerivation = %#v, err=%v", empty, err)
	}
	if _, err := f.service.GetAssetDerivation(f.ctx, "missing-asset"); !errors.Is(err, asset.ErrAssetNotFound) {
		t.Fatalf("missing GetAssetDerivation = %v, want ErrAssetNotFound", err)
	}

	recDerived, err := f.service.GetAsset(f.ctx, derived.ID)
	if err != nil || recDerived.HasMetadata || !recDerived.HasDerivation {
		t.Fatalf("derived GetAsset flags = (%v, %v), err=%v", recDerived.HasMetadata, recDerived.HasDerivation, err)
	}
	recAI, err := f.service.GetAsset(f.ctx, aiOut.ID)
	if err != nil || !recAI.HasMetadata || recAI.HasDerivation {
		t.Fatalf("ai GetAsset flags = (%v, %v), err=%v", recAI.HasMetadata, recAI.HasDerivation, err)
	}
	recPlain, err := f.service.GetAsset(f.ctx, plain.ID)
	if err != nil || recPlain.HasMetadata || recPlain.HasDerivation {
		t.Fatalf("plain GetAsset flags = (%v, %v), err=%v", recPlain.HasMetadata, recPlain.HasDerivation, err)
	}

	batch, err := f.service.GetAssets(f.ctx, []string{derived.ID, aiOut.ID, plain.ID})
	if err != nil || batch[derived.ID].HasMetadata || !batch[derived.ID].HasDerivation ||
		!batch[aiOut.ID].HasMetadata || batch[aiOut.ID].HasDerivation {
		t.Fatalf("GetAssets flags = %#v, err=%v", batch, err)
	}
	listed, err := f.service.ListProjectAssets(f.ctx, "project")
	if err != nil {
		t.Fatal(err)
	}
	byID := make(map[string]asset.Asset, len(listed))
	for _, item := range listed {
		byID[item.ID] = item
	}
	if byID[derived.ID].HasMetadata || !byID[derived.ID].HasDerivation || !byID[aiOut.ID].HasMetadata || byID[aiOut.ID].HasDerivation {
		t.Fatalf("ListProjectAssets flags mismatch: %#v", byID)
	}
	previews, err := f.service.GetMediaPreviews(f.ctx, []string{derived.ID, aiOut.ID, plain.ID})
	if err != nil || previews[derived.ID].HasMetadata || !previews[derived.ID].HasDerivation ||
		!previews[aiOut.ID].HasMetadata || previews[aiOut.ID].HasDerivation ||
		previews[plain.ID].HasMetadata || previews[plain.ID].HasDerivation {
		t.Fatalf("GetMediaPreviews flags = %#v, err=%v", previews, err)
	}
	if preview := f.service.Preview(recDerived); preview == nil || preview.HasMetadata || !preview.HasDerivation {
		t.Fatalf("Preview(derived) = %#v", preview)
	}

	// Deleting the derived asset cascades to asset_derivations and asset_derivation_inputs.
	if err := f.service.DeleteAsset(f.ctx, derived.ID); err != nil {
		t.Fatal(err)
	}
	if n := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM asset_derivations WHERE asset_id=?", derived.ID); n != 0 {
		t.Fatalf("asset_derivations retained %d rows after cascade delete", n)
	}
	if n := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM asset_derivation_inputs WHERE output_asset_id=?", derived.ID); n != 0 {
		t.Fatalf("asset_derivation_inputs retained %d rows after cascade delete", n)
	}
	testkit.AssertForeignKeys(t, f.store)
}

func TestDerivationTwoTierDeletionAndProjectClone(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)
	src := uploadTestPNG(t, f, "project", "origin.png", 20)
	crop1 := uploadTestPNG(t, f, "project", "origin-crop.png", 21)
	crop2 := uploadTestPNG(t, f, "project", "origin-crop-2.png", 22)
	aiOut := uploadTestPNG(t, f, "project", "ai-out.png", 23)
	const params = `{"x":0,"y":0,"width":4,"height":3,"source_width":4,"source_height":3,"aspect_ratio":"original"}`

	recordDerivation(t, f, crop1, asset.AssetDerivation{
		AssetID: crop1.ID, ProjectID: "project", Operation: "image_crop", ParamsJSON: params,
		Inputs: []asset.AssetDerivationInput{{SlotIndex: 0, Role: "source", Kind: "image", Name: src.Name, InputAssetID: src.ID, InputBlobID: src.BlobID}},
	})

	// Unconfirmed delete returns Tier 2 detachable derivation_input usage.
	res, err := f.service.DeleteProjectAsset(f.ctx, src.ID, nil, false)
	if err != nil || res.Deleted || res.BlockedTier != asset.UsageTierDetachable || len(res.Usages) != 1 {
		t.Fatalf("unconfirmed delete = %#v, err=%v", res, err)
	}
	u := res.Usages[0]
	if u.Kind != "derivation_input" || u.OutputAssetID != crop1.ID || u.OutputName != crop1.Name || u.Location != "derivation_input:0:source" {
		t.Fatalf("unexpected usage = %#v", u)
	}

	// Scope expansion catches newly added derivation outputs and mixed AI metadata outputs.
	recordDerivation(t, f, crop2, asset.AssetDerivation{
		AssetID: crop2.ID, ProjectID: "project", Operation: "image_crop", ParamsJSON: params,
		Inputs: []asset.AssetDerivationInput{{SlotIndex: 0, Role: "source", Kind: "image", Name: src.Name, InputAssetID: src.ID, InputBlobID: src.BlobID}},
	})
	recordInputRef(t, f, aiOut, src)
	if expanded, err := f.service.DeleteProjectAsset(f.ctx, src.ID, []string{crop1.ID}, true); err != nil || !expanded.ScopeExpanded || len(expanded.Usages) != 3 {
		t.Fatalf("scope expansion = %#v, err=%v", expanded, err)
	}

	// Clone BEFORE deleting src so we verify both live and detached inputs in cloned projects.
	var clonedIDMap map[string]string
	err = f.store.WithWrite(f.ctx, func(ctx context.Context) error {
		stmts, idMap, err := f.service.CloneProjectStatements(ctx, "project", "cloned-project")
		if err != nil {
			return err
		}
		clonedIDMap = idMap
		_, err = f.store.Transaction(ctx, stmts)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	clonedCrop1, err := f.service.GetAsset(f.ctx, clonedIDMap[crop1.ID])
	if err != nil || clonedCrop1.HasMetadata || !clonedCrop1.HasDerivation {
		t.Fatalf("cloned crop1 flags = (%v, %v), err=%v", clonedCrop1.HasMetadata, clonedCrop1.HasDerivation, err)
	}
	clonedDeriv, err := f.service.GetAssetDerivation(f.ctx, clonedCrop1.ID)
	if err != nil || clonedDeriv == nil || clonedDeriv.ProjectID != "cloned-project" ||
		clonedDeriv.Operation != "image_crop" || clonedDeriv.ParamsJSON != params ||
		len(clonedDeriv.Inputs) != 1 || clonedDeriv.Inputs[0].InputAssetID != clonedIDMap[src.ID] ||
		clonedDeriv.Inputs[0].InputBlobID != src.BlobID || clonedDeriv.Inputs[0].Removed {
		t.Fatalf("cloned derivation = %#v, err=%v", clonedDeriv, err)
	}

	// Releasing source blob requires deleting cloned src too; first verify Tier 2 detach in original project.
	rec := testkit.NewChangeRecorder(t, f.changes)
	confirmed, err := f.service.DeleteProjectAsset(f.ctx, src.ID, []string{crop1.ID, crop2.ID, aiOut.ID}, true)
	if err != nil || !confirmed.Deleted {
		t.Fatalf("confirmed delete = %#v, err=%v", confirmed, err)
	}
	detached1, err := f.service.GetAssetDerivation(f.ctx, crop1.ID)
	if err != nil || detached1 == nil || len(detached1.Inputs) != 1 ||
		!detached1.Inputs[0].Removed || detached1.Inputs[0].InputAssetID != "" ||
		detached1.Inputs[0].InputBlobID != "" || detached1.Inputs[0].Name != src.Name ||
		detached1.Inputs[0].Role != "source" || detached1.Inputs[0].Kind != "image" {
		t.Fatalf("detached crop1 derivation = %#v, err=%v", detached1, err)
	}
	detachedAI, err := f.service.GetAssetMetadata(f.ctx, aiOut.ID)
	if err != nil || detachedAI == nil || !detachedAI.Inputs[0].Removed || detachedAI.Inputs[0].InputAssetID != "" {
		t.Fatalf("detached ai metadata = %#v, err=%v", detachedAI, err)
	}

	// Events include deleted source and updated events for all three affected outputs.
	events := rec.Snapshot()
	if len(events) != 4 || events[0].Resource != platform.AssetResource || events[0].ID != src.ID || events[0].Kind != "deleted" {
		t.Fatalf("events = %#v", events)
	}
	updatedIDs := map[string]bool{}
	for _, ev := range events[1:] {
		if ev.Resource != platform.AssetResource || ev.Kind != "updated" {
			t.Fatalf("unexpected event = %#v", ev)
		}
		updatedIDs[ev.ID] = true
	}
	if !updatedIDs[crop1.ID] || !updatedIDs[crop2.ID] || !updatedIDs[aiOut.ID] {
		t.Fatalf("missing updated events: %#v", updatedIDs)
	}

	// Cloning a project with a detached derivation input preserves removed=1 with empty asset/blob IDs.
	var secondCloneMap map[string]string
	err = f.store.WithWrite(f.ctx, func(ctx context.Context) error {
		stmts, idMap, err := f.service.CloneProjectStatements(ctx, "project", "cloned-detached")
		if err != nil {
			return err
		}
		secondCloneMap = idMap
		_, err = f.store.Transaction(ctx, stmts)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	clonedDetached, err := f.service.GetAssetDerivation(f.ctx, secondCloneMap[crop1.ID])
	if err != nil || clonedDetached == nil || len(clonedDetached.Inputs) != 1 ||
		!clonedDetached.Inputs[0].Removed || clonedDetached.Inputs[0].InputAssetID != "" ||
		clonedDetached.Inputs[0].InputBlobID != "" || clonedDetached.Inputs[0].Name != src.Name {
		t.Fatalf("cloned detached derivation = %#v, err=%v", clonedDetached, err)
	}

	// Deleting the unshared source in its own project removes both DB blob and managed file.
	soloSrc := uploadTestPNG(t, f, "solo", "solo.png", 30)
	soloCrop := uploadTestPNG(t, f, "solo", "solo-crop.png", 31)
	recordDerivation(t, f, soloCrop, asset.AssetDerivation{
		AssetID: soloCrop.ID, ProjectID: "solo", Operation: "image_crop", ParamsJSON: params,
		Inputs: []asset.AssetDerivationInput{{SlotIndex: 0, Role: "source", Kind: "image", Name: soloSrc.Name, InputAssetID: soloSrc.ID, InputBlobID: soloSrc.BlobID}},
	})
	if res, err := f.service.DeleteProjectAsset(f.ctx, soloSrc.ID, []string{soloCrop.ID}, true); err != nil || !res.Deleted {
		t.Fatalf("solo confirmed delete = %#v, err=%v", res, err)
	}
	if _, err := f.service.GetBlob(f.ctx, soloSrc.BlobID); !errors.Is(err, asset.ErrBlobNotFound) {
		t.Fatalf("solo source blob survived detach delete: %v", err)
	}
	requireMissing(t, managedPath(f, soloSrc.RelativePath))
	testkit.AssertForeignKeys(t, f.store)
}
