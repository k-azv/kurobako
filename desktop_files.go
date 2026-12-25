package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/transfer"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/locales"
)

const (
	maxTrustedExportDirs      = 32
	designSheetPreviewMaxEdge = 320
	canvasClipboardFormat     = transfer.Format("application/x-kurobako-canvas-clipboard")
)

type ChosenLocalMedia struct {
	Path         string `json:"path"`
	Name         string `json:"name"`
	Kind         string `json:"kind"`
	MIMEType     string `json:"mime_type"`
	ThumbnailURL string `json:"thumbnail_url,omitempty"`
}

type clipboardBackend interface {
	Write(data transfer.Data, options ...mygo.ClipboardOptions) error
	ReadFormat(format transfer.Format) ([]byte, error)
}

type mygoClipboardBackend struct{}

func (mygoClipboardBackend) Write(data transfer.Data, options ...mygo.ClipboardOptions) error {
	return mygo.Clipboard.Write(data, options...)
}

func (mygoClipboardBackend) ReadFormat(format transfer.Format) ([]byte, error) {
	return mygo.Clipboard.ReadFormat(format)
}

type trustedExportDir struct {
	cleanAbs string
	evalDir  string
}

type desktopFiles struct {
	window    *mygo.Window
	openPath  func(string) error
	clipboard clipboardBackend

	mu                sync.Mutex
	trustedExportDirs []trustedExportDir
}

func (files *desktopFiles) clipboardStore() clipboardBackend {
	if files.clipboard != nil {
		return files.clipboard
	}
	return mygoClipboardBackend{}
}

// writeCanvasClipboardToken 保持根包私有，避免生成到 MediaFiles IPC 绑定并被前端伪造系统剪贴板令牌
func (files *desktopFiles) writeCanvasClipboardToken(token string) error {
	data := transfer.New(transfer.NewItem(transfer.Bytes(canvasClipboardFormat, []byte(token))))
	// 仅提供专属自定义 MIME 并请求剪贴板管理器排除历史收录；不依赖 OnRelease 判定外部接管
	return files.clipboardStore().Write(data, mygo.ClipboardOptions{Concealed: true})
}

func (files *desktopFiles) ReadCanvasClipboardToken(ctx context.Context) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", platform.WireError(err)
	}
	raw, err := files.clipboardStore().ReadFormat(canvasClipboardFormat)
	if err != nil {
		// 系统剪贴板为空或已被外部应用写入其他格式时，底层会返回 transfer.ErrFormat；
		// 若将其作为错误向上抛出，粘贴会中断报错而不会判定画布令牌失效并回退到外部媒体粘贴
		// （守卫测试：desktop_files_test.go TestCanvasClipboardTokenCustomMIMEAndOverwrite）
		if errors.Is(err, transfer.ErrFormat) {
			return "", nil
		}
		return "", platform.WireError(err)
	}
	return string(raw), nil
}

func (files *desktopFiles) ReadClipboardMedia(ctx context.Context) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, platform.WireError(err)
	}
	paths, err := mygo.Clipboard.ReadFiles()
	if err == nil && len(paths) > 0 {
		media := make([]string, 0, len(paths))
		for _, path := range paths {
			info, statErr := os.Stat(path)
			if statErr == nil && info.Mode().IsRegular() && isClipboardMediaPath(path) {
				media = append(media, path)
			}
		}
		return media, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, platform.WireError(err)
	}
	image := mygo.Clipboard.ReadImage()
	if len(image) == 0 {
		return []string{}, nil
	}
	file, err := os.CreateTemp("", "kurobako-clipboard-*.png")
	if err != nil {
		return nil, platform.WireError(err)
	}
	path := file.Name()
	if _, err := file.Write(image); err != nil {
		_ = file.Close()
		_ = os.Remove(path)
		return nil, platform.WireError(err)
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(path)
		return nil, platform.WireError(err)
	}
	return []string{path}, nil
}

func isClipboardMediaPath(path string) bool {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".avif", ".bmp", ".flac", ".gif", ".jpeg", ".jpg", ".m4a",
		".mkv", ".mov", ".mp3", ".mp4", ".ogg", ".opus", ".png",
		".wav", ".webm", ".webp":
		return true
	default:
		return false
	}
}

func (files *desktopFiles) ChooseImage(ctx context.Context) (string, error) {
	return files.chooseMedia(ctx, "image")
}

func (files *desktopFiles) ChooseAudio(ctx context.Context) (string, error) {
	return files.chooseMedia(ctx, "audio")
}

func (files *desktopFiles) ChooseMedia(ctx context.Context) (string, error) {
	return files.chooseMedia(ctx, "")
}

func (files *desktopFiles) ChooseDesignSheetMedia(ctx context.Context) (ChosenLocalMedia, error) {
	path, err := files.chooseMedia(ctx, "")
	if err != nil || path == "" {
		return ChosenLocalMedia{}, err
	}
	return buildChosenLocalMedia(ctx, path), nil
}

// buildChosenLocalMedia 保持根包私有，确保缩略图预览仅作用于原生文件对话框当次返回路径，不暴露任意路径读取 IPC
func buildChosenLocalMedia(ctx context.Context, path string) ChosenLocalMedia {
	kind, mimeType := classifyLocalMediaFile(path)
	chosen := ChosenLocalMedia{
		Path:     path,
		Name:     filepath.Base(path),
		Kind:     kind,
		MIMEType: mimeType,
	}
	if thumbURL, err := platform.BuildLocalMediaThumbnailDataURL(ctx, path, kind, designSheetPreviewMaxEdge); err == nil {
		chosen.ThumbnailURL = thumbURL
	}
	return chosen
}

func classifyLocalMediaFile(path string) (kind, mimeType string) {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".png":
		return "image", "image/png"
	case ".jpg", ".jpeg":
		return "image", "image/jpeg"
	case ".gif":
		return "image", "image/gif"
	case ".webp":
		return "image", "image/webp"
	case ".avif":
		return "image", "image/avif"
	case ".bmp":
		return "image", "image/bmp"
	case ".mp4":
		return "video", "video/mp4"
	case ".webm":
		return "video", "video/webm"
	case ".mov":
		return "video", "video/quicktime"
	case ".mkv":
		return "video", "video/x-matroska"
	case ".wav":
		return "audio", "audio/wav"
	case ".mp3":
		return "audio", "audio/mpeg"
	case ".ogg":
		return "audio", "audio/ogg"
	case ".flac":
		return "audio", "audio/flac"
	case ".m4a":
		return "audio", "audio/mp4"
	case ".opus":
		return "audio", "audio/opus"
	default:
		return "image", ""
	}
}

func (files *desktopFiles) chooseMedia(ctx context.Context, kind string) (string, error) {
	title, filters := mediaDialogSpec(appMessages(), kind)
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:  files.window,
		Title:   title,
		Filters: filters,
	})
	if err != nil {
		return "", platform.WireError(err)
	}
	if err := ctx.Err(); err != nil {
		return "", platform.WireError(err)
	}
	if len(paths) == 0 {
		return "", nil
	}
	return paths[0], nil
}

func (files *desktopFiles) ChooseExportPath(ctx context.Context, suggestedName string) (string, error) {
	suggestedName = filepath.Base(strings.TrimSpace(suggestedName))
	if suggestedName == "" || suggestedName == "." {
		suggestedName = "image.png"
	}
	path, err := mygo.Dialog.Save(saveDialogSpec(appMessages(), files.window, suggestedName))
	if err != nil {
		return "", platform.WireError(err)
	}
	if err := ctx.Err(); err != nil {
		return "", platform.WireError(err)
	}
	return path, nil
}

func saveDialogSpec(msgs locales.Messages, parent *mygo.Window, defaultPath string) mygo.SaveDialogOptions {
	return mygo.SaveDialogOptions{
		Parent:      parent,
		Title:       msgs.ShellFileDialogSaveMedia(),
		DefaultPath: defaultPath,
	}
}

func exportDirectoryDialogSpec(msgs locales.Messages, parent *mygo.Window) mygo.OpenDialogOptions {
	return mygo.OpenDialogOptions{
		Parent:    parent,
		Title:     msgs.ShellFileDialogChooseExportDirectory(),
		Directory: true,
	}
}

func (files *desktopFiles) ChooseExportDirectory(ctx context.Context) (string, error) {
	paths, err := mygo.Dialog.Open(exportDirectoryDialogSpec(appMessages(), files.window))
	if err != nil {
		return "", platform.WireError(err)
	}
	if err := ctx.Err(); err != nil {
		return "", platform.WireError(err)
	}
	if len(paths) == 0 {
		return "", nil
	}
	return paths[0], nil
}

// registerTrustedExportDir 保持根包私有，避免生成到 MediaFiles IPC 绑定并被前端任意登记路径
func (files *desktopFiles) registerTrustedExportDir(dir string) {
	if strings.TrimSpace(dir) == "" {
		return
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return
	}
	cleanAbs := filepath.Clean(abs)
	evalDir, err := filepath.EvalSymlinks(cleanAbs)
	if err != nil {
		return
	}
	files.mu.Lock()
	defer files.mu.Unlock()
	filtered := files.trustedExportDirs[:0]
	for _, entry := range files.trustedExportDirs {
		if entry.cleanAbs == cleanAbs {
			continue
		}
		filtered = append(filtered, entry)
	}
	files.trustedExportDirs = append(filtered, trustedExportDir{cleanAbs: cleanAbs, evalDir: evalDir})
	if len(files.trustedExportDirs) > maxTrustedExportDirs {
		excess := len(files.trustedExportDirs) - maxTrustedExportDirs
		files.trustedExportDirs = append([]trustedExportDir(nil), files.trustedExportDirs[excess:]...)
	}
}

func (files *desktopFiles) OpenExportDirectory(ctx context.Context, dirPath string) error {
	if err := ctx.Err(); err != nil {
		return platform.WireError(err)
	}
	if strings.TrimSpace(dirPath) == "" {
		return platform.WireError(platform.NewAppError("export_directory_forbidden", nil))
	}
	abs, err := filepath.Abs(dirPath)
	if err != nil {
		return platform.WireError(platform.NewAppError("export_directory_forbidden", nil))
	}
	cleanAbs := filepath.Clean(abs)
	files.mu.Lock()
	var matched *trustedExportDir
	for index := len(files.trustedExportDirs) - 1; index >= 0; index-- {
		entry := files.trustedExportDirs[index]
		if entry.cleanAbs == cleanAbs || entry.evalDir == cleanAbs {
			copied := entry
			matched = &copied
			break
		}
	}
	files.mu.Unlock()
	if matched == nil {
		return platform.WireError(platform.NewAppError("export_directory_forbidden", nil))
	}
	info, err := os.Stat(cleanAbs)
	if err != nil || !info.IsDir() {
		return platform.WireError(platform.NewAppError("export_directory_missing", nil))
	}
	currentEval, err := filepath.EvalSymlinks(cleanAbs)
	if err != nil || currentEval != matched.evalDir {
		return platform.WireError(platform.NewAppError("export_directory_forbidden", nil))
	}
	if files.openPath == nil {
		return platform.WireError(platform.NewAppError("export_directory_forbidden", nil))
	}
	return platform.WireError(files.openPath(currentEval))
}

func mediaDialogSpec(msgs locales.Messages, kind string) (string, []mygo.FileFilter) {
	switch kind {
	case "image":
		return msgs.ShellFileDialogChooseImage(), imageDialogFilters(msgs)
	case "audio":
		return msgs.ShellFileDialogChooseAudio(), audioDialogFilters(msgs)
	default:
		return msgs.ShellFileDialogChooseMedia(), mediaDialogFilters(msgs)
	}
}

func audioFileFilter(msgs locales.Messages) mygo.FileFilter {
	return mygo.FileFilter{
		Name:       msgs.ShellFileFilterAudio(),
		Extensions: []string{"wav", "mp3", "ogg", "flac"},
		MIMETypes:  []string{"audio/wav", "audio/mpeg", "audio/ogg", "audio/flac"},
	}
}

func audioDialogFilters(msgs locales.Messages) []mygo.FileFilter {
	return []mygo.FileFilter{
		audioFileFilter(msgs),
		{
			Name:       msgs.ShellFileFilterAllFiles(),
			Extensions: []string{"*"},
		},
	}
}

func imageDialogFilters(msgs locales.Messages) []mygo.FileFilter {
	return []mygo.FileFilter{
		{
			Name:       msgs.ShellFileFilterImages(),
			Extensions: []string{"png", "jpg", "jpeg", "gif"},
			MIMETypes:  []string{"image/png", "image/jpeg", "image/gif"},
		},
		{
			Name:       msgs.ShellFileFilterAllFiles(),
			Extensions: []string{"*"},
		},
	}
}

func mediaDialogFilters(msgs locales.Messages) []mygo.FileFilter {
	return []mygo.FileFilter{
		{
			Name:       msgs.ShellFileFilterMedia(),
			Extensions: []string{"png", "jpg", "jpeg", "gif", "mp4", "webm", "wav", "mp3", "ogg", "flac"},
			MIMETypes: []string{
				"image/png", "image/jpeg", "image/gif",
				"video/mp4", "video/webm",
				"audio/wav", "audio/mpeg", "audio/ogg", "audio/flac",
			},
		},
		{
			Name:       msgs.ShellFileFilterImages(),
			Extensions: []string{"png", "jpg", "jpeg", "gif"},
			MIMETypes:  []string{"image/png", "image/jpeg", "image/gif"},
		},
		{
			Name:       msgs.ShellFileFilterVideos(),
			Extensions: []string{"mp4", "webm"},
			MIMETypes:  []string{"video/mp4", "video/webm"},
		},
		audioFileFilter(msgs),
		{
			Name:       msgs.ShellFileFilterAllFiles(),
			Extensions: []string{"*"},
		},
	}
}
