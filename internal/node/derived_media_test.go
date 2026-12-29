package node_test

import (
	"bytes"
	"context"
	"errors"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func prepareTestVideoMedia(t *testing.T, f *configPlanFixture, projectID string) *asset.PreparedMedia {
	t.Helper()
	if prepared := buildCachedPreparedMedia(t, f.assets, projectID, "clip-out.mp4", "video"); prepared != nil {
		return prepared
	}
	prepared, err := f.assets.PrepareMedia(f.ctx, projectID, "clip-out.mp4", "", bytes.NewReader(cachedTestMP4(t)), "video")
	if err != nil {
		t.Fatal(err)
	}
	return prepared
}

func prepareTestAudioMedia(t *testing.T, f *configPlanFixture, projectID, name string) *asset.PreparedMedia {
	t.Helper()
	if prepared := buildCachedPreparedMedia(t, f.assets, projectID, name, "audio"); prepared != nil {
		return prepared
	}
	prepared, err := f.assets.PrepareMedia(f.ctx, projectID, name, "", bytes.NewReader(testkit.MinimalWAV()), "audio")
	if err != nil {
		t.Fatal(err)
	}
	return prepared
}

func commitPreparedDerivedMedia(
	t *testing.T,
	f *configPlanFixture,
	req node.DerivedMediaNodeRequest,
) node.PreparedDerivedMediaNode {
	t.Helper()
	defer req.Prepared.Release()
	var out node.PreparedDerivedMediaNode
	err := f.store.WithWrite(f.ctx, func(ctx context.Context) error {
		var prepErr error
		out, prepErr = f.nodes.PrepareDerivedMediaNodeStatements(ctx, req)
		if prepErr != nil {
			return prepErr
		}
		if _, prepErr = f.store.Transaction(ctx, out.Statements); prepErr != nil {
			return prepErr
		}
		req.Prepared.Commit()
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// serial: 依赖全局界面语言存储
func TestPrepareDerivedMediaNodeVideoTrimNamingAndLockedHistory(t *testing.T) {
	previousLocale := testLocale.Load()
	testLocale.Store("zh-Hans")
	t.Cleanup(func() { testLocale.Store(previousLocale) })

	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-trim")
	currentAsset := importTestVideoMP4(t, f.assets, "proj-trim", "current.mp4")
	historicalAsset := importTestVideoMP4(t, f.assets, "proj-trim", "history.mp4")

	srcNode := node.NewNode("proj-trim", "video")
	srcNode.Name = `镜头:01/测试`
	srcNode.CurrentAssetID = currentAsset.ID
	srcNode.TypeLocked = true
	srcStatements, err := f.nodes.CreateNodeStatements(srcNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, srcStatements); err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('trim-source-lock','proj-trim',?,'video','running','provider','MiniMax-H3','text-to-video',1,1)`,
		Args: []any{srcNode.ID},
	}}); err != nil {
		t.Fatal(err)
	}

	paramsJSON := `{"start_ms":2000,"end_ms":5000,"clip_duration_ms":3000,"source_duration_ms":10000,"source_width":64,"source_height":48,"output_width":64,"output_height":48,"has_audio":true}`
	makeReq := func(sourceNodeID, sourceNodeName string, input asset.Asset) node.DerivedMediaNodeRequest {
		return node.DerivedMediaNodeRequest{
			ProjectID:      "proj-trim",
			SourceNodeID:   sourceNodeID,
			SourceNodeName: sourceNodeName,
			OutputKind:     "video",
			Operation:      node.DerivationOpVideoTrim,
			ParamsJSON:     paramsJSON,
			Inputs: []asset.AssetDerivationInput{{
				SlotIndex:    0,
				Role:         "source",
				Kind:         "video",
				Name:         input.Name,
				InputAssetID: input.ID,
				InputBlobID:  input.BlobID,
			}},
			ArchiveSuffix: "-trim-00m02s000ms-00m05s000ms",
			Prepared:      prepareTestVideoMedia(t, f, "proj-trim"),
		}
	}

	first := commitPreparedDerivedMedia(t, f, makeReq(srcNode.ID, srcNode.Name, historicalAsset))
	if !first.SourceConnected || first.SourceNodeID != srcNode.ID {
		t.Fatalf("first connection = (%v, %q), want (true, %q)", first.SourceConnected, first.SourceNodeID, srcNode.ID)
	}
	if first.Node.Type != "video" || first.Node.Name != "镜头:01/测试 · 片段" ||
		!first.Node.NameIsAuto || !first.Node.TypeLocked ||
		first.Node.SelectedVersionID != "" || first.Node.NextVersionNumber != 1 ||
		first.Node.Media == nil || first.Node.Media.Name != "镜头-01-测试-trim-00m02s000ms-00m05s000ms.mp4" ||
		!first.Node.Media.HasDerivation || first.Node.Media.HasMetadata {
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
		stored.NodeReferences[0].CurrentAssetID != currentAsset.ID {
		t.Fatalf("stored references = %#v", stored.NodeReferences)
	}
	storedAsset, err := f.assets.GetAsset(f.ctx, first.Node.CurrentAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if !storedAsset.HasDerivation || storedAsset.HasMetadata ||
		storedAsset.Name != "镜头-01-测试-trim-00m02s000ms-00m05s000ms.mp4" {
		t.Fatalf("stored asset = %#v", storedAsset)
	}
	deriv, err := f.assets.GetAssetDerivation(f.ctx, storedAsset.ID)
	if err != nil || deriv == nil {
		t.Fatalf("derivation = %#v err=%v", deriv, err)
	}
	if deriv.Operation != node.DerivationOpVideoTrim ||
		deriv.ParamsJSON != paramsJSON ||
		len(deriv.Inputs) != 1 ||
		deriv.Inputs[0].InputAssetID != historicalAsset.ID ||
		deriv.Inputs[0].InputBlobID != historicalAsset.BlobID ||
		deriv.Inputs[0].Role != "source" ||
		deriv.Inputs[0].Kind != "video" ||
		deriv.Inputs[0].Removed {
		t.Fatalf("derivation = %#v", deriv)
	}

	second := commitPreparedDerivedMedia(t, f, makeReq(srcNode.ID, srcNode.Name, currentAsset))
	if second.Node.Name != "镜头:01/测试 · 片段 2" || !second.Node.NameIsAuto {
		t.Fatalf("second name = %q, want %q", second.Node.Name, "镜头:01/测试 · 片段 2")
	}

	testLocale.Store("en")
	enFirst := commitPreparedDerivedMedia(t, f, makeReq(srcNode.ID, srcNode.Name, currentAsset))
	if enFirst.Node.Name != "镜头:01/测试 · Clip" {
		t.Fatalf("en name = %q, want %q", enFirst.Node.Name, "镜头:01/测试 · Clip")
	}
	// 切换语言不回改已冻结名称
	reloaded, err := f.nodes.GetNode(f.ctx, first.Node.ID)
	if err != nil || reloaded.Name != "镜头:01/测试 · 片段" {
		t.Fatalf("frozen name mutated: %#v err=%v", reloaded, err)
	}

	// 空白源名回退到类型默认前缀
	blankNode := node.NewNode("proj-trim", "video")
	blankNode.Name = "   "
	blankNode.CurrentAssetID = currentAsset.ID
	blankNode.TypeLocked = true
	blankStmts, err := f.nodes.CreateNodeStatements(blankNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, blankStmts); err != nil {
		t.Fatal(err)
	}
	blankOut := commitPreparedDerivedMedia(t, f, makeReq(blankNode.ID, "", currentAsset))
	if blankOut.Node.Name != "Video · Clip" ||
		blankOut.Node.Media == nil || blankOut.Node.Media.Name != "Video-trim-00m02s000ms-00m05s000ms.mp4" {
		t.Fatalf("blank source node = %#v media=%#v", blankOut.Node, blankOut.Node.Media)
	}
}

// serial: 依赖全局界面语言存储
func TestPrepareDerivedMediaNodeVideoMuxAudioNamingAndDualInputs(t *testing.T) {
	previousLocale := testLocale.Load()
	testLocale.Store("zh-Hans")
	t.Cleanup(func() { testLocale.Store(previousLocale) })

	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-mux")
	videoAsset := importTestVideoMP4(t, f.assets, "proj-mux", "shot.mp4")
	audioAsset := importTestAudioWAV(t, f.assets, "proj-mux", "bgm.wav")

	srcNode := node.NewNode("proj-mux", "video")
	srcNode.Name = "镜头 01"
	srcNode.CurrentAssetID = videoAsset.ID
	srcNode.TypeLocked = true
	srcStmts, err := f.nodes.CreateNodeStatements(srcNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, srcStmts); err != nil {
		t.Fatal(err)
	}

	paramsJSON := `{"mode":"mix","original_volume_pct":100,"audio_volume_pct":80,"audio_offset_ms":0,"duration_policy":"match_video","source_video_has_audio":true,"source_video_duration_ms":2000,"source_audio_duration_ms":1000,"output_duration_ms":2000,"source_width":64,"source_height":48,"output_width":64,"output_height":48}`
	makeReq := func(sourceNodeID, sourceNodeName string) node.DerivedMediaNodeRequest {
		return node.DerivedMediaNodeRequest{
			ProjectID:      "proj-mux",
			SourceNodeID:   sourceNodeID,
			SourceNodeName: sourceNodeName,
			OutputKind:     "video",
			Operation:      node.DerivationOpVideoMuxAudio,
			ParamsJSON:     paramsJSON,
			Inputs: []asset.AssetDerivationInput{
				{SlotIndex: 0, Role: "source", Kind: "video", Name: videoAsset.Name, InputAssetID: videoAsset.ID, InputBlobID: videoAsset.BlobID},
				{SlotIndex: 1, Role: "audio", Kind: "audio", Name: audioAsset.Name, InputAssetID: audioAsset.ID, InputBlobID: audioAsset.BlobID},
			},
			ArchiveSuffix: "-mux",
			Prepared:      prepareTestVideoMedia(t, f, "proj-mux"),
		}
	}

	first := commitPreparedDerivedMedia(t, f, makeReq(srcNode.ID, srcNode.Name))
	if first.Node.Name != "镜头 01 · 合音" || !first.Node.NameIsAuto || !first.SourceConnected ||
		first.Node.Media == nil || first.Node.Media.Name != "镜头 01-mux.mp4" ||
		!first.Node.Media.HasDerivation || first.Node.Media.HasMetadata {
		t.Fatalf("first mux node = %#v media=%#v", first.Node, first.Node.Media)
	}
	deriv, err := f.assets.GetAssetDerivation(f.ctx, first.Node.CurrentAssetID)
	if err != nil || deriv == nil || deriv.Operation != node.DerivationOpVideoMuxAudio || len(deriv.Inputs) != 2 ||
		deriv.Inputs[0].Role != "source" || deriv.Inputs[0].Kind != "video" ||
		deriv.Inputs[1].Role != "audio" || deriv.Inputs[1].Kind != "audio" {
		t.Fatalf("derivation = %#v err=%v", deriv, err)
	}

	second := commitPreparedDerivedMedia(t, f, makeReq(srcNode.ID, srcNode.Name))
	if second.Node.Name != "镜头 01 · 合音 2" {
		t.Fatalf("second mux node name = %q, want %q", second.Node.Name, "镜头 01 · 合音 2")
	}

	testLocale.Store("en")
	enNode := commitPreparedDerivedMedia(t, f, makeReq(srcNode.ID, srcNode.Name))
	if enNode.Node.Name != "镜头 01 · Audio Mix" {
		t.Fatalf("en mux node name = %q, want %q", enNode.Node.Name, "镜头 01 · Audio Mix")
	}
	reloaded, err := f.nodes.GetNode(f.ctx, first.Node.ID)
	if err != nil || reloaded.Name != "镜头 01 · 合音" {
		t.Fatalf("frozen zh-Hans name mutated: %#v err=%v", reloaded, err)
	}
}

// serial: 依赖全局界面语言存储
func TestPrepareDerivedMediaNodeVideoOverlayWatermarkNamingAndDualInputs(t *testing.T) {
	previousLocale := testLocale.Load()
	testLocale.Store("zh-Hans")
	t.Cleanup(func() { testLocale.Store(previousLocale) })

	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-watermark")
	videoAsset := importTestVideoMP4(t, f.assets, "proj-watermark", "shot.mp4")
	wmAsset := importTestImage(t, f.assets, "proj-watermark", "logo.png", 16, 16)

	srcNode := node.NewNode("proj-watermark", "video")
	srcNode.Name = "镜头 01"
	srcNode.CurrentAssetID = videoAsset.ID
	srcNode.TypeLocked = true
	srcStmts, err := f.nodes.CreateNodeStatements(srcNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, srcStmts); err != nil {
		t.Fatal(err)
	}

	paramsJSON := `{"scale_pct":20,"opacity_pct":80,"position_x_permille":960,"position_y_permille":960,"source_duration_ms":2000,"output_duration_ms":2000,"source_width":64,"source_height":48,"output_width":64,"output_height":48,"watermark_width":16,"watermark_height":16,"rendered_width":13,"rendered_height":13,"offset_x":49,"offset_y":34,"has_audio":true}`
	makeReq := func(sourceNodeID, sourceNodeName string) node.DerivedMediaNodeRequest {
		return node.DerivedMediaNodeRequest{
			ProjectID:      "proj-watermark",
			SourceNodeID:   sourceNodeID,
			SourceNodeName: sourceNodeName,
			OutputKind:     "video",
			Operation:      node.DerivationOpVideoOverlayWatermark,
			ParamsJSON:     paramsJSON,
			Inputs: []asset.AssetDerivationInput{
				{SlotIndex: 0, Role: "source", Kind: "video", Name: videoAsset.Name, InputAssetID: videoAsset.ID, InputBlobID: videoAsset.BlobID},
				{SlotIndex: 1, Role: "watermark", Kind: "image", Name: wmAsset.Name, InputAssetID: wmAsset.ID, InputBlobID: wmAsset.BlobID},
			},
			ArchiveSuffix: "-watermark",
			Prepared:      prepareTestVideoMedia(t, f, "proj-watermark"),
		}
	}

	first := commitPreparedDerivedMedia(t, f, makeReq(srcNode.ID, srcNode.Name))
	if first.Node.Name != "镜头 01 · 水印" || !first.Node.NameIsAuto || !first.SourceConnected ||
		first.Node.Media == nil || first.Node.Media.Name != "镜头 01-watermark.mp4" ||
		!first.Node.Media.HasDerivation || first.Node.Media.HasMetadata {
		t.Fatalf("first watermark node = %#v media=%#v", first.Node, first.Node.Media)
	}
	stored, err := f.nodes.GetNode(f.ctx, first.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(stored.NodeReferences) != 1 || stored.NodeReferences[0].SourceNodeID != srcNode.ID {
		t.Fatalf("stored references = %#v, want single edge from %s", stored.NodeReferences, srcNode.ID)
	}
	deriv, err := f.assets.GetAssetDerivation(f.ctx, first.Node.CurrentAssetID)
	if err != nil || deriv == nil || deriv.Operation != node.DerivationOpVideoOverlayWatermark || len(deriv.Inputs) != 2 ||
		deriv.Inputs[0].Role != "source" || deriv.Inputs[0].Kind != "video" ||
		deriv.Inputs[1].Role != "watermark" || deriv.Inputs[1].Kind != "image" {
		t.Fatalf("derivation = %#v err=%v", deriv, err)
	}

	second := commitPreparedDerivedMedia(t, f, makeReq(srcNode.ID, srcNode.Name))
	if second.Node.Name != "镜头 01 · 水印 2" {
		t.Fatalf("second watermark node name = %q, want %q", second.Node.Name, "镜头 01 · 水印 2")
	}

	testLocale.Store("en")
	enNode := commitPreparedDerivedMedia(t, f, makeReq(srcNode.ID, srcNode.Name))
	if enNode.Node.Name != "镜头 01 · Watermark" {
		t.Fatalf("en watermark node name = %q, want %q", enNode.Node.Name, "镜头 01 · Watermark")
	}
	reloaded, err := f.nodes.GetNode(f.ctx, first.Node.ID)
	if err != nil || reloaded.Name != "镜头 01 · 水印" {
		t.Fatalf("frozen zh-Hans name mutated: %#v err=%v", reloaded, err)
	}

	deleted := commitPreparedDerivedMedia(t, f, makeReq("deleted-wm-src", "Shot A"))
	if deleted.SourceConnected || deleted.Node.Name != "Shot A · Watermark" || len(deleted.Node.NodeReferences) != 0 {
		t.Fatalf("deleted source watermark = %#v", deleted)
	}
}

func TestPrepareDerivedMediaNodeGenericMultiInputDeletedSourceAndGuards(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-generic")
	createNodeTestProject(t, f.store, "proj-other")

	videoAsset := importTestVideoMP4(t, f.assets, "proj-generic", "source.mp4")
	audioAsset := importTestAudioWAV(t, f.assets, "proj-generic", "voice.wav")
	imageAsset := importTestImage(t, f.assets, "proj-generic", "overlay.png", 8, 6)

	otherNode := node.NewNode("proj-other", "video")
	otherNode.Name = "Other"
	otherStmts, err := f.nodes.CreateNodeStatements(otherNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, otherStmts); err != nil {
		t.Fatal(err)
	}

	// 多输入音频产出且使用任意非空 operation（node 不重复校验具体工具业务参数）
	audioPrepared := prepareTestAudioMedia(t, f, "proj-generic", "mix.wav")
	deletedSourceOut := commitPreparedDerivedMedia(t, f, node.DerivedMediaNodeRequest{
		ProjectID:      "proj-generic",
		SourceNodeID:   "deleted-source-node",
		SourceNodeName: "Frozen Shot",
		OutputKind:     "audio",
		Operation:      "synthetic_audio_mix",
		ParamsJSON:     `{"arbitrary_tool_param":42}`,
		Inputs: []asset.AssetDerivationInput{
			{SlotIndex: 0, Role: "video_source", Kind: "video", Name: videoAsset.Name, InputAssetID: videoAsset.ID, InputBlobID: videoAsset.BlobID},
			{SlotIndex: 1, Role: "audio_track", Kind: "audio", Name: audioAsset.Name, InputAssetID: audioAsset.ID, InputBlobID: audioAsset.BlobID},
		},
		ArchiveSuffix: "-mix",
		Prepared:      audioPrepared,
	})
	if deletedSourceOut.SourceConnected {
		t.Fatal("deleted source must not report SourceConnected")
	}
	if deletedSourceOut.Node.Type != "audio" || !deletedSourceOut.Node.TypeLocked || !deletedSourceOut.Node.NameIsAuto ||
		deletedSourceOut.Node.Media == nil || deletedSourceOut.Node.Media.Name != "Frozen Shot-mix.wav" ||
		!deletedSourceOut.Node.Media.HasDerivation || deletedSourceOut.Node.Media.HasMetadata {
		t.Fatalf("audio out = %#v media=%#v", deletedSourceOut.Node, deletedSourceOut.Node.Media)
	}
	if deletedSourceOut.Node.Config == nil || len(deletedSourceOut.Node.Config.References) != 0 {
		t.Fatalf("deleted source config references = %#v, want empty", deletedSourceOut.Node.Config)
	}
	storedAudio, err := f.nodes.GetNode(f.ctx, deletedSourceOut.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(storedAudio.NodeReferences) != 0 {
		t.Fatalf("deleted source node references = %#v, want empty", storedAudio.NodeReferences)
	}
	audioDeriv, err := f.assets.GetAssetDerivation(f.ctx, deletedSourceOut.Node.CurrentAssetID)
	if err != nil || audioDeriv == nil || len(audioDeriv.Inputs) != 2 ||
		audioDeriv.Operation != "synthetic_audio_mix" ||
		audioDeriv.Inputs[0].InputAssetID != videoAsset.ID ||
		audioDeriv.Inputs[1].InputAssetID != audioAsset.ID {
		t.Fatalf("multi-input derivation = %#v err=%v", audioDeriv, err)
	}

	// 图片输出路径也可用通用入口落盘（源节点为空字符串）
	imagePrepared, err := f.assets.PrepareMediaFromFile(f.ctx, "proj-generic", testkit.WritePNG(t, "", "poster.png", 8, 6))
	if err != nil {
		t.Fatal(err)
	}
	imageOut := commitPreparedDerivedMedia(t, f, node.DerivedMediaNodeRequest{
		ProjectID:     "proj-generic",
		OutputKind:    "image",
		Operation:     "synthetic_poster",
		ParamsJSON:    "",
		Inputs:        []asset.AssetDerivationInput{{SlotIndex: 0, Role: "source", Kind: "image", Name: imageAsset.Name, InputAssetID: imageAsset.ID, InputBlobID: imageAsset.BlobID}},
		ArchiveSuffix: "-poster",
		Prepared:      imagePrepared,
	})
	if imageOut.SourceConnected || imageOut.Node.Type != "image" || !imageOut.Node.Media.HasDerivation || imageOut.Node.Media.HasMetadata {
		t.Fatalf("image out = %#v", imageOut)
	}
	imageDeriv, err := f.assets.GetAssetDerivation(f.ctx, imageOut.Node.CurrentAssetID)
	if err != nil || imageDeriv == nil || imageDeriv.ParamsJSON != "{}" {
		t.Fatalf("image derivation = %#v err=%v", imageDeriv, err)
	}

	pending, err := f.assets.BeginPendingUpload(f.ctx, "proj-generic", "video", "pending.mp4")
	if err != nil {
		t.Fatal(err)
	}
	validInput := asset.AssetDerivationInput{SlotIndex: 0, Role: "source", Kind: "video", Name: videoAsset.Name, InputAssetID: videoAsset.ID, InputBlobID: videoAsset.BlobID}
	for _, tc := range []struct {
		name         string
		build        func(*asset.PreparedMedia) node.DerivedMediaNodeRequest
		wantCode     string
		wantNotReady bool
	}{
		{"empty project", func(p *asset.PreparedMedia) node.DerivedMediaNodeRequest {
			return node.DerivedMediaNodeRequest{OutputKind: "video", Operation: "op", Inputs: []asset.AssetDerivationInput{validInput}, Prepared: p}
		}, "project_id_required", false},
		{"empty operation", func(p *asset.PreparedMedia) node.DerivedMediaNodeRequest {
			return node.DerivedMediaNodeRequest{ProjectID: "proj-generic", OutputKind: "video", Inputs: []asset.AssetDerivationInput{validInput}, Prepared: p}
		}, "unsupported_derivation_operation", false},
		{"nil prepared", func(_ *asset.PreparedMedia) node.DerivedMediaNodeRequest {
			return node.DerivedMediaNodeRequest{ProjectID: "proj-generic", OutputKind: "video", Operation: "op", Inputs: []asset.AssetDerivationInput{validInput}}
		}, "node_asset_kind_incompatible", false},
		{"text output", func(p *asset.PreparedMedia) node.DerivedMediaNodeRequest {
			return node.DerivedMediaNodeRequest{ProjectID: "proj-generic", OutputKind: "text", Operation: "op", Inputs: []asset.AssetDerivationInput{validInput}, Prepared: p}
		}, "node_asset_kind_incompatible", false},
		{"output kind mismatch", func(p *asset.PreparedMedia) node.DerivedMediaNodeRequest {
			return node.DerivedMediaNodeRequest{ProjectID: "proj-generic", OutputKind: "audio", Operation: "op", Inputs: []asset.AssetDerivationInput{validInput}, Prepared: p}
		}, "node_asset_kind_incompatible", false},
		{"output project mismatch", func(p *asset.PreparedMedia) node.DerivedMediaNodeRequest {
			return node.DerivedMediaNodeRequest{ProjectID: "proj-other", OutputKind: "video", Operation: "op", Inputs: []asset.AssetDerivationInput{validInput}, Prepared: p}
		}, "node_asset_kind_incompatible", false},
		{"empty inputs", func(p *asset.PreparedMedia) node.DerivedMediaNodeRequest {
			return node.DerivedMediaNodeRequest{ProjectID: "proj-generic", OutputKind: "video", Operation: "op", Prepared: p}
		}, "invalid_derivation_params", false},
		{"pending input", func(p *asset.PreparedMedia) node.DerivedMediaNodeRequest {
			return node.DerivedMediaNodeRequest{
				ProjectID: "proj-generic", OutputKind: "video", Operation: "op",
				Inputs:   []asset.AssetDerivationInput{{SlotIndex: 0, Role: "source", Kind: "video", InputAssetID: pending.ID}},
				Prepared: p,
			}
		}, "", true},
		{"wrong project source node", func(p *asset.PreparedMedia) node.DerivedMediaNodeRequest {
			return node.DerivedMediaNodeRequest{
				ProjectID: "proj-generic", SourceNodeID: otherNode.ID, OutputKind: "video", Operation: "op",
				Inputs: []asset.AssetDerivationInput{validInput}, Prepared: p,
			}
		}, "node_wrong_project", false},
		{"invalid params json", func(p *asset.PreparedMedia) node.DerivedMediaNodeRequest {
			return node.DerivedMediaNodeRequest{
				ProjectID: "proj-generic", OutputKind: "video", Operation: "op", ParamsJSON: "[]",
				Inputs: []asset.AssetDerivationInput{validInput}, Prepared: p,
			}
		}, "invalid_params_json", false},
		{"duplicate slot", func(p *asset.PreparedMedia) node.DerivedMediaNodeRequest {
			return node.DerivedMediaNodeRequest{
				ProjectID: "proj-generic", OutputKind: "video", Operation: "op", ParamsJSON: "{}",
				Inputs: []asset.AssetDerivationInput{validInput, validInput}, Prepared: p,
			}
		}, "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var prepared *asset.PreparedMedia
			if tc.name != "nil prepared" {
				prepared = prepareTestVideoMedia(t, f, "proj-generic")
				defer prepared.Release()
			}
			err := f.store.WithWrite(f.ctx, func(ctx context.Context) error {
				_, prepErr := f.nodes.PrepareDerivedMediaNodeStatements(ctx, tc.build(prepared))
				return prepErr
			})
			if err == nil {
				t.Fatalf("%s: expected error, got nil", tc.name)
			}
			if tc.wantNotReady {
				if !errors.Is(err, node.ErrAssetNotReady) {
					t.Fatalf("%s: err = %v, want ErrAssetNotReady", tc.name, err)
				}
				return
			}
			if tc.wantCode != "" {
				if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != tc.wantCode {
					t.Fatalf("%s: err = %v, want code %s", tc.name, err, tc.wantCode)
				}
			}
		})
	}
}

// serial: 依赖全局界面语言存储
func TestVerifyDerivedAudioSourceAndAudioFadeNaming(t *testing.T) {
	previousLocale := testLocale.Load()
	testLocale.Store("zh-Hans")
	t.Cleanup(func() { testLocale.Store(previousLocale) })

	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-fade")
	createNodeTestProject(t, f.store, "proj-fade-other")
	currentAudio := importTestAudioWAV(t, f.assets, "proj-fade", "current.wav")
	historicalAudio := importTestAudioWAV(t, f.assets, "proj-fade", "history.wav")
	videoAsset := importTestVideoMP4(t, f.assets, "proj-fade", "clip.mp4")

	srcNode := node.NewNode("proj-fade", "audio")
	srcNode.Name = `旁白:01/测试`
	srcNode.CurrentAssetID = currentAudio.ID
	srcNode.TypeLocked = true
	srcStmts, err := f.nodes.CreateNodeStatements(srcNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, srcStmts); err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('fade-source-lock','proj-fade',?,'audio','running','provider','speech-2.8-hd','text-to-speech',1,1)`,
		Args: []any{srcNode.ID},
	}}); err != nil {
		t.Fatal(err)
	}

	verified, err := f.nodes.VerifyDerivedAudioSource(f.ctx, "proj-fade", srcNode.ID, historicalAudio.ID)
	if err != nil {
		t.Fatalf("VerifyDerivedAudioSource historical locked err = %v", err)
	}
	if verified.SourceName != srcNode.Name || verified.SourceCurrentAssetID != currentAudio.ID || verified.SourceAsset.ID != historicalAudio.ID {
		t.Fatalf("verified = %#v", verified)
	}
	if _, err := f.nodes.VerifyDerivedAudioSource(f.ctx, "proj-fade-other", srcNode.ID, historicalAudio.ID); err == nil {
		t.Fatal("expected wrong project error")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "node_wrong_project" {
		t.Fatalf("wrong project err = %v", err)
	}
	if _, err := f.nodes.VerifyDerivedAudioSource(f.ctx, "proj-fade", srcNode.ID, videoAsset.ID); err == nil {
		t.Fatal("expected incompatible asset kind error")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "node_asset_kind_incompatible" {
		t.Fatalf("wrong asset kind err = %v", err)
	}
	videoNode := node.NewNode("proj-fade", "video")
	videoNode.Name = "Video"
	videoNode.CurrentAssetID = videoAsset.ID
	videoNode.TypeLocked = true
	videoStmts, err := f.nodes.CreateNodeStatements(videoNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, videoStmts); err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.VerifyDerivedAudioSource(f.ctx, "proj-fade", videoNode.ID, currentAudio.ID); err == nil {
		t.Fatal("expected source node kind mismatch error")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "source_node_kind_mismatch" {
		t.Fatalf("wrong node kind err = %v", err)
	}

	makeFadeReq := func(sourceNodeID, sourceNodeName string, input asset.Asset) node.DerivedMediaNodeRequest {
		prepared := prepareTestAudioMedia(t, f, "proj-fade", "fade-out.wav")
		return node.DerivedMediaNodeRequest{
			ProjectID:      "proj-fade",
			SourceNodeID:   sourceNodeID,
			SourceNodeName: sourceNodeName,
			OutputKind:     "audio",
			Operation:      node.DerivationOpAudioFade,
			ParamsJSON:     `{"fade_in_ms":200,"fade_out_ms":0,"curve":"tri","source_duration_ms":1000,"output_duration_ms":1000,"output_format":"wav"}`,
			Inputs: []asset.AssetDerivationInput{{
				SlotIndex: 0, Role: "source", Kind: "audio", Name: input.Name,
				InputAssetID: input.ID, InputBlobID: input.BlobID,
			}},
			ArchiveSuffix: "-fade-in00m00s200ms-out00m00s000ms",
			Prepared:      prepared,
		}
	}

	first := commitPreparedDerivedMedia(t, f, makeFadeReq(srcNode.ID, srcNode.Name, historicalAudio))
	if first.Node.Name != "旁白:01/测试 · 淡入淡出" || !first.Node.NameIsAuto ||
		!first.SourceConnected || first.Node.Media == nil ||
		!first.Node.Media.HasDerivation || first.Node.Media.HasMetadata ||
		first.Node.Media.Name != "旁白-01-测试-fade-in00m00s200ms-out00m00s000ms.wav" {
		t.Fatalf("first audio fade node = %#v media=%#v", first.Node, first.Node.Media)
	}
	second := commitPreparedDerivedMedia(t, f, makeFadeReq(srcNode.ID, srcNode.Name, currentAudio))
	if second.Node.Name != "旁白:01/测试 · 淡入淡出 2" {
		t.Fatalf("second name = %q, want %q", second.Node.Name, "旁白:01/测试 · 淡入淡出 2")
	}

	testLocale.Store("en")
	enFirst := commitPreparedDerivedMedia(t, f, makeFadeReq(srcNode.ID, srcNode.Name, currentAudio))
	if enFirst.Node.Name != "旁白:01/测试 · Fade" {
		t.Fatalf("en name = %q, want %q", enFirst.Node.Name, "旁白:01/测试 · Fade")
	}
	reloaded, err := f.nodes.GetNode(f.ctx, first.Node.ID)
	if err != nil || reloaded.Name != "旁白:01/测试 · 淡入淡出" {
		t.Fatalf("frozen zh-Hans name mutated: %#v err=%v", reloaded, err)
	}

	deleted := commitPreparedDerivedMedia(t, f, makeFadeReq("deleted-audio-src", "Voiceover", currentAudio))
	if deleted.SourceConnected || deleted.Node.Name != "Voiceover · Fade" || len(deleted.Node.NodeReferences) != 0 {
		t.Fatalf("deleted source audio fade = %#v", deleted)
	}
}

// serial: 依赖全局界面语言存储
func TestPrepareDerivedMediaNodeVideoOverlayTextNamingAndLockedHistory(t *testing.T) {
	previousLocale := testLocale.Load()
	testLocale.Store("zh-Hans")
	t.Cleanup(func() { testLocale.Store(previousLocale) })

	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-overlay")
	currentAsset := importTestVideoMP4(t, f.assets, "proj-overlay", "current.mp4")
	historicalAsset := importTestVideoMP4(t, f.assets, "proj-overlay", "history.mp4")

	srcNode := node.NewNode("proj-overlay", "video")
	srcNode.Name = `镜头:02/字幕`
	srcNode.CurrentAssetID = currentAsset.ID
	srcNode.TypeLocked = true
	srcStmts, err := f.nodes.CreateNodeStatements(srcNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, srcStmts); err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('overlay-source-lock','proj-overlay',?,'video','running','provider','MiniMax-H3','text-to-video',1,1)`,
		Args: []any{srcNode.ID},
	}}); err != nil {
		t.Fatal(err)
	}

	paramsJSON := `{"item_count":2,"font_families":["Noto Sans CJK SC"],"preview_text":"片头标题","source_duration_ms":2000,"output_duration_ms":2000,"source_width":64,"source_height":48,"output_width":64,"output_height":48,"has_audio":true}`
	makeReq := func(sourceNodeID, sourceNodeName string, input asset.Asset) node.DerivedMediaNodeRequest {
		return node.DerivedMediaNodeRequest{
			ProjectID:      "proj-overlay",
			SourceNodeID:   sourceNodeID,
			SourceNodeName: sourceNodeName,
			OutputKind:     "video",
			Operation:      node.DerivationOpVideoOverlayText,
			ParamsJSON:     paramsJSON,
			Inputs: []asset.AssetDerivationInput{{
				SlotIndex:    0,
				Role:         "source",
				Kind:         "video",
				Name:         input.Name,
				InputAssetID: input.ID,
				InputBlobID:  input.BlobID,
			}},
			ArchiveSuffix: "-text",
			Prepared:      prepareTestVideoMedia(t, f, "proj-overlay"),
		}
	}

	first := commitPreparedDerivedMedia(t, f, makeReq(srcNode.ID, srcNode.Name, historicalAsset))
	if !first.SourceConnected || first.SourceNodeID != srcNode.ID {
		t.Fatalf("first connection = (%v, %q), want (true, %q)", first.SourceConnected, first.SourceNodeID, srcNode.ID)
	}
	if first.Node.Type != "video" || first.Node.Name != "镜头:02/字幕 · 字幕" ||
		!first.Node.NameIsAuto || !first.Node.TypeLocked ||
		first.Node.Media == nil || first.Node.Media.Name != "镜头-02-字幕-text.mp4" ||
		!first.Node.Media.HasDerivation || first.Node.Media.HasMetadata {
		t.Fatalf("first overlay node = %#v media=%#v", first.Node, first.Node.Media)
	}
	deriv, err := f.assets.GetAssetDerivation(f.ctx, first.Node.CurrentAssetID)
	if err != nil || deriv == nil || deriv.Operation != node.DerivationOpVideoOverlayText ||
		deriv.ParamsJSON != paramsJSON || len(deriv.Inputs) != 1 ||
		deriv.Inputs[0].InputAssetID != historicalAsset.ID || deriv.Inputs[0].Role != "source" ||
		deriv.Inputs[0].Kind != "video" {
		t.Fatalf("derivation = %#v err=%v", deriv, err)
	}

	second := commitPreparedDerivedMedia(t, f, makeReq(srcNode.ID, srcNode.Name, currentAsset))
	if second.Node.Name != "镜头:02/字幕 · 字幕 2" || !second.Node.NameIsAuto {
		t.Fatalf("second overlay name = %q, want %q", second.Node.Name, "镜头:02/字幕 · 字幕 2")
	}

	testLocale.Store("en")
	enFirst := commitPreparedDerivedMedia(t, f, makeReq(srcNode.ID, srcNode.Name, currentAsset))
	if enFirst.Node.Name != "镜头:02/字幕 · Text" {
		t.Fatalf("en overlay name = %q, want %q", enFirst.Node.Name, "镜头:02/字幕 · Text")
	}
	reloaded, err := f.nodes.GetNode(f.ctx, first.Node.ID)
	if err != nil || reloaded.Name != "镜头:02/字幕 · 字幕" {
		t.Fatalf("frozen zh-Hans name mutated: %#v err=%v", reloaded, err)
	}

	blankOut := commitPreparedDerivedMedia(t, f, makeReq("deleted-overlay-src", "", currentAsset))
	if blankOut.SourceConnected || blankOut.Node.Name != "Video · Text" ||
		len(blankOut.Node.NodeReferences) != 0 ||
		blankOut.Node.Media == nil || blankOut.Node.Media.Name != "Video-text.mp4" {
		t.Fatalf("blank deleted source overlay = %#v media=%#v", blankOut, blankOut.Node.Media)
	}
}

// serial: 依赖全局界面语言存储
func TestPrepareDerivedMediaNodeVideoSpeedModeNaming(t *testing.T) {
	previousLocale := testLocale.Load()
	testLocale.Store("zh-Hans")
	t.Cleanup(func() { testLocale.Store(previousLocale) })

	f := newConfigPlanFixture(t)
	createNodeTestProject(t, f.store, "proj-speed")
	srcAsset := importTestVideoMP4(t, f.assets, "proj-speed", "clip.mp4")

	srcNode := node.NewNode("proj-speed", "video")
	srcNode.Name = "镜头01"
	srcNode.CurrentAssetID = srcAsset.ID
	srcNode.TypeLocked = true
	srcStmts, err := f.nodes.CreateNodeStatements(srcNode)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, srcStmts); err != nil {
		t.Fatal(err)
	}

	makeSpeedReq := func(sourceNodeID, sourceNodeName, paramsJSON, suffix string) node.DerivedMediaNodeRequest {
		return node.DerivedMediaNodeRequest{
			ProjectID:      "proj-speed",
			SourceNodeID:   sourceNodeID,
			SourceNodeName: sourceNodeName,
			OutputKind:     "video",
			Operation:      node.DerivationOpVideoSpeed,
			ParamsJSON:     paramsJSON,
			Inputs: []asset.AssetDerivationInput{{
				SlotIndex: 0, Role: "source", Kind: "video", Name: srcAsset.Name,
				InputAssetID: srcAsset.ID, InputBlobID: srcAsset.BlobID,
			}},
			ArchiveSuffix: suffix,
			Prepared:      prepareTestVideoMedia(t, f, "proj-speed"),
		}
	}

	zhCases := []struct {
		paramsJSON string
		suffix     string
		wantName   string
	}{
		{`{"mode":"normal","speed_percent":200}`, "-speed-200pct", "镜头01 · 变速"},
		{`{"mode":"normal","speed_percent":50}`, "-speed-50pct", "镜头01 · 变速 2"},
		{`{"mode":"reverse","speed_percent":100}`, "-reverse-100pct", "镜头01 · 倒放"},
		{`{"mode":"ping_pong","speed_percent":150}`, "-pingpong-150pct", "镜头01 · 往返"},
		{`{}`, "-speed-125pct", "镜头01 · 变速 3"},
	}
	var firstNodeID string
	for i, tc := range zhCases {
		out := commitPreparedDerivedMedia(t, f, makeSpeedReq(srcNode.ID, srcNode.Name, tc.paramsJSON, tc.suffix))
		if i == 0 {
			firstNodeID = out.Node.ID
		}
		if out.Node.Name != tc.wantName || !out.Node.NameIsAuto || !out.SourceConnected ||
			out.Node.Media == nil || !out.Node.Media.HasDerivation || out.Node.Media.HasMetadata {
			t.Fatalf("zh case %d got name=%q media=%#v, want %q", i, out.Node.Name, out.Node.Media, tc.wantName)
		}
	}

	testLocale.Store("en")
	enCases := []struct {
		sourceID   string
		sourceName string
		paramsJSON string
		suffix     string
		wantName   string
	}{
		{srcNode.ID, srcNode.Name, `{"mode":"normal","speed_percent":200}`, "-speed-200pct", "镜头01 · Speed"},
		{srcNode.ID, srcNode.Name, `{"mode":"reverse","speed_percent":100}`, "-reverse-100pct", "镜头01 · Reverse"},
		{srcNode.ID, srcNode.Name, `{"mode":"ping_pong","speed_percent":100}`, "-pingpong-100pct", "镜头01 · Ping-Pong"},
		{"deleted-speed-src", "Shot A", `{"mode":"reverse","speed_percent":200}`, "-reverse-200pct", "Shot A · Reverse"},
	}
	for i, tc := range enCases {
		out := commitPreparedDerivedMedia(t, f, makeSpeedReq(tc.sourceID, tc.sourceName, tc.paramsJSON, tc.suffix))
		if out.Node.Name != tc.wantName || !out.Node.NameIsAuto {
			t.Fatalf("en case %d got name=%q, want %q", i, out.Node.Name, tc.wantName)
		}
	}

	reloaded, err := f.nodes.GetNode(f.ctx, firstNodeID)
	if err != nil || reloaded.Name != "镜头01 · 变速" {
		t.Fatalf("frozen zh-Hans name mutated: %#v err=%v", reloaded, err)
	}
}
