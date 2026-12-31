package node_test

import (
	"context"
	"sync"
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
			txt, err := nodes.CreateNodeForTest(ctx, projectID, "text")
			if err != nil {
				t.Fatal(err)
			}
			img, err := nodes.CreateNodeForTest(ctx, projectID, "image")
			if err != nil {
				t.Fatal(err)
			}
			vid, err := nodes.CreateNodeForTest(ctx, projectID, "video")
			if err != nil {
				t.Fatal(err)
			}
			audio, err := nodes.CreateNodeForTest(ctx, projectID, "audio")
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
			img2, err := nodes.CreateNodeForTest(ctx, projectID, "image")
			if err != nil || img2.Name != tc.image2 {
				t.Fatalf("second image = %#v, err=%v", img2, err)
			}

			mechanicalProject := "locale-mechanical-" + tc.tag
			clip := importTestImage(t, assets, mechanicalProject, "kurobako-clipboard-123.png", 4, 3)
			empty, err := nodes.CreateNodeForTest(ctx, mechanicalProject, "image")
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
			otherTxt, err := nodes.CreateNodeForTest(ctx, projectID, "text")
			if err != nil {
				t.Fatal(err)
			}
			otherImg, err := nodes.CreateNodeForTest(ctx, projectID, "image")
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

// serial: 修改全局界面语言存储，禁止并行执行
func TestArchiveStemFallbackFreezesLocaleAtArchive(t *testing.T) {
	for _, tc := range []struct {
		tag, want, other string
	}{
		{tag: "en", want: "Image-V1.png", other: "zh-Hans"},
		{tag: "zh-Hans", want: "图片-V1.png", other: "en"},
	} {
		t.Run(tc.tag, func(t *testing.T) {
			setNodeTestLocale(t, tc.tag)
			fake := testkit.NewMiniMaxFakeServer(t)
			fake.SetMediaBytes(testkit.PNG(7, 5), nil, nil)
			gate := newNodeClaimGate()
			t.Cleanup(gate.releaseAll)
			f := newMiniMaxEnv(t, hookOptions(gate))
			provider := createMiniMaxProvider(t, f, "语言归档-"+tc.tag, fake.URL(), "locale-stem-key")
			summary := submitImageTask(t, f, provider.ID, "语言归档")
			waitNodeClaim(t, gate, summary.ID)
			if _, err := f.nodes.RenameNode(f.ctx, summary.NodeID, ".."); err != nil {
				t.Fatal(err)
			}
			gate.release(summary.ID)
			finished := waitForTask(t, f.catalog, summary.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusSucceeded
			})
			archived, err := f.assets.GetAsset(f.ctx, finished.OutputAssetID)
			if err != nil || archived.Name != tc.want {
				t.Fatalf("archived name = %q err=%v want=%q", archived.Name, err, tc.want)
			}
			testLocale.Store(tc.other)
			preserved, err := f.assets.GetAsset(f.ctx, finished.OutputAssetID)
			if err != nil || preserved.Name != tc.want {
				t.Fatalf("archived name after locale switch = %#v err=%v", preserved, err)
			}
			if got, err := f.nodes.GetNode(f.ctx, summary.NodeID); err != nil || got.Name != ".." {
				t.Fatalf("node name changed after locale switch = %#v err=%v", got, err)
			}
		})
	}
}

// serial: 修改全局界面语言存储，禁止并行执行
func TestArchivedPromptFallbackLabelFreezesLocaleAtSubmission(t *testing.T) {
	for _, tc := range []struct {
		tag, wantLabel, other, otherLabel string
	}{
		{tag: "en", wantLabel: "Image 1", other: "zh-Hans", otherLabel: "图片 1"},
		{tag: "zh-Hans", wantLabel: "图片 1", other: "en", otherLabel: "Image 1"},
	} {
		t.Run(tc.tag, func(t *testing.T) {
			setNodeTestLocale(t, tc.tag)
			fake := testkit.NewMiniMaxFakeServer(t)
			fake.SetMediaBytes(testkit.PNG(6, 4), nil, nil)
			entered := make(chan struct{}, 1)
			release := make(chan struct{})
			var gateOnce sync.Once
			options := defaultEngineOptions()
			options.Hooks = &generation.EngineTestHooks{
				OnTaskClaimed: func(ctx context.Context, _ string, _ string) {
					gateOnce.Do(func() {
						select {
						case entered <- struct{}{}:
						default:
						}
						select {
						case <-release:
						case <-ctx.Done():
						}
					})
				},
			}
			f := newMiniMaxEnv(t, options)
			provider := createMiniMaxProvider(t, f, "回退标签-"+tc.tag, fake.URL(), "locale-label-key")
			mechanical := importTestImage(t, f.assets, "project", "media-123.png", 6, 4)

			prepare := func() (node.Node, string) {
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
				return target, target.Name
			}

			target, defaultName := prepare()
			if defaultName != tc.wantLabel {
				t.Fatalf("target default name = %q, want %q", defaultName, tc.wantLabel)
			}
			first, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
			if err != nil {
				t.Fatal(err)
			}
			select {
			case <-entered:
			case <-waitDeadline(t):
				t.Fatal("first task did not reach claiming hook")
			}
			testLocale.Store(tc.other)
			close(release)
			firstDone := waitForTask(t, f.catalog, first.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusSucceeded
			})
			firstMeta, err := f.assets.GetAssetMetadata(f.ctx, firstDone.OutputAssetID)
			if err != nil || firstMeta == nil || len(firstMeta.Prompt) != 2 {
				t.Fatalf("first metadata = %#v err=%v", firstMeta, err)
			}
			if firstMeta.Prompt[1].FallbackLabel != tc.wantLabel {
				t.Fatalf("first archived fallback label = %q, want %q", firstMeta.Prompt[1].FallbackLabel, tc.wantLabel)
			}
			firstArchived, err := f.assets.GetAsset(f.ctx, firstDone.OutputAssetID)
			if err != nil || firstArchived.Name != tc.wantLabel+"-V1.png" {
				t.Fatalf("first archived asset = %#v err=%v", firstArchived, err)
			}
			if got, err := f.nodes.GetNode(f.ctx, target.ID); err != nil || got.Name != tc.wantLabel {
				t.Fatalf("first node name after locale switch = %#v err=%v", got, err)
			}

			secondTarget, secondDefaultName := prepare()
			if secondDefaultName != tc.otherLabel {
				t.Fatalf("second default name = %q, want %q", secondDefaultName, tc.otherLabel)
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
				t.Fatalf("second metadata = %#v err=%v", secondMeta, err)
			}
			if secondMeta.Prompt[1].FallbackLabel != tc.otherLabel {
				t.Fatalf("second archived fallback label = %q, want %q", secondMeta.Prompt[1].FallbackLabel, tc.otherLabel)
			}
			secondArchived, err := f.assets.GetAsset(f.ctx, secondDone.OutputAssetID)
			if err != nil || secondArchived.Name != tc.otherLabel+"-V1.png" {
				t.Fatalf("second archived asset = %#v err=%v", secondArchived, err)
			}
			preservedMeta, err := f.assets.GetAssetMetadata(f.ctx, firstDone.OutputAssetID)
			if err != nil || preservedMeta == nil || len(preservedMeta.Prompt) != 2 ||
				preservedMeta.Prompt[1].FallbackLabel != tc.wantLabel {
				t.Fatalf("first metadata changed after later submissions = %#v err=%v", preservedMeta, err)
			}
			preservedAsset, err := f.assets.GetAsset(f.ctx, firstDone.OutputAssetID)
			if err != nil || preservedAsset.Name != tc.wantLabel+"-V1.png" {
				t.Fatalf("first archived asset changed = %#v err=%v", preservedAsset, err)
			}
		})
	}
}

// serial: 顺序切换进程内语言以验证私有参数与选项标签按活跃语言实时投影
func TestEvaluatedPrivateParameterLabelsFollowLocale(t *testing.T) {
	ctx := context.Background()
	_, _, _, nodes, catalog := newTestNodeStore(t)
	provider, err := catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "双语参数账号", PresetID: "minimax", SiteID: "cn",
		Models: []generation.ProviderModelInput{{
			ModelID: "MiniMax-H3-Max", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	target, err := nodes.CreateNodeForTest(ctx, "project", "video")
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ProviderID, cfg.ModelID, cfg.InputMode = provider.ID, "MiniMax-H3-Max", "text-to-video"
	if _, err := nodes.SaveNodeConfig(ctx, target.ID, cfg); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		locale       string
		wantParam    string
		wantDisabled string
		wantBalanced string
		wantQuality  string
	}{
		{locale: "en", wantParam: "Prompt Expansion", wantDisabled: "Disabled", wantBalanced: "Balanced", wantQuality: "Quality"},
		{locale: "zh-Hans", wantParam: "提示词扩写", wantDisabled: "关闭", wantBalanced: "均衡", wantQuality: "高质"},
		{locale: "fr", wantParam: "Prompt Expansion", wantDisabled: "Disabled", wantBalanced: "Balanced", wantQuality: "Quality"},
	}
	for _, tc := range cases {
		setNodeTestLocale(t, tc.locale)
		got, err := nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatalf("locale %s GetNodeConfig: %v", tc.locale, err)
		}
		param := evaluatedParam(t, got.Evaluated, "prompt_expansion_mode")
		if param.Label != tc.wantParam {
			t.Fatalf("locale %s param label = %q, want %q", tc.locale, param.Label, tc.wantParam)
		}
		labels := map[string]string{}
		for _, opt := range param.Options {
			labels[opt.Value] = opt.Label
		}
		if labels["disabled"] != tc.wantDisabled || labels["balanced"] != tc.wantBalanced || labels["quality"] != tc.wantQuality {
			t.Fatalf("locale %s option labels = %+v", tc.locale, labels)
		}
	}
}
