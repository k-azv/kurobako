package platform

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
)

const (
	thumbnailPathPrefix      = "/thumb/"
	thumbnailMaxEdge         = 512
	thumbnailMaxSourcePixels = 100_000_000
	thumbnailJPEGQuality     = 85
	thumbnailJPEGSuffix      = ".thumb.jpg"
	thumbnailPNGSuffix       = ".thumb.png"
	thumbnailTempMarker      = ".thumb.tmp-"
	thumbnailVideoTimeout    = 10 * time.Second
	thumbnailVideoMaxBytes   = 8 << 20
	localThumbnailMaxBytes   = 2 << 20
)

func videoThumbnailFilter(maxEdge int) string {
	return fmt.Sprintf(
		"scale='max(1,min(iw,if(gte(iw,ih),%d,trunc(iw*%d/ih))))':'max(1,min(ih,if(gte(ih,iw),%d,trunc(ih*%d/iw))))'",
		maxEdge, maxEdge, maxEdge, maxEdge,
	)
}

// ffmpeg 通过继承的文件描述符读取受管视频，不按路径重新打开以保持 os.Root 边界；
// 该方式依赖 /proc/self/fd 或 /dev/fd，其余平台不提供视频封面
func supportsFDVideoThumbnails() bool {
	return runtime.GOOS == "linux" || runtime.GOOS == "darwin"
}

func (media *MediaServer) ThumbnailURL(relativePath, mimeType string, width, height int) string {
	switch mimeType {
	case "video/mp4", "video/webm":
		if !supportsFDVideoThumbnails() {
			return ""
		}
		return media.managedURL(thumbnailPathPrefix, relativePath)
	case "image/jpeg", "image/png":
		if max(width, height) <= thumbnailMaxEdge {
			return ""
		}
		return media.managedURL(thumbnailPathPrefix, relativePath)
	default:
		return ""
	}
}

func ThumbnailSource(relativePath string) (string, bool) {
	for _, suffix := range []string{thumbnailJPEGSuffix, thumbnailPNGSuffix} {
		if source, ok := strings.CutSuffix(relativePath, suffix); ok && source != "" {
			return source, true
		}
	}
	return "", false
}

func ThumbnailPaths(relativePath string) []string {
	return []string{relativePath + thumbnailJPEGSuffix, relativePath + thumbnailPNGSuffix}
}

type thumbnailGenerations struct {
	mu      sync.Mutex
	pending map[string]*thumbnailCall
}

type thumbnailCall struct {
	done    chan struct{}
	path    string
	waiters int
	cancel  context.CancelFunc
}

// do 复用同 key 正在进行的生成；ctx 取消时等待者立即退出，仅当最后一个等待者取消时
// 中止仍未拿到 FFmpeg 槽位的排队生成，已开始的生成继续完成并落盘
func (generations *thumbnailGenerations) do(ctx context.Context, key string, generate func(context.Context) string) string {
	generations.mu.Lock()
	call, ok := generations.pending[key]
	if !ok {
		if generations.pending == nil {
			generations.pending = map[string]*thumbnailCall{}
		}
		queueCtx, cancelQueue := context.WithCancel(context.Background())
		call = &thumbnailCall{done: make(chan struct{}), cancel: cancelQueue}
		generations.pending[key] = call
		go func() {
			defer cancelQueue()
			call.path = generate(queueCtx)
			generations.mu.Lock()
			if generations.pending[key] == call {
				delete(generations.pending, key)
			}
			generations.mu.Unlock()
			close(call.done)
		}()
	}
	call.waiters++
	generations.mu.Unlock()

	select {
	case <-call.done:
		return call.path
	case <-ctx.Done():
		generations.mu.Lock()
		call.waiters--
		if call.waiters == 0 {
			if generations.pending[key] == call {
				delete(generations.pending, key)
			}
			call.cancel()
		}
		generations.mu.Unlock()
		return ""
	}
}

func (media *MediaServer) thumbnail(ctx context.Context, source string, sourceInfo fs.FileInfo, video bool) string {
	if cached := media.cachedThumbnail(source, sourceInfo); cached != "" {
		return cached
	}
	return media.thumbnails.do(ctx, source, func(queueCtx context.Context) string {
		if cached := media.cachedThumbnail(source, sourceInfo); cached != "" {
			return cached
		}
		var path string
		var err error
		if video {
			path, err = media.generateVideoThumbnail(queueCtx, source)
		} else {
			path, err = media.generateThumbnail(source)
		}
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
	opaque := true
	if pixels, ok := decoded.(interface{ Opaque() bool }); ok {
		opaque = pixels.Opaque()
	}
	suffix := thumbnailJPEGSuffix
	if !opaque {
		suffix = thumbnailPNGSuffix
	}
	return media.storeThumbnail(source, suffix, func(output io.Writer) error {
		return encodeScaledImage(output, decoded, thumbnailMaxEdge, opaque)
	})
}

func encodeScaledImage(output io.Writer, decoded image.Image, maxEdge int, opaque bool) error {
	bounds := decoded.Bounds()
	width, height := bounds.Dx(), bounds.Dy()
	target := image.Rect(0, 0, width, height)
	if max(width, height) > maxEdge {
		scale := float64(maxEdge) / float64(max(width, height))
		target = image.Rect(0, 0, max(1, int(float64(width)*scale)), max(1, int(float64(height)*scale)))
	}
	if opaque {
		scaled := image.NewRGBA(target)
		if target.Dx() == width && target.Dy() == height {
			draw.Copy(scaled, image.Point{}, decoded, bounds, draw.Src, nil)
		} else {
			draw.CatmullRom.Scale(scaled, target, decoded, bounds, draw.Src, nil)
		}
		return jpeg.Encode(output, scaled, &jpeg.Options{Quality: thumbnailJPEGQuality})
	}
	scaled := image.NewNRGBA(target)
	if target.Dx() == width && target.Dy() == height {
		draw.Copy(scaled, image.Point{}, decoded, bounds, draw.Src, nil)
	} else {
		draw.CatmullRom.Scale(scaled, target, decoded, bounds, draw.Src, nil)
	}
	return png.Encode(output, scaled)
}

func videoThumbnailConcurrency() int {
	return min(4, max(2, runtime.NumCPU()/2))
}

func (media *MediaServer) generateVideoThumbnail(queueCtx context.Context, source string) (string, error) {
	if err := queueCtx.Err(); err != nil {
		return "", err
	}
	select {
	case media.videoThumbnailSlots <- struct{}{}:
	case <-queueCtx.Done():
		return "", queueCtx.Err()
	}
	defer func() { <-media.videoThumbnailSlots }()
	if err := queueCtx.Err(); err != nil {
		return "", err
	}

	// 独立于触发请求的超时：单个 HTTP 请求取消不应中止其他并发等待同一缩略图的调用
	ctx, cancel := context.WithTimeout(context.Background(), thumbnailVideoTimeout)
	defer cancel()

	file, err := media.rootFS.Open(source)
	if err != nil {
		return "", err
	}
	defer file.Close()
	frame, err := extractVideoThumbnailFrame(ctx, file, thumbnailMaxEdge)
	if err != nil {
		return "", err
	}
	return media.storeThumbnail(source, thumbnailJPEGSuffix, func(output io.Writer) error {
		_, err := output.Write(frame)
		return err
	})
}

func extractVideoThumbnailFrame(ctx context.Context, file *os.File, maxEdge int) ([]byte, error) {
	input, inherited, err := videoThumbnailInput(file)
	if err != nil {
		return nil, err
	}
	command := exec.CommandContext(ctx, "ffmpeg",
		"-v", "error", "-nostdin", "-i", input,
		"-frames:v", "1", "-vf", videoThumbnailFilter(maxEdge), "-q:v", "4",
		"-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1")
	command.ExtraFiles = inherited
	stdout, err := command.StdoutPipe()
	if err != nil {
		return nil, err
	}
	var stderr bytes.Buffer
	command.Stderr = &stderr
	if err := command.Start(); err != nil {
		return nil, err
	}
	frame, readErr := io.ReadAll(io.LimitReader(stdout, thumbnailVideoMaxBytes+1))
	if readErr != nil || len(frame) > thumbnailVideoMaxBytes {
		_ = command.Process.Kill()
		_ = command.Wait()
		if readErr != nil {
			return nil, readErr
		}
		return nil, errors.New("platform: video thumbnail exceeds size limit")
	}
	if err := command.Wait(); err != nil {
		return nil, fmt.Errorf("platform: ffmpeg thumbnail: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	if _, err := jpeg.DecodeConfig(bytes.NewReader(frame)); err != nil {
		return nil, fmt.Errorf("platform: invalid video thumbnail: %w", err)
	}
	return frame, nil
}

// BuildLocalMediaThumbnailDataURL 仅在内存中为刚由原生文件对话框选中的本地文件生成轻量预览 Data URL，不写入临时文件
func BuildLocalMediaThumbnailDataURL(ctx context.Context, path, kind string, maxEdge int) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if maxEdge <= 0 || (kind != "image" && kind != "video") {
		return "", nil
	}
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("platform: local media path is not a regular file")
	}
	if kind == "video" {
		videoCtx, cancel := context.WithTimeout(ctx, thumbnailVideoTimeout)
		defer cancel()
		frame, err := extractVideoThumbnailFrame(videoCtx, file, maxEdge)
		if err != nil {
			return "", err
		}
		return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(frame), nil
	}
	config, format, err := image.DecodeConfig(file)
	if err != nil {
		return "", err
	}
	if config.Width <= 0 || config.Height <= 0 ||
		int64(config.Width)*int64(config.Height) > thumbnailMaxSourcePixels {
		return "", errThumbnailUnneeded
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	if format == "jpeg" && !jpegOrientationIsNormal(file) {
		if info.Size() > localThumbnailMaxBytes {
			return "", errThumbnailUnneeded
		}
		if _, err := file.Seek(0, io.SeekStart); err != nil {
			return "", err
		}
		raw, err := io.ReadAll(io.LimitReader(file, localThumbnailMaxBytes+1))
		if err != nil || len(raw) > localThumbnailMaxBytes {
			return "", errThumbnailUnneeded
		}
		return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(raw), nil
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	decoded, _, err := image.Decode(file)
	if err != nil {
		return "", err
	}
	opaque := true
	if pixels, ok := decoded.(interface{ Opaque() bool }); ok {
		opaque = pixels.Opaque()
	}
	var encoded bytes.Buffer
	if err := encodeScaledImage(&encoded, decoded, maxEdge, opaque); err != nil {
		return "", err
	}
	if encoded.Len() > localThumbnailMaxBytes {
		return "", errors.New("platform: local image thumbnail exceeds size limit")
	}
	mimeType := "image/jpeg"
	if !opaque {
		mimeType = "image/png"
	}
	return "data:" + mimeType + ";base64," + base64.StdEncoding.EncodeToString(encoded.Bytes()), nil
}

// ffmpeg 需要可 seek 的输入才能读取位于文件尾部的 moov；继承已打开的文件描述符既满足该前提，
// 又避免按路径重新打开而绕过 os.Root 的受管目录边界
func videoThumbnailInput(file *os.File) (string, []*os.File, error) {
	if !supportsFDVideoThumbnails() {
		return "", nil, fmt.Errorf("platform: video thumbnails are not supported on %s", runtime.GOOS)
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return "", nil, err
	}
	fdPath := "/proc/self/fd/3"
	if runtime.GOOS == "darwin" {
		fdPath = "/dev/fd/3"
	}
	return fdPath, []*os.File{file}, nil
}

func (media *MediaServer) storeThumbnail(source, suffix string, write func(io.Writer) error) (string, error) {
	final := source + suffix
	temporary := fmt.Sprintf("%s%s%s", source, thumbnailTempMarker, rand.Text())
	output, err := media.rootFS.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", err
	}
	err = write(output)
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

// 重编码缩略图会丢失 EXIF 方向信息，非正常方向的 JPEG 改为直接返回原图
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
		for b[0] == 0xFF {
			if _, err := io.ReadFull(reader, b[:]); err != nil {
				return true
			}
		}
		marker := b[0]
		// 0xDA (SOS) 与 0xD9 (EOI) 标志着元数据段结束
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
