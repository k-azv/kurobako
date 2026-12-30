package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/transfer"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/locales"
)

func TestMediaDialogSpec(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		tag, imageTitle, imageFilter, audioTitle, allFiles, mediaTitle, mediaLabel, images, videos, audio, saveTitle string
	}{
		{
			tag: "en", imageTitle: "Choose Image", imageFilter: "Images", audioTitle: "Choose Audio", allFiles: "All Files",
			mediaTitle: "Choose Media", mediaLabel: "Media Files", images: "Images", videos: "Videos", audio: "Audio",
			saveTitle: "Save Media",
		},
		{
			tag: "zh-Hans", imageTitle: "选择图片", imageFilter: "图片", audioTitle: "选择音频", allFiles: "所有文件",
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

			audioTitle, audioFilters := mediaDialogSpec(msgs, "audio")
			if audioTitle != tc.audioTitle {
				t.Fatalf("audio title = %q, want %q", audioTitle, tc.audioTitle)
			}
			if len(audioFilters) != 2 || audioFilters[0].Name != tc.audio || audioFilters[1].Name != tc.allFiles {
				t.Fatalf("audio filters = %#v", audioFilters)
			}
			if !slices.Equal(audioFilters[0].Extensions, []string{"wav", "mp3", "ogg", "flac"}) {
				t.Fatalf("audio filter extensions = %v", audioFilters[0].Extensions)
			}
			if !slices.Equal(audioFilters[0].MIMETypes, []string{"audio/wav", "audio/mpeg", "audio/ogg", "audio/flac"}) {
				t.Fatalf("audio filter mime types = %v", audioFilters[0].MIMETypes)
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

func decodeDataURLImage(t *testing.T, dataURL, wantPrefix string) image.Config {
	t.Helper()
	if !strings.HasPrefix(dataURL, wantPrefix) {
		t.Fatalf("thumbnail URL prefix = %q, want %q", dataURL[:min(len(dataURL), 40)], wantPrefix)
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(dataURL, wantPrefix))
	if err != nil {
		t.Fatalf("decode base64 thumbnail: %v", err)
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("decode thumbnail image config: %v", err)
	}
	return cfg
}

func TestBuildChosenLocalMediaThumbnails(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()

	// 大尺寸不透明 PNG 等比缩放到最长边 320px 并编码为轻量 JPEG Data URL
	opaquePath := filepath.Join(dir, "opaque.png")
	opaqueImg := image.NewRGBA(image.Rect(0, 0, 640, 400))
	for y := range 400 {
		for x := range 640 {
			opaqueImg.SetRGBA(x, y, color.RGBA{R: 48, G: 120, B: 200, A: 255})
		}
	}
	var opaqueBuf bytes.Buffer
	if err := png.Encode(&opaqueBuf, opaqueImg); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(opaquePath, opaqueBuf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	opaque := buildChosenLocalMedia(ctx, opaquePath)
	if opaque.Kind != "image" || opaque.MIMEType != "image/png" || opaque.Name != "opaque.png" {
		t.Fatalf("opaque metadata = %+v", opaque)
	}
	opaqueCfg := decodeDataURLImage(t, opaque.ThumbnailURL, "data:image/jpeg;base64,")
	if opaqueCfg.Width != 320 || opaqueCfg.Height != 200 {
		t.Fatalf("opaque thumbnail size = %dx%d, want 320x200", opaqueCfg.Width, opaqueCfg.Height)
	}

	// 带透明通道 PNG 保留 PNG Data URL 并等比缩放到 320px
	alphaPath := filepath.Join(dir, "alpha.png")
	alphaImg := image.NewNRGBA(image.Rect(0, 0, 400, 640))
	alphaImg.SetNRGBA(10, 10, color.NRGBA{R: 255, G: 0, B: 0, A: 128})
	var alphaBuf bytes.Buffer
	if err := png.Encode(&alphaBuf, alphaImg); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(alphaPath, alphaBuf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	alpha := buildChosenLocalMedia(ctx, alphaPath)
	alphaCfg := decodeDataURLImage(t, alpha.ThumbnailURL, "data:image/png;base64,")
	if alphaCfg.Width != 200 || alphaCfg.Height != 320 {
		t.Fatalf("alpha thumbnail size = %dx%d, want 200x320", alphaCfg.Width, alphaCfg.Height)
	}

	// 小尺寸 GIF 不放大，仍生成可用 Data URL
	gifPath := filepath.Join(dir, "small.gif")
	pal := image.NewPaletted(image.Rect(0, 0, 80, 40), color.Palette{color.RGBA{R: 90, G: 180, B: 120, A: 255}})
	var gifBuf bytes.Buffer
	if err := gif.Encode(&gifBuf, pal, nil); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(gifPath, gifBuf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	smallGif := buildChosenLocalMedia(ctx, gifPath)
	if smallGif.Kind != "image" || smallGif.MIMEType != "image/gif" {
		t.Fatalf("gif metadata = %+v", smallGif)
	}
	gifCfg := decodeDataURLImage(t, smallGif.ThumbnailURL, "data:image/jpeg;base64,")
	if gifCfg.Width != 80 || gifCfg.Height != 40 {
		t.Fatalf("small gif thumbnail size = %dx%d, want 80x40", gifCfg.Width, gifCfg.Height)
	}

	// 大尺寸 JPEG 同样缩放至 320px
	jpgPath := filepath.Join(dir, "photo.jpg")
	var jpgBuf bytes.Buffer
	if err := jpeg.Encode(&jpgBuf, opaqueImg, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(jpgPath, jpgBuf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	jpg := buildChosenLocalMedia(ctx, jpgPath)
	jpgCfg := decodeDataURLImage(t, jpg.ThumbnailURL, "data:image/jpeg;base64,")
	if jpgCfg.Width != 320 || jpgCfg.Height != 200 {
		t.Fatalf("jpeg thumbnail size = %dx%d, want 320x200", jpgCfg.Width, jpgCfg.Height)
	}

	// 音频不生成缩略图
	wavPath := filepath.Join(dir, "voice.wav")
	if err := os.WriteFile(wavPath, []byte("RIFF"), 0o600); err != nil {
		t.Fatal(err)
	}
	audio := buildChosenLocalMedia(ctx, wavPath)
	if audio.Kind != "audio" || audio.MIMEType != "audio/wav" || audio.ThumbnailURL != "" {
		t.Fatalf("audio result = %+v, want kind=audio mime=audio/wav empty thumbnail", audio)
	}

	// 损坏图片静默降级为无缩略图而不丢弃路径元数据
	corruptPath := filepath.Join(dir, "broken.png")
	if err := os.WriteFile(corruptPath, []byte("not an image"), 0o600); err != nil {
		t.Fatal(err)
	}
	corrupt := buildChosenLocalMedia(ctx, corruptPath)
	if corrupt.Path != corruptPath || corrupt.Kind != "image" || corrupt.ThumbnailURL != "" {
		t.Fatalf("corrupt image result = %+v", corrupt)
	}

	// 视频通过 FFmpeg 内存管道提取首帧缩略图且源目录无临时文件残留（Windows FD 视频缩略图待补齐，见 TODO.md）
	if runtime.GOOS != "windows" {
		if _, err := exec.LookPath("ffmpeg"); err == nil {
			videoDir := t.TempDir()
			videoPath := filepath.Join(videoDir, "clip.mp4")
			if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=640x360:rate=10", "-t", "0.2", "-c:v", "mpeg4", videoPath).CombinedOutput(); err != nil {
				t.Fatalf("ffmpeg sample mp4: %v: %s", err, out)
			}
			video := buildChosenLocalMedia(ctx, videoPath)
			if video.Kind != "video" || video.MIMEType != "video/mp4" {
				t.Fatalf("video metadata = %+v", video)
			}
			videoCfg := decodeDataURLImage(t, video.ThumbnailURL, "data:image/jpeg;base64,")
			if max(videoCfg.Width, videoCfg.Height) > designSheetPreviewMaxEdge || videoCfg.Width != 320 || videoCfg.Height != 180 {
				t.Fatalf("video thumbnail size = %dx%d, want 320x180", videoCfg.Width, videoCfg.Height)
			}
			entries, err := os.ReadDir(videoDir)
			if err != nil {
				t.Fatal(err)
			}
			if len(entries) != 1 || entries[0].Name() != "clip.mp4" {
				t.Fatalf("unexpected leftover files in video dir: %v", entries)
			}
		}
	}
}
