package main

import (
	"slices"
	"testing"
)

func TestMediaDialogSpec(t *testing.T) {
	t.Parallel()

	imageTitle, imageFilters := mediaDialogSpec("image")
	if imageTitle != "选择图片" {
		t.Fatalf("image title = %q, want 选择图片", imageTitle)
	}
	if len(imageFilters) != 2 || imageFilters[0].Name != "图片" || imageFilters[1].Name != "所有文件" {
		t.Fatalf("image filters = %#v", imageFilters)
	}
	for _, ext := range []string{"png", "jpg", "jpeg", "gif"} {
		if !slices.Contains(imageFilters[0].Extensions, ext) {
			t.Fatalf("image filter missing extension %q", ext)
		}
	}

	mediaTitle, mediaFilters := mediaDialogSpec("")
	if mediaTitle != "选择媒体" {
		t.Fatalf("media title = %q, want 选择媒体", mediaTitle)
	}
	if len(mediaFilters) != 5 || mediaFilters[0].Name != "媒体文件" || mediaFilters[4].Name != "所有文件" {
		t.Fatalf("media filters = %#v", mediaFilters)
	}
	for _, ext := range []string{"png", "jpg", "jpeg", "gif", "mp4", "webm", "wav", "mp3", "ogg", "flac"} {
		if !slices.Contains(mediaFilters[0].Extensions, ext) {
			t.Fatalf("media filter missing extension %q", ext)
		}
	}
}
