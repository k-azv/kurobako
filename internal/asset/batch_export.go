package asset

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"syscall"
	"unicode"
	"unicode/utf8"

	"github.com/k-azv/kurobako/internal/platform"
)

const (
	maxExportStemBytes   = 192
	exportCopyChunkBytes = 64 * 1024
	maxExportCollisions  = 10000
)

var linkExportFile = os.Link

// SetBatchExportChunkHook registers an optional per-service callback invoked after each chunk
// is written during batch export (used by tests to synchronize deterministic mid-write cancellation).
func (service *Service) SetBatchExportChunkHook(hook func(tmpPath string, written int64)) {
	if hook == nil {
		service.batchExportChunkHook.Store(nil)
		return
	}
	service.batchExportChunkHook.Store(&hook)
}

var exportStemReplacer = strings.NewReplacer(
	"/", "-", `\`, "-", ":", "-", "*", "-", "?", "-", `"`, "-", "<", "-", ">", "-", "|", "-",
)

var windowsReservedNames = map[string]struct{}{
	"CON": {}, "PRN": {}, "AUX": {}, "NUL": {},
	"COM1": {}, "COM2": {}, "COM3": {}, "COM4": {}, "COM5": {}, "COM6": {}, "COM7": {}, "COM8": {}, "COM9": {},
	"LPT1": {}, "LPT2": {}, "LPT3": {}, "LPT4": {}, "LPT5": {}, "LPT6": {}, "LPT7": {}, "LPT8": {}, "LPT9": {},
}

func (service *Service) CanonicalExtension(kind, mimeType, relativePath string) string {
	if kind == "text" {
		return ".md"
	}
	switch normalizeMediaMIME(mimeType) {
	case "image/png":
		return ".png"
	case "image/jpeg":
		return ".jpg"
	case "image/gif":
		return ".gif"
	case "video/mp4":
		return ".mp4"
	case "video/webm":
		return ".webm"
	case "audio/wav":
		return ".wav"
	case "audio/mpeg":
		return ".mp3"
	case "audio/ogg":
		return ".ogg"
	case "audio/flac":
		return ".flac"
	}
	if ext := strings.ToLower(filepath.Ext(relativePath)); len(ext) > 1 {
		return ext
	}
	switch kind {
	case "image":
		return ".png"
	case "video":
		return ".mp4"
	case "audio":
		return ".wav"
	default:
		return ""
	}
}

func (service *Service) SanitizeExportFileName(baseName, ext, fallbackPrefix string) (stem, normalizedExt string) {
	normalizedExt = strings.ToLower(strings.TrimSpace(ext))
	if normalizedExt != "" && !strings.HasPrefix(normalizedExt, ".") {
		normalizedExt = "." + normalizedExt
	}
	if normalizedExt == "." {
		normalizedExt = ""
	}

	stem = strings.TrimSpace(baseName)
	if normalizedExt != "" && strings.HasSuffix(strings.ToLower(stem), normalizedExt) {
		stem = stem[:len(stem)-len(normalizedExt)]
	}
	stem = strings.Map(func(value rune) rune {
		if value < 0x20 || value == 0x7f || unicode.IsControl(value) {
			return '-'
		}
		return value
	}, stem)
	stem = trimExportStemEdges(exportStemReplacer.Replace(stem))
	if stem != "" {
		head, _, _ := strings.Cut(stem, ".")
		if _, reserved := windowsReservedNames[strings.ToUpper(head)]; reserved {
			stem = "_" + stem
		}
	}
	stem = trimExportStemRight(truncateUTF8Bytes(stem, maxExportStemBytes))
	if stem == "" {
		fallback := strings.TrimSpace(fallbackPrefix)
		if fallback == "" {
			fallback = "file"
		}
		stem = fallback
	}
	return stem, normalizedExt
}

func trimExportStemEdges(value string) string {
	return strings.TrimFunc(value, func(r rune) bool {
		return unicode.IsSpace(r) || r == '.'
	})
}

func trimExportStemRight(value string) string {
	return strings.TrimRightFunc(value, func(r rune) bool {
		return unicode.IsSpace(r) || r == '.'
	})
}

func truncateUTF8Bytes(value string, maxBytes int) string {
	if len(value) <= maxBytes {
		return value
	}
	if maxBytes <= 0 {
		return ""
	}
	for index, r := range value {
		if index+utf8.RuneLen(r) > maxBytes {
			return value[:index]
		}
	}
	return value
}

func (service *Service) ValidateExportTargetDir(targetDir string) (cleanAbs, resolvedDir string, err error) {
	cleanAbs, resolvedDir, err = service.resolveAndGuardExportDir(targetDir)
	if err != nil {
		return "", "", err
	}
	probe, err := os.CreateTemp(resolvedDir, ".kurobako-export-probe-*.tmp")
	if err != nil {
		return "", "", platform.WrapAppError("export_target_not_writable", nil, err)
	}
	probePath := probe.Name()
	closeErr := probe.Close()
	_ = os.Remove(probePath)
	if closeErr != nil {
		return "", "", platform.WrapAppError("export_target_not_writable", nil, closeErr)
	}
	return cleanAbs, resolvedDir, nil
}

func (service *Service) resolveAndGuardExportDir(targetDir string) (cleanAbs, resolvedDir string, err error) {
	if strings.TrimSpace(targetDir) == "" {
		return "", "", platform.NewAppError("export_path_required", nil)
	}
	abs, err := filepath.Abs(targetDir)
	if err != nil {
		return "", "", platform.WrapAppError("export_target_invalid", nil, err)
	}
	cleanAbs = filepath.Clean(abs)
	info, err := os.Stat(cleanAbs)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", "", platform.NewAppError("export_target_not_found", nil)
		}
		return "", "", platform.WrapAppError("export_target_invalid", nil, err)
	}
	if !info.IsDir() {
		return "", "", platform.NewAppError("export_target_invalid", nil)
	}
	resolvedDir, err = filepath.EvalSymlinks(cleanAbs)
	if err != nil {
		return "", "", platform.WrapAppError("export_target_invalid", nil, err)
	}
	if service.media != nil && service.media.Root() != "" {
		absRoot, err := filepath.Abs(service.media.Root())
		if err != nil {
			return "", "", platform.WrapAppError("export_target_invalid", nil, err)
		}
		absRoot = filepath.Clean(absRoot)
		evalRoot, err := filepath.EvalSymlinks(absRoot)
		if err != nil {
			return "", "", platform.WrapAppError("export_target_invalid", nil, err)
		}
		if isPathWithinDir(cleanAbs, absRoot) ||
			isPathWithinDir(cleanAbs, evalRoot) ||
			isPathWithinDir(resolvedDir, absRoot) ||
			isPathWithinDir(resolvedDir, evalRoot) {
			return "", "", platform.NewAppError("export_target_invalid", nil)
		}
	}
	return cleanAbs, resolvedDir, nil
}

func isPathWithinDir(target, root string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return true
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

func (service *Service) MediaPreviewURLs(relativePath, mimeType string, width, height int) (mediaURL, thumbnailURL string) {
	if service.media == nil || relativePath == "" {
		return "", ""
	}
	return service.media.URL(relativePath), service.media.ThumbnailURL(relativePath, mimeType, width, height)
}

func (service *Service) ExportMediaToDirectory(ctx context.Context, relativePath, targetDir, baseName, ext, fallbackPrefix string) (fileName, filePath string, err error) {
	if err = ctx.Err(); err != nil {
		return "", "", exportCancelled(err)
	}
	_, resolvedDir, err := service.resolveAndGuardExportDir(targetDir)
	if err != nil {
		return "", "", err
	}
	cleanRel := cleanExportRelativePath(relativePath)
	if cleanRel == "" || service.media == nil || service.media.Root() == "" {
		return "", "", platform.NewAppError("export_source_missing", nil)
	}
	rootFS, err := os.OpenRoot(service.media.Root())
	if err != nil {
		return "", "", exportFailed(err)
	}
	defer rootFS.Close()
	source, err := rootFS.Open(cleanRel)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", "", platform.NewAppError("export_source_missing", nil)
		}
		return "", "", exportFailed(err)
	}
	defer source.Close()
	info, err := source.Stat()
	if err != nil {
		return "", "", exportFailed(err)
	}
	if !info.Mode().IsRegular() {
		return "", "", platform.NewAppError("export_source_missing", nil)
	}
	stem, normalizedExt := service.SanitizeExportFileName(baseName, ext, fallbackPrefix)
	writeFromStart := func(writeCtx context.Context, dst *os.File, onChunk func(int64)) error {
		if _, err := source.Seek(0, io.SeekStart); err != nil {
			return exportFailed(err)
		}
		return copyCancellable(writeCtx, dst, source, info.Size(), onChunk)
	}
	return service.writeExportFileToDirectory(ctx, resolvedDir, stem, normalizedExt, info.Size(), writeFromStart)
}

func (service *Service) ExportTextToDirectory(ctx context.Context, body, targetDir, baseName string) (fileName, filePath string, err error) {
	if err = ctx.Err(); err != nil {
		return "", "", exportCancelled(err)
	}
	_, resolvedDir, err := service.resolveAndGuardExportDir(targetDir)
	if err != nil {
		return "", "", err
	}
	data := []byte(body)
	stem, normalizedExt := service.SanitizeExportFileName(baseName, ".md", "text")
	writeFromStart := func(writeCtx context.Context, dst *os.File, onChunk func(int64)) error {
		return copyCancellable(writeCtx, dst, bytes.NewReader(data), int64(len(data)), onChunk)
	}
	return service.writeExportFileToDirectory(ctx, resolvedDir, stem, normalizedExt, int64(len(data)), writeFromStart)
}

func (service *Service) writeExportFileToDirectory(
	ctx context.Context,
	resolvedDir, stem, normalizedExt string,
	expectedSize int64,
	writeContent func(context.Context, *os.File, func(int64)) error,
) (fileName, filePath string, err error) {
	if err = ctx.Err(); err != nil {
		return "", "", exportCancelled(err)
	}
	tmp, err := os.CreateTemp(resolvedDir, ".kurobako-export-*.tmp")
	if err != nil {
		return "", "", platform.WrapAppError("export_target_not_writable", nil, err)
	}
	tmpPath := tmp.Name()
	defer func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}()
	var onChunk func(int64)
	if hook := service.batchExportChunkHook.Load(); hook != nil && *hook != nil {
		fn := *hook
		onChunk = func(written int64) { fn(tmpPath, written) }
	}
	if err = writeContent(ctx, tmp, onChunk); err != nil {
		return "", "", err
	}
	_ = tmp.Chmod(0o644)
	if err = tmp.Sync(); err != nil {
		return "", "", exportFailed(err)
	}
	if err = tmp.Close(); err != nil {
		return "", "", exportFailed(err)
	}
	if err = verifyFileSize(tmpPath, expectedSize); err != nil {
		return "", "", err
	}

	attempt := 1
	for ; attempt <= maxExportCollisions; attempt++ {
		if err = ctx.Err(); err != nil {
			return "", "", exportCancelled(err)
		}
		candidateName := formatExportCandidateName(stem, normalizedExt, attempt)
		candidatePath := filepath.Join(resolvedDir, candidateName)
		linkErr := linkExportFile(tmpPath, candidatePath)
		if linkErr == nil {
			return candidateName, candidatePath, nil
		}
		if errors.Is(linkErr, fs.ErrExist) {
			continue
		}
		// 在 exFAT/FAT/SMB 或禁硬链目录中 os.Link 会返回不支持错误；移除以下 O_CREATE|O_EXCL 回退会导致这些目录一律上报 export_failed 而无法落盘
		// 守卫测试：internal/asset/batch_export_internal_test.go 的 TestExportFallsBackToExclusiveCreateWhenHardLinkUnsupported
		if isHardLinkUnsupported(linkErr) {
			break
		}
		return "", "", exportFailed(linkErr)
	}
	if attempt > maxExportCollisions {
		return "", "", exportFailed(errors.New("too many filename collisions"))
	}

	for ; attempt <= maxExportCollisions; attempt++ {
		if err = ctx.Err(); err != nil {
			return "", "", exportCancelled(err)
		}
		candidateName := formatExportCandidateName(stem, normalizedExt, attempt)
		candidatePath := filepath.Join(resolvedDir, candidateName)
		dst, openErr := os.OpenFile(candidatePath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if errors.Is(openErr, fs.ErrExist) {
			continue
		}
		if openErr != nil {
			return "", "", exportFailed(openErr)
		}
		var fallbackChunk func(int64)
		if hook := service.batchExportChunkHook.Load(); hook != nil && *hook != nil {
			fn := *hook
			fallbackChunk = func(written int64) { fn(candidatePath, written) }
		}
		keepCandidate := false
		writeErr := func() error {
			closed := false
			defer func() {
				if !closed {
					_ = dst.Close()
				}
				if !keepCandidate {
					_ = os.Remove(candidatePath)
				}
			}()
			if err := writeContent(ctx, dst, fallbackChunk); err != nil {
				return err
			}
			if err := dst.Sync(); err != nil {
				return exportFailed(err)
			}
			closed = true
			if err := dst.Close(); err != nil {
				return exportFailed(err)
			}
			if err := verifyFileSize(candidatePath, expectedSize); err != nil {
				return err
			}
			keepCandidate = true
			return nil
		}()
		if writeErr != nil {
			return "", "", writeErr
		}
		return candidateName, candidatePath, nil
	}
	return "", "", exportFailed(errors.New("too many filename collisions"))
}

func formatExportCandidateName(stem, normalizedExt string, attempt int) string {
	if attempt <= 1 {
		return stem + normalizedExt
	}
	return fmt.Sprintf("%s (%d)%s", stem, attempt, normalizedExt)
}

func copyCancellable(ctx context.Context, dst io.Writer, src io.Reader, expectedSize int64, onChunk func(written int64)) error {
	buf := make([]byte, exportCopyChunkBytes)
	var total int64
	for {
		if err := ctx.Err(); err != nil {
			return exportCancelled(err)
		}
		n, readErr := src.Read(buf)
		if n > 0 {
			if err := ctx.Err(); err != nil {
				return exportCancelled(err)
			}
			written, writeErr := dst.Write(buf[:n])
			if writeErr != nil {
				return exportFailed(writeErr)
			}
			if written != n {
				return exportFailed(io.ErrShortWrite)
			}
			total += int64(written)
			if onChunk != nil {
				onChunk(total)
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return exportFailed(readErr)
		}
	}
	if total != expectedSize {
		return exportFailed(nil)
	}
	return nil
}

func verifyFileSize(filePath string, expectedSize int64) error {
	info, err := os.Stat(filePath)
	if err != nil {
		return exportFailed(err)
	}
	if info.Size() != expectedSize {
		return exportFailed(nil)
	}
	return nil
}

func exportCancelled(cause error) error {
	return platform.WrapAppError("export_cancelled", nil, cause)
}

func isHardLinkUnsupported(err error) bool {
	return errors.Is(err, syscall.EPERM) ||
		errors.Is(err, syscall.ENOTSUP) ||
		errors.Is(err, syscall.EOPNOTSUPP) ||
		errors.Is(err, syscall.EXDEV) ||
		errors.Is(err, syscall.ENOSYS)
}

func cleanExportRelativePath(relativePath string) string {
	relativePath = filepath.ToSlash(relativePath)
	if relativePath == "" ||
		relativePath == "." ||
		path.IsAbs(relativePath) ||
		strings.HasPrefix(relativePath, "../") ||
		strings.Contains(relativePath, "/../") ||
		strings.Contains(relativePath, "\\") ||
		strings.ContainsRune(relativePath, 0) ||
		path.Clean(relativePath) != relativePath {
		return ""
	}
	return relativePath
}
