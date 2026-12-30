package asset_test

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestCanonicalExtensionAndSanitizeExportFileName(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)

	for _, tc := range []struct {
		name, kind, mime, rel, want string
	}{
		{"text always md", "text", "text/plain", "", ".md"},
		{"png from mime", "image", "image/png", "abc.bin", ".png"},
		{"jpeg alias normalized", "image", "image/jpg", "abc.jpeg", ".jpg"},
		{"gif from mime", "image", "image/gif", "", ".gif"},
		{"mp4 from mime", "video", "video/mp4", "", ".mp4"},
		{"webm from mime", "video", "video/webm", "", ".webm"},
		{"wav alias normalized", "audio", "audio/x-wav", "", ".wav"},
		{"mp3 from mime", "audio", "audio/mpeg", "", ".mp3"},
		{"ogg from mime", "audio", "audio/ogg", "", ".ogg"},
		{"flac alias normalized", "audio", "audio/x-flac", "", ".flac"},
		{"fallback relative ext", "image", "", "abc.WEBP", ".webp"},
		{"fallback kind image", "image", "", "abc", ".png"},
		{"fallback kind video", "video", "", "abc", ".mp4"},
		{"fallback kind audio", "audio", "", "abc", ".wav"},
	} {
		if got := f.service.CanonicalExtension(tc.kind, tc.mime, tc.rel); got != tc.want {
			t.Errorf("%s: CanonicalExtension(%q, %q, %q) = %q, want %q", tc.name, tc.kind, tc.mime, tc.rel, got, tc.want)
		}
	}

	for _, tc := range []struct {
		name, base, ext, fallback, wantStem, wantExt string
	}{
		{"strip matching ext case-insensitive", "hero.PNG", ".png", "image", "hero", ".png"},
		{"preserve non-matching dot", "scene.v1", ".png", "image", "scene.v1", ".png"},
		{"strip matching md ext", "script.MD", ".md", "text", "script", ".md"},
		{"replace illegal and control chars", "a/b\\c:d*e?f\"g<h>i|j\x00k\x1fl\x7fm", ".mp4", "video", "a-b-c-d-e-f-g-h-i-j-k-l-m", ".mp4"},
		{"trim spaces and dots", "  ..shot 1..  ", ".jpg", "image", "shot 1", ".jpg"},
		{"reserved windows name", "CON", ".png", "image", "_CON", ".png"},
		{"reserved windows name with dot and lower case", "lpt9.scene", ".mp4", "video", "_lpt9.scene", ".mp4"},
		{"non-reserved prefix", "CON1", ".png", "image", "CON1", ".png"},
		{"empty after stripping ext", " .png ", ".png", "image", "image", ".png"},
		{"empty falls back to prefix", "   ...  ", ".md", "text", "text", ".md"},
	} {
		stem, ext := f.service.SanitizeExportFileName(tc.base, tc.ext, tc.fallback)
		if stem != tc.wantStem || ext != tc.wantExt {
			t.Errorf("%s: SanitizeExportFileName(%q, %q, %q) = (%q, %q), want (%q, %q)",
				tc.name, tc.base, tc.ext, tc.fallback, stem, ext, tc.wantStem, tc.wantExt)
		}
	}

	// 多字节 UTF-8 截断不得劈裂 rune 且须留足编号与扩展名余量
	longCJK := strings.Repeat("镜", 100) + ".png"
	stem, ext := f.service.SanitizeExportFileName(longCJK, ".png", "image")
	if ext != ".png" || !utf8.ValidString(stem) || len(stem) > 192 || len(stem)+len(" (999999)")+len(ext) > 255 {
		t.Fatalf("long CJK sanitized = (%q len=%d, %q)", stem, len(stem), ext)
	}
	// 截断后尾部不得残留空白或点
	longWithDots := strings.Repeat("a", 190) + " . ." + "bbb"
	stem, _ = f.service.SanitizeExportFileName(longWithDots, ".png", "image")
	if stem != strings.Repeat("a", 190) {
		t.Fatalf("longWithDots stem = %q, want 190 'a's", stem)
	}
	// 保留设备名加 _ 前缀后仍不得突破 192 字节
	longReserved := "CON." + strings.Repeat("x", 220)
	stem, _ = f.service.SanitizeExportFileName(longReserved, ".png", "image")
	if !strings.HasPrefix(stem, "_CON.") || len(stem) > 192 {
		t.Fatalf("longReserved stem = %q (len=%d)", stem, len(stem))
	}
}

func assertAppErrorCode(t *testing.T, err error, wantCode string) {
	t.Helper()
	appErr, ok := platform.AsAppError(err)
	if !ok || appErr.Code != wantCode {
		t.Fatalf("err = %v, want AppError code %q", err, wantCode)
	}
}

func TestValidateExportTargetDir(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)

	_, _, err := f.service.ValidateExportTargetDir("")
	assertAppErrorCode(t, err, "export_path_required")
	_, _, err = f.service.ValidateExportTargetDir("   ")
	assertAppErrorCode(t, err, "export_path_required")

	missingDir := filepath.Join(t.TempDir(), "does-not-exist")
	_, _, err = f.service.ValidateExportTargetDir(missingDir)
	assertAppErrorCode(t, err, "export_target_not_found")

	regularFile := filepath.Join(t.TempDir(), "file.txt")
	if err := os.WriteFile(regularFile, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, _, err = f.service.ValidateExportTargetDir(regularFile)
	assertAppErrorCode(t, err, "export_target_invalid")

	managedSub := filepath.Join(f.media.Root(), "nested")
	if err := os.MkdirAll(managedSub, 0o700); err != nil {
		t.Fatal(err)
	}
	symlinkToManaged := filepath.Join(t.TempDir(), "link-to-media")
	if err := os.Symlink(managedSub, symlinkToManaged); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, dir string
	}{
		{"managed root", f.media.Root()},
		{"managed subdir", managedSub},
		{"symlink to managed subdir", symlinkToManaged},
	} {
		if _, _, err := f.service.ValidateExportTargetDir(tc.dir); err == nil {
			t.Fatalf("%s unexpectedly allowed", tc.name)
		} else {
			assertAppErrorCode(t, err, "export_target_invalid")
		}
	}
	// 受管目录守卫必须在任何写探针之前触发，不得产生临时探针文件
	for _, dir := range []string{f.media.Root(), managedSub} {
		entries, readErr := os.ReadDir(dir)
		if readErr != nil {
			t.Fatal(readErr)
		}
		for _, entry := range entries {
			if strings.Contains(entry.Name(), "kurobako-export") {
				t.Fatalf("managed dir %s polluted with probe file %s", dir, entry.Name())
			}
		}
	}

	validDir := t.TempDir()
	symlinkToValid := filepath.Join(t.TempDir(), "valid-link")
	if err := os.Symlink(validDir, symlinkToValid); err != nil {
		t.Fatal(err)
	}
	cleanAbs, resolvedDir, err := f.service.ValidateExportTargetDir(symlinkToValid)
	if err != nil {
		t.Fatalf("valid symlink dir failed: %v", err)
	}
	wantAbs, _ := filepath.Abs(symlinkToValid)
	wantResolved, _ := filepath.EvalSymlinks(symlinkToValid)
	if cleanAbs != filepath.Clean(wantAbs) || resolvedDir != wantResolved {
		t.Fatalf("ValidateExportTargetDir = (%q, %q), want (%q, %q)", cleanAbs, resolvedDir, wantAbs, wantResolved)
	}
	if entries, _ := os.ReadDir(validDir); len(entries) != 0 {
		t.Fatalf("probe file leaked in valid dir: %v", entries)
	}

	if runtime.GOOS != "windows" && os.Geteuid() != 0 {
		readOnlyDir := filepath.Join(t.TempDir(), "readonly")
		if err := os.MkdirAll(readOnlyDir, 0o500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(readOnlyDir, 0o700) })
		_, _, err = f.service.ValidateExportTargetDir(readOnlyDir)
		assertAppErrorCode(t, err, "export_target_not_writable")
	}
}

func makeSampleMediaBytes(t *testing.T, ext string, ffmpegArgs ...string) []byte {
	t.Helper()
	path := filepath.Join(t.TempDir(), "sample"+ext)
	args := append([]string{"-v", "error"}, ffmpegArgs...)
	args = append(args, path)
	if out, err := exec.Command("ffmpeg", args...).CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg %s: %v\n%s", ext, err, out)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestExportMediaAndTextToDirectoryParityCollisionsAndGuards(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)
	ctx := context.Background()

	pngData := testkit.PNG(6, 5)
	mp4Data := makeSampleMediaBytes(t, ".mp4", "-f", "lavfi", "-i", "color=size=16x16:rate=10", "-t", "0.2", "-c:v", "mpeg4")
	wavData := makeSampleMediaBytes(t, ".wav", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.2")

	for _, item := range []struct {
		rel  string
		data []byte
	}{
		{"img-1.png", pngData},
		{"vid-1.mp4", mp4Data},
		{"aud-1.wav", wavData},
	} {
		if err := os.WriteFile(filepath.Join(f.media.Root(), item.rel), item.data, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	targetDir := t.TempDir()
	if resolved, err := filepath.EvalSymlinks(targetDir); err == nil {
		targetDir = resolved
	}
	// 预先放入外部同名文件，验证绝不静默覆盖或改写
	existingContent := []byte("do-not-overwrite-external-file")
	existingPath := filepath.Join(targetDir, "shot.png")
	if err := os.WriteFile(existingPath, existingContent, 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. 三类媒体与文本 UTF-8 .md 落盘字节一致
	name1, path1, err := f.service.ExportMediaToDirectory(ctx, "img-1.png", targetDir, "shot.png", ".png", "image")
	if err != nil || name1 != "shot (2).png" || path1 != filepath.Join(targetDir, "shot (2).png") {
		t.Fatalf("first image export = (%q, %q, %v)", name1, path1, err)
	}
	name2, path2, err := f.service.ExportMediaToDirectory(ctx, "img-1.png", targetDir, "shot", ".png", "image")
	if err != nil || name2 != "shot (3).png" || path2 != filepath.Join(targetDir, "shot (3).png") {
		t.Fatalf("second image export = (%q, %q, %v)", name2, path2, err)
	}
	if got, _ := os.ReadFile(existingPath); !bytes.Equal(got, existingContent) {
		t.Fatalf("existing file was mutated: %q", got)
	}
	for _, path := range []string{path1, path2} {
		if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, pngData) {
			t.Fatalf("exported png %s mismatch: err=%v", path, err)
		}
	}

	vidName, vidPath, err := f.service.ExportMediaToDirectory(ctx, "vid-1.mp4", targetDir, "clip/a:b", ".mp4", "video")
	if err != nil || vidName != "clip-a-b.mp4" {
		t.Fatalf("video export = (%q, %q, %v)", vidName, vidPath, err)
	}
	if got, err := os.ReadFile(vidPath); err != nil || !bytes.Equal(got, mp4Data) {
		t.Fatalf("exported mp4 mismatch: err=%v", err)
	}

	audName, audPath, err := f.service.ExportMediaToDirectory(ctx, "aud-1.wav", targetDir, "CON", ".wav", "audio")
	if err != nil || audName != "_CON.wav" {
		t.Fatalf("audio export = (%q, %q, %v)", audName, audPath, err)
	}
	if got, err := os.ReadFile(audPath); err != nil || !bytes.Equal(got, wavData) {
		t.Fatalf("exported wav mismatch: err=%v", err)
	}

	script := "# 第一场\n\n角色甲：出发！\r\n"
	mdName, mdPath, err := f.service.ExportTextToDirectory(ctx, script, targetDir, "分镜剧本.MD")
	if err != nil || mdName != "分镜剧本.md" {
		t.Fatalf("text export = (%q, %q, %v)", mdName, mdPath, err)
	}
	if got, err := os.ReadFile(mdPath); err != nil || string(got) != script {
		t.Fatalf("exported md = %q, err=%v", got, err)
	}

	// 2. 缺失源、路径穿越与直接写入受管目录均被拒绝
	_, _, err = f.service.ExportMediaToDirectory(ctx, "missing.png", targetDir, "missing", ".png", "image")
	assertAppErrorCode(t, err, "export_source_missing")
	_, _, err = f.service.ExportMediaToDirectory(ctx, "../outside.png", targetDir, "bad", ".png", "image")
	assertAppErrorCode(t, err, "export_source_missing")
	_, _, err = f.service.ExportMediaToDirectory(ctx, "img-1.png", f.media.Root(), "leak", ".png", "image")
	assertAppErrorCode(t, err, "export_target_invalid")
	_, _, err = f.service.ExportTextToDirectory(ctx, "leak", f.media.Root(), "leak")
	assertAppErrorCode(t, err, "export_target_invalid")

	// 3. 预取消上下文拒绝落盘且不留临时文件
	cancelledDir := t.TempDir()
	cancelledCtx, cancel := context.WithCancel(ctx)
	cancel()
	_, _, err = f.service.ExportMediaToDirectory(cancelledCtx, "img-1.png", cancelledDir, "nope", ".png", "image")
	assertAppErrorCode(t, err, "export_cancelled")
	if entries, _ := os.ReadDir(cancelledDir); len(entries) != 0 {
		t.Fatalf("cancelled export left files: %v", entries)
	}

	mediaURL, thumbURL := f.service.MediaPreviewURLs("img-1.png", "image/png", 6, 5)
	if mediaURL == "" || thumbURL != "" {
		t.Fatalf("small MediaPreviewURLs = (%q, %q), want media URL without thumbnail", mediaURL, thumbURL)
	}
	largeMediaURL, largeThumbURL := f.service.MediaPreviewURLs("img-1.png", "image/png", 1024, 512)
	if largeMediaURL == "" || !strings.Contains(largeThumbURL, "/thumb/") {
		t.Fatalf("large MediaPreviewURLs = (%q, %q), want media and thumbnail URLs", largeMediaURL, largeThumbURL)
	}
	if emptyMedia, emptyThumb := f.service.MediaPreviewURLs("", "image/png", 6, 5); emptyMedia != "" || emptyThumb != "" {
		t.Fatalf("empty MediaPreviewURLs = (%q, %q)", emptyMedia, emptyThumb)
	}
}
