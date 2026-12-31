package project_test

import (
	"encoding/json"
	"errors"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func seedVersionRow(t *testing.T, f *projectFixture, projectID, nodeID, versionID string, number int, outputAssetID string, createdAt int64) {
	t.Helper()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at)
			VALUES(?,?,?,NULL,?,?,?)`,
		Args: []any{versionID, projectID, nodeID, number, outputAssetID, createdAt},
	}}); err != nil {
		t.Fatal(err)
	}
}

func seedActiveTask(t *testing.T, f *projectFixture, projectID, nodeID, nodeKind, taskID string) {
	t.Helper()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
			prompt,params_json,status,created_at,updated_at
		) VALUES(?,?,?,?,'provider','model','mode','','{}','running',1,1)`,
		Args: []any{taskID, projectID, nodeID, nodeKind},
	}}); err != nil {
		t.Fatal(err)
	}
}

func firstMiniMaxProviderID(t *testing.T, f *projectFixture) string {
	t.Helper()
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "MiniMax", PresetID: "minimax", SiteID: "cn",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3-Image", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "MiniMax-H3-Max", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "speech-2.8-hd", NodeKind: generation.NodeKindAudio, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return provider.ID
}

func importSampleVideo(t *testing.T, f *projectFixture, projectID, name string) asset.Asset {
	t.Helper()
	videoPath := filepath.Join(t.TempDir(), name)
	if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=160x90:rate=10", "-t", "1", "-c", "mpeg4", videoPath).CombinedOutput(); err != nil {
		t.Fatalf("sample video: %v %s", err, out)
	}
	rec, err := f.assets.ImportMediaFile(f.ctx, projectID, videoPath)
	if err != nil {
		t.Fatal(err)
	}
	return rec
}

func importSampleAudio(t *testing.T, f *projectFixture, projectID, name string) asset.Asset {
	t.Helper()
	audioPath := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(audioPath, testkit.MinimalWAV(), 0o600); err != nil {
		t.Fatal(err)
	}
	rec, err := f.assets.ImportMediaFile(f.ctx, projectID, audioPath)
	if err != nil {
		t.Fatal(err)
	}
	return rec
}

func assertAppErrorCode(t *testing.T, err error, wantCode string) {
	t.Helper()
	if err == nil {
		t.Fatalf("err = nil, want app error %q", wantCode)
	}
	appErr, ok := platform.AsAppError(err)
	if !ok || appErr.Code != wantCode {
		t.Fatalf("err = %v, want app error %q", err, wantCode)
	}
}

func TestCreateCanvasNodeFromVersionMediaKindsAndIsolation(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	pid := firstMiniMaxProviderID(t, f)
	proj, err := f.projects.CreateProject(f.ctx, "版本拉出媒体三类")
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name      string
		kind      string
		modelID   string
		inputMode string
		params    map[string]string
		makeAsset func(string) asset.Asset
	}{
		{
			name:      "image",
			kind:      "image",
			modelID:   "MiniMax-H3-Image",
			inputMode: "reference",
			params:    map[string]string{"aspect_ratio": "1:1", "resolution": "2K"},
			makeAsset: func(name string) asset.Asset { return f.importPNG(t, proj.ID, name+".png", 8, 6) },
		},
		{
			name:      "video",
			kind:      "video",
			modelID:   "MiniMax-H3-Max",
			inputMode: "text-to-video",
			params:    map[string]string{"resolution": "768P"},
			makeAsset: func(name string) asset.Asset { return importSampleVideo(t, f, proj.ID, name+".mp4") },
		},
		{
			name:      "audio",
			kind:      "audio",
			modelID:   "speech-2.8-hd",
			inputMode: "text-to-speech",
			params:    map[string]string{},
			makeAsset: func(name string) asset.Asset { return importSampleAudio(t, f, proj.ID, name+".wav") },
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			source, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, tc.kind, 10, 20)
			if err != nil {
				t.Fatal(err)
			}
			upstream, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", -200, 20)
			if err != nil {
				t.Fatal(err)
			}
			downstream, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 300, 20)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.nodes.RenameNode(f.ctx, source.Node.ID, "  主线"+tc.name+"  "); err != nil {
				t.Fatal(err)
			}
			v1Asset := tc.makeAsset(tc.name + "-v1")
			v2Asset := tc.makeAsset(tc.name + "-v2")
			paramsJSON, _ := json.Marshal(tc.params)
			for _, rec := range []asset.Asset{v1Asset, v2Asset} {
				if err := f.assets.RecordAssetMetadata(f.ctx, asset.AssetMetadata{
					AssetID: rec.ID, ProjectID: proj.ID, ProviderID: pid,
					ModelID: tc.modelID, InputMode: tc.inputMode,
					Prompt:     asset.ArchivedPromptTokensFromText("配方-" + rec.Name),
					ParamsJSON: string(paramsJSON),
				}); err != nil {
					t.Fatal(err)
				}
			}
			seedVersionRow(t, f, proj.ID, source.Node.ID, tc.name+"-ver-1", 1, v1Asset.ID, 100)
			seedVersionRow(t, f, proj.ID, source.Node.ID, tc.name+"-ver-2", 2, v2Asset.ID, 200)
			if _, err := f.nodes.SelectNodeVersion(f.ctx, source.Node.ID, tc.name+"-ver-2"); err != nil {
				t.Fatal(err)
			}
			if err := f.nodes.AddNodeReference(f.ctx, upstream.Node.ID, source.Node.ID); err != nil {
				t.Fatal(err)
			}
			if err := f.nodes.AddNodeReference(f.ctx, source.Node.ID, downstream.Node.ID); err != nil {
				t.Fatal(err)
			}
			// 活跃生成任务锁定源节点，验证拉出不校验任务锁
			seedActiveTask(t, f, proj.ID, source.Node.ID, tc.kind, "active-"+tc.name)
			if err := generation.EnsureNodeWritable(f.ctx, f.store, source.Node.ID); !errors.Is(err, generation.ErrNodeLocked) {
				t.Fatalf("source lock check err = %v, want ErrNodeLocked", err)
			}

			sourceBefore, err := f.nodes.GetNode(f.ctx, source.Node.ID)
			if err != nil {
				t.Fatal(err)
			}
			versionsBefore, err := f.nodes.ListNodeVersions(f.ctx, source.Node.ID)
			if err != nil {
				t.Fatal(err)
			}
			blobCountBefore := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs")
			assetCountBefore := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets")
			versionCountBefore := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_versions")

			recorder := testkit.NewChangeRecorder(t, f.changes)
			// 拉出历史非选用版本 V1
			branchedV1, err := f.projects.CreateCanvasNodeFromVersion(f.ctx, proj.ID, source.Node.ID, tc.name+"-ver-1", 260, 40)
			if err != nil {
				t.Fatal(err)
			}
			if !branchedV1.ConfigRestored || branchedV1.ConfigFallbackReason != "" ||
				branchedV1.SkippedRemovedCount != 0 || branchedV1.SkippedRemovedNames == nil || len(branchedV1.SkippedRemovedNames) != 0 ||
				branchedV1.SkippedUnwiredTextCount != 0 || branchedV1.SkippedUnwiredTextNames == nil || len(branchedV1.SkippedUnwiredTextNames) != 0 {
				t.Fatalf("branchedV1 metadata = %#v", branchedV1)
			}
			gotNode := branchedV1.Node.Node
			wantName := "主线" + tc.name + " V1"
			if gotNode.Type != tc.kind || !gotNode.TypeLocked || gotNode.Name != wantName || !gotNode.NameIsAuto ||
				gotNode.CurrentAssetID != v1Asset.ID || gotNode.SelectedVersionID != "" ||
				gotNode.VersionCount != 0 || gotNode.NextVersionNumber != 1 ||
				gotNode.NodeReferences == nil || len(gotNode.NodeReferences) != 0 ||
				gotNode.Media == nil || gotNode.Media.MediaURL == "" ||
				gotNode.Config == nil || gotNode.Config.Revision != 1 ||
				gotNode.Config.ProviderID != pid || gotNode.Config.ModelID != tc.modelID || gotNode.Config.InputMode != tc.inputMode ||
				!generation.PromptTokensEqual(gotNode.Config.Prompt, generation.PromptTokensFromText("配方-"+v1Asset.Name)) ||
				branchedV1.Node.X != 260 || branchedV1.Node.Y != 40 {
				t.Fatalf("branchedV1 node = %#v", branchedV1.Node)
			}
			for key, val := range tc.params {
				if gotNode.Config.Params[key] != val {
					t.Fatalf("branchedV1 param %s = %q, want %q", key, gotNode.Config.Params[key], val)
				}
			}

			// 仅发布画布更新与新节点创建事件，不发源节点 updated 或素材 created
			wantChanges := []platform.Change{
				{Resource: platform.ProjectResource, ID: proj.ID, Kind: "canvas-updated"},
				{Resource: platform.NodeResource, ID: gotNode.ID, Kind: "created"},
			}
			assertProjectChanges(t, recorder.Snapshot(), wantChanges)

			// 再次拉出 V1 验证重名递增，再拉出当前选用版本 V2
			branchedV1Dup, err := f.projects.CreateCanvasNodeFromVersion(f.ctx, proj.ID, source.Node.ID, tc.name+"-ver-1", 260, 200)
			if err != nil {
				t.Fatal(err)
			}
			if branchedV1Dup.Node.Node.Name != wantName+" 2" || !branchedV1Dup.Node.Node.NameIsAuto {
				t.Fatalf("dup name = %q, isAuto=%v, want %q", branchedV1Dup.Node.Node.Name, branchedV1Dup.Node.Node.NameIsAuto, wantName+" 2")
			}
			branchedV2, err := f.projects.CreateCanvasNodeFromVersion(f.ctx, proj.ID, source.Node.ID, tc.name+"-ver-2", 520, 40)
			if err != nil {
				t.Fatal(err)
			}
			if branchedV2.Node.Node.CurrentAssetID != v2Asset.ID || branchedV2.Node.Node.Name != "主线"+tc.name+" V2" ||
				branchedV2.Node.Node.SelectedVersionID != "" || branchedV2.Node.Node.NextVersionNumber != 1 {
				t.Fatalf("branchedV2 = %#v", branchedV2)
			}

			// 不复制底层 Blob、ProjectAsset 或版本行
			if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs") != blobCountBefore ||
				testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM project_assets") != assetCountBefore ||
				testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_versions") != versionCountBefore {
				t.Fatal("version branch duplicated blobs, project assets, or generation versions")
			}

			// 源节点状态、版本列表与连线均零变化
			sourceAfter, err := f.nodes.GetNode(f.ctx, source.Node.ID)
			if err != nil {
				t.Fatal(err)
			}
			versionsAfter, err := f.nodes.ListNodeVersions(f.ctx, source.Node.ID)
			if err != nil {
				t.Fatal(err)
			}
			downstreamAfter, err := f.nodes.GetNode(f.ctx, downstream.Node.ID)
			if err != nil {
				t.Fatal(err)
			}
			if sourceAfter.SelectedVersionID != sourceBefore.SelectedVersionID ||
				sourceAfter.CurrentAssetID != sourceBefore.CurrentAssetID ||
				sourceAfter.NextVersionNumber != sourceBefore.NextVersionNumber ||
				!reflect.DeepEqual(sourceAfter.NodeReferences, sourceBefore.NodeReferences) ||
				!reflect.DeepEqual(versionsAfter, versionsBefore) ||
				len(downstreamAfter.NodeReferences) != 1 || downstreamAfter.NodeReferences[0].SourceNodeID != source.Node.ID {
				t.Fatalf("source or wires mutated: before=%#v after=%#v downstream=%#v", sourceBefore, sourceAfter, downstreamAfter)
			}

			// 新节点可独立连线与编辑
			if err := f.nodes.AddNodeReference(f.ctx, gotNode.ID, downstream.Node.ID); err != nil {
				t.Fatal(err)
			}
			if _, err := f.nodes.RenameNode(f.ctx, gotNode.ID, "分支"+tc.name); err != nil {
				t.Fatal(err)
			}
			revision := gotNode.Config.Revision
			updatedCfg, err := f.nodes.UpdateNodeConfig(f.ctx, gotNode.ID, node.NodeConfigPatch{
				ExpectedRevision: &revision,
				Prompt:           func() *[]generation.PromptToken { p := generation.PromptTokensFromText("新分支编辑"); return &p }(),
			})
			if err != nil || !generation.PromptTokensEqual(updatedCfg.Prompt, generation.PromptTokensFromText("新分支编辑")) {
				t.Fatalf("edit branched config = %#v, err=%v", updatedCfg, err)
			}
		})
	}
}

func TestCreateCanvasNodeFromVersionSingleVersionAndMetadataDerivation(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	pid := firstMiniMaxProviderID(t, f)
	proj, err := f.projects.CreateProject(f.ctx, "元数据推导")
	if err != nil {
		t.Fatal(err)
	}
	source, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	liveRef := f.importPNG(t, proj.ID, "live-ref.png", 5, 5)
	detachedRef := f.importPNG(t, proj.ID, "detached.png", 5, 5)
	textInput, err := f.assets.CreateText(f.ctx, proj.ID, "文本参考")
	if err != nil {
		t.Fatal(err)
	}
	output := f.importPNG(t, proj.ID, "output.png", 8, 8)
	// 单版本节点（version_count == 1）也允许拉出
	seedVersionRow(t, f, proj.ID, source.Node.ID, "single-v1", 1, output.ID, 100)
	if _, err := f.nodes.SelectNodeVersion(f.ctx, source.Node.ID, "single-v1"); err != nil {
		t.Fatal(err)
	}
	// 源节点存在入线，但拉出新节点不应继承
	upstream, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", -250, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, upstream.Node.ID, liveRef.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(f.ctx, upstream.Node.ID, source.Node.ID); err != nil {
		t.Fatal(err)
	}

	slot0, slot1, slot2, slot3, slot4 := 0, 1, 2, 3, 4
	if err := f.assets.RecordAssetMetadata(f.ctx, asset.AssetMetadata{
		AssetID: output.ID, ProjectID: proj.ID, ProviderID: pid,
		ModelID: "MiniMax-H3-Image", InputMode: "reference",
		Prompt: []asset.ArchivedPromptToken{
			asset.NewArchivedTextToken("主 "),
			asset.NewArchivedRefToken(slot1, "live-ref"),
			asset.NewArchivedTextToken(" 文 "),
			asset.NewArchivedRefToken(slot2, "script"),
			asset.NewArchivedTextToken(" 删 "),
			asset.NewArchivedRefToken(slot0, "deleted-ref"),
		},
		ParamsJSON: `{"aspect_ratio":"9:16","resolution":"2K"}`,
		Inputs: []asset.AssetMetadataInput{
			{SlotIndex: slot2, Role: "reference", Kind: "text", Name: "script.txt", InputAssetID: textInput.ID},
			{SlotIndex: slot0, Role: "reference", Kind: "image", Name: "deleted.png", InputAssetID: liveRef.ID, InputBlobID: liveRef.BlobID, Removed: true},
			{SlotIndex: slot1, Role: "reference", Kind: "image", Name: "live-ref.png", InputAssetID: liveRef.ID, InputBlobID: liveRef.BlobID},
			{SlotIndex: slot3, Role: "reference", Kind: "image", Name: "detached.png", InputAssetID: detachedRef.ID, InputBlobID: detachedRef.BlobID},
			{SlotIndex: slot4, Role: "reference", Kind: "text", Name: "removed-script.txt", InputAssetID: textInput.ID, Removed: true},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if deleted, err := f.assets.DeleteProjectAsset(f.ctx, detachedRef.ID, []string{output.ID}, true); err != nil || !deleted.Deleted {
		t.Fatalf("tier-2 delete detachedRef = %#v, err=%v", deleted, err)
	}

	res, err := f.projects.CreateCanvasNodeFromVersion(f.ctx, proj.ID, source.Node.ID, "single-v1", 280, 10)
	if err != nil {
		t.Fatal(err)
	}
	if !res.ConfigRestored || res.ConfigFallbackReason != "" ||
		res.SkippedRemovedCount != 3 || !reflect.DeepEqual(res.SkippedRemovedNames, []string{"deleted.png", "detached.png", "removed-script.txt"}) ||
		res.SkippedUnwiredTextCount != 1 || !reflect.DeepEqual(res.SkippedUnwiredTextNames, []string{"script.txt"}) {
		t.Fatalf("derived result = %#v", res)
	}
	cfg := res.Node.Node.Config
	if cfg == nil || cfg.Revision != 1 || cfg.Params["aspect_ratio"] != "9:16" || cfg.Params["resolution"] != "2K" {
		t.Fatalf("derived config = %#v", cfg)
	}
	if len(res.Node.Node.NodeReferences) != 0 || len(cfg.References) != 1 ||
		cfg.References[0].Kind != "independent_asset" || cfg.References[0].AssetID != liveRef.ID ||
		cfg.References[0].ID == "" {
		t.Fatalf("derived refs = %#v, node refs = %#v", cfg.References, res.Node.Node.NodeReferences)
	}
	if len(cfg.Prompt) != 6 ||
		cfg.Prompt[1].Type != generation.PromptTokenTypeRef || cfg.Prompt[1].SlotID != cfg.References[0].ID ||
		cfg.Prompt[3].Type != generation.PromptTokenTypeRef || cfg.Prompt[3].SlotID == "" || cfg.Prompt[3].SlotID == cfg.References[0].ID ||
		cfg.Prompt[5].Type != generation.PromptTokenTypeRef || cfg.Prompt[5].SlotID == "" || cfg.Prompt[5].SlotID == cfg.References[0].ID {
		t.Fatalf("derived prompt tokens = %#v (live slot=%s)", cfg.Prompt, cfg.References[0].ID)
	}
	// 断链引用允许保存，但在提交校验中被拦截
	if _, err := f.nodes.SaveNodeConfig(f.ctx, res.Node.Node.ID, *cfg); err != nil {
		t.Fatalf("save with orphan prompt refs failed: %v", err)
	}
	hasPromptRefInvalid := false
	for _, issue := range cfg.Evaluated.SubmitErrors {
		if issue.Code == "prompt_ref_invalid" {
			hasPromptRefInvalid = true
			break
		}
	}
	if !hasPromptRefInvalid {
		t.Fatalf("expected prompt_ref_invalid in submit errors, got %#v", cfg.Evaluated.SubmitErrors)
	}
}

func TestCreateCanvasNodeFromVersionMetadataFallback(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "元数据回退")
	if err != nil {
		t.Fatal(err)
	}
	otherProj, err := f.projects.CreateProject(f.ctx, "其他项目")
	if err != nil {
		t.Fatal(err)
	}
	source, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	missingAsset := f.importPNG(t, proj.ID, "no-meta.png", 4, 4)
	wrongProjAsset := f.importPNG(t, proj.ID, "wrong-proj-meta.png", 4, 4)
	corruptParamsAsset := f.importPNG(t, proj.ID, "corrupt-params.png", 4, 4)
	// 正常接口会拒绝跨项目元数据与非法 JSON，直接写库构造损坏行以验证容错回退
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
	if _, err := raw.Execute(f.ctx,
		`INSERT INTO asset_metadata(asset_id,project_id,provider_id,model_id,input_mode,prompt,params_json,created_at)
		VALUES(?,?,'p','m','reference','','{}',1)`,
		wrongProjAsset.ID, otherProj.ID,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Execute(f.ctx,
		`INSERT INTO asset_metadata(asset_id,project_id,provider_id,model_id,input_mode,prompt,params_json,created_at)
		VALUES(?,?,'p','m','reference','','{bad json',1)`,
		corruptParamsAsset.ID, proj.ID,
	); err != nil {
		t.Fatal(err)
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	f.store = testkit.OpenStoreAt(t, f.dbPath)
	f.wire()
	seedVersionRow(t, f, proj.ID, source.Node.ID, "v-missing", 1, missingAsset.ID, 100)
	seedVersionRow(t, f, proj.ID, source.Node.ID, "v-wrong-proj", 2, wrongProjAsset.ID, 200)
	seedVersionRow(t, f, proj.ID, source.Node.ID, "v-corrupt", 3, corruptParamsAsset.ID, 300)

	for _, tc := range []struct {
		versionID  string
		wantReason string
	}{
		{"v-missing", node.VersionBranchConfigFallbackMissing},
		{"v-wrong-proj", node.VersionBranchConfigFallbackInvalid},
		{"v-corrupt", node.VersionBranchConfigFallbackInvalid},
	} {
		t.Run(tc.versionID, func(t *testing.T) {
			res, err := f.projects.CreateCanvasNodeFromVersion(f.ctx, proj.ID, source.Node.ID, tc.versionID, 100, 100)
			if err != nil {
				t.Fatal(err)
			}
			if res.ConfigRestored || res.ConfigFallbackReason != tc.wantReason ||
				res.Node.Node.Config != nil ||
				res.SkippedRemovedCount != 0 || res.SkippedRemovedNames == nil ||
				res.SkippedUnwiredTextCount != 0 || res.SkippedUnwiredTextNames == nil {
				t.Fatalf("fallback result = %#v, want reason %q", res, tc.wantReason)
			}
			cfg, err := f.nodes.GetNodeConfig(f.ctx, res.Node.Node.ID)
			if err != nil || cfg.Revision != 0 {
				t.Fatalf("default config = %#v, err=%v", cfg, err)
			}
		})
	}
}

func TestCreateCanvasNodeFromVersionRejectsInvalidInputs(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	proj, err := f.projects.CreateProject(f.ctx, "非法拉出参数")
	if err != nil {
		t.Fatal(err)
	}
	otherProj, err := f.projects.CreateProject(f.ctx, "跨项目")
	if err != nil {
		t.Fatal(err)
	}
	imgNode, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	textNode, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 150)
	if err != nil {
		t.Fatal(err)
	}
	otherNode, err := f.projects.CreateCanvasNode(f.ctx, otherProj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	imgAsset := f.importPNG(t, proj.ID, "valid.png", 4, 4)
	pendingAsset, err := f.assets.BeginPendingUpload(f.ctx, proj.ID, "image", "pending.png")
	if err != nil {
		t.Fatal(err)
	}
	textAsset, err := f.assets.CreateText(f.ctx, proj.ID, "文本输出")
	if err != nil {
		t.Fatal(err)
	}
	otherAsset := f.importPNG(t, otherProj.ID, "other.png", 4, 4)
	audioAsset := importSampleAudio(t, f, proj.ID, "wrong-kind.wav")

	seedVersionRow(t, f, proj.ID, imgNode.Node.ID, "v-pending", 1, pendingAsset.ID, 100)
	seedVersionRow(t, f, proj.ID, imgNode.Node.ID, "v-wrong-kind", 2, audioAsset.ID, 200)
	seedVersionRow(t, f, proj.ID, textNode.Node.ID, "v-text", 1, textAsset.ID, 100)
	seedVersionRow(t, f, otherProj.ID, imgNode.Node.ID, "v-cross-proj", 3, otherAsset.ID, 300)
	seedVersionRow(t, f, otherProj.ID, otherNode.Node.ID, "v-other-node", 1, otherAsset.ID, 100)
	seedVersionRow(t, f, proj.ID, imgNode.Node.ID, "v-valid", 4, imgAsset.ID, 400)

	nodesBefore := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes")
	canvasBefore := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes")
	recorder := testkit.NewChangeRecorder(t, f.changes)

	cases := []struct {
		name      string
		projectID string
		sourceID  string
		versionID string
		x, y      float64
		wantCode  string
	}{
		{"nan_x", proj.ID, imgNode.Node.ID, "v-valid", math.NaN(), 0, "invalid_canvas_position"},
		{"inf_y", proj.ID, imgNode.Node.ID, "v-valid", 0, math.Inf(1), "invalid_canvas_position"},
		{"missing_project", "no-such-project", imgNode.Node.ID, "v-valid", 0, 0, "project_not_found"},
		{"missing_source_node", proj.ID, "no-such-node", "v-valid", 0, 0, "node_not_found"},
		{"cross_project_source_node", proj.ID, otherNode.Node.ID, "v-other-node", 0, 0, "node_wrong_project"},
		{"missing_version", proj.ID, imgNode.Node.ID, "no-such-version", 0, 0, "version_not_found"},
		{"cross_project_version", proj.ID, imgNode.Node.ID, "v-cross-proj", 0, 0, "version_not_found"},
		{"asset_not_ready", proj.ID, imgNode.Node.ID, "v-pending", 0, 0, "asset_not_ready"},
		{"incompatible_kind", proj.ID, imgNode.Node.ID, "v-wrong-kind", 0, 0, "version_output_incompatible"},
		{"text_node", proj.ID, textNode.Node.ID, "v-text", 0, 0, "version_output_incompatible"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := f.projects.CreateCanvasNodeFromVersion(f.ctx, tc.projectID, tc.sourceID, tc.versionID, tc.x, tc.y)
			assertAppErrorCode(t, err, tc.wantCode)
		})
	}
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes") != nodesBefore ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes") != canvasBefore ||
		len(recorder.Snapshot()) != 0 {
		t.Fatalf("rejected calls left residue or events: nodes=%d/%d events=%#v",
			testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes"), nodesBefore, recorder.Snapshot())
	}
}

func TestCreateCanvasNodeFromVersionSkippedEmptyMetadataNames(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	pid := firstMiniMaxProviderID(t, f)
	proj, err := f.projects.CreateProject(f.ctx, "空名跳过回退")
	if err != nil {
		t.Fatal(err)
	}
	source, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	textInput, err := f.assets.CreateText(f.ctx, proj.ID, "旧脚本内容")
	if err != nil {
		t.Fatal(err)
	}
	outWithFallback := f.importPNG(t, proj.ID, "with-fallback.png", 8, 8)
	outUnnamed := f.importPNG(t, proj.ID, "unnamed.png", 8, 8)
	slot0 := 0
	if err := f.assets.RecordAssetMetadata(f.ctx, asset.AssetMetadata{
		AssetID: outWithFallback.ID, ProjectID: proj.ID, ProviderID: pid,
		ModelID: "MiniMax-H3-Image", InputMode: "reference",
		Prompt: []asset.ArchivedPromptToken{
			asset.NewArchivedTextToken("参照 "),
			asset.NewArchivedRefToken(slot0, "  历史脚本名  "),
		},
		ParamsJSON: `{}`,
		Inputs: []asset.AssetMetadataInput{
			{SlotIndex: slot0, Role: "reference", Kind: "text", Name: "", InputAssetID: textInput.ID},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := f.assets.RecordAssetMetadata(f.ctx, asset.AssetMetadata{
		AssetID: outUnnamed.ID, ProjectID: proj.ID, ProviderID: pid,
		ModelID: "MiniMax-H3-Image", InputMode: "reference",
		Prompt:     asset.ArchivedPromptTokensFromText("无引用的历史提示词"),
		ParamsJSON: `{}`,
		Inputs: []asset.AssetMetadataInput{
			{SlotIndex: 0, Role: "reference", Kind: "text", Name: "   ", InputAssetID: textInput.ID},
			{SlotIndex: 1, Role: "reference", Kind: "text", Name: "", InputAssetID: textInput.ID, Removed: true},
		},
	}); err != nil {
		t.Fatal(err)
	}
	seedVersionRow(t, f, proj.ID, source.Node.ID, "v-fallback", 1, outWithFallback.ID, 100)
	seedVersionRow(t, f, proj.ID, source.Node.ID, "v-unnamed", 2, outUnnamed.ID, 200)

	withFallback, err := f.projects.CreateCanvasNodeFromVersion(f.ctx, proj.ID, source.Node.ID, "v-fallback", 120, 40)
	if err != nil {
		t.Fatal(err)
	}
	if withFallback.SkippedUnwiredTextCount != 1 ||
		!reflect.DeepEqual(withFallback.SkippedUnwiredTextNames, []string{"历史脚本名"}) ||
		withFallback.SkippedRemovedCount != 0 ||
		withFallback.SkippedRemovedNames == nil || len(withFallback.SkippedRemovedNames) != 0 {
		t.Fatalf("withFallback skipped = %#v", withFallback)
	}

	unnamed, err := f.projects.CreateCanvasNodeFromVersion(f.ctx, proj.ID, source.Node.ID, "v-unnamed", 240, 40)
	if err != nil {
		t.Fatal(err)
	}
	if unnamed.SkippedUnwiredTextCount != 1 ||
		unnamed.SkippedUnwiredTextNames == nil || len(unnamed.SkippedUnwiredTextNames) != 0 ||
		unnamed.SkippedRemovedCount != 1 ||
		unnamed.SkippedRemovedNames == nil || len(unnamed.SkippedRemovedNames) != 0 {
		t.Fatalf("unnamed skipped = %#v", unnamed)
	}
}
