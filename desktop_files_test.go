package main

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/transfer"
	"github.com/k-azv/kurobako/internal/platform"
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

func TestExportDirectoryDialogSpecAndOpenWhitelist(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		tag, wantTitle string
	}{
		{tag: "en", wantTitle: "Choose Export Folder"},
		{tag: "zh-Hans", wantTitle: "选择导出文件夹"},
	} {
		spec := exportDirectoryDialogSpec(locales.In(tc.tag), nil)
		if spec.Title != tc.wantTitle || !spec.Directory {
			t.Fatalf("%s export dir spec = %#v, want title %q with Directory=true", tc.tag, spec, tc.wantTitle)
		}
	}

	assertCode := func(t *testing.T, err error, want string) {
		t.Helper()
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != want {
			t.Fatalf("err = %v, want AppError code %q", err, want)
		}
	}

	ctx := context.Background()
	var opened []string
	files := &desktopFiles{openPath: func(dir string) error {
		opened = append(opened, dir)
		return nil
	}}

	unregistered := t.TempDir()
	assertCode(t, files.OpenExportDirectory(ctx, unregistered), "export_directory_forbidden")
	assertCode(t, files.OpenExportDirectory(ctx, ""), "export_directory_forbidden")

	// 注册并放行真实目录
	trusted := t.TempDir()
	files.registerTrustedExportDir(trusted)
	if err := files.OpenExportDirectory(ctx, trusted); err != nil {
		t.Fatalf("trusted dir rejected: %v", err)
	}
	wantEval, _ := filepath.EvalSymlinks(trusted)
	if !slices.Equal(opened, []string{wantEval}) {
		t.Fatalf("opened = %v, want [%q]", opened, wantEval)
	}

	// 已注册目录被删除后返回 export_directory_missing
	removed := t.TempDir()
	files.registerTrustedExportDir(removed)
	if err := os.RemoveAll(removed); err != nil {
		t.Fatal(err)
	}
	assertCode(t, files.OpenExportDirectory(ctx, removed), "export_directory_missing")

	// 软链被替换为非受信任目标后 fail-closed 拒绝
	realTarget := t.TempDir()
	swappedTarget := t.TempDir()
	linkPath := filepath.Join(t.TempDir(), "export-link")
	if err := os.Symlink(realTarget, linkPath); err != nil {
		t.Fatal(err)
	}
	files.registerTrustedExportDir(linkPath)
	if err := os.Remove(linkPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(swappedTarget, linkPath); err != nil {
		t.Fatal(err)
	}
	assertCode(t, files.OpenExportDirectory(ctx, linkPath), "export_directory_forbidden")

	// 有界白名单（上限 32）：超出上限时最早登记的目录应被淘汰
	bounded := &desktopFiles{openPath: func(dir string) error {
		opened = append(opened, dir)
		return nil
	}}
	dirs := make([]string, 33)
	for i := range dirs {
		dirs[i] = t.TempDir()
		bounded.registerTrustedExportDir(dirs[i])
	}
	assertCode(t, bounded.OpenExportDirectory(ctx, dirs[0]), "export_directory_forbidden")
	if err := bounded.OpenExportDirectory(ctx, dirs[32]); err != nil {
		t.Fatalf("latest trusted dir rejected: %v", err)
	}
}

type fakeClipboardBackend struct {
	data      transfer.Data
	concealed bool
	hasOnRel  bool
	writeErr  error
}

func (c *fakeClipboardBackend) Write(data transfer.Data, options ...mygo.ClipboardOptions) error {
	if c.writeErr != nil {
		return c.writeErr
	}
	c.data = data.Snapshot()
	c.concealed = false
	c.hasOnRel = false
	if len(options) == 1 {
		c.concealed = options[0].Concealed
		c.hasOnRel = options[0].OnRelease != nil
	}
	return nil
}

func (c *fakeClipboardBackend) ReadFormat(format transfer.Format) ([]byte, error) {
	return c.data.Read(format)
}

func TestCanvasClipboardTokenCustomMIMEAndOverwrite(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fake := &fakeClipboardBackend{}
	files := &desktopFiles{clipboard: fake}

	// 初始为空返回空字符串而非错误
	if tok, err := files.ReadCanvasClipboardToken(ctx); err != nil || tok != "" {
		t.Fatalf("empty ReadCanvasClipboardToken = (%q, %v), want (\"\", nil)", tok, err)
	}

	// 写入仅提供专属自定义 MIME，不提供 text/plain 或 image/*，携带 Concealed=true，不挂载 OnRelease
	if err := files.writeCanvasClipboardToken("tok-123"); err != nil {
		t.Fatalf("writeCanvasClipboardToken: %v", err)
	}
	formats := fake.data.Formats()
	if !slices.Equal(formats, []transfer.Format{canvasClipboardFormat}) {
		t.Fatalf("clipboard formats = %v, want only [%q]", formats, canvasClipboardFormat)
	}
	if !fake.concealed {
		t.Fatal("canvas clipboard write must set Concealed=true")
	}
	if fake.hasOnRel {
		t.Fatal("canvas clipboard write must not rely on OnRelease")
	}
	if tok, err := files.ReadCanvasClipboardToken(ctx); err != nil || tok != "tok-123" {
		t.Fatalf("matched ReadCanvasClipboardToken = (%q, %v), want (\"tok-123\", nil)", tok, err)
	}

	// 外部复制文本覆盖系统剪贴板后，令牌自动失效并返回空字符串
	if err := fake.Write(transfer.TextData("external text")); err != nil {
		t.Fatal(err)
	}
	if tok, err := files.ReadCanvasClipboardToken(ctx); err != nil || tok != "" {
		t.Fatalf("overwritten ReadCanvasClipboardToken = (%q, %v), want (\"\", nil)", tok, err)
	}
}
