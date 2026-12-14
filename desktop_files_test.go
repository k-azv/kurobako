package main

import (
	"slices"
	"testing"

	"github.com/k-azv/kurobako/locales"
)

func TestMediaDialogSpec(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		tag, imageTitle, imageFilter, allFiles, mediaTitle, mediaLabel, images, videos, audio, saveTitle string
	}{
		{
			tag: "en", imageTitle: "Choose Image", imageFilter: "Images", allFiles: "All Files",
			mediaTitle: "Choose Media", mediaLabel: "Media Files", images: "Images", videos: "Videos", audio: "Audio",
			saveTitle: "Save Media",
		},
		{
			tag: "zh-Hans", imageTitle: "选择图片", imageFilter: "图片", allFiles: "所有文件",
			mediaTitle: "选择媒体", mediaLabel: "媒体文件", images: "图片", videos: "视频", audio: "音频",
			saveTitle: "另存媒体",
		},
	} {
		t.Run(tc.tag, func(t *testing.T) {
			t.Parallel()
			msgs := locales.In(tc.tag)

			imageTitle, imageFilters := mediaDialogSpec(msgs, "image")
			if imageTitle != tc.imageTitle {
				t.Fatalf("image title = %q, want %q", imageTitle, tc.imageTitle)
			}
			if len(imageFilters) != 2 || imageFilters[0].Name != tc.imageFilter || imageFilters[1].Name != tc.allFiles {
				t.Fatalf("image filters = %#v", imageFilters)
			}
			for _, ext := range []string{"png", "jpg", "jpeg", "gif"} {
				if !slices.Contains(imageFilters[0].Extensions, ext) {
					t.Fatalf("image filter missing extension %q", ext)
				}
			}

			mediaTitle, mediaFilters := mediaDialogSpec(msgs, "")
			if mediaTitle != tc.mediaTitle {
				t.Fatalf("media title = %q, want %q", mediaTitle, tc.mediaTitle)
			}
			names := make([]string, len(mediaFilters))
			for index, filter := range mediaFilters {
				names[index] = filter.Name
			}
			wantNames := []string{tc.mediaLabel, tc.images, tc.videos, tc.audio, tc.allFiles}
			if !slices.Equal(names, wantNames) {
				t.Fatalf("media filter names = %q, want %q", names, wantNames)
			}
			for _, ext := range []string{"png", "jpg", "jpeg", "gif", "mp4", "webm", "wav", "mp3", "ogg", "flac"} {
				if !slices.Contains(mediaFilters[0].Extensions, ext) {
					t.Fatalf("media filter missing extension %q", ext)
				}
			}

			saveSpec := saveDialogSpec(msgs, nil, "clip.mp4")
			if saveSpec.Title != tc.saveTitle || saveSpec.DefaultPath != "clip.mp4" {
				t.Fatalf("save dialog spec = %#v, want title %q", saveSpec, tc.saveTitle)
			}
		})
	}
}
