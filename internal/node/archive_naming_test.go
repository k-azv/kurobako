package node_test

import (
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestSyncArchiveNamesMediaAssetAfterNodeAndVersion(t *testing.T) {
	t.Parallel()
	f := newTaskEngineFixture(t)
	release := gateReleaser(t, f.driver.release)
	f.driver.output = testkit.PNG(9, 6)
	f.driver.name = "driver-fallback.webp"
	f.driver.mimeType = "image/png"

	summary := submitImageTask(t, f, "", "归档命名")
	waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSubmitting
	})
	if _, err := f.nodes.RenameNode(f.ctx, summary.NodeID, "  主角/设定:正脸  "); err != nil {
		t.Fatal(err)
	}
	release()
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
	if err != nil {
		t.Fatal(err)
	}
	if preserved.Name != "主角-设定-正脸-V1.png" {
		t.Fatalf("historical archived name = %q", preserved.Name)
	}

	second, err := f.nodes.SubmitNodeTask(f.ctx, summary.NodeID)
	if err != nil {
		t.Fatal(err)
	}
	secondFinished := waitForTask(t, f.catalog, second.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	secondAsset, err := f.assets.GetAsset(f.ctx, secondFinished.OutputAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if secondAsset.Name != "归档后改名-V2.png" {
		t.Fatalf("second archived name = %q", secondAsset.Name)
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
			f := newTaskEngineFixture(t)
			release := gateReleaser(t, f.driver.release)
			f.driver.output = testkit.PNG(7, 5)
			f.driver.name = "generated.png"
			f.driver.mimeType = "image/png"
			summary := submitImageTask(t, f, "", "清洗命名")
			waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusSubmitting
			})
			if _, err := f.nodes.RenameNode(f.ctx, summary.NodeID, testCase.nodeName); err != nil {
				t.Fatal(err)
			}
			release()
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
		name       string
		nodeKind   string
		modelID    string
		inputMode  string
		output     []byte
		driverName string
		mimeType   string
		wantExt    string
	}{
		{
			name: "video", nodeKind: "video", modelID: "MiniMax-H3", inputMode: "text-to-video",
			output: videoBytes, driverName: "driver-fallback.webm", mimeType: "video/mp4", wantExt: ".mp4",
		},
		{
			name: "audio", nodeKind: "audio", modelID: "speech-2.8-turbo", inputMode: "tts",
			output: audioBytes, driverName: "driver-fallback.wav", mimeType: "audio/mpeg", wantExt: ".mp3",
		},
	} {
		testCase := testCase
		t.Run(testCase.name, func(t *testing.T) {
			t.Parallel()
			driver := &syncMediaDriver{
				release: make(chan struct{}), output: testCase.output,
				name: testCase.driverName, mimeType: testCase.mimeType,
			}
			f := newTaskEngineFixtureWith(t, func(c *generation.Service) error {
				return c.RegisterMediaDriver("minimax", testCase.modelID, driver)
			})
			release := gateReleaser(t, driver.release)
			summary := createProviderAndSubmit(t, f, "project", testCase.nodeKind, "", testCase.modelID,
				testCase.inputMode, "媒体扩展名", nil)
			waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusSubmitting
			})
			if _, err := f.nodes.RenameNode(f.ctx, summary.NodeID, "真实格式"); err != nil {
				t.Fatal(err)
			}
			release()
			finished := waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusSucceeded
			})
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
	f := newTaskEngineFixture(t)
	release := gateReleaser(t, f.driver.release)
	f.driver.output = testkit.PNG(6, 4)
	provider, input, _ := setupReferenceFixture(t, f)
	if input.Name != "ref-input.png" {
		t.Fatalf("imported input name = %q", input.Name)
	}
	manual := importTestImage(t, f.assets, "project", "手工素材.png", 3, 3)
	if manual.Name != "手工素材.png" {
		t.Fatalf("manually imported name = %q", manual.Name)
	}

	summary := submitReferenceTask(t, f, provider.ID, generation.ModelCapabilities{}, input.ID, "使用参考")
	release()
	finished := waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	archived, err := f.assets.GetAsset(f.ctx, finished.OutputAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if archived.Name != "Image 1-V1.png" {
		t.Fatalf("archived name = %q", archived.Name)
	}
	metadata, err := f.assets.GetAssetMetadata(f.ctx, finished.OutputAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if metadata == nil || len(metadata.Inputs) != 1 || metadata.Inputs[0].Name != input.Name ||
		metadata.Inputs[0].InputAssetID != input.ID {
		t.Fatalf("metadata inputs = %#v", metadata)
	}
}

func TestArchiveFallbackLabelHumanizesMechanicalFilename(t *testing.T) {
	t.Parallel()
	f := newTaskEngineFixture(t)
	release := gateReleaser(t, f.driver.release)
	f.driver.output = testkit.PNG(6, 4)
	provider, _, _ := setupReferenceFixture(t, f)
	mechanical := importTestImage(t, f.assets, "project", "media-123.png", 6, 4)

	target, err := f.nodes.CreateNode(f.ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	model, err := f.catalog.ResolveProviderModel(f.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		t.Fatal(err)
	}
	config.ProviderID = provider.ID
	config.ModelID = "image-01"
	config.InputMode = "reference"
	config.Params = generation.DefaultParams(model, "reference")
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
	release()
	finished := waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded
	})
	metadata, err := f.assets.GetAssetMetadata(f.ctx, finished.OutputAssetID)
	if err != nil || metadata == nil {
		t.Fatalf("metadata = %#v, err=%v", metadata, err)
	}
	if len(metadata.Inputs) != 1 || metadata.Inputs[0].Name != "media-123.png" {
		t.Fatalf("FrozenInput.Name = %#v, want media-123.png", metadata.Inputs)
	}
	if len(metadata.Prompt) != 2 || metadata.Prompt[1].FallbackLabel != "Image 1" {
		t.Fatalf("archived prompt = %#v, want FallbackLabel 'Image 1'", metadata.Prompt)
	}
}
