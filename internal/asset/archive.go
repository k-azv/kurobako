package asset

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

func (service *Service) ImportImageFile(ctx context.Context, projectID, sourcePath string) (Asset, error) {
	source, err := os.Open(sourcePath)
	if err != nil {
		return Asset{}, fmt.Errorf("asset: open image: %w", err)
	}
	defer source.Close()
	return service.importMedia(ctx, projectID, filepath.Base(sourcePath), "", source, "image")
}

func (service *Service) ImportAudioFile(ctx context.Context, projectID, sourcePath string) (Asset, error) {
	source, err := os.Open(sourcePath)
	if err != nil {
		return Asset{}, fmt.Errorf("asset: open audio: %w", err)
	}
	defer source.Close()
	return service.importMedia(ctx, projectID, filepath.Base(sourcePath), "", source, "audio")
}

func (service *Service) ImportMediaFile(ctx context.Context, projectID, sourcePath string) (Asset, error) {
	source, err := os.Open(sourcePath)
	if err != nil {
		return Asset{}, err
	}
	defer source.Close()
	return service.importMedia(ctx, projectID, filepath.Base(sourcePath), "", source, "")
}

func (service *Service) ImageUploadURL(origin string) string {
	return service.media.UploadURL(origin)
}

func MediaUploadHandler(service *Service) http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		query := request.URL.Query()
		var (
			record Asset
			err    error
		)
		if assetID := query.Get("asset_id"); assetID != "" {
			record, err = service.CompletePendingUpload(request.Context(), assetID, query.Get("name"), request.Header.Get("Content-Type"), request.Body)
		} else {
			record, err = service.importMedia(request.Context(), query.Get("project_id"), query.Get("name"), request.Header.Get("Content-Type"), request.Body, "")
		}
		if err != nil {
			status := http.StatusBadRequest
			if errors.Is(err, ErrUploadInProgress) {
				status = http.StatusConflict
			}
			http.Error(response, platform.EncodeAppError(err), status)
			return
		}
		response.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(response).Encode(record)
	})
}

// 返回 nil 后调用方接管 managedPath 及 releaseProtection：事务提交后调用 releaseProtection，失败时须先删文件再释放保护
func (service *Service) archiveBlob(ctx context.Context, fileName, declaredMIME string, source io.Reader, requiredKind string) (blob Blob, managedPath string, releaseProtection func(), err error) {
	return service.archiveBlobForPending(ctx, fileName, declaredMIME, source, requiredKind, "")
}

func (service *Service) archiveBlobForPending(ctx context.Context, fileName, declaredMIME string, source io.Reader, requiredKind, pendingAssetID string) (blob Blob, managedPath string, releaseProtection func(), err error) {
	if err = ctx.Err(); err != nil {
		return Blob{}, "", nil, err
	}
	blobID := rand.Text()
	isPending := pendingAssetID != ""
	guardKey := pendingAssetID
	if !isPending {
		guardKey = blobID
		service.registerArchive(guardKey)
		releaseProtection = func() {
			service.unregisterArchive(guardKey)
		}
	}
	temporaryPath := filepath.Join(service.media.Root(), "import-"+blobID+".tmp")
	// 先登记活跃临时路径再创建磁盘文件，消除创建与追踪之间被并发 CleanupIncompleteArchives 误删的窗口
	service.trackProtectedPath(guardKey, isPending, temporaryPath)
	temporary, err := os.OpenFile(temporaryPath, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		if releaseProtection != nil {
			releaseProtection()
		}
		return Blob{}, "", nil, fmt.Errorf("asset: create temporary media: %w", err)
	}
	defer func() {
		_ = temporary.Close()
		if err != nil {
			_ = os.Remove(temporaryPath)
			if managedPath != "" {
				_ = os.Remove(managedPath)
			}
			if releaseProtection != nil {
				releaseProtection()
			}
		}
	}()

	size, err := io.Copy(temporary, source)
	if err != nil {
		if ctx.Err() != nil {
			return Blob{}, "", nil, ctx.Err()
		}
		return Blob{}, "", nil, fmt.Errorf("asset: write media: %w", err)
	}
	if size == 0 {
		return Blob{}, "", nil, invalidMediaError("media_empty", nil, nil)
	}
	if _, err = temporary.Seek(0, io.SeekStart); err != nil {
		return Blob{}, "", nil, fmt.Errorf("asset: inspect media: %w", err)
	}
	declared := normalizeMediaMIME(declaredMIME)
	kind, detectedMIME, extension := "image", "", ""
	width, height := 0, 0
	duration := int64(0)
	videoDuration := int64(0)
	fps := float64(0)
	config, format, configErr := image.DecodeConfig(temporary)
	if configErr == nil {
		if err = validateImageDimensions(config.Width, config.Height); err != nil {
			return Blob{}, "", nil, err
		}
		var supported bool
		detectedMIME, extension, supported = imageFormat(format)
		if !supported {
			return Blob{}, "", nil, invalidMediaError("unsupported_image_format", nil, nil)
		}
		if _, err = temporary.Seek(0, io.SeekStart); err != nil {
			return Blob{}, "", nil, fmt.Errorf("asset: rewind media: %w", err)
		}
		if _, _, decodeErr := image.Decode(temporary); decodeErr != nil {
			if ctx.Err() != nil {
				return Blob{}, "", nil, ctx.Err()
			}
			return Blob{}, "", nil, invalidMediaError("media_decode_failed", nil, decodeErr)
		}
		width, height = config.Width, config.Height
	} else {
		if ctx.Err() != nil {
			return Blob{}, "", nil, ctx.Err()
		}
		if requiredKind == "image" || strings.HasPrefix(declared, "image/") || format != "" {
			return Blob{}, "", nil, invalidMediaError("media_decode_failed", nil, configErr)
		}
		var probed probedMedia
		probed, err = probeMedia(ctx, temporaryPath, fileName)
		kind, detectedMIME, extension = probed.kind, probed.mimeType, probed.extension
		width, height, duration = probed.width, probed.height, probed.duration
		videoDuration = probed.videoDuration
		fps = probed.fps
		if err != nil {
			return Blob{}, "", nil, err
		}
	}
	if requiredKind != "" && kind != requiredKind {
		return Blob{}, "", nil, invalidMediaError("media_type_mismatch", nil, nil)
	}
	if declared != "" && declared != detectedMIME {
		return Blob{}, "", nil, invalidMediaError("media_type_mismatch", nil, nil)
	}
	if err = temporary.Sync(); err != nil {
		return Blob{}, "", nil, fmt.Errorf("asset: sync media: %w", err)
	}
	if err = temporary.Close(); err != nil {
		return Blob{}, "", nil, fmt.Errorf("asset: close media: %w", err)
	}

	relativePath := blobID + extension
	targetPath := filepath.Join(service.media.Root(), relativePath)
	service.trackProtectedBlob(guardKey, isPending, blobID, targetPath)
	if err = os.Rename(temporaryPath, targetPath); err != nil {
		return Blob{}, "", nil, fmt.Errorf("asset: archive media: %w", err)
	}
	managedPath = targetPath
	return Blob{
		ID:              blobID,
		Kind:            kind,
		MIMEType:        detectedMIME,
		RelativePath:    relativePath,
		SizeBytes:       size,
		Width:           width,
		Height:          height,
		DurationMS:      duration,
		VideoDurationMS: videoDuration,
		FPS:             fps,
		CreatedAt:       time.Now().UnixMilli(),
		MediaURL:        service.media.URL(relativePath),
		ThumbnailURL:    service.media.ThumbnailURL(relativePath, detectedMIME, width, height),
	}, managedPath, releaseProtection, nil
}

func (service *Service) importMedia(ctx context.Context, projectID, fileName, declaredMIME string, source io.Reader, requiredKind string) (assetRecord Asset, err error) {
	prepared, err := service.PrepareMedia(ctx, projectID, fileName, declaredMIME, source, requiredKind)
	if err != nil {
		return Asset{}, err
	}
	defer prepared.Release()
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if err := service.ensureProjectExists(ctx, projectID); err != nil {
			return err
		}
		statements := append(append([]sqlite.Statement{}, prepared.Statements...),
			platform.TouchProjectStatement(projectID, time.Now().UnixMilli()))
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		prepared.Commit()
		return nil
	})
	if err != nil {
		return Asset{}, fmt.Errorf("asset: record media: %w", err)
	}
	assetRecord = prepared.Asset
	service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetRecord.ID, Kind: "created"})
	return assetRecord, nil
}

const (
	maxImageDimension = 16384
	maxImagePixels    = int64(100_000_000)
)

func validateImageDimensions(width, height int) error {
	if width <= 0 || height <= 0 {
		return invalidMediaError("invalid_image_dimensions", nil, nil)
	}
	if width > maxImageDimension || height > maxImageDimension {
		return invalidMediaError("image_dimensions_exceed_side", map[string]string{"maxSide": strconv.Itoa(maxImageDimension)}, nil)
	}
	if int64(width) > maxImagePixels/int64(height) {
		return invalidMediaError("image_dimensions_exceed_pixels", map[string]string{"maxPixels": strconv.FormatInt(maxImagePixels, 10)}, nil)
	}
	return nil
}

func imageFormat(format string) (string, string, bool) {
	switch format {
	case "png":
		return "image/png", ".png", true
	case "jpeg":
		return "image/jpeg", ".jpg", true
	case "gif":
		return "image/gif", ".gif", true
	default:
		return "", "", false
	}
}

func normalizeMediaMIME(value string) string {
	mediaType, _, err := mime.ParseMediaType(strings.TrimSpace(value))
	if err != nil {
		mediaType = strings.TrimSpace(value)
	}
	mediaType = strings.ToLower(mediaType)
	switch mediaType {
	case "image/jpg":
		return "image/jpeg"
	case "audio/x-wav", "audio/wave":
		return "audio/wav"
	case "audio/mp3":
		return "audio/mpeg"
	case "audio/x-flac":
		return "audio/flac"
	}
	return mediaType
}

func cleanMediaName(name, extension string) string {
	name = filepath.Base(strings.TrimSpace(name))
	if name == "" || name == "." || name == string(filepath.Separator) {
		return "media" + extension
	}
	return name
}
