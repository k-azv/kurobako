package generation_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func newTaskInputTestService(t *testing.T, attachAssets bool) (*generation.Service, *platform.Store, *asset.Service, generation.ProviderSummary) {
	t.Helper()
	return newTaskInputTestServiceWithHooks(t, attachAssets, nil)
}

func newTaskInputTestServiceWithHooks(
	t *testing.T,
	attachAssets bool,
	hooks *generation.EngineTestHooks,
) (*generation.Service, *platform.Store, *asset.Service, generation.ProviderSummary) {
	t.Helper()
	ctx := context.Background()
	store := newTaskStore(t)
	changes := testkit.NewChanges(t)
	service := newRegisteredService(t, store, changes, t.TempDir())
	var assetService *asset.Service
	if attachAssets {
		assetService = asset.New(store, changes, testkit.NewMediaServer(t))
		service.AttachAssets(assetService)
	}
	provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "Frozen Input Test", PresetID: "minimax", SiteID: "cn", APIKey: "frozen-input-secret-key",
		Models: []generation.ProviderModelInput{{
			ModelID: "image-01", NodeKind: generation.NodeKindImage,
			Source: generation.ModelSourceBuiltin, Enabled: true,
		}},
	})
	noErr(t, err)
	noErr(t, service.Start(ctx, generation.EngineOptions{
		GlobalSlotLimit: 1, PerProviderSlotLimit: 1, Hooks: hooks,
	}))
	t.Cleanup(func() { _ = service.Close() })
	return service, store, assetService, provider
}

func seedBlobAndMediaAsset(t *testing.T, store *platform.Store, assetID, projectID, kind, blobID, status string) {
	t.Helper()
	ctx := context.Background()
	stmts := []sqlite.Statement{}
	if blobID != "" {
		stmts = append(stmts, sqlite.Statement{
			SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at)
				VALUES(?,?, 'image/png', 'blobs/test.png', 16, 4, 3, 0, 0, 1) ON CONFLICT DO NOTHING`,
			Args: []any{blobID, kind},
		})
	}
	stmts = append(stmts, sqlite.Statement{
		SQL: `INSERT INTO project_assets(id,project_id,kind,status,blob_id,text_body,name,created_at)
			VALUES(?,?,?,?,NULLIF(?,''),'',?,1)`,
		Args: []any{assetID, projectID, kind, status, blobID, assetID},
	})
	if _, err := store.Transaction(ctx, stmts); err != nil {
		t.Fatal(err)
	}
}

func decodeSnapshot(t *testing.T, store *platform.Store, taskID string) (generation.ExecutionSnapshot, string) {
	t.Helper()
	rows := mustQuery(t, store, `SELECT execution_snapshot_json FROM generation_tasks WHERE id=?`, taskID)
	if len(rows.Values) != 1 {
		t.Fatalf("task %s snapshot rows = %d", taskID, len(rows.Values))
	}
	raw, ok := rows.Values[0][0].(string)
	if !ok {
		t.Fatalf("snapshot column type = %T", rows.Values[0][0])
	}
	var snapshot generation.ExecutionSnapshot
	noErr(t, json.Unmarshal([]byte(raw), &snapshot))
	return snapshot, raw
}

func TestSubmitTaskFrozenInputValidation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("unattached assets allows empty inputs and rejects asset inputs", func(t *testing.T) {
		t.Parallel()
		service, store, _, provider := newTaskInputTestService(t, false)
		seedBlobAndMediaAsset(t, store, "img-1", "project", generation.NodeKindImage, "blob-1", asset.StatusReady)

		summary, _, err := service.SubmitTask(ctx, generation.TaskSubmission{
			ProjectID: "project", NodeID: "node-1", NodeKind: generation.NodeKindImage,
			ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
			Prompt: asset.ArchivedPromptTokensFromText("无素材输入"),
			Inputs: []generation.FrozenInput{{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage}},
		})
		noErr(t, err)
		if summary.Status != generation.TaskStatusPending || summary.SubmitEvidence != generation.SubmitEvidenceNotSent ||
			len(summary.AllowedActions) != 1 || summary.AllowedActions[0] != generation.TaskActionWithdraw {
			t.Fatalf("submitted summary = %#v", summary)
		}
		snapshot, raw := decodeSnapshot(t, store, summary.ID)
		wantBinding := generation.ModelBinding("minimax", "image-01").String()
		if snapshot.Binding != wantBinding || !strings.Contains(raw, `"binding":"`+wantBinding+`"`) ||
			snapshot.ProviderID != provider.ID || snapshot.CancelCapability != generation.CancelCapabilityNone {
			t.Fatalf("snapshot = %#v raw=%s", snapshot, raw)
		}
		if strings.Contains(raw, "frozen-input-secret-key") || strings.Contains(raw, "api_key") {
			t.Fatalf("snapshot leaked credentials: %s", raw)
		}

		_, _, err = service.SubmitTask(ctx, generation.TaskSubmission{
			ProjectID: "project", NodeID: "node-2", NodeKind: generation.NodeKindImage,
			ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
			Prompt: asset.ArchivedPromptTokensFromText("带素材输入"),
			Inputs: []generation.FrozenInput{{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage, AssetID: "img-1", BlobID: "blob-1"}},
		})
		var appErr *platform.AppError
		if !errors.As(err, &appErr) || appErr.Code != "asset_service_unavailable" {
			t.Fatalf("err = %v, want asset_service_unavailable", err)
		}
	})

	t.Run("validates frozen inputs via asset service contract", func(t *testing.T) {
		t.Parallel()
		service, store, assets, provider := newTaskInputTestService(t, true)

		textAsset, err := assets.CreateText(ctx, "project", "参考文本")
		noErr(t, err)
		otherProjectText, err := assets.CreateText(ctx, "other-project", "跨项目文本")
		noErr(t, err)
		seedBlobAndMediaAsset(t, store, "img-ready", "project", generation.NodeKindImage, "blob-ready", asset.StatusReady)
		seedBlobAndMediaAsset(t, store, "img-pending", "project", generation.NodeKindImage, "", asset.StatusPending)
		seedBlobAndMediaAsset(t, store, "img-failed", "project", generation.NodeKindImage, "", asset.StatusFailed)

		base := func(nodeID string, inputs []generation.FrozenInput) generation.TaskSubmission {
			return generation.TaskSubmission{
				ProjectID: "project", NodeID: nodeID, NodeKind: generation.NodeKindImage,
				ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
				Prompt: asset.ArchivedPromptTokensFromText("校验"),
				Inputs: inputs,
			}
		}

		summary, _, err := service.SubmitTask(ctx, base("node-ok", []generation.FrozenInput{
			{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage, AssetID: ""},
			{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage, Name: "图 A", AssetID: "img-ready", BlobID: "blob-ready"},
			{SlotIndex: 1, Role: "subject_reference", Kind: generation.NodeKindImage, Name: "图 A 复用", AssetID: "img-ready", BlobID: "blob-ready"},
			{SlotIndex: 2, Role: "reference", Kind: generation.NodeKindText, Name: "文案", AssetID: textAsset.ID},
		}))
		noErr(t, err)
		snapshot, _ := decodeSnapshot(t, store, summary.ID)
		if len(snapshot.Inputs) != 3 || snapshot.Inputs[0].SlotIndex != 0 || snapshot.Inputs[1].SlotIndex != 1 ||
			snapshot.Inputs[2].AssetID != textAsset.ID || snapshot.Inputs[2].TextBody != "参考文本" ||
			snapshot.Inputs[0].MIMEType != "image/png" || snapshot.Inputs[1].BlobID != "blob-ready" {
			t.Fatalf("snapshot inputs = %#v", snapshot.Inputs)
		}
		rows := mustQuery(t, store, `SELECT slot_index,kind,name,input_asset_id,COALESCE(input_blob_id,'')
			FROM generation_task_inputs WHERE task_id=? ORDER BY slot_index`, summary.ID)
		if len(rows.Values) != 3 || rows.Values[0][1] != generation.NodeKindImage ||
			rows.Values[2][1] != generation.NodeKindText || rows.Values[2][3] != textAsset.ID {
			t.Fatalf("frozen input rows = %#v", rows.Values)
		}

		cases := []struct {
			name   string
			inputs []generation.FrozenInput
			want   string
		}{
			{
				name: "duplicate slot",
				inputs: []generation.FrozenInput{
					{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindText, AssetID: textAsset.ID},
					{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage, AssetID: "img-ready", BlobID: "blob-ready"},
				},
				want: "invalid or duplicate frozen input slot",
			},
			{
				name:   "missing asset",
				inputs: []generation.FrozenInput{{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindText, AssetID: "missing"}},
				want:   "frozen input asset not found",
			},
			{
				name:   "wrong project",
				inputs: []generation.FrozenInput{{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindText, AssetID: otherProjectText.ID}},
				want:   "does not match project or kind",
			},
			{
				name:   "wrong kind",
				inputs: []generation.FrozenInput{{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage, AssetID: textAsset.ID, BlobID: "blob-ready"}},
				want:   "does not match project or kind",
			},
			{
				name:   "text with blob",
				inputs: []generation.FrozenInput{{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindText, AssetID: textAsset.ID, BlobID: "blob-ready"}},
				want:   "text input cannot reference a blob",
			},
			{
				name:   "media blob mismatch",
				inputs: []generation.FrozenInput{{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage, AssetID: "img-ready", BlobID: "other-blob"}},
				want:   "media input blob does not match asset",
			},
			{
				name:   "pending media rejected",
				inputs: []generation.FrozenInput{{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage, AssetID: "img-pending", BlobID: ""}},
				want:   "media input blob does not match asset",
			},
			{
				name:   "failed media rejected",
				inputs: []generation.FrozenInput{{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage, AssetID: "img-failed", BlobID: "blob-ready"}},
				want:   "media input blob does not match asset",
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				_, _, err := service.SubmitTask(ctx, base("node-"+tc.name, tc.inputs))
				if err == nil || !strings.Contains(err.Error(), tc.want) {
					t.Fatalf("SubmitTask(%s) err = %v, want substring %q", tc.name, err, tc.want)
				}
			})
		}
	})
}

func TestExecutionSnapshotFreezesInputsParamsAndCapabilities(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	service, store, assets, provider := newTaskInputTestService(t, true)

	textAsset, err := assets.CreateText(ctx, "project", "第一段正文")
	noErr(t, err)
	prepared, err := assets.PrepareMedia(ctx, "project", "ref.png", "image/png", bytes.NewReader(testkit.PNG(4, 3)), generation.NodeKindImage)
	noErr(t, err)
	defer prepared.Release()
	results, err := store.Transaction(ctx, prepared.Statements)
	noErr(t, err)
	if len(results) == 0 {
		t.Fatal("prepare media statements returned no results")
	}
	prepared.Commit()

	model := service.ResolveModelForNode(ctx, provider.ID, "image-01", generation.NodeKindImage)
	params := generation.DefaultParamValues(model.Capabilities, "text-to-image")
	params["aspect_ratio"] = "16:9"
	summary, _, err := service.SubmitTask(ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "node-exec", NodeKind: generation.NodeKindImage,
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: asset.ArchivedPromptTokensFromText("执行快照"),
		Params: params,
		Inputs: []generation.FrozenInput{
			{SlotIndex: 0, Role: "reference", Kind: generation.NodeKindText, Name: "文本1", AssetID: textAsset.ID, SourceNodeID: "source-text"},
			{SlotIndex: 1, Role: "reference", Kind: generation.NodeKindImage, Name: "图片", AssetID: prepared.Asset.ID, BlobID: prepared.Blob.ID},
		},
	})
	noErr(t, err)
	snapshot, raw := decodeSnapshot(t, store, summary.ID)
	if snapshot.Version != 1 || snapshot.ProviderKind != "preset" || snapshot.PresetID != "minimax" ||
		snapshot.SiteID != "cn" || snapshot.EffectiveBaseURL != "https://api.minimaxi.com" ||
		snapshot.ModelID != "image-01" || snapshot.Binding != generation.ModelBinding("minimax", "image-01").String() ||
		snapshot.NodeKind != generation.NodeKindImage || snapshot.InputMode != "text-to-image" ||
		snapshot.CancelCapability != generation.CancelCapabilityNone {
		t.Fatalf("snapshot = %#v", snapshot)
	}
	wantParams := generation.EffectiveParamValues(model.Capabilities, "text-to-image", params)
	if !maps.Equal(snapshot.Params, wantParams) || len(snapshot.Prompt) != 1 {
		t.Fatalf("snapshot params=%v prompt=%#v", snapshot.Params, snapshot.Prompt)
	}
	if len(snapshot.Inputs) != 2 || snapshot.Inputs[0].TextBody != "第一段正文" ||
		snapshot.Inputs[0].SourceNodeID != "source-text" || snapshot.Inputs[1].MIMEType != "image/png" ||
		snapshot.Inputs[1].BlobID != prepared.Blob.ID || snapshot.Inputs[1].AssetID != prepared.Asset.ID {
		t.Fatalf("snapshot inputs = %#v", snapshot.Inputs)
	}
	if strings.Contains(raw, "frozen-input-secret-key") || strings.Contains(raw, "api_key") {
		t.Fatalf("snapshot leaked credentials: %s", raw)
	}
}

func TestSubmitTaskPreStatementsAndPendingAssetsAtomic(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	// Hold any startup-woken dispatch until ErrNodeLocked has been verified so the scheduler cannot complete task 1 early.
	gate := newClaimGate()
	t.Cleanup(gate.releaseAll)
	service, store, assets, provider := newTaskInputTestServiceWithHooks(t, true, &generation.EngineTestHooks{
		OnTaskClaimed: gate.hook,
	})
	_, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at)
			VALUES('blob-reuse','image','image/png','blobs/reuse.png',16,4,3,0,0,1)`,
	}})
	noErr(t, err)

	pendingAssetID := "asset-pending-reuse"
	preStmt := sqlite.Statement{
		SQL: `INSERT INTO project_assets(id,project_id,kind,status,blob_id,text_body,name,created_at)
			VALUES(?, 'project', 'image', 'ready', 'blob-reuse', '', 'reused.png', 1)`,
		Args: []any{pendingAssetID},
	}
	pendingMap := map[string]asset.AssetRecord{
		pendingAssetID: {
			ID: pendingAssetID, ProjectID: "project", Kind: generation.NodeKindImage,
			Status: asset.StatusReady, BlobID: "blob-reuse",
		},
	}

	summary, commit1, err := service.SubmitTask(ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "node-atomic-ok", NodeKind: generation.NodeKindImage,
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt:        asset.ArchivedPromptTokensFromText("原子复用"),
		PreStatements: []sqlite.Statement{preStmt},
		PendingAssets: pendingMap,
		Inputs: []generation.FrozenInput{{
			SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage,
			Name: "reused.png", AssetID: pendingAssetID, BlobID: "blob-reuse",
		}},
	})
	noErr(t, err)
	record, err := assets.GetAsset(ctx, pendingAssetID)
	noErr(t, err)
	if record.BlobID != "blob-reuse" {
		t.Fatalf("pending asset = %+v", record)
	}
	snapshot, _ := decodeSnapshot(t, store, summary.ID)
	if len(snapshot.Inputs) != 1 || snapshot.Inputs[0].AssetID != pendingAssetID || snapshot.Inputs[0].MIMEType != "image/png" {
		t.Fatalf("snapshot inputs = %#v", snapshot.Inputs)
	}

	// Same node is locked by the pending task above, so pre-statement must not run or persist.
	orphanAssetID := "asset-pending-orphan"
	_, _, err = service.SubmitTask(ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "node-atomic-ok", NodeKind: generation.NodeKindImage,
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: asset.ArchivedPromptTokensFromText("应回滚"),
		PreStatements: []sqlite.Statement{{
			SQL: `INSERT INTO project_assets(id,project_id,kind,status,blob_id,text_body,name,created_at)
				VALUES(?, 'project', 'image', 'ready', 'blob-reuse', '', 'orphan.png', 1)`,
			Args: []any{orphanAssetID},
		}},
		PendingAssets: map[string]asset.AssetRecord{
			orphanAssetID: {
				ID: orphanAssetID, ProjectID: "project", Kind: generation.NodeKindImage,
				Status: asset.StatusReady, BlobID: "blob-reuse",
			},
		},
		Inputs: []generation.FrozenInput{{
			SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage,
			Name: "orphan.png", AssetID: orphanAssetID, BlobID: "blob-reuse",
		}},
	})
	if !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("expected ErrNodeLocked, got %v", err)
	}
	commit1()
	if _, err := assets.GetAsset(ctx, orphanAssetID); !errors.Is(err, asset.ErrAssetNotFound) {
		t.Fatalf("orphan asset should not persist, err=%v", err)
	}
	// Transaction rollback when pre-statement succeeds before a failing task insert (e.g. duplicate PK or FK failure).
	rollbackAssetID := "asset-pending-rollback"
	_, _, err = service.SubmitTask(ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "node-atomic-rollback", NodeKind: generation.NodeKindImage,
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: asset.ArchivedPromptTokensFromText("事务回滚"),
		PreStatements: []sqlite.Statement{
			{
				SQL: `INSERT INTO project_assets(id,project_id,kind,status,blob_id,text_body,name,created_at)
					VALUES(?, 'project', 'image', 'ready', 'blob-reuse', '', 'rollback.png', 1)`,
				Args: []any{rollbackAssetID},
			},
			{SQL: `INSERT INTO project_assets(id) VALUES('bad-row')`},
		},
		PendingAssets: map[string]asset.AssetRecord{
			rollbackAssetID: {
				ID: rollbackAssetID, ProjectID: "project", Kind: generation.NodeKindImage,
				Status: asset.StatusReady, BlobID: "blob-reuse",
			},
		},
		Inputs: []generation.FrozenInput{{
			SlotIndex: 0, Role: "reference", Kind: generation.NodeKindImage,
			Name: "rollback.png", AssetID: rollbackAssetID, BlobID: "blob-reuse",
		}},
	})
	if err == nil {
		t.Fatal("expected transaction failure")
	}
	if _, err := assets.GetAsset(ctx, rollbackAssetID); !errors.Is(err, asset.ErrAssetNotFound) {
		t.Fatalf("rolled-back asset should not persist, err=%v", err)
	}
}
