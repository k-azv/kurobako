package generation

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type noopTaskDriver struct{}

func (noopTaskDriver) Submit(context.Context, Connection, ExecutionRequest) (SubmitResult, error) {
	return SubmitResult{Mode: SubmitModeAsyncMedia, RemoteTaskID: "remote-1", Status: RemoteStatusQueued}, nil
}

func (noopTaskDriver) GetTask(context.Context, Connection, string) (RemoteTask, error) {
	return RemoteTask{Status: RemoteStatusQueued}, nil
}

func (noopTaskDriver) Download(context.Context, Connection, string, *RemoteOutput) (*MediaOutput, error) {
	return nil, errors.New("unexpected download")
}

func (noopTaskDriver) Cancel(context.Context, Connection, string) (CancelResult, error) {
	return CancelResult{Accepted: true, Status: RemoteStatusCancelled}, nil
}

func (noopTaskDriver) StreamText(context.Context, Connection, ExecutionRequest, func(string) error) error {
	return errors.New("unexpected stream")
}

func newTaskInputTestService(t *testing.T, attachAssets bool) (*Service, *platform.Store, *asset.Service, ProviderSummary) {
	t.Helper()
	ctx := context.Background()
	store := testkit.OpenStore(t, append(asset.Migrations(), Migrations()...)...)
	changes := testkit.NewChanges(t)
	service := New(store, changes, "")
	registerInternalTestRegistry(t, service)
	var assetService *asset.Service
	if attachAssets {
		// 显式传入 nil MediaServer，验证冻结输入校验与文本读取不依赖媒体回环服务
		assetService = asset.New(store, changes, nil)
		service.AttachAssets(assetService)
	}
	mustOK(t, service.RegisterMediaDriver("minimax", "image-01", noopTaskDriver{}))
	provider, err := service.CreateProvider(ctx, CreateProviderInput{
		Name: "Frozen Input Test", PresetID: "minimax", SiteID: "cn",
	})
	mustOK(t, err)
	mustOK(t, service.Start(ctx, TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: time.Hour,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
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

func TestSubmitTaskFrozenInputValidation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	t.Run("unattached assets allows empty inputs and rejects asset inputs", func(t *testing.T) {
		t.Parallel()
		service, store, _, provider := newTaskInputTestService(t, false)
		seedBlobAndMediaAsset(t, store, "img-1", "project", NodeKindImage, "blob-1", asset.StatusReady)

		_, _, err := service.SubmitTask(ctx, TaskSubmission{
			ProjectID: "project", NodeID: "node-1", NodeKind: NodeKindImage,
			ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
			Prompt: asset.ArchivedPromptTokensFromText("无素材输入"),
			Inputs: []FrozenInput{{SlotIndex: 0, Role: "reference", Kind: NodeKindImage}},
		})
		if err != nil {
			t.Fatalf("empty-asset input should succeed without attached assets: %v", err)
		}

		_, _, err = service.SubmitTask(ctx, TaskSubmission{
			ProjectID: "project", NodeID: "node-2", NodeKind: NodeKindImage,
			ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
			Prompt: asset.ArchivedPromptTokensFromText("带素材输入"),
			Inputs: []FrozenInput{{SlotIndex: 0, Role: "reference", Kind: NodeKindImage, AssetID: "img-1", BlobID: "blob-1"}},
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
		mustOK(t, err)
		otherProjectText, err := assets.CreateText(ctx, "other-project", "跨项目文本")
		mustOK(t, err)
		seedBlobAndMediaAsset(t, store, "img-ready", "project", NodeKindImage, "blob-ready", asset.StatusReady)
		seedBlobAndMediaAsset(t, store, "img-pending", "project", NodeKindImage, "", asset.StatusPending)
		seedBlobAndMediaAsset(t, store, "img-failed", "project", NodeKindImage, "", asset.StatusFailed)

		base := func(nodeID string, inputs []FrozenInput) TaskSubmission {
			return TaskSubmission{
				ProjectID: "project", NodeID: nodeID, NodeKind: NodeKindImage,
				ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
				Prompt: asset.ArchivedPromptTokensFromText("校验"),
				Inputs: inputs,
			}
		}

		// 空槽跳过 + 同一素材复用两个不同槽位 + 文本输入共存（且 media == nil 不 panic）
		summary, _, err := service.SubmitTask(ctx, base("node-ok", []FrozenInput{
			{SlotIndex: 0, Role: "reference", Kind: NodeKindImage, AssetID: ""},
			{SlotIndex: 0, Role: "reference", Kind: NodeKindImage, Name: "图 A", AssetID: "img-ready", BlobID: "blob-ready"},
			{SlotIndex: 1, Role: "subject_reference", Kind: NodeKindImage, Name: "图 A 复用", AssetID: "img-ready", BlobID: "blob-ready"},
			{SlotIndex: 2, Role: "reference", Kind: NodeKindText, Name: "文案", AssetID: textAsset.ID},
		}))
		mustOK(t, err)
		frozen, err := service.loadFrozenInputs(ctx, summary.ID)
		mustOK(t, err)
		if len(frozen) != 3 || frozen[0].SlotIndex != 0 || frozen[1].SlotIndex != 1 || frozen[2].AssetID != textAsset.ID {
			t.Fatalf("frozen inputs = %#v", frozen)
		}

		cases := []struct {
			name   string
			inputs []FrozenInput
			want   string
		}{
			{
				name: "duplicate slot",
				inputs: []FrozenInput{
					{SlotIndex: 0, Role: "reference", Kind: NodeKindText, AssetID: textAsset.ID},
					{SlotIndex: 0, Role: "reference", Kind: NodeKindImage, AssetID: "img-ready", BlobID: "blob-ready"},
				},
				want: "invalid or duplicate frozen input slot",
			},
			{
				name:   "missing asset",
				inputs: []FrozenInput{{SlotIndex: 0, Role: "reference", Kind: NodeKindText, AssetID: "missing"}},
				want:   "frozen input asset not found",
			},
			{
				name:   "wrong project",
				inputs: []FrozenInput{{SlotIndex: 0, Role: "reference", Kind: NodeKindText, AssetID: otherProjectText.ID}},
				want:   "does not match project or kind",
			},
			{
				name:   "wrong kind",
				inputs: []FrozenInput{{SlotIndex: 0, Role: "reference", Kind: NodeKindImage, AssetID: textAsset.ID, BlobID: "blob-ready"}},
				want:   "does not match project or kind",
			},
			{
				name:   "text with blob",
				inputs: []FrozenInput{{SlotIndex: 0, Role: "reference", Kind: NodeKindText, AssetID: textAsset.ID, BlobID: "blob-ready"}},
				want:   "text input cannot reference a blob",
			},
			{
				name:   "media blob mismatch",
				inputs: []FrozenInput{{SlotIndex: 0, Role: "reference", Kind: NodeKindImage, AssetID: "img-ready", BlobID: "other-blob"}},
				want:   "media input blob does not match asset",
			},
			{
				name:   "pending media rejected",
				inputs: []FrozenInput{{SlotIndex: 0, Role: "reference", Kind: NodeKindImage, AssetID: "img-pending", BlobID: ""}},
				want:   "media input blob does not match asset",
			},
			{
				name:   "failed media rejected",
				inputs: []FrozenInput{{SlotIndex: 0, Role: "reference", Kind: NodeKindImage, AssetID: "img-failed", BlobID: "blob-ready"}},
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

func TestExecutionRequestReadsTextInputsViaAssetContract(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	service, store, assets, provider := newTaskInputTestService(t, true)
	media := testkit.NewMediaServer(t)
	assetsWithMedia := asset.New(store, testkit.NewChanges(t), media)
	service.AttachAssets(assetsWithMedia)

	textOne, err := assetsWithMedia.CreateText(ctx, "project", "第一段正文")
	mustOK(t, err)
	textTwo, err := assetsWithMedia.CreateText(ctx, "project", "第二段正文")
	mustOK(t, err)
	prepared, err := assetsWithMedia.PrepareMedia(ctx, "project", "ref.png", "image/png", bytes.NewReader(testkit.PNG(4, 3)), NodeKindImage)
	mustOK(t, err)
	defer prepared.Release()
	if _, err := store.Transaction(ctx, prepared.Statements); err != nil {
		t.Fatal(err)
	}
	prepared.Commit()
	_ = assets

	summary, _, err := service.SubmitTask(ctx, TaskSubmission{
		ProjectID: "project", NodeID: "node-exec", NodeKind: NodeKindImage,
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
		Prompt: asset.ArchivedPromptTokensFromText("执行请求"),
		Inputs: []FrozenInput{
			{SlotIndex: 0, Role: "reference", Kind: NodeKindText, Name: "文本1", AssetID: textOne.ID},
			{SlotIndex: 1, Role: "reference", Kind: NodeKindImage, Name: "图片", AssetID: prepared.Asset.ID, BlobID: prepared.Blob.ID},
			{SlotIndex: 2, Role: "reference", Kind: NodeKindText, Name: "文本1复用", AssetID: textOne.ID},
			{SlotIndex: 3, Role: "reference", Kind: NodeKindText, Name: "文本2", AssetID: textTwo.ID},
		},
	})
	mustOK(t, err)

	record, err := service.loadTaskRecord(ctx, summary.ID)
	mustOK(t, err)
	req, err := service.executionRequest(ctx, record)
	mustOK(t, err)
	if len(req.Inputs) != 4 {
		t.Fatalf("len(req.Inputs) = %d, want 4", len(req.Inputs))
	}
	if req.Inputs[0].Text != "第一段正文" || req.Inputs[2].Text != "第一段正文" || req.Inputs[3].Text != "第二段正文" {
		t.Fatalf("text inputs = %q / %q / %q", req.Inputs[0].Text, req.Inputs[2].Text, req.Inputs[3].Text)
	}
	if req.Inputs[1].Open == nil {
		t.Fatal("media input missing Open reader")
	}

	// 文本输入行指向非文本素材时明确报错
	_, err = store.Transaction(ctx, []sqlite.Statement{
		{
			SQL:  "UPDATE generation_task_inputs SET input_asset_id=? WHERE task_id=? AND slot_index=3",
			Args: []any{prepared.Asset.ID, summary.ID},
		},
	})
	mustOK(t, err)
	if _, err := service.executionRequest(ctx, record); err == nil || !strings.Contains(err.Error(), "unexpected kind") {
		t.Fatalf("non-text asset for text slot err = %v, want unexpected kind", err)
	}

	// 文本输入素材缺失时返回明确错误
	emptyStore := testkit.OpenStore(t, asset.Migrations()...)
	service.AttachAssets(asset.New(emptyStore, nil, nil))
	if _, err := service.executionRequest(ctx, record); err == nil || !strings.Contains(err.Error(), "text input not found") {
		t.Fatalf("missing text asset err = %v, want text input not found", err)
	}
}
