package asset

import (
	"context"
	"crypto/rand"
	"fmt"
	"image"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
)

// PreparedMedia is a validated managed file whose logical rows are not yet
// committed. The caller transfers the file into its transaction or releases it.
type PreparedMedia struct {
	Asset      Asset
	Blob       Blob
	Statements []sqlite.Statement

	managedPath string
	released    bool
}

// Release removes an uncommitted managed file. It is idempotent.
func (prepared *PreparedMedia) Release() {
	if prepared == nil || prepared.released {
		return
	}
	prepared.released = true
	if prepared.managedPath != "" {
		_ = os.Remove(prepared.managedPath)
	}
}

// Commit transfers ownership of the prepared managed file to the caller.
func (prepared *PreparedMedia) Commit() {
	if prepared != nil {
		prepared.released = true
	}
}

// PrepareMedia validates and archives one source stream into the managed root
// without opening a database transaction.
func (service *Service) PrepareMedia(ctx context.Context, projectID, fileName, declaredMIME string, source io.Reader, requiredKind string) (_ *PreparedMedia, err error) {
	if err = service.ensureProjectExists(ctx, projectID); err != nil {
		return nil, err
	}
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	blobID := rand.Text()
	assetID := rand.Text()
	temporary, err := os.CreateTemp(service.media.Root(), "import-*.tmp")
	if err != nil {
		return nil, fmt.Errorf("asset: create temporary media: %w", err)
	}
	temporaryPath := temporary.Name()
	managedPath := ""
	defer func() {
		_ = temporary.Close()
		if err != nil {
			_ = os.Remove(temporaryPath)
			if managedPath != "" {
				_ = os.Remove(managedPath)
			}
		}
	}()

	size, err := io.Copy(temporary, source)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, fmt.Errorf("asset: write media: %w", err)
	}
	if size == 0 {
		return nil, invalidMediaf("media is empty")
	}
	if _, err = temporary.Seek(0, io.SeekStart); err != nil {
		return nil, fmt.Errorf("asset: inspect media: %w", err)
	}
	declared := normalizeMediaMIME(declaredMIME)
	kind, detectedMIME, extension := "image", "", ""
	width, height := 0, 0
	duration := int64(0)
	fps := float64(0)
	config, format, configErr := image.DecodeConfig(temporary)
	if configErr == nil {
		if err = validateImageDimensions(config.Width, config.Height); err != nil {
			return nil, err
		}
		var supported bool
		detectedMIME, extension, supported = imageFormat(format)
		if !supported {
			return nil, invalidMediaf("unsupported image format %q", format)
		}
		if _, err = temporary.Seek(0, io.SeekStart); err != nil {
			return nil, fmt.Errorf("asset: rewind media: %w", err)
		}
		if _, _, decodeErr := image.Decode(temporary); decodeErr != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, invalidMediaWrap("decode image", decodeErr)
		}
		width, height = config.Width, config.Height
	} else {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if requiredKind == "image" || strings.HasPrefix(declared, "image/") || format != "" {
			return nil, invalidMediaWrap("decode image header", configErr)
		}
		var probed probedMedia
		probed, err = probeMedia(ctx, temporaryPath, fileName)
		kind, detectedMIME, extension = probed.kind, probed.mimeType, probed.extension
		width, height, duration = probed.width, probed.height, probed.duration
		fps = probed.fps
		if err != nil {
			return nil, err
		}
	}
	if requiredKind != "" && kind != requiredKind {
		return nil, invalidMediaf("expected %s, detected %s", requiredKind, kind)
	}
	if declared != "" && declared != detectedMIME {
		return nil, invalidMediaf("declared MIME type %q does not match %q", declaredMIME, detectedMIME)
	}
	if err = temporary.Sync(); err != nil {
		return nil, fmt.Errorf("asset: sync media: %w", err)
	}
	if err = temporary.Close(); err != nil {
		return nil, fmt.Errorf("asset: close media: %w", err)
	}

	relativePath := blobID + extension
	managedPath = filepath.Join(service.media.Root(), relativePath)
	if err = os.Rename(temporaryPath, managedPath); err != nil {
		return nil, fmt.Errorf("asset: archive media: %w", err)
	}
	now := time.Now().UnixMilli()
	record := Asset{
		ID:           assetID,
		ProjectID:    projectID,
		Kind:         kind,
		BlobID:       blobID,
		DurationMS:   duration,
		FPS:          fps,
		Name:         cleanMediaName(fileName, extension),
		MIMEType:     detectedMIME,
		RelativePath: relativePath,
		SizeBytes:    size,
		Width:        width,
		Height:       height,
		MediaURL:     service.media.URL(relativePath),
	}
	blob := Blob{
		ID:           blobID,
		Kind:         kind,
		MIMEType:     detectedMIME,
		RelativePath: relativePath,
		SizeBytes:    size,
		Width:        width,
		Height:       height,
		DurationMS:   duration,
		FPS:          fps,
		CreatedAt:    now,
		MediaURL:     record.MediaURL,
	}
	prepared := &PreparedMedia{
		Asset:       record,
		Blob:        blob,
		managedPath: managedPath,
		Statements: []sqlite.Statement{
			{
				SQL: `INSERT INTO blobs(
					id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at
				) VALUES(?,?,?,?,?,?,?,?,?,?)`,
				Args: []any{
					blobID, kind, detectedMIME, relativePath, size,
					width, height, duration, fps, now,
				},
			},
			{
				SQL: `INSERT INTO project_assets(
					id,project_id,kind,blob_id,text_body,name,created_at
				) VALUES(?,?,?,?,?,?,?)`,
				Args: []any{
					assetID, projectID, kind, blobID, "", record.Name, now,
				},
			},
		},
	}
	managedPath = ""
	return prepared, nil
}
