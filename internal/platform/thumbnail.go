package platform

import (
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"io/fs"
	"os"
	"strings"
	"sync"

	"golang.org/x/image/draw"
)

const (
	thumbnailPathPrefix = "/thumb/"
	// thumbnailMaxEdge is the longest side of a generated thumbnail in pixels.
	thumbnailMaxEdge = 512
	// thumbnailMaxSourcePixels bounds the decoded size of a thumbnail source.
	thumbnailMaxSourcePixels = 100_000_000
	thumbnailJPEGQuality     = 85
	thumbnailJPEGSuffix      = ".thumb.jpg"
	thumbnailPNGSuffix       = ".thumb.png"
	thumbnailTempMarker      = ".thumb.tmp-"
)

// ThumbnailURL returns a URL serving a downscaled copy of a managed raster
// image, or an empty string when the image is not worth downscaling or its
// format is not supported (only JPEG and PNG, never animated GIF). The URL
// serves the original file when thumbnail generation is not possible.
func (media *MediaServer) ThumbnailURL(relativePath, mimeType string, width, height int) string {
	if (mimeType != "image/jpeg" && mimeType != "image/png") || max(width, height) <= thumbnailMaxEdge {
		return ""
	}
	return media.managedURL(thumbnailPathPrefix, relativePath)
}

// ThumbnailSource maps a thumbnail cache file name back to the managed file it
// was generated from. Temporary thumbnail files are not mapped.
func ThumbnailSource(relativePath string) (string, bool) {
	for _, suffix := range []string{thumbnailJPEGSuffix, thumbnailPNGSuffix} {
		if source, ok := strings.CutSuffix(relativePath, suffix); ok && source != "" {
			return source, true
		}
	}
	return "", false
}

// ThumbnailPaths lists the cache files generated from a managed file.
func ThumbnailPaths(relativePath string) []string {
	return []string{relativePath + thumbnailJPEGSuffix, relativePath + thumbnailPNGSuffix}
}

// thumbnailGenerations deduplicates concurrent generation of one thumbnail.
type thumbnailGenerations struct {
	mu      sync.Mutex
	pending map[string]*thumbnailCall
}

type thumbnailCall struct {
	done chan struct{}
	path string
}

// do runs generate once per key at a time; concurrent callers share its result.
func (generations *thumbnailGenerations) do(key string, generate func() string) string {
	generations.mu.Lock()
	if call, ok := generations.pending[key]; ok {
		generations.mu.Unlock()
		<-call.done
		return call.path
	}
	if generations.pending == nil {
		generations.pending = map[string]*thumbnailCall{}
	}
	call := &thumbnailCall{done: make(chan struct{})}
	generations.pending[key] = call
	generations.mu.Unlock()

	call.path = generate()

	generations.mu.Lock()
	delete(generations.pending, key)
	generations.mu.Unlock()
	close(call.done)
	return call.path
}

// thumbnail returns the relative path of the cached thumbnail of source,
// generating it if it is missing or older than the source. An empty result
// means the original must be served.
func (media *MediaServer) thumbnail(source string, sourceInfo fs.FileInfo) string {
	if cached := media.cachedThumbnail(source, sourceInfo); cached != "" {
		return cached
	}
	return media.thumbnails.do(source, func() string {
		if cached := media.cachedThumbnail(source, sourceInfo); cached != "" {
			return cached
		}
		path, err := media.generateThumbnail(source)
		if err != nil {
			return ""
		}
		return path
	})
}

func (media *MediaServer) cachedThumbnail(source string, sourceInfo fs.FileInfo) string {
	for _, path := range ThumbnailPaths(source) {
		info, err := media.rootFS.Stat(path)
		if err == nil && info.Mode().IsRegular() && !info.ModTime().Before(sourceInfo.ModTime()) {
			return path
		}
	}
	return ""
}

var errThumbnailUnneeded = errors.New("platform: thumbnail is not needed")

func (media *MediaServer) generateThumbnail(source string) (string, error) {
	file, err := media.rootFS.Open(source)
	if err != nil {
		return "", err
	}
	defer file.Close()
	config, format, err := image.DecodeConfig(file)
	if err != nil {
		return "", err
	}
	if max(config.Width, config.Height) <= thumbnailMaxEdge ||
		int64(config.Width)*int64(config.Height) > thumbnailMaxSourcePixels {
		return "", errThumbnailUnneeded
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	if format == "jpeg" && !jpegOrientationIsNormal(file) {
		return "", errThumbnailUnneeded
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	decoded, _, err := image.Decode(file)
	if err != nil {
		return "", err
	}
	bounds := decoded.Bounds()
	scale := float64(thumbnailMaxEdge) / float64(max(bounds.Dx(), bounds.Dy()))
	target := image.Rect(0, 0, max(1, int(float64(bounds.Dx())*scale)), max(1, int(float64(bounds.Dy())*scale)))

	opaque := true
	if pixels, ok := decoded.(interface{ Opaque() bool }); ok {
		opaque = pixels.Opaque()
	}
	suffix := thumbnailJPEGSuffix
	if !opaque {
		suffix = thumbnailPNGSuffix
	}
	final := source + suffix
	temporary := fmt.Sprintf("%s%s%s", source, thumbnailTempMarker, rand.Text())
	output, err := media.rootFS.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", err
	}
	if opaque {
		scaled := image.NewRGBA(target)
		draw.CatmullRom.Scale(scaled, target, decoded, bounds, draw.Src, nil)
		err = jpeg.Encode(output, scaled, &jpeg.Options{Quality: thumbnailJPEGQuality})
	} else {
		scaled := image.NewNRGBA(target)
		draw.CatmullRom.Scale(scaled, target, decoded, bounds, draw.Src, nil)
		err = png.Encode(output, scaled)
	}
	if closeErr := output.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = media.rootFS.Rename(temporary, final)
	}
	if err != nil {
		_ = media.rootFS.Remove(temporary)
		return "", err
	}
	return final, nil
}

// jpegOrientationIsNormal reports whether the JPEG has no EXIF orientation
// that browsers apply when displaying it. A re-encoded thumbnail would lose
// that metadata, so such images are served as the original.
func jpegOrientationIsNormal(reader io.Reader) bool {
	header := make([]byte, 2)
	if _, err := io.ReadFull(reader, header); err != nil || header[0] != 0xFF || header[1] != 0xD8 {
		return true
	}
	var b [1]byte
	var lenBuf [2]byte
	for {
		if _, err := io.ReadFull(reader, b[:]); err != nil || b[0] != 0xFF {
			return true
		}
		// Skip repeated 0xFF fill bytes before the marker type.
		for b[0] == 0xFF {
			if _, err := io.ReadFull(reader, b[:]); err != nil {
				return true
			}
		}
		marker := b[0]
		// SOS and EOI end the metadata segments.
		if marker == 0xDA || marker == 0xD9 {
			return true
		}
		if (marker >= 0xD0 && marker <= 0xD7) || marker == 0x01 {
			continue
		}
		if _, err := io.ReadFull(reader, lenBuf[:]); err != nil {
			return true
		}
		length := int(binary.BigEndian.Uint16(lenBuf[:])) - 2
		if length < 0 {
			return true
		}
		segment := make([]byte, length)
		if _, err := io.ReadFull(reader, segment); err != nil {
			return true
		}
		if marker == 0xE1 {
			if orientation, ok := exifOrientation(segment); ok {
				return orientation <= 1
			}
		}
	}
}

func exifOrientation(segment []byte) (uint16, bool) {
	const exifHeader = "Exif\x00\x00"
	if len(segment) < len(exifHeader)+8 || string(segment[:len(exifHeader)]) != exifHeader {
		return 0, false
	}
	tiff := segment[len(exifHeader):]
	var order binary.ByteOrder
	switch string(tiff[:2]) {
	case "II":
		order = binary.LittleEndian
	case "MM":
		order = binary.BigEndian
	default:
		return 0, false
	}
	offset := int(order.Uint32(tiff[4:]))
	if offset < 8 || offset+2 > len(tiff) {
		return 0, false
	}
	count := int(order.Uint16(tiff[offset:]))
	for index := range count {
		entry := offset + 2 + index*12
		if entry+12 > len(tiff) {
			return 0, false
		}
		if order.Uint16(tiff[entry:]) == 0x0112 {
			return order.Uint16(tiff[entry+8:]), true
		}
	}
	return 0, false
}
