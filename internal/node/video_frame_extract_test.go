package node_test

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

func videoExtractFrameParamsJSON(t *testing.T, overrides map[string]any) string {
	t.Helper()
	params := map[string]any{
		"mode":          "current",
		"timestamp_ms":  2400,
		"duration_ms":   10000,
		"source_width":  1280,
		"source_height": 720,
		"output_width":  1280,
		"output_height": 720,
	}
	for key, value := range overrides {
		if value == nil {
			delete(params, key)
			continue
		}
		params[key] = value
	}
	encoded, err := json.Marshal(params)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func TestValidateVideoExtractFrameOperationParams(t *testing.T) {
	t.Parallel()
	if err := node.ValidateDerivedImageOperation(node.DerivationOpVideoExtractFrame, videoExtractFrameParamsJSON(t, nil)); err != nil {
		t.Fatalf("valid current params rejected: %v", err)
	}
	if err := node.ValidateDerivedImageOperation(node.DerivationOpVideoExtractFrame, videoExtractFrameParamsJSON(t, map[string]any{
		"mode": "first", "timestamp_ms": 0,
	})); err != nil {
		t.Fatalf("valid first params rejected: %v", err)
	}
	if err := node.ValidateDerivedImageOperation(node.DerivationOpVideoExtractFrame, videoExtractFrameParamsJSON(t, map[string]any{
		"mode": "last", "timestamp_ms": 10000,
	})); err != nil {
		t.Fatalf("valid last params rejected: %v", err)
	}

	for _, tc := range []struct {
		name     string
		params   string
		wantCode string
	}{
		{"invalid json", "{", "invalid_params_json"},
		{"array json", "[]", "invalid_params_json"},
		{"null json", "null", "invalid_params_json"},
		{"trailing garbage", videoExtractFrameParamsJSON(t, nil) + "{}", "invalid_params_json"},
		{"unknown field", videoExtractFrameParamsJSON(t, map[string]any{"extra": true}), "invalid_derivation_params"},
		{"missing mode", videoExtractFrameParamsJSON(t, map[string]any{"mode": nil}), "invalid_derivation_params"},
		{"missing timestamp", videoExtractFrameParamsJSON(t, map[string]any{"timestamp_ms": nil}), "invalid_derivation_params"},
		{"missing duration", videoExtractFrameParamsJSON(t, map[string]any{"duration_ms": nil}), "invalid_derivation_params"},
		{"missing source width", videoExtractFrameParamsJSON(t, map[string]any{"source_width": nil}), "invalid_derivation_params"},
		{"missing source height", videoExtractFrameParamsJSON(t, map[string]any{"source_height": nil}), "invalid_derivation_params"},
		{"missing output width", videoExtractFrameParamsJSON(t, map[string]any{"output_width": nil}), "invalid_derivation_params"},
		{"missing output height", videoExtractFrameParamsJSON(t, map[string]any{"output_height": nil}), "invalid_derivation_params"},
		{"null mode", `{"mode":null,"timestamp_ms":2400,"duration_ms":10000,"source_width":1280,"source_height":720,"output_width":1280,"output_height":720}`, "invalid_derivation_params"},
		{"invalid mode", videoExtractFrameParamsJSON(t, map[string]any{"mode": "middle"}), "invalid_derivation_params"},
		{"blank mode", videoExtractFrameParamsJSON(t, map[string]any{"mode": " "}), "invalid_derivation_params"},
		{"negative timestamp", videoExtractFrameParamsJSON(t, map[string]any{"timestamp_ms": -1}), "invalid_derivation_params"},
		{"timestamp beyond duration", videoExtractFrameParamsJSON(t, map[string]any{"timestamp_ms": 10001}), "invalid_derivation_params"},
		{"first nonzero timestamp", videoExtractFrameParamsJSON(t, map[string]any{"mode": "first", "timestamp_ms": 1}), "invalid_derivation_params"},
		{"zero duration", videoExtractFrameParamsJSON(t, map[string]any{"duration_ms": 0}), "invalid_derivation_params"},
		{"negative duration", videoExtractFrameParamsJSON(t, map[string]any{"duration_ms": -1}), "invalid_derivation_params"},
		{"float timestamp", `{"mode":"current","timestamp_ms":2400.5,"duration_ms":10000,"source_width":1280,"source_height":720,"output_width":1280,"output_height":720}`, "invalid_derivation_params"},
		{"decimal integer syntax", `{"mode":"current","timestamp_ms":2400.0,"duration_ms":10000,"source_width":1280,"source_height":720,"output_width":1280,"output_height":720}`, "invalid_derivation_params"},
		{"zero source width", videoExtractFrameParamsJSON(t, map[string]any{"source_width": 0}), "invalid_derivation_params"},
		{"negative source height", videoExtractFrameParamsJSON(t, map[string]any{"source_height": -720}), "invalid_derivation_params"},
		{"zero output width", videoExtractFrameParamsJSON(t, map[string]any{"output_width": 0}), "invalid_derivation_params"},
		{"negative output height", videoExtractFrameParamsJSON(t, map[string]any{"output_height": -1}), "invalid_derivation_params"},
	} {
		err := node.ValidateDerivedImageOperation(node.DerivationOpVideoExtractFrame, tc.params)
		if err == nil {
			t.Fatalf("%s: expected %s, got nil", tc.name, tc.wantCode)
		}
		if got := appErrorCode(t, err).Code; got != tc.wantCode {
			t.Fatalf("%s: code = %q, want %q (err=%v)", tc.name, got, tc.wantCode, err)
		}
	}
}

func TestVerifyDerivedVideoSourceReadOnlyAndHistoricalAssets(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-video")
	createNodeTestProject(t, f.store, "proj-other")
	createNodeTestProject(t, f.store, "proj-extra")

	sourceAsset := importTestVideoMP4(t, f.assets, "proj-video", "source.mp4")
	historyAsset := importTestVideoMP4(t, f.assets, "proj-video", "history.mp4")
	imageAsset := importTestImage(t, f.assets, "proj-video", "still.png", 4, 3)
	otherVideo := importTestVideoMP4(t, f.assets, "proj-other", "other.mp4")

	srcNode := node.NewNode("proj-video", "video")
	srcNode.Name = "源视频"
	srcNode.CurrentAssetID = sourceAsset.ID
	srcNode.TypeLocked = true
	srcStatements, err := f.nodes.CreateNodeStatements(srcNode)
	if err != nil {
		t.Fatal(err)
	}
	imageNode := node.NewNode("proj-video", "image")
	imageNode.Name = "源图片"
	imageNode.CurrentAssetID = imageAsset.ID
	imageNode.TypeLocked = true
	imageStatements, err := f.nodes.CreateNodeStatements(imageNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, append(srcStatements, imageStatements...)); err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('video-source-lock','proj-video',?,'video','queued','provider','MiniMax-H3','text-to-video',1,1)`,
		Args: []any{srcNode.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	before, err := f.nodes.GetNode(f.ctx, srcNode.ID)
	if err != nil {
		t.Fatal(err)
	}

	verified, err := f.nodes.VerifyDerivedVideoSource(f.ctx, "proj-video", srcNode.ID, sourceAsset.ID)
	if err != nil {
		t.Fatal(err)
	}
	if verified.SourceName != "源视频" || verified.SourceCurrentAssetID != sourceAsset.ID ||
		verified.SourceAsset.ID != sourceAsset.ID || verified.SourceAsset.BlobID != sourceAsset.BlobID {
		t.Fatalf("verified source = %#v", verified)
	}
	historical, err := f.nodes.VerifyDerivedVideoSource(f.ctx, "proj-video", srcNode.ID, historyAsset.ID)
	if err != nil {
		t.Fatalf("historical source asset rejected: %v", err)
	}
	if historical.SourceAsset.ID != historyAsset.ID || historical.SourceCurrentAssetID != sourceAsset.ID {
		t.Fatalf("historical verified = %#v", historical)
	}
	after, err := f.nodes.GetNode(f.ctx, srcNode.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after.CurrentAssetID != before.CurrentAssetID || after.Name != before.Name || after.TypeLocked != before.TypeLocked {
		t.Fatalf("source node mutated: before=%#v after=%#v", before, after)
	}

	pending, err := f.assets.BeginPendingUpload(f.ctx, "proj-video", "video", "pending.mp4")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name                     string
		projectID, nodeID, asset string
		wantCode                 string
		wantNotReady             bool
	}{
		{"missing node", "proj-video", "missing-node", sourceAsset.ID, "source_node_not_found", false},
		{"node wrong project", "proj-other", srcNode.ID, sourceAsset.ID, "node_wrong_project", false},
		{"node kind mismatch", "proj-video", imageNode.ID, imageAsset.ID, "source_node_kind_mismatch", false},
		{"asset kind mismatch", "proj-video", srcNode.ID, imageAsset.ID, "node_asset_kind_incompatible", false},
		{"asset wrong project", "proj-video", srcNode.ID, otherVideo.ID, "node_asset_kind_incompatible", false},
		{"missing asset", "proj-video", srcNode.ID, "missing-asset", "asset_not_found", false},
		{"pending asset", "proj-video", srcNode.ID, pending.ID, "", true},
	} {
		_, err := f.nodes.VerifyDerivedVideoSource(f.ctx, tc.projectID, tc.nodeID, tc.asset)
		if tc.wantNotReady {
			if !errors.Is(err, node.ErrAssetNotReady) {
				t.Fatalf("%s: err = %v, want ErrAssetNotReady", tc.name, err)
			}
			continue
		}
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != tc.wantCode {
			t.Fatalf("%s: err = %v, want code %s", tc.name, err, tc.wantCode)
		}
	}
}

func TestPrepareVideoFrameMediaValidationErrors(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-video-errors")
	sourceAsset := importTestVideoMP4(t, f.assets, "proj-video-errors", "source.mp4")
	srcNode := node.NewNode("proj-video-errors", "video")
	srcNode.Name = "视频"
	srcNode.CurrentAssetID = sourceAsset.ID
	srcNode.TypeLocked = true
	statements, err := f.nodes.CreateNodeStatements(srcNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, statements); err != nil {
		t.Fatal(err)
	}

	if _, err := f.nodes.PrepareVideoFrameMedia(f.ctx, "proj-video-errors", srcNode.ID, sourceAsset.ID, "middle", 0); err == nil {
		t.Fatal("invalid mode succeeded")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "invalid_video_frame_mode" {
		t.Fatalf("invalid mode err = %v", err)
	}
	if _, err := f.nodes.PrepareVideoFrameMedia(f.ctx, "proj-video-errors", srcNode.ID, sourceAsset.ID, "current", -1); err == nil {
		t.Fatal("negative timestamp succeeded")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "invalid_video_frame_timestamp" {
		t.Fatalf("negative timestamp err = %v", err)
	}
	if _, err := f.nodes.PrepareVideoFrameMedia(f.ctx, "proj-video-errors", "missing-node", sourceAsset.ID, "first", 0); err == nil {
		t.Fatal("missing source node succeeded")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "source_node_not_found" {
		t.Fatalf("missing source node err = %v", err)
	}
}

// serial: 依赖全局界面语言存储
func TestPrepareVideoFrameNodeNamingArchiveDerivationAndLockedHistory(t *testing.T) {
	previousLocale := testLocale.Load()
	testLocale.Store("zh-Hans")
	t.Cleanup(func() { testLocale.Store(previousLocale) })

	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-frame")
	sourceAsset := importTestVideoMP4(t, f.assets, "proj-frame", "source.mp4")
	historicalAsset := importTestVideoMP4(t, f.assets, "proj-frame", "history.mp4")

	srcNode := node.NewNode("proj-frame", "video")
	srcNode.Name = `镜头:01/测试`
	srcNode.CurrentAssetID = sourceAsset.ID
	srcNode.TypeLocked = true
	statements, err := f.nodes.CreateNodeStatements(srcNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, statements); err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('frame-source-lock','proj-frame',?,'video','running','provider','MiniMax-H3','text-to-video',1,1)`,
		Args: []any{srcNode.ID},
	}}); err != nil {
		t.Fatal(err)
	}

	persist := func(sourceAssetID string, prepared *node.PreparedVideoFrame) node.PreparedDerivedImageNode {
		t.Helper()
		defer prepared.Release()
		var out node.PreparedDerivedImageNode
		err := f.store.WithWrite(f.ctx, func(ctx context.Context) error {
			var prepErr error
			out, prepErr = f.nodes.PrepareVideoFrameNodeStatements(
				ctx, "proj-frame", srcNode.ID, sourceAssetID, prepared,
			)
			if prepErr != nil {
				return prepErr
			}
			_, prepErr = f.store.Transaction(ctx, out.Statements)
			if prepErr == nil {
				prepared.Commit()
			}
			return prepErr
		})
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	prepare := func(sourceAssetID, mode string, timestampMS int64) node.PreparedDerivedImageNode {
		t.Helper()
		prepared, err := f.nodes.PrepareVideoFrameMedia(
			f.ctx, "proj-frame", srcNode.ID, sourceAssetID, mode, timestampMS,
		)
		if err != nil {
			t.Fatal(err)
		}
		return persist(sourceAssetID, prepared)
	}

	first := prepare(sourceAsset.ID, "first", 0)
	if first.Node.Name != "镜头:01/测试 · 首帧" || !first.Node.NameIsAuto ||
		first.Node.Type != "image" || !first.Node.TypeLocked ||
		first.Node.SelectedVersionID != "" || first.Node.NextVersionNumber != 1 ||
		first.Node.Media == nil || first.Node.Media.Name != "镜头-01-测试-frame-first.png" ||
		first.Node.Media.MIMEType != "image/png" ||
		!first.Node.Media.HasDerivation || first.Node.Media.HasMetadata ||
		first.SourceNodeID != srcNode.ID {
		t.Fatalf("first node = %#v media=%#v", first.Node, first.Node.Media)
	}
	if first.Node.Config == nil || len(first.Node.Config.References) != 1 ||
		first.Node.Config.References[0].Kind != "node_reference" ||
		first.Node.Config.References[0].SourceNodeID != srcNode.ID ||
		first.Node.Config.References[0].Role == "" {
		t.Fatalf("first config = %#v", first.Node.Config)
	}
	stored, err := f.nodes.GetNode(f.ctx, first.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(stored.NodeReferences) != 1 ||
		stored.NodeReferences[0].SourceNodeID != srcNode.ID ||
		stored.NodeReferences[0].SourceType != "video" ||
		stored.NodeReferences[0].CurrentAssetID != sourceAsset.ID {
		t.Fatalf("stored node references = %#v", stored.NodeReferences)
	}
	deriv, err := f.assets.GetAssetDerivation(f.ctx, first.Node.CurrentAssetID)
	if err != nil || deriv == nil {
		t.Fatalf("first derivation = %#v err=%v", deriv, err)
	}
	wantFirstParams, _ := json.Marshal(node.VideoExtractFrameParams{
		Mode: "first", TimestampMS: 0, DurationMS: sourceAsset.DurationMS,
		SourceWidth: sourceAsset.Width, SourceHeight: sourceAsset.Height,
		OutputWidth: sourceAsset.Width, OutputHeight: sourceAsset.Height,
	})
	if deriv.Operation != node.DerivationOpVideoExtractFrame ||
		deriv.ParamsJSON != string(wantFirstParams) ||
		len(deriv.Inputs) != 1 || deriv.Inputs[0].SlotIndex != 0 ||
		deriv.Inputs[0].Role != "source" || deriv.Inputs[0].Kind != "video" ||
		deriv.Inputs[0].Name != "source.mp4" ||
		deriv.Inputs[0].InputAssetID != sourceAsset.ID ||
		deriv.Inputs[0].InputBlobID != sourceAsset.BlobID || deriv.Inputs[0].Removed {
		t.Fatalf("first derivation = %#v want params %s", deriv, wantFirstParams)
	}

	secondFirst := prepare(sourceAsset.ID, "first", 0)
	if secondFirst.Node.Name != "镜头:01/测试 · 首帧 2" || !secondFirst.Node.NameIsAuto {
		t.Fatalf("second first name = %q", secondFirst.Node.Name)
	}
	last := prepare(sourceAsset.ID, "last", 0)
	if last.Node.Name != "镜头:01/测试 · 尾帧" ||
		last.Node.Media == nil || last.Node.Media.Name != "镜头-01-测试-frame-last.png" {
		t.Fatalf("last node = %#v media=%#v", last.Node, last.Node.Media)
	}
	currentPrepared, err := f.nodes.PrepareVideoFrameMedia(f.ctx, "proj-frame", srcNode.ID, sourceAsset.ID, "current", 150)
	if err != nil {
		t.Fatal(err)
	}
	if currentPrepared.Params.Mode != "current" || currentPrepared.Params.TimestampMS != 100 ||
		currentPrepared.Params.DurationMS != sourceAsset.DurationMS ||
		currentPrepared.Params.SourceWidth != sourceAsset.Width ||
		currentPrepared.Params.SourceHeight != sourceAsset.Height ||
		currentPrepared.Params.OutputWidth != sourceAsset.Width ||
		currentPrepared.Params.OutputHeight != sourceAsset.Height {
		currentPrepared.Release()
		t.Fatalf("current params = %#v", currentPrepared.Params)
	}
	current := persist(sourceAsset.ID, currentPrepared)
	if current.Node.Name != "镜头:01/测试 · 抽帧" ||
		current.Node.Media == nil || current.Node.Media.Name != "镜头-01-测试-frame-00m00s100ms.png" {
		t.Fatalf("current node = %#v media=%#v", current.Node, current.Node.Media)
	}

	// 历史版本素材与锁中的源节点：衍生来源指向实际抽取素材，普通引用跟随源节点当前内容
	preparedHistory, err := f.nodes.PrepareVideoFrameMedia(f.ctx, "proj-frame", srcNode.ID, historicalAsset.ID, "first", 0)
	if err != nil {
		t.Fatalf("historical asset frame rejected: %v", err)
	}
	historyNode := persist(historicalAsset.ID, preparedHistory)
	historyDeriv, err := f.assets.GetAssetDerivation(f.ctx, historyNode.Node.CurrentAssetID)
	if err != nil || historyDeriv == nil || len(historyDeriv.Inputs) != 1 ||
		historyDeriv.Inputs[0].InputAssetID != historicalAsset.ID {
		t.Fatalf("historical derivation = %#v err=%v", historyDeriv, err)
	}
	historyStored, err := f.nodes.GetNode(f.ctx, historyNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(historyStored.NodeReferences) != 1 || historyStored.NodeReferences[0].CurrentAssetID != sourceAsset.ID {
		t.Fatalf("historical node references = %#v", historyStored.NodeReferences)
	}

	// 英文界面冻结名称与空白源名回退
	testLocale.Store("en")
	enFirst := prepare(sourceAsset.ID, "first", 0)
	if enFirst.Node.Name != "镜头:01/测试 · First Frame" ||
		enFirst.Node.Media == nil || enFirst.Node.Media.Name != "镜头-01-测试-frame-first.png" {
		t.Fatalf("en first node = %#v media=%#v", enFirst.Node, enFirst.Node.Media)
	}
	enLast := prepare(sourceAsset.ID, "last", 0)
	if enLast.Node.Name != "镜头:01/测试 · Last Frame" ||
		enLast.Node.Media == nil || enLast.Node.Media.Name != "镜头-01-测试-frame-last.png" {
		t.Fatalf("en last node = %#v media=%#v", enLast.Node, enLast.Node.Media)
	}
	enCurrent := prepare(sourceAsset.ID, "current", 150)
	if enCurrent.Node.Name != "镜头:01/测试 · Frame" ||
		enCurrent.Node.Media == nil || enCurrent.Node.Media.Name != "镜头-01-测试-frame-00m00s100ms.png" {
		t.Fatalf("en current node = %#v media=%#v", enCurrent.Node, enCurrent.Node.Media)
	}

	emptyNode := node.NewNode("proj-frame", "video")
	emptyNode.Name = "   "
	emptyNode.CurrentAssetID = sourceAsset.ID
	emptyNode.TypeLocked = true
	emptyStatements, err := f.nodes.CreateNodeStatements(emptyNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, emptyStatements); err != nil {
		t.Fatal(err)
	}
	emptyPrepared, err := f.nodes.PrepareVideoFrameMedia(f.ctx, "proj-frame", emptyNode.ID, sourceAsset.ID, "last", 0)
	if err != nil {
		t.Fatal(err)
	}
	defer emptyPrepared.Release()
	var emptyOut node.PreparedDerivedImageNode
	err = f.store.WithWrite(f.ctx, func(ctx context.Context) error {
		var prepErr error
		emptyOut, prepErr = f.nodes.PrepareVideoFrameNodeStatements(
			ctx, "proj-frame", emptyNode.ID, sourceAsset.ID, emptyPrepared,
		)
		if prepErr != nil {
			return prepErr
		}
		_, prepErr = f.store.Transaction(ctx, emptyOut.Statements)
		if prepErr == nil {
			emptyPrepared.Commit()
		}
		return prepErr
	})
	if err != nil {
		t.Fatal(err)
	}
	if emptyOut.Node.Name != "Video · Last Frame" ||
		emptyOut.Node.Media == nil || emptyOut.Node.Media.Name != "Video-frame-last.png" {
		t.Fatalf("empty source name node = %#v media=%#v", emptyOut.Node, emptyOut.Node.Media)
	}

	// 参数与源/产出不匹配时拒绝落盘
	for _, tc := range []struct {
		name   string
		mutate func(*node.VideoExtractFrameParams)
	}{
		{"mode", func(params *node.VideoExtractFrameParams) { params.Mode = "middle" }},
		{"timestamp negative", func(params *node.VideoExtractFrameParams) { params.TimestampMS = -1 }},
		{"timestamp beyond duration", func(params *node.VideoExtractFrameParams) { params.TimestampMS = params.DurationMS + 1 }},
		{"duration zero", func(params *node.VideoExtractFrameParams) { params.DurationMS = 0 }},
		{"source width mismatch", func(params *node.VideoExtractFrameParams) { params.SourceWidth++ }},
		{"source height mismatch", func(params *node.VideoExtractFrameParams) { params.SourceHeight++ }},
		{"output width mismatch", func(params *node.VideoExtractFrameParams) { params.OutputWidth++ }},
		{"output height mismatch", func(params *node.VideoExtractFrameParams) { params.OutputHeight++ }},
	} {
		t.Run("reject "+tc.name, func(t *testing.T) {
			prepared, err := f.nodes.PrepareVideoFrameMedia(
				f.ctx, "proj-frame", srcNode.ID, sourceAsset.ID, "first", 0,
			)
			if err != nil {
				t.Fatal(err)
			}
			defer prepared.Release()
			tc.mutate(&prepared.Params)
			err = f.store.WithWrite(f.ctx, func(ctx context.Context) error {
				_, prepErr := f.nodes.PrepareVideoFrameNodeStatements(
					ctx, "proj-frame", srcNode.ID, sourceAsset.ID, prepared,
				)
				return prepErr
			})
			if err == nil {
				t.Fatalf("%s: accepted mismatched params", tc.name)
			}
			if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "invalid_derivation_params" {
				t.Fatalf("%s: err = %v, want invalid_derivation_params", tc.name, err)
			}
		})
	}
}
