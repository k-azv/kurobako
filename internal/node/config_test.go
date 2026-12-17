package node_test

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestNodeConfigReadViewsAndPersistence(t *testing.T) {
	t.Parallel()
	t.Run("ordered_image_mode", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		ctx := f.ctx
		target := f.createNode(t, "video")
		img := f.importImage(t, "ordered-read-view.png")
		config, _ := f.nodes.GetNodeConfig(ctx, target.ID)
		if config.OrderedImageMode {
			t.Fatalf("default ordered_image_mode = true")
		}
		config.InputMode = "first-last-frame"
		config.References = []node.ReferenceSlot{{Kind: "independent_asset", AssetID: img.ID, Role: "reference"}}
		saved, err := f.nodes.SaveNodeConfig(ctx, target.ID, config)
		if err != nil || !saved.OrderedImageMode {
			t.Fatalf("saved ordered = %#v, err=%v", saved, err)
		}
		rows, _ := f.store.Query(ctx, "SELECT config FROM node_config WHERE node_id=?", target.ID)
		if raw := rows.Values[0][0].(string); strings.Contains(raw, "ordered_image_mode") {
			t.Fatalf("persisted config contains ordered_image_mode: %s", raw)
		}
		reloaded, _ := f.nodes.GetNodeConfig(ctx, target.ID)
		if !reloaded.OrderedImageMode {
			t.Fatalf("reloaded ordered = %#v", reloaded)
		}
		reloaded.InputMode = "omni-reference"
		notOrdered, err := f.nodes.SaveNodeConfig(ctx, target.ID, reloaded)
		if err != nil {
			t.Fatal(err)
		}
		if rel2, err := f.nodes.GetNodeConfig(ctx, target.ID); err != nil || notOrdered.OrderedImageMode || rel2.OrderedImageMode {
			t.Fatalf("omni-reference ordered = %#v / %#v, err=%v", notOrdered, rel2, err)
		}

		model, _ := f.catalog.ResolveProviderModel(ctx, reloaded.ProviderID, reloaded.ModelID, generation.NodeKindVideo)
		paramsJSON, _ := json.Marshal(generation.DefaultParams(model, "first-last-frame"))
		blobAsset := importTestImage(t, f.assets, "source-project", "ordered-saved-prompt.png", 6, 4)
		f.nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
			return node.SavedPromptRecipe{
				ID: "ordered-prompt", Scope: "global", NodeKind: "video",
				ProviderID: reloaded.ProviderID, ModelID: reloaded.ModelID, InputMode: "first-last-frame",
				Prompt: asset.ArchivedPromptTokensFromText("已保存首尾帧"), ParamsJSON: string(paramsJSON),
				Attachments: []node.SavedPromptAttachmentRecipe{{SlotIndex: 0, Role: "first_frame", Kind: "image", Name: "首帧", BlobID: blobAsset.BlobID}},
			}, nil
		}))
		promptTarget := f.createNode(t, "video")
		if ap, err := f.nodes.ApplySavedPrompt(ctx, promptTarget.ID, 0, "[]", "ordered-prompt"); err != nil || !ap.OrderedImageMode {
			t.Fatalf("saved prompt ordered = %#v, err=%v", ap, err)
		}
		verTarget := f.createNode(t, "video")
		outID := importTestVideoMP4(t, f.assets, "project", "ver.mp4").ID
		if err := f.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
			AssetID: outID, ProjectID: "project", ProviderID: reloaded.ProviderID, ModelID: reloaded.ModelID,
			InputMode: "first-last-frame", Prompt: asset.ArchivedPromptTokensFromText("版本首尾帧"), ParamsJSON: string(paramsJSON), Inputs: []asset.AssetMetadataInput{},
		}); err != nil {
			t.Fatal(err)
		}
		insertVersion(t, f.store, verTarget.ID, "version-1", 1, outID, 100)
		if av, err := f.nodes.ApplyVersionConfig(ctx, verTarget.ID, "version-1", 0, "[]", ""); err != nil || !av.Config.OrderedImageMode {
			t.Fatalf("version ordered = %#v, err=%v", av, err)
		}
	})

	t.Run("reference_admission", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		ctx := f.ctx
		assertAdm := func(label string, adm *node.ConfigReferenceAdmission, used, limit int, role string) {
			t.Helper()
			if adm == nil || !adm.Ready {
				t.Fatalf("%s admission = %#v", label, adm)
			}
			ia := adm.Kinds["image"]
			if !ia.Accepted || ia.Used != used || !ia.HasLimit || ia.Limit != limit ||
				ia.DefaultRole != role || ia.RoleAvailable != (role != "") {
				t.Fatalf("%s image admission = %#v", label, ia)
			}
		}
		target := f.createNode(t, "video")
		initial, _ := f.nodes.GetNodeConfig(ctx, target.ID)
		assertAdm("initial", initial.ReferenceAdmission, 0, 9, "reference")
		if !initial.ReferenceAdmission.HasMediaLimit || initial.ReferenceAdmission.MediaLimit != 12 || initial.ReferenceAdmission.MediaUsed != 0 {
			t.Fatalf("initial media admission = %#v", initial.ReferenceAdmission)
		}
		if ta := initial.ReferenceAdmission.Kinds["text"]; !ta.Accepted || ta.HasLimit || !ta.RoleAvailable || ta.DefaultRole != "reference" {
			t.Fatalf("initial text admission = %#v", ta)
		}

		img := f.importImage(t, "admission-read-view.png")
		initial.InputMode, initial.Prompt = "first-last-frame", promptTokens("准入只读视图")
		initial.References = []node.ReferenceSlot{{Kind: "independent_asset", AssetID: img.ID, Role: "reference"}}
		saved, err := f.nodes.SaveNodeConfig(ctx, target.ID, initial)
		if err != nil {
			t.Fatal(err)
		}
		assertAdm("saved", saved.ReferenceAdmission, 1, 2, "last_frame")
		if !saved.OrderedImageMode || len(saved.References) != 1 || saved.References[0].Role != "first_frame" {
			t.Fatalf("saved ordered = %#v", saved)
		}
		rows, _ := f.store.Query(ctx, "SELECT config FROM node_config WHERE node_id=?", target.ID)
		if raw := rows.Values[0][0].(string); strings.Contains(raw, "reference_admission") {
			t.Fatalf("persisted config contains reference_admission: %s", raw)
		}
		reloaded, _ := f.nodes.GetNodeConfig(ctx, target.ID)
		assertAdm("reloaded", reloaded.ReferenceAdmission, 1, 2, "last_frame")

		staleTarget := f.createNode(t, "video")
		sd, _ := f.nodes.GetNodeConfig(ctx, staleTarget.ID)
		sd.ProviderID, sd.ProviderName, sd.ModelID = "missing-provider", "", "MiniMax-H3"
		staleSaved, err := f.nodes.SaveNodeConfig(ctx, staleTarget.ID, sd)
		if err != nil {
			t.Fatal(err)
		}
		staleReloaded, _ := f.nodes.GetNodeConfig(ctx, staleTarget.ID)
		if staleSaved.ReferenceAdmission.Ready || len(staleSaved.ReferenceAdmission.Kinds) != 0 ||
			staleReloaded.ReferenceAdmission.Ready || len(staleReloaded.ReferenceAdmission.Kinds) != 0 {
			t.Fatalf("stale admission = %#v / %#v", staleSaved.ReferenceAdmission, staleReloaded.ReferenceAdmission)
		}

		blobAsset := importTestImage(t, f.assets, "source-project", "admission-saved-prompt.png", 6, 4)
		f.nodes.AttachSavedPrompts(savedPromptReaderFunc(func(context.Context, string, string) (node.SavedPromptRecipe, error) {
			return node.SavedPromptRecipe{
				ID: "admission-prompt", Scope: "global", NodeKind: "video",
				ProviderID: saved.ProviderID, ModelID: saved.ModelID, InputMode: "first-last-frame",
				Prompt: asset.ArchivedPromptTokensFromText("已保存首帧"), ParamsJSON: "{}",
				Attachments: []node.SavedPromptAttachmentRecipe{{SlotIndex: 0, Role: "first_frame", Kind: "image", Name: "首帧", BlobID: blobAsset.BlobID}},
			}, nil
		}))
		pt := f.createNode(t, "video")
		ap, err := f.nodes.ApplySavedPrompt(ctx, pt.ID, 0, "[]", "admission-prompt")
		if err != nil {
			t.Fatal(err)
		}
		assertAdm("saved prompt", ap.ReferenceAdmission, 1, 2, "last_frame")

		vt := f.createNode(t, "video")
		outID := importTestVideoMP4(t, f.assets, "project", "ver-adm.mp4").ID
		if err := f.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
			AssetID: outID, ProjectID: "project", ProviderID: saved.ProviderID, ModelID: saved.ModelID,
			InputMode: "first-last-frame", Prompt: asset.ArchivedPromptTokensFromText("版本首帧"), ParamsJSON: "{}", Inputs: []asset.AssetMetadataInput{},
		}); err != nil {
			t.Fatal(err)
		}
		insertVersion(t, f.store, vt.ID, "version-admission", 1, outID, 100)
		av, err := f.nodes.ApplyVersionConfig(ctx, vt.ID, "version-admission", 0, "[]", "")
		if err != nil {
			t.Fatal(err)
		}
		assertAdm("version", av.Config.ReferenceAdmission, 0, 2, "first_frame")
	})
}

func TestGetNodeConfigConcurrencyAndViewFailure(t *testing.T) {
	t.Parallel()
	t.Run("reads_concurrently_during_write_scope", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, _, _, nodes, _ := newTestNodeStore(t)
		video, _ := nodes.CreateNode(ctx, "project", "video")
		entered, release, writerDone := make(chan struct{}), make(chan struct{}), make(chan struct{})
		var writeErr error
		go func() {
			writeErr = store.WithWrite(ctx, func(context.Context) error {
				close(entered)
				<-release
				return nil
			})
			close(writerDone)
		}()
		<-entered
		res := make(chan error, 1)
		go func() {
			_, err := nodes.GetNodeConfig(ctx, video.ID)
			res <- err
		}()
		select {
		case err := <-res:
			close(release)
			<-writerDone
			if writeErr != nil {
				t.Fatal(writeErr)
			}
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(2 * time.Second):
			close(release)
			<-writerDone
			if writeErr != nil {
				t.Fatal(writeErr)
			}
			t.Fatal("GetNodeConfig blocked while write scope was active")
		}
	})

	t.Run("concurrent_reference_mutations_keep_consistent_snapshot", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		_, _, _, nodes, _ := newTestNodeStore(t)
		src, _ := nodes.CreateNode(ctx, "project", "text")
		dst, _ := nodes.CreateNode(ctx, "project", "text")
		done := make(chan struct{})
		errCh := make(chan error, 1)
		go func() {
			defer close(done)
			for range 15 {
				if err := nodes.AddNodeReference(ctx, src.ID, dst.ID); err != nil {
					errCh <- err
					return
				}
				if err := nodes.RemoveNodeReference(ctx, src.ID, dst.ID); err != nil {
					errCh <- err
					return
				}
			}
		}()
		for {
			select {
			case <-done:
				select {
				case err := <-errCh:
					t.Fatal(err)
				default:
					return
				}
			default:
				d, err := nodes.GetNodeConfig(ctx, dst.ID)
				if err != nil {
					t.Fatal(err)
				}
				linked := 0
				for _, s := range d.References {
					if s.Kind == "node_reference" && s.SourceNodeID == src.ID {
						linked++
					}
				}
				if linked != d.Revision%2 {
					t.Fatalf("torn snapshot: rev=%d linked=%d", d.Revision, linked)
				}
			}
		}
	})

	t.Run("save_does_not_commit_when_view_prep_fails", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		dataDir := t.TempDir()
		setupCat := generation.New(nil, nil, dataDir)
		registerNodeTestRegistry(t, setupCat, dataDir)
		p, _ := setupCat.CreateProvider(ctx, generation.CreateProviderInput{
			Name: "视图失败账号", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels(),
		})
		store := testkit.OpenStore(t, allNodeMigrations()...)
		if _, err := store.Transaction(ctx, []sqlite.Statement{{SQL: "ALTER TABLE generation_tasks RENAME TO unavailable_generation_tasks"}}); err != nil {
			t.Fatal(err)
		}
		changes := testkit.NewChanges(t)
		assets := asset.New(store, changes, testkit.NewMediaServer(t))
		nodes := node.New(store, assets, changes, generation.New(store, nil, dataDir))
		video, err := nodes.CreateNode(ctx, "project", "video")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := nodes.SaveNodeConfig(ctx, video.ID, node.NodeConfig{
			ProviderID: p.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video",
			Prompt: promptTokens("不得落盘"), Params: map[string]string{"duration": "5", "resolution": "768P"},
		}); err == nil {
			t.Fatal("save succeeded without generation_tasks")
		}
		if got := testkit.RowCount(t, store, "SELECT COUNT(*) FROM node_config WHERE node_id=?", video.ID); got != 0 {
			t.Fatalf("failed view prep committed %d rows", got)
		}
	})
}

func TestConfigPersistenceIndependentMediaAndText(t *testing.T) {
	t.Parallel()
	t.Run("empty_reference_and_reopen_persistence", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		dbPath := filepath.Join(t.TempDir(), "config.db")
		store := testkit.OpenStoreAt(t, dbPath, allNodeMigrations()...)
		changes := testkit.NewChanges(t)
		catalog := newTestGeneration(t)
		assets := asset.New(store, changes, testkit.NewMediaServer(t))
		nodes := node.New(store, assets, changes, catalog)

		src, err := nodes.CreateNode(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		target, err := nodes.CreateNode(ctx, "project", "video")
		if err != nil {
			t.Fatal(err)
		}
		if err := nodes.AddNodeReference(ctx, src.ID, target.ID); err != nil {
			t.Fatal(err)
		}
		d, err := nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		d.InputMode, d.References[0].Role = "first-frame", "first_frame"
		saved, err := nodes.SaveNodeConfig(ctx, target.ID, d)
		if err != nil || saved.Revision != d.Revision+1 || len(saved.Errors) != 0 ||
			len(saved.Warnings) != 0 || saved.References[0].Role != "first_frame" {
			t.Fatalf("empty reference saved = %#v, err=%v", saved, err)
		}
		saved.ModelID, saved.InputMode = "MiniMax-Hailuo-02", "text-to-video"
		saved.Prompt = promptTokens("镜头缓慢推进")
		if _, err := nodes.SaveNodeConfig(ctx, target.ID, saved); err != nil {
			t.Fatal(err)
		}
		if err := store.Close(); err != nil {
			t.Fatal(err)
		}

		reopened := testkit.OpenStoreAt(t, dbPath)
		assets = asset.New(reopened, changes, testkit.NewMediaServer(t))
		nodes = node.New(reopened, assets, changes, catalog)
		d, err = nodes.GetNodeConfig(ctx, target.ID)
		if err != nil || d.InputMode != "text-to-video" || promptText(d.Prompt) != "镜头缓慢推进" || len(d.References) != 1 {
			t.Fatalf("reopened config = %#v, err=%v", d, err)
		}
		txt, _ := assets.CreateText(ctx, "project", "正文")
		d.References = append(d.References, node.ReferenceSlot{Kind: "independent_asset", AssetID: txt.ID, Role: "reference"})
		if _, err := nodes.SaveNodeConfig(ctx, target.ID, d); err == nil {
			t.Fatal("text accepted in text-to-video")
		}
	})

	t.Run("independent_media_survives_source_changes_and_text_config", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		_, assets, _, nodes, _ := newTestNodeStore(t)
		assets.RegisterUsageChecker(nodes)

		src, err := nodes.CreateNode(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		target, err := nodes.CreateNode(ctx, "project", "video")
		if err != nil {
			t.Fatal(err)
		}
		original := importTestImage(t, assets, "project", "reference.png", 11, 5)
		replacement := importTestImage(t, assets, "project", "replacement.png", 11, 5)
		if _, err := nodes.SetNodeContent(ctx, src.ID, original.ID); err != nil {
			t.Fatal(err)
		}
		d, err := nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		d.InputMode = "first-frame"
		d.References = []node.ReferenceSlot{{Kind: "independent_asset", AssetID: original.ID, Role: "first_frame"}}
		if _, err := nodes.SaveNodeConfig(ctx, target.ID, d); err != nil {
			t.Fatal(err)
		}
		if _, err := nodes.SetNodeContent(ctx, src.ID, replacement.ID); err != nil {
			t.Fatal(err)
		}
		if err := nodes.DeleteNode(ctx, src.ID); err != nil {
			t.Fatal(err)
		}

		d, err = nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		if d.References[0].AssetID != original.ID || d.References[0].Media == nil {
			t.Fatalf("independent config = %#v", d)
		}
		if detail, _ := nodes.GetNode(ctx, target.ID); len(detail.NodeReferences) != 0 {
			t.Fatalf("unexpected wire = %#v", detail.NodeReferences)
		}
		if err := assets.DeleteAsset(ctx, original.ID); err == nil || !strings.Contains(err.Error(), target.ID) {
			t.Fatalf("expected asset protection error, got %v", err)
		}
		d.References = []node.ReferenceSlot{}
		if _, err := nodes.SaveNodeConfig(ctx, target.ID, d); err != nil {
			t.Fatal(err)
		}
		if err := assets.DeleteAsset(ctx, original.ID); err != nil {
			t.Fatalf("delete unreferenced failed: %v", err)
		}

		txtNode, _ := nodes.CreateNode(ctx, "project", "text")
		td, _ := nodes.GetNodeConfig(ctx, txtNode.ID)
		if td.ModelID != "MiniMax-M3.1-Flash" || td.InputMode != "script" {
			t.Fatalf("default text config = %#v", td)
		}
		td.Prompt = promptTokens("扩写第三镜")
		td.References = []node.ReferenceSlot{{Kind: "independent_asset", AssetID: replacement.ID, Role: "reference"}}
		ts, err := nodes.SaveNodeConfig(ctx, txtNode.ID, td)
		if err != nil || !generation.PromptTokensEqual(ts.Prompt, td.Prompt) || len(ts.References) != 1 || len(ts.Warnings) != 0 {
			t.Fatalf("saved text config = %#v, err=%v", ts, err)
		}
	})
}

func hasSubmitErrorCode(issues []generation.ValidationIssue, code string) bool {
	for _, issue := range issues {
		if issue.Code == code {
			return true
		}
	}
	return false
}

func TestConfigViewSubmitErrors(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	provider := createValProvider(t, f.catalog, "提交诊断账号")
	model, err := f.catalog.ResolveProviderModel(f.ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	if err != nil {
		t.Fatal(err)
	}
	target := f.createNode(t, "video")
	config, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
	config.ProviderID, config.ModelID, config.InputMode = provider.ID, "MiniMax-H3", "text-to-video"
	config.Prompt = promptTokens("")
	config.Params = generation.DefaultParams(model, "text-to-video")
	saved, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, config)
	if err != nil {
		t.Fatal(err)
	}
	if len(saved.Errors) != 0 || !hasSubmitErrorCode(saved.SubmitErrors, "prompt_required") {
		t.Fatalf("empty prompt config = %#v", saved)
	}

	source := f.createNode(t, "text")
	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, source.ID, " \t\n "); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(f.ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	blank, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(blank.Errors) != 0 || !hasSubmitErrorCode(blank.SubmitErrors, "prompt_required") {
		t.Fatalf("blank text config = %#v", blank)
	}
	if len(blank.References) != 1 {
		t.Fatalf("expected one reference slot, got %#v", blank.References)
	}
	if issue, ok := blank.PromptSlotIssues[blank.References[0].ID]; !ok ||
		issue.Code != "prompt_ref_invalid" || issue.Params["reason"] != "empty" {
		t.Fatalf("expected structured PromptSlotIssues for blank text slot, got %#v", blank.PromptSlotIssues)
	}

	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, source.ID, "有效台词"); err != nil {
		t.Fatal(err)
	}
	filled, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(filled.Errors) != 0 || len(filled.SubmitErrors) != 0 || len(filled.PromptSlotIssues) != 0 {
		t.Fatalf("filled text config = %#v", filled)
	}

	rows, err := f.store.Query(f.ctx, "SELECT config FROM node_config WHERE node_id=?", target.ID)
	if err != nil || len(rows.Values) != 1 {
		t.Fatalf("config rows = %#v, %v", rows.Values, err)
	}
	if raw, _ := rows.Values[0][0].(string); strings.Contains(raw, "submit_errors") || strings.Contains(raw, "prompt_slot_issues") {
		t.Fatalf("derived diagnostics persisted: %s", raw)
	}
}

func TestEmptyWiresOccupySlotQuotaConsistentlyAcrossAdmissionAndConfig(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	provider := createValProvider(t, f.catalog, "空连线配额账号")

	// 按 internal/node/README.md 契约，空源节点连线在草稿期保留槽位、参考准入占位与角色：
	// 首尾帧模式下 2 条空图片连线已占满 2/2，视图配额、AssessConfigReferenceAdmission 与 PlanNodeConfigEdit 保持同一口径拒绝新增图片
	videoModel, err := f.catalog.ResolveProviderModel(f.ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	if err != nil {
		t.Fatal(err)
	}
	videoTarget := f.createNode(t, "video")
	emptyImg1 := f.createNode(t, "image")
	emptyImg2 := f.createNode(t, "image")
	if err := f.nodes.AddNodeReference(f.ctx, emptyImg1.ID, videoTarget.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(f.ctx, emptyImg2.ID, videoTarget.ID); err != nil {
		t.Fatal(err)
	}
	vd, err := f.nodes.GetNodeConfig(f.ctx, videoTarget.ID)
	if err != nil {
		t.Fatal(err)
	}
	vd.ProviderID, vd.ModelID, vd.InputMode = provider.ID, "MiniMax-H3", "first-last-frame"
	vd.Params = generation.DefaultParams(videoModel, "first-last-frame")
	vd.References[0].Role = "first_frame"
	vd.References[1].Role = "last_frame"
	vd, err = f.nodes.SaveNodeConfig(f.ctx, videoTarget.ID, vd)
	if err != nil {
		t.Fatal(err)
	}
	if vd.ReferenceAdmission == nil || vd.ReferenceAdmission.Kinds["image"].Used != 2 || vd.ReferenceAdmission.Kinds["image"].RoleAvailable {
		t.Fatalf("config admission image = %#v, want used=2 role_available=false", vd.ReferenceAdmission)
	}
	admit, err := f.nodes.AssessConfigReferenceAdmission(f.ctx, videoTarget.ID, node.AssessConfigReferenceAdmissionRequest{
		Config: vd,
		Kind:   "image",
	})
	if err != nil {
		t.Fatal(err)
	}
	if admit.Allowed {
		t.Fatalf("expected full empty first/last frame wires to block extra image admission, got %#v", admit)
	}
	realImg := f.importImage(t, "blocked-third.png")
	if _, err := f.nodes.PlanNodeConfigEdit(f.ctx, videoTarget.ID, node.PlanNodeConfigEditRequest{
		Operation: node.ConfigEditAddIndependentAsset,
		Config:    vd,
		AssetID:   realImg.ID,
		Kind:      "image",
	}); err == nil {
		t.Fatalf("expected PlanNodeConfigEdit(add_independent_asset) to reject extra image when empty wires fill 2/2")
	}
	// 但非空文本引用仍被首尾帧模式准入放行，不与图片配额冲突
	textAdmit, err := f.nodes.AssessConfigReferenceAdmission(f.ctx, videoTarget.ID, node.AssessConfigReferenceAdmissionRequest{
		Config: vd,
		Kind:   "text",
	})
	if err != nil || !textAdmit.Allowed {
		t.Fatalf("expected text admission allowed alongside full image wires, got %#v, err=%v", textAdmit, err)
	}
}
