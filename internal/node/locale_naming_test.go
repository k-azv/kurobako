package node_test

import (
	"context"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func setNodeTestLocale(t *testing.T, tag string) {
	t.Helper()
	testLocale.Store(tag)
	t.Cleanup(func() { testLocale.Store("en") })
}

// serial: 顺序切换进程内语言以验证 en / zh-Hans 命名与冻结不回改
func TestNodeDefaultNamesFollowLocaleAndFreeze(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		tag, text, image, image2, video, audio, other string
		otherText, otherImage                         string
	}{
		{
			tag: "en", text: "Text 1", image: "Image 1", image2: "Image 2", video: "Video 1", audio: "Audio 1",
			other: "zh-Hans", otherText: "文本 1", otherImage: "图片 1",
		},
		{
			tag: "zh-Hans", text: "文本 1", image: "图片 1", image2: "图片 2", video: "视频 1", audio: "音频 1",
			other: "en", otherText: "Text 1", otherImage: "Image 1",
		},
	} {
		t.Run(tc.tag, func(t *testing.T) {
			setNodeTestLocale(t, tc.tag)
			_, assets, _, nodes, _ := newTestNodeStore(t)
			projectID := "locale-create-" + tc.tag
			txt, err := nodes.CreateNode(ctx, projectID, "text")
			if err != nil {
				t.Fatal(err)
			}
			img, err := nodes.CreateNode(ctx, projectID, "image")
			if err != nil {
				t.Fatal(err)
			}
			vid, err := nodes.CreateNode(ctx, projectID, "video")
			if err != nil {
				t.Fatal(err)
			}
			audio, err := nodes.CreateNode(ctx, projectID, "audio")
			if err != nil {
				t.Fatal(err)
			}
			if txt.Name != tc.text || img.Name != tc.image || vid.Name != tc.video || audio.Name != tc.audio {
				t.Fatalf("default names = %q %q %q %q, want %q %q %q %q",
					txt.Name, img.Name, vid.Name, audio.Name, tc.text, tc.image, tc.video, tc.audio)
			}
			renamed, err := nodes.RenameNode(ctx, txt.ID, "   ")
			if err != nil || renamed.Name != tc.text || !renamed.NameIsAuto {
				t.Fatalf("blank rename = %#v, err=%v", renamed, err)
			}
			img2, err := nodes.CreateNode(ctx, projectID, "image")
			if err != nil || img2.Name != tc.image2 {
				t.Fatalf("second image = %#v, err=%v", img2, err)
			}

			mechanicalProject := "locale-mechanical-" + tc.tag
			clip := importTestImage(t, assets, mechanicalProject, "kurobako-clipboard-123.png", 4, 3)
			empty, err := nodes.CreateNode(ctx, mechanicalProject, "image")
			if err != nil {
				t.Fatal(err)
			}
			filled, err := nodes.FillEmptyNodeFromAsset(ctx, empty.ID, clip.ID)
			if err != nil || filled.Name != tc.image || !filled.NameIsAuto {
				t.Fatalf("mechanical asset fill = %#v, err=%v", filled, err)
			}

			testLocale.Store(tc.other)
			for _, check := range []struct {
				id   string
				want string
			}{
				{txt.ID, tc.text}, {img.ID, tc.image}, {audio.ID, tc.audio},
			} {
				got, err := nodes.GetNode(ctx, check.id)
				if err != nil || got.Name != check.want {
					t.Fatalf("existing node name changed after locale switch = %#v, err=%v", got, err)
				}
			}
			otherTxt, err := nodes.CreateNode(ctx, projectID, "text")
			if err != nil {
				t.Fatal(err)
			}
			otherImg, err := nodes.CreateNode(ctx, projectID, "image")
			if err != nil {
				t.Fatal(err)
			}
			if otherTxt.Name != tc.otherText || otherImg.Name != tc.otherImage {
				t.Fatalf("new locale names = %q %q, want %q %q",
					otherTxt.Name, otherImg.Name, tc.otherText, tc.otherImage)
			}
			testLocale.Store(tc.tag)
			if got, err := nodes.GetNode(ctx, otherTxt.ID); err != nil || got.Name != tc.otherText {
				t.Fatalf("switched-back existing name = %#v, err=%v", got, err)
			}
			if got, err := nodes.GetNode(ctx, otherImg.ID); err != nil || got.Name != tc.otherImage {
				t.Fatalf("switched-back existing name = %#v, err=%v", got, err)
			}
		})
	}
}

// serial: 顺序切换进程内语言以验证归档兜底前缀按发生时语言冻结
func TestArchiveStemFallbackFreezesLocaleAtArchive(t *testing.T) {
	for _, tc := range []struct {
		tag, want, other string
	}{
		{tag: "en", want: "Image-V1.png", other: "zh-Hans"},
		{tag: "zh-Hans", want: "图片-V1.png", other: "en"},
	} {
		t.Run(tc.tag, func(t *testing.T) {
			setNodeTestLocale(t, tc.tag)
			f := newTaskEngineFixture(t)
			release := gateReleaser(t, f.driver.release)
			f.driver.output = testkit.PNG(7, 5)
			f.driver.name = "generated.png"
			f.driver.mimeType = "image/png"
			summary := submitImageTask(t, f, "", "语言归档")
			waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusSubmitting
			})
			if _, err := f.nodes.RenameNode(f.ctx, summary.NodeID, ".."); err != nil {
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
			if archived.Name != tc.want {
				t.Fatalf("archived name = %q, want %q", archived.Name, tc.want)
			}
			testLocale.Store(tc.other)
			preserved, err := f.assets.GetAsset(f.ctx, finished.OutputAssetID)
			if err != nil || preserved.Name != tc.want {
				t.Fatalf("archived name after locale switch = %#v, err=%v", preserved, err)
			}
			if got, err := f.nodes.GetNode(f.ctx, summary.NodeID); err != nil || got.Name != ".." {
				t.Fatalf("node name changed after locale switch = %#v, err=%v", got, err)
			}
		})
	}
}

// serial: 顺序切换进程内语言以验证提交瞬间的归档提示词回退标签冻结
func TestArchivedPromptFallbackLabelFreezesLocaleAtSubmission(t *testing.T) {
	for _, tc := range []struct {
		tag, wantLabel, other, otherLabel string
	}{
		{tag: "en", wantLabel: "Image 1", other: "zh-Hans", otherLabel: "图片 1"},
		{tag: "zh-Hans", wantLabel: "图片 1", other: "en", otherLabel: "Image 1"},
	} {
		t.Run(tc.tag, func(t *testing.T) {
			setNodeTestLocale(t, tc.tag)
			f := newTaskEngineFixture(t)
			release := gateReleaser(t, f.driver.release)
			f.driver.output = testkit.PNG(6, 4)
			provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
				Name: "参考测试账号", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels(),
			})
			if err != nil {
				t.Fatal(err)
			}
			mechanical := importTestImage(t, f.assets, "project", "media-123.png", 6, 4)

			target, err := prepareFallbackLabelTarget(t, f, provider.ID, mechanical.ID)
			if err != nil {
				t.Fatal(err)
			}
			if target.Name != tc.wantLabel {
				t.Fatalf("target default name = %q, want %q", target.Name, tc.wantLabel)
			}
			first, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
			if err != nil {
				t.Fatal(err)
			}
			waitForTask(t, f.catalog, first.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusSubmitting
			})

			testLocale.Store(tc.other)
			release()
			firstDone := waitForTask(t, f.catalog, first.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusSucceeded
			})
			firstMeta, err := f.assets.GetAssetMetadata(f.ctx, firstDone.OutputAssetID)
			if err != nil || firstMeta == nil || len(firstMeta.Prompt) != 2 {
				t.Fatalf("first metadata = %#v, err=%v", firstMeta, err)
			}
			if firstMeta.Prompt[1].FallbackLabel != tc.wantLabel {
				t.Fatalf("first archived fallback label = %q, want %q",
					firstMeta.Prompt[1].FallbackLabel, tc.wantLabel)
			}
			firstArchived, err := f.assets.GetAsset(f.ctx, firstDone.OutputAssetID)
			if err != nil || firstArchived.Name != tc.wantLabel+"-V1.png" {
				t.Fatalf("first archived asset = %#v, err=%v", firstArchived, err)
			}
			if got, err := f.nodes.GetNode(f.ctx, target.ID); err != nil || got.Name != tc.wantLabel {
				t.Fatalf("first node name after locale switch = %#v, err=%v", got, err)
			}

			secondTarget, err := prepareFallbackLabelTarget(t, f, provider.ID, mechanical.ID)
			if err != nil {
				t.Fatal(err)
			}
			if secondTarget.Name != tc.otherLabel {
				t.Fatalf("second target default name = %q, want %q", secondTarget.Name, tc.otherLabel)
			}
			second, err := f.nodes.SubmitNodeTask(f.ctx, secondTarget.ID)
			if err != nil {
				t.Fatal(err)
			}
			secondDone := waitForTask(t, f.catalog, second.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusSucceeded
			})
			secondMeta, err := f.assets.GetAssetMetadata(f.ctx, secondDone.OutputAssetID)
			if err != nil || secondMeta == nil || len(secondMeta.Prompt) != 2 {
				t.Fatalf("second metadata = %#v, err=%v", secondMeta, err)
			}
			if secondMeta.Prompt[1].FallbackLabel != tc.otherLabel {
				t.Fatalf("second archived fallback label = %q, want %q",
					secondMeta.Prompt[1].FallbackLabel, tc.otherLabel)
			}
			preservedMeta, err := f.assets.GetAssetMetadata(f.ctx, firstDone.OutputAssetID)
			if err != nil || preservedMeta == nil || len(preservedMeta.Prompt) != 2 ||
				preservedMeta.Prompt[1].FallbackLabel != tc.wantLabel {
				t.Fatalf("first metadata changed after later submissions = %#v, err=%v", preservedMeta, err)
			}
			preservedAsset, err := f.assets.GetAsset(f.ctx, firstDone.OutputAssetID)
			if err != nil || preservedAsset.Name != tc.wantLabel+"-V1.png" {
				t.Fatalf("first archived asset changed = %#v, err=%v", preservedAsset, err)
			}
		})
	}
}

func prepareFallbackLabelTarget(t *testing.T, f *taskEngineFixture, providerID, assetID string) (node.Node, error) {
	t.Helper()
	target, err := f.nodes.CreateNode(f.ctx, "project", "image")
	if err != nil {
		return node.Node{}, err
	}
	config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		return node.Node{}, err
	}
	model, err := f.catalog.ResolveProviderModel(f.ctx, providerID, "image-01", generation.NodeKindImage)
	if err != nil {
		return node.Node{}, err
	}
	config.ProviderID = providerID
	config.ModelID = "image-01"
	config.InputMode = "reference"
	config.Params = generation.DefaultParams(model, "reference")
	config.References = []node.ReferenceSlot{{Kind: "independent_asset", AssetID: assetID, Role: "reference"}}
	saved, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, config)
	if err != nil {
		return node.Node{}, err
	}
	saved.Prompt = []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "使用 "},
		{Type: generation.PromptTokenTypeRef, SlotID: saved.References[0].ID, FallbackLabel: ""},
	}
	if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, saved); err != nil {
		return node.Node{}, err
	}
	return target, nil
}
