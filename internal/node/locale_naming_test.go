package node_test

import (
	"context"
	"testing"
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

// TODO(issue-24/26): restore archive stem and archived prompt fallback-label locale freeze tests
// on the unified MediaProtocol/LLMProtocol engine:
//   - TestArchiveStemFallbackFreezesLocaleAtArchive
//   - TestArchivedPromptFallbackLabelFreezesLocaleAtSubmission
