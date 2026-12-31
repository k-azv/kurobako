package node_test

import (
	"context"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestSyncArchiveNamesMediaAssetAfterNodeAndVersion(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(testkit.PNG(9, 6), nil, nil)
	gate := newNodeClaimGate()
	t.Cleanup(gate.releaseAll)
	f := newMiniMaxEnv(t, hookOptions(gate))
	provider := createMiniMaxProvider(t, f, "归档命名账号", fake.URL(), "naming-key")

	summary := submitImageTask(t, f, provider.ID, "归档命名")
	waitNodeClaim(t, gate, summary.ID)
	if _, err := f.nodes.RenameNode(f.ctx, summary.NodeID, "  主角/设定:正脸  "); err != nil {
		t.Fatal(err)
	}
	gate.release(summary.ID)
	first := waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	archived, err := f.assets.GetAsset(f.ctx, first.OutputAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if archived.Name != "主角-设定-正脸-V1.png" {
		t.Fatalf("archived name = %q", archived.Name)
	}
	if filepath.Ext(archived.RelativePath) != ".png" || archived.MIMEType != "image/png" {
		t.Fatalf("archived media = %#v", archived)
	}
	if _, err := f.nodes.RenameNode(f.ctx, summary.NodeID, "归档后改名"); err != nil {
		t.Fatal(err)
	}
	preserved, err := f.assets.GetAsset(f.ctx, first.OutputAssetID)
	if err != nil || preserved.Name != "主角-设定-正脸-V1.png" {
		t.Fatalf("historical archived name = %q err=%v", preserved.Name, err)
	}

	second, err := f.nodes.SubmitNodeTask(f.ctx, summary.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	waitNodeClaim(t, gate, second.ID)
	gate.release(second.ID)
	secondFinished := waitForTask(t, f.catalog, second.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	secondAsset, err := f.assets.GetAsset(f.ctx, secondFinished.OutputAssetID)
	if err != nil || secondAsset.Name != "归档后改名-V2.png" {
		t.Fatalf("second archived name = %q err=%v", secondAsset.Name, err)
	}
}

func TestSyncArchiveSanitizesNodeNameIntoValidStem(t *testing.T) {
	t.Parallel()
	for _, testCase := range []struct {
		name     string
		nodeName string
		want     string
	}{
		{name: "illegal_characters_and_edge_dots", nodeName: "..主角/设定:正脸..", want: "主角-设定-正脸-V1.png"},
		{name: "empty_after_trim_falls_back_to_kind", nodeName: "..", want: "Image-V1.png"},
		{name: "control_and_angle_characters", nodeName: "镜\t头<1>", want: "镜-头-1--V1.png"},
	} {
		testCase := testCase
		t.Run(testCase.name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewMiniMaxFakeServer(t)
			fake.SetMediaBytes(testkit.PNG(7, 5), nil, nil)
			gate := newNodeClaimGate()
			t.Cleanup(gate.releaseAll)
			f := newMiniMaxEnv(t, hookOptions(gate))
			provider := createMiniMaxProvider(t, f, "清洗命名账号", fake.URL(), "sanitize-key")
			summary := submitImageTask(t, f, provider.ID, "清洗命名")
			waitNodeClaim(t, gate, summary.ID)
			if _, err := f.nodes.RenameNode(f.ctx, summary.NodeID, testCase.nodeName); err != nil {
				t.Fatal(err)
			}
			gate.release(summary.ID)
			finished := waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusSucceeded
			})
			archived, err := f.assets.GetAsset(f.ctx, finished.OutputAssetID)
			if err != nil {
				t.Fatal(err)
			}
			if archived.Name != testCase.want {
				t.Fatalf("archived name = %q, want %q", archived.Name, testCase.want)
			}
		})
	}
}

func TestSyncArchiveUsesProbedMediaExtension(t *testing.T) {
	t.Parallel()
	videoBytes := cachedTestMP4(t)
	audioBytes := cachedTestAudio(t, ".mp3", "libmp3lame")
	for _, testCase := range []struct {
		name      string
		nodeKind  string
		modelID   string
		inputMode string
		output    []byte
		wantExt   string
	}{
		{
			name: "video", nodeKind: "video", modelID: "MiniMax-H3", inputMode: "text-to-video",
			output: videoBytes, wantExt: ".mp4",
		},
		{
			name: "audio", nodeKind: "audio", modelID: "speech-2.8-turbo", inputMode: "tts",
			output: audioBytes, wantExt: ".mp3",
		},
	} {
		testCase := testCase
		t.Run(testCase.name, func(t *testing.T) {
			t.Parallel()
			fake := testkit.NewMiniMaxFakeServer(t)
			fake.SetInitialV2Status("succeeded")
			if testCase.nodeKind == "video" {
				fake.SetMediaBytes(nil, nil, testCase.output)
			} else {
				fake.SetMediaBytes(nil, testCase.output, nil)
			}
			gate := newNodeClaimGate()
			t.Cleanup(gate.releaseAll)
			f := newMiniMaxEnv(t, hookOptions(gate))
			provider := createMiniMaxProvider(t, f, "扩展名账号", fake.URL(), "ext-key")
			summary := createProviderAndSubmit(t, f, "project", testCase.nodeKind, provider.ID,
				testCase.modelID, testCase.inputMode, "媒体扩展名", nil)
			waitNodeClaim(t, gate, summary.ID)
			if _, err := f.nodes.RenameNode(f.ctx, summary.NodeID, "真实格式"); err != nil {
				t.Fatal(err)
			}
			gate.release(summary.ID)
			finished := waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusSucceeded || s.Status == generation.TaskStatusFailed
			})
			if finished.Status != generation.TaskStatusSucceeded {
				t.Fatalf("finished = %#v", finished)
			}
			archived, err := f.assets.GetAsset(f.ctx, finished.OutputAssetID)
			if err != nil {
				t.Fatal(err)
			}
			if archived.Name != "真实格式-V1"+testCase.wantExt ||
				filepath.Ext(archived.RelativePath) != testCase.wantExt {
				t.Fatalf("archived media = %#v", archived)
			}
		})
	}
}

func TestSyncArchiveKeepsIndependentAssetAndMetadataInputNames(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(testkit.PNG(6, 4), nil, nil)
	f := newMiniMaxEnv(t, defaultEngineOptions())
	provider := createMiniMaxProvider(t, f, "独立素材账号", fake.URL(), "input-name-key")
	input := importTestImage(t, f.assets, "project", "ref-input.png", 2, 2)
	if input.Name != "ref-input.png" {
		t.Fatalf("imported input name = %q", input.Name)
	}
	summary := submitReferenceTask(t, f, provider.ID, generation.ResolvedNodeModel{}, input.ID, "使用参考")
	finished := waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded || s.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded {
		t.Fatalf("finished = %#v", finished)
	}
	archived, err := f.assets.GetAsset(f.ctx, finished.OutputAssetID)
	if err != nil || archived.Name != "Image 1-V1.png" {
		t.Fatalf("archived name = %q err=%v", archived.Name, err)
	}
	metadata, err := f.assets.GetAssetMetadata(f.ctx, finished.OutputAssetID)
	if err != nil || metadata == nil || len(metadata.Inputs) != 1 ||
		metadata.Inputs[0].Name != input.Name || metadata.Inputs[0].InputAssetID != input.ID {
		t.Fatalf("metadata inputs = %#v err=%v", metadata, err)
	}
}

func TestArchiveFallbackLabelHumanizesMechanicalFilename(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(testkit.PNG(6, 4), nil, nil)
	gate := newNodeClaimGate()
	t.Cleanup(gate.releaseAll)
	f := newMiniMaxEnv(t, hookOptions(gate))
	provider := createMiniMaxProvider(t, f, "回退命名账号", fake.URL(), "fallback-key")
	mechanical := importTestImage(t, f.assets, "project", "media-123.png", 6, 4)
	target, err := f.nodes.CreateNodeForTest(f.ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	model := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "image-01", generation.NodeKindImage)
	config.ProviderID, config.ModelID, config.InputMode = provider.ID, "image-01", "reference"
	config.Params = generation.DefaultParamValues(model.Capabilities, "reference")
	config.References = []node.ReferenceSlot{{Kind: "independent_asset", AssetID: mechanical.ID, Role: "reference"}}
	saved, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, config)
	if err != nil {
		t.Fatal(err)
	}
	saved.Prompt = []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "使用 "},
		{Type: generation.PromptTokenTypeRef, SlotID: saved.References[0].ID, FallbackLabel: ""},
	}
	if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, saved); err != nil {
		t.Fatal(err)
	}
	summary, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	waitNodeClaim(t, gate, summary.ID)
	gate.release(summary.ID)
	finished := waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	metadata, err := f.assets.GetAssetMetadata(f.ctx, finished.OutputAssetID)
	if err != nil || metadata == nil {
		t.Fatalf("metadata = %#v err=%v", metadata, err)
	}
	if len(metadata.Inputs) != 1 || metadata.Inputs[0].Name != "media-123.png" {
		t.Fatalf("FrozenInput.Name = %#v, want media-123.png", metadata.Inputs)
	}
	if len(metadata.Prompt) != 2 || metadata.Prompt[1].FallbackLabel != "Image 1" {
		t.Fatalf("archived prompt = %#v, want FallbackLabel 'Image 1'", metadata.Prompt)
	}
}

func TestSyncArchiveAndBranchPreservesTextNodeName(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(testkit.PNG(6, 4), nil, nil)
	f := newMiniMaxEnv(t, defaultEngineOptions())
	provider := createMiniMaxProvider(t, f, "文本输入命名账号", fake.URL(), "text-node-name-key")
	refImg := importTestImage(t, f.assets, "project", "ref.png", 4, 4)

	textSrc, err := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.RenameNode(f.ctx, textSrc.ID, "脚本说明"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.UpdateTextNodeBody(f.ctx, textSrc.ID, "主角走过雨夜街道"); err != nil {
		t.Fatal(err)
	}
	target, err := f.nodes.CreateNodeForTest(f.ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(f.ctx, textSrc.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	model := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "image-01", generation.NodeKindImage)
	config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.ProviderID, config.ModelID, config.InputMode = provider.ID, "image-01", "reference"
	config.Params = generation.DefaultParamValues(model.Capabilities, "reference")
	config.References = append(config.References, node.ReferenceSlot{
		Kind: "independent_asset", AssetID: refImg.ID, Role: "reference",
	})
	saved, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, config)
	if err != nil {
		t.Fatal(err)
	}
	var textSlotID string
	for _, slot := range saved.References {
		if slot.Kind == "node_reference" && slot.SourceNodeID == textSrc.ID {
			textSlotID = slot.ID
			break
		}
	}
	if textSlotID == "" {
		t.Fatalf("missing text slot in %#v", saved.References)
	}
	saved.Prompt = []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "按 "},
		{Type: generation.PromptTokenTypeRef, SlotID: textSlotID, FallbackLabel: "脚本说明"},
		{Type: generation.PromptTokenTypeText, Text: " 生成"},
	}
	if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, saved); err != nil {
		t.Fatal(err)
	}
	summary, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	finished := waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded || s.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded {
		t.Fatalf("finished = %#v", finished)
	}
	metadata, err := f.assets.GetAssetMetadata(f.ctx, finished.OutputAssetID)
	if err != nil || metadata == nil {
		t.Fatalf("metadata = %#v, err=%v", metadata, err)
	}
	var archivedTextName string
	for _, input := range metadata.Inputs {
		if input.Kind == "text" {
			archivedTextName = input.Name
			break
		}
	}
	if archivedTextName != "脚本说明" {
		t.Fatalf("archived text input name = %q, want %q (inputs=%#v)", archivedTextName, "脚本说明", metadata.Inputs)
	}
	versions, err := f.nodes.ListNodeVersions(f.ctx, target.ID)
	if err != nil || len(versions) != 1 {
		t.Fatalf("versions = %#v, err=%v", versions, err)
	}
	var prepared node.PreparedNodeFromVersion
	if err := f.store.WithWrite(f.ctx, func(ctx context.Context) error {
		var prepErr error
		prepared, prepErr = f.nodes.PrepareNodeFromVersionStatements(ctx, "project", target.ID, versions[0].ID)
		return prepErr
	}); err != nil {
		t.Fatal(err)
	}
	if prepared.SkippedUnwiredTextCount != 1 ||
		!reflect.DeepEqual(prepared.SkippedUnwiredTextNames, []string{"脚本说明"}) {
		t.Fatalf("prepared skipped unwired text = count:%d names:%#v",
			prepared.SkippedUnwiredTextCount, prepared.SkippedUnwiredTextNames)
	}
}
