package platform_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func fetchMedia(t *testing.T, target string) (*http.Response, []byte) {
	t.Helper()
	resp, err := http.Get(target)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp, body
}

func writeNRGBA(t *testing.T, path string, w, h int, transparent bool) {
	t.Helper()
	canvas := image.NewNRGBA(image.Rect(0, 0, w, h))
	alpha := uint8(255)
	if transparent {
		alpha = 128
	}
	for y := range h {
		for x := range w {
			canvas.Set(x, y, color.NRGBA{R: uint8(x), G: uint8(y), B: 90, A: alpha})
		}
	}
	var buf bytes.Buffer
	var err error
	if filepath.Ext(path) == ".png" {
		err = png.Encode(&buf, canvas)
	} else {
		err = jpeg.Encode(&buf, canvas, nil)
	}
	if err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(path, buf.Bytes(), 0o600)
}

func TestMediaServerFilesRangesCachingAndCORS(t *testing.T) {
	t.Parallel()
	srv := testkit.NewMediaServer(t)
	pngContent := testkit.PNG(4, 4)
	_ = os.WriteFile(filepath.Join(srv.Root(), "sample.png"), pngContent, 0o600)
	wavContent := bytes.Repeat([]byte("0123456789abcdef"), 16)
	_ = os.WriteFile(filepath.Join(srv.Root(), "stream.wav"), wavContent, 0o600)
	_ = os.WriteFile(filepath.Join(filepath.Dir(srv.Root()), "secret.txt"), []byte("secret"), 0o600)

	resp, body := fetchMedia(t, srv.URL("sample.png"))
	etag := resp.Header.Get("ETag")
	if resp.StatusCode != 200 || !bytes.Equal(body, pngContent) || !strings.HasPrefix(resp.Header.Get("Content-Type"), "image/png") ||
		resp.Header.Get("Cache-Control") != "private, max-age=31536000, immutable" || etag == "" {
		t.Fatalf("GET = %d ct=%q cache=%q etag=%q", resp.StatusCode, resp.Header.Get("Content-Type"), resp.Header.Get("Cache-Control"), etag)
	}
	if vary := resp.Header.Values("Vary"); len(vary) != 1 || vary[0] != "Origin" {
		t.Fatalf("GET without Origin Vary = %#v, want [\"Origin\"]", vary)
	}
	if head, err := http.Head(srv.URL("sample.png")); err != nil || head.StatusCode != 200 || head.ContentLength != int64(len(pngContent)) {
		t.Fatalf("HEAD = %#v, err=%v", head, err)
	} else {
		head.Body.Close()
		if vary := head.Header.Values("Vary"); len(vary) != 1 || vary[0] != "Origin" {
			t.Fatalf("HEAD without Origin Vary = %#v, want [\"Origin\"]", vary)
		}
	}
	condReq, _ := http.NewRequest(http.MethodGet, srv.URL("sample.png"), nil)
	condReq.Header.Set("If-None-Match", etag)
	if cr, err := http.DefaultClient.Do(condReq); err != nil || cr.StatusCode != http.StatusNotModified {
		t.Fatalf("conditional GET = %v, err=%v", cr, err)
	} else {
		cr.Body.Close()
	}

	for _, seg := range []struct {
		header     string
		start, end int
	}{{"bytes=0-31", 0, 32}, {"bytes=16-", 16, 256}, {"bytes=-8", 248, 256}} {
		req, _ := http.NewRequest(http.MethodGet, srv.URL("stream.wav"), nil)
		req.Header.Set("Range", seg.header)
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		segBody, _ := io.ReadAll(r.Body)
		r.Body.Close()
		if r.StatusCode != 206 || r.Header.Get("Accept-Ranges") != "bytes" ||
			r.Header.Get("Content-Range") != fmt.Sprintf("bytes %d-%d/256", seg.start, seg.end-1) || !bytes.Equal(segBody, wavContent[seg.start:seg.end]) {
			t.Fatalf("range %s = %d %q", seg.header, r.StatusCode, r.Header.Get("Content-Range"))
		}
	}

	// Token & traversal rejection.
	valid, _ := url.Parse(srv.URL("sample.png"))
	base := valid.Scheme + "://" + valid.Host
	for _, target := range []string{base + "/media/sample.png", base + "/media/sample.png?token=wrong"} {
		if r, _ := fetchMedia(t, target); r.StatusCode != http.StatusUnauthorized {
			t.Fatalf("%s = %d, want 401", target, r.StatusCode)
		}
	}
	trav := *valid
	trav.Path = "/media/../secret.txt"
	if r, _ := fetchMedia(t, trav.String()); r.StatusCode != http.StatusNotFound && r.StatusCode != http.StatusForbidden {
		t.Fatalf("traversal = %d", r.StatusCode)
	}

	// CORS for registered origin & rejection for unregistered origin.
	const origin = "mygo://kurobako"
	if err := srv.RegisterOrigin(origin); err != nil {
		t.Fatal(err)
	}
	req, _ := http.NewRequest(http.MethodGet, srv.URL("stream.wav"), nil)
	req.Header.Set("Origin", origin)
	req.Header.Set("Range", "bytes=0-6")
	if r, err := http.DefaultClient.Do(req); err != nil {
		t.Fatal(err)
	} else {
		r.Body.Close()
		if r.StatusCode != 206 || r.Header.Get("Access-Control-Allow-Origin") != origin ||
			!strings.Contains(r.Header.Get("Access-Control-Expose-Headers"), "Content-Range") {
			t.Fatalf("CORS GET = %d %v", r.StatusCode, r.Header)
		}
		if vary := r.Header.Values("Vary"); len(vary) != 1 || vary[0] != "Origin" {
			t.Fatalf("CORS GET Vary = %#v, want [\"Origin\"]", vary)
		}
	}
	pre, _ := http.NewRequest(http.MethodOptions, srv.URL("stream.wav"), nil)
	pre.Header.Set("Origin", origin)
	pre.Header.Set("Access-Control-Request-Method", http.MethodGet)
	pre.Header.Set("Access-Control-Request-Headers", "Range")
	if pr, err := http.DefaultClient.Do(pre); err != nil {
		t.Fatal(err)
	} else {
		pr.Body.Close()
		if pr.StatusCode != http.StatusNoContent || !strings.Contains(pr.Header.Get("Access-Control-Allow-Headers"), "Range") {
			t.Fatalf("OPTIONS = %d %v", pr.StatusCode, pr.Header)
		}
		if vary := pr.Header.Values("Vary"); len(vary) != 1 || vary[0] != "Origin" {
			t.Fatalf("OPTIONS Vary = %#v, want [\"Origin\"]", vary)
		}
	}
	unreg, _ := http.NewRequest(http.MethodGet, srv.URL("stream.wav"), nil)
	unreg.Header.Set("Origin", "https://example.invalid")
	if ur, err := http.DefaultClient.Do(unreg); err != nil {
		t.Fatal(err)
	} else {
		ur.Body.Close()
		if ur.Header.Get("Access-Control-Allow-Origin") != "" {
			t.Fatalf("unregistered origin allowed: %q", ur.Header.Get("Access-Control-Allow-Origin"))
		}
		if vary := ur.Header.Values("Vary"); len(vary) != 1 || vary[0] != "Origin" {
			t.Fatalf("unregistered Origin GET Vary = %#v, want [\"Origin\"]", vary)
		}
	}
}

func TestMediaServerVideoThumbnails(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("video thumbnails require fd inheritance on Linux/macOS")
	}
	t.Parallel()
	t.Run("generates_from_moov_at_tail_and_caches", func(t *testing.T) {
		t.Parallel()
		srv := testkit.NewMediaServer(t)
		videoPath := filepath.Join(srv.Root(), "clip.mp4")
		content := writeTestVideo(t, videoPath, 640, 360, false)
		if mdat, moov := topLevelAtomOffset(t, content, "mdat"), topLevelAtomOffset(t, content, "moov"); moov < mdat {
			t.Fatalf("expected moov at tail, mdat=%d moov=%d", mdat, moov)
		}

		target := srv.ThumbnailURL("clip.mp4", "video/mp4", 640, 360)
		resp, body := fetchMedia(t, target)
		config, err := jpeg.DecodeConfig(bytes.NewReader(body))
		if err != nil || resp.StatusCode != 200 || config.Width != 512 || config.Height != 288 {
			t.Fatalf("video thumb = %d %dx%d %v", resp.StatusCode, config.Width, config.Height, err)
		}
		if _, err := os.Stat(filepath.Join(srv.Root(), "clip.mp4.thumb.jpg")); err != nil {
			t.Fatalf("video cache missing: %v", err)
		}

		cachedResp, cachedBody := fetchMedia(t, target)
		if cachedResp.StatusCode != 200 || !bytes.Equal(cachedBody, body) {
			t.Fatalf("cached video thumb = %d equal=%v", cachedResp.StatusCode, bytes.Equal(cachedBody, body))
		}
	})

	t.Run("extreme_aspect_ratio_keeps_short_edge_positive", func(t *testing.T) {
		t.Parallel()
		srv := testkit.NewMediaServer(t)
		writeTestVideo(t, filepath.Join(srv.Root(), "flat.mp4"), 4096, 2, false)
		resp, body := fetchMedia(t, srv.ThumbnailURL("flat.mp4", "video/mp4", 4096, 2))
		config, err := jpeg.DecodeConfig(bytes.NewReader(body))
		if err != nil || resp.StatusCode != 200 || config.Width != 512 || config.Height != 1 {
			t.Fatalf("flat video thumb = %d %dx%d %v", resp.StatusCode, config.Width, config.Height, err)
		}
		if _, err := jpeg.Decode(bytes.NewReader(body)); err != nil {
			t.Fatalf("flat video thumb is not a decodable JPEG: %v", err)
		}
	})

	t.Run("broken_video_returns_404_instead_of_raw_bytes", func(t *testing.T) {
		t.Parallel()
		srv := testkit.NewMediaServer(t)
		raw := []byte("not a video")
		_ = os.WriteFile(filepath.Join(srv.Root(), "broken.mp4"), raw, 0o600)
		resp, body := fetchMedia(t, srv.ThumbnailURL("broken.mp4", "video/mp4", 0, 0))
		if resp.StatusCode != http.StatusNotFound || bytes.Equal(body, raw) {
			t.Fatalf("broken video thumb = %d %q", resp.StatusCode, body)
		}
	})
}

// serial: 覆盖进程级 PATH 注入计数 ffmpeg，验证同 key 并发只生成一次
func TestMediaServerVideoThumbnailSingleflight(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("fake ffmpeg shim requires a POSIX shell")
	}
	fakeDir := t.TempDir()
	posterPath := filepath.Join(fakeDir, "poster.jpg")
	poster := image.NewRGBA(image.Rect(0, 0, 64, 36))
	var encoded bytes.Buffer
	if err := jpeg.Encode(&encoded, poster, nil); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(posterPath, encoded.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	counterPath := filepath.Join(fakeDir, "calls.log")
	script := fmt.Sprintf("#!/bin/sh\nprintf 'call\\n' >> %q\ncat %q\n", counterPath, posterPath)
	if err := os.WriteFile(filepath.Join(fakeDir, "ffmpeg"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", fakeDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	srv := testkit.NewMediaServer(t)
	if err := os.WriteFile(filepath.Join(srv.Root(), "clip.mp4"), []byte("fake"), 0o600); err != nil {
		t.Fatal(err)
	}
	target := srv.ThumbnailURL("clip.mp4", "video/mp4", 0, 0)
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			resp, body := fetchMedia(t, target)
			if config, err := jpeg.DecodeConfig(bytes.NewReader(body)); err != nil || resp.StatusCode != 200 || config.Width != 64 {
				t.Errorf("singleflight thumb = %d %dx%d %v", resp.StatusCode, config.Width, config.Height, err)
			}
		}()
	}
	wg.Wait()
	if calls := readCallCount(t, counterPath); calls != 1 {
		t.Fatalf("cold generation calls = %d, want 1", calls)
	}
	fetchMedia(t, target)
	if calls := readCallCount(t, counterPath); calls != 1 {
		t.Fatalf("cached generation calls = %d, want 1", calls)
	}
}

// installBlockingFFmpeg 安装阻塞式假 ffmpeg：把输入文件描述符的大小记入 calls.log，
// 等 release 文件出现后输出固定封面
func installBlockingFFmpeg(t *testing.T) (callsPath, releasePath string) {
	t.Helper()
	fakeDir := t.TempDir()
	posterPath := filepath.Join(fakeDir, "poster.jpg")
	poster := image.NewRGBA(image.Rect(0, 0, 64, 36))
	var encoded bytes.Buffer
	if err := jpeg.Encode(&encoded, poster, nil); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(posterPath, encoded.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	callsPath = filepath.Join(fakeDir, "calls.log")
	releasePath = filepath.Join(fakeDir, "release")
	script := fmt.Sprintf(
		"#!/bin/sh\nprintf '%%s\\n' \"$(wc -c <&3 | tr -d '[:space:]')\" >> %q\nwhile [ ! -f %q ]; do sleep 0.02; done\ncat %q\n",
		callsPath, releasePath, posterPath,
	)
	if err := os.WriteFile(filepath.Join(fakeDir, "ffmpeg"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", fakeDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return callsPath, releasePath
}

func fetchJpegThumb(target string) error {
	response, err := http.Get(target)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		return err
	}
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("status %d", response.StatusCode)
	}
	if _, err := jpeg.Decode(bytes.NewReader(body)); err != nil {
		return fmt.Errorf("invalid JPEG: %w", err)
	}
	return nil
}

func callCount(path string) int {
	content, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	return strings.Count(string(content), "\n")
}

func callInputSizes(t *testing.T, path string) []string {
	t.Helper()
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSpace(string(content)), "\n")
}

// waitForStableCallCount 等 ffmpeg 调用数停止增长，即所有并发槽位都已占满
func waitForStableCallCount(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	previous, stable := -1, 0
	for {
		current := callCount(path)
		if current == previous {
			stable++
			if stable >= 20 && current > 0 {
				return
			}
		} else {
			stable = 0
		}
		previous = current
		if time.Now().After(deadline) {
			t.Fatalf("ffmpeg call count did not stabilize (calls=%d)", current)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// serial: 覆盖进程级 PATH 注入，验证排队中的请求取消后立即退出且不启动 FFmpeg
func TestMediaServerVideoThumbnailQueueCancel(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("fake ffmpeg shim requires a POSIX shell")
	}
	callsPath, releasePath := installBlockingFFmpeg(t)
	srv := testkit.NewMediaServer(t)

	const blockers = 4
	blocked := make(chan error, blockers)
	for index := range blockers {
		name := fmt.Sprintf("blocker-%d.mp4", index)
		if err := os.WriteFile(filepath.Join(srv.Root(), name), []byte(fmt.Sprintf("blocker-%d", index)), 0o600); err != nil {
			t.Fatal(err)
		}
		target := srv.ThumbnailURL(name, "video/mp4", 0, 0)
		go func() { blocked <- fetchJpegThumb(target) }()
	}
	waitForStableCallCount(t, callsPath)

	queuedContent := []byte("queued-source")
	if err := os.WriteFile(filepath.Join(srv.Root(), "queued.mp4"), queuedContent, 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.ThumbnailURL("queued.mp4", "video/mp4", 0, 0), nil)
	if err != nil {
		t.Fatal(err)
	}
	queued := make(chan error, 1)
	go func() {
		response, err := http.DefaultClient.Do(request)
		if err == nil {
			response.Body.Close()
			err = fmt.Errorf("queued request completed with status %d", response.StatusCode)
		}
		queued <- err
	}()
	time.Sleep(200 * time.Millisecond) // 等排队请求进入槽位等待
	cancel()
	select {
	case err := <-queued:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("queued request = %v, want cancellation", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("queued request did not exit after cancellation")
	}
	// 验证最后等待者取消后立刻重进同 key 不会搭车已取消的 pending 调用而返回 404
	requeuedContent := []byte("requeued-source-payload")
	if err := os.WriteFile(filepath.Join(srv.Root(), "requeued.mp4"), requeuedContent, 0o600); err != nil {
		t.Fatal(err)
	}
	requeuedTarget := srv.ThumbnailURL("requeued.mp4", "video/mp4", 0, 0)
	reCtx, reCancel := context.WithCancel(context.Background())
	defer reCancel()
	reReq, err := http.NewRequestWithContext(reCtx, http.MethodGet, requeuedTarget, nil)
	if err != nil {
		t.Fatal(err)
	}
	reDone := make(chan error, 1)
	go func() {
		response, err := http.DefaultClient.Do(reReq)
		if err == nil {
			response.Body.Close()
			err = fmt.Errorf("cancelled requeued request completed with status %d", response.StatusCode)
		}
		reDone <- err
	}()
	time.Sleep(100 * time.Millisecond) // 等请求进入槽位等待
	reCancel()
	select {
	case err := <-reDone:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancelled requeued request = %v, want cancellation", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("cancelled requeued request did not exit")
	}
	retry := make(chan error, 1)
	go func() { retry <- fetchJpegThumb(requeuedTarget) }()
	// 等服务端观察到取消与重试后再释放槽位
	time.Sleep(300 * time.Millisecond)
	if err := os.WriteFile(releasePath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for range blockers {
		if err := <-blocked; err != nil {
			t.Fatalf("blocker thumbnail: %v", err)
		}
	}
	select {
	case err := <-retry:
		if err != nil {
			t.Fatalf("requeued thumbnail after cancellation: %v", err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("requeued thumbnail timed out")
	}
	waitForStableCallCount(t, callsPath)
	sizes := callInputSizes(t, callsPath)
	blockerSize := strconv.Itoa(len("blocker-0"))
	requeuedSize := strconv.Itoa(len(requeuedContent))
	if len(sizes) != blockers+1 {
		t.Fatalf("ffmpeg calls = %v, want %d calls", sizes, blockers+1)
	}
	requeuedCalls := 0
	for _, size := range sizes {
		switch size {
		case blockerSize:
		case requeuedSize:
			requeuedCalls++
		default:
			t.Fatalf("ffmpeg ran for the cancelled queued request (sizes=%v)", sizes)
		}
	}
	if requeuedCalls != 1 {
		t.Fatalf("ffmpeg calls for requeued = %d, want 1", requeuedCalls)
	}
	if _, err := os.Stat(filepath.Join(srv.Root(), "queued.mp4.thumb.jpg")); !os.IsNotExist(err) {
		t.Fatalf("cancelled request produced a thumbnail cache: %v", err)
	}
	if _, err := os.Stat(filepath.Join(srv.Root(), "requeued.mp4.thumb.jpg")); err != nil {
		t.Fatalf("requeued request did not produce a thumbnail cache: %v", err)
	}
}

// serial: 覆盖进程级 PATH 注入，验证同 key 等待者取消不会中止仍在排队的生成者
func TestMediaServerVideoThumbnailWaiterCancel(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("fake ffmpeg shim requires a POSIX shell")
	}
	callsPath, releasePath := installBlockingFFmpeg(t)
	srv := testkit.NewMediaServer(t)

	const blockers = 4
	blocked := make(chan error, blockers)
	for index := range blockers {
		name := fmt.Sprintf("blocker-%d.mp4", index)
		if err := os.WriteFile(filepath.Join(srv.Root(), name), []byte(fmt.Sprintf("blocker-%d", index)), 0o600); err != nil {
			t.Fatal(err)
		}
		target := srv.ThumbnailURL(name, "video/mp4", 0, 0)
		go func() { blocked <- fetchJpegThumb(target) }()
	}
	waitForStableCallCount(t, callsPath)

	source := []byte("clip-source")
	if err := os.WriteFile(filepath.Join(srv.Root(), "clip.mp4"), source, 0o600); err != nil {
		t.Fatal(err)
	}
	target := srv.ThumbnailURL("clip.mp4", "video/mp4", 0, 0)
	generated := make(chan error, 1)
	go func() { generated <- fetchJpegThumb(target) }()
	time.Sleep(100 * time.Millisecond) // 等首个请求成为同 key 生成者并排队

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		t.Fatal(err)
	}
	waiter := make(chan error, 1)
	go func() {
		response, err := http.DefaultClient.Do(request)
		if err == nil {
			response.Body.Close()
			err = fmt.Errorf("waiter completed with status %d", response.StatusCode)
		}
		waiter <- err
	}()
	time.Sleep(100 * time.Millisecond) // 等等待者加入同 key 调用
	cancel()
	select {
	case err := <-waiter:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("waiter = %v, want cancellation", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("waiter did not exit after cancellation")
	}
	time.Sleep(300 * time.Millisecond) // 等服务端观察取消，确认生成者的排队未被中止
	if err := os.WriteFile(releasePath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-generated:
		if err != nil {
			t.Fatalf("generation after waiter cancellation: %v", err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("generation was aborted by waiter cancellation")
	}
	for range blockers {
		if err := <-blocked; err != nil {
			t.Fatalf("blocker thumbnail: %v", err)
		}
	}
	sourceSize := strconv.Itoa(len(source))
	found := 0
	for _, size := range callInputSizes(t, callsPath) {
		if size == sourceSize {
			found++
		}
	}
	if found != 1 {
		t.Fatalf("ffmpeg calls for source = %d, want 1", found)
	}
}

func writeTestVideo(t *testing.T, path string, width, height int, faststart bool) []byte {
	t.Helper()
	args := []string{
		"-y", "-nostdin", "-v", "error",
		"-f", "lavfi", "-i", fmt.Sprintf("color=c=0x336699:size=%dx%d:rate=10", width, height),
		"-t", "0.6", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
	}
	if faststart {
		args = append(args, "-movflags", "+faststart")
	}
	if out, err := exec.Command("ffmpeg", append(args, path)...).CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg: %v %s", err, out)
	}
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return content
}

func topLevelAtomOffset(t *testing.T, content []byte, name string) int64 {
	t.Helper()
	offset := int64(0)
	for offset+8 <= int64(len(content)) {
		size := int64(binary.BigEndian.Uint32(content[offset:]))
		kind := string(content[offset+4 : offset+8])
		if kind == name {
			return offset
		}
		if size == 1 {
			if offset+16 > int64(len(content)) {
				break
			}
			size = int64(binary.BigEndian.Uint64(content[offset+8:]))
		}
		if size < 8 {
			break
		}
		offset += size
	}
	t.Fatalf("missing %q atom", name)
	return -1
}

func readCallCount(t *testing.T, path string) int {
	t.Helper()
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return strings.Count(string(content), "call\n")
}

func TestMediaServerCloseAndThumbnails(t *testing.T) {
	t.Parallel()
	t.Run("close_releases_port", func(t *testing.T) {
		t.Parallel()
		srv, _ := platform.NewMediaServer(t.TempDir())
		u, _ := url.Parse(srv.URL("sample.png"))
		if err := srv.Close(); err != nil {
			t.Fatal(err)
		}
		if _, err := http.Get(srv.URL("sample.png")); err == nil {
			t.Fatal("request succeeded after close")
		}
		ln, err := net.Listen("tcp", u.Host)
		if err != nil {
			t.Fatalf("port %s not released: %v", u.Host, err)
		}
		ln.Close()

		shutdownSrv, _ := platform.NewMediaServer(t.TempDir())
		su, _ := url.Parse(shutdownSrv.URL("sample.png"))
		if err := platform.NewQuitCoordinator(testkit.OpenStore(t), platform.NewChanges(), nil, shutdownSrv).Shutdown(context.Background()); err != nil {
			t.Fatal(err)
		}
		ln, err = net.Listen("tcp", su.Host)
		if err != nil {
			t.Fatalf("quit coordinator did not release %s: %v", su.Host, err)
		}
		ln.Close()
	})

	t.Run("thumbnails", func(t *testing.T) {
		t.Parallel()
		srv := testkit.NewMediaServer(t)
		writeNRGBA(t, filepath.Join(srv.Root(), "large.jpg"), 1600, 800, false)
		writeNRGBA(t, filepath.Join(srv.Root(), "alpha.png"), 1024, 1024, true)
		_ = os.WriteFile(filepath.Join(srv.Root(), "broken.png"), []byte("not an image"), 0o600)

		jpgURL := srv.ThumbnailURL("large.jpg", "image/jpeg", 1600, 800)
		var wg sync.WaitGroup
		for range 8 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				resp, body := fetchMedia(t, jpgURL)
				dec, _, err := image.Decode(bytes.NewReader(body))
				if err != nil || resp.StatusCode != 200 || dec.Bounds().Dx() != 512 || dec.Bounds().Dy() != 256 {
					t.Errorf("jpeg thumb = %d %v", resp.StatusCode, err)
				}
			}()
		}
		wg.Wait()
		if _, err := os.Stat(filepath.Join(srv.Root(), "large.jpg.thumb.jpg")); err != nil {
			t.Fatalf("jpeg cache missing: %v", err)
		}
		_, body := fetchMedia(t, srv.ThumbnailURL("alpha.png", "image/png", 1024, 1024))
		dec, format, err := image.Decode(bytes.NewReader(body))
		if err != nil || format != "png" || dec.Bounds().Dx() != 512 || dec.Bounds().Dy() != 512 {
			t.Fatalf("png thumb = %q %v", format, err)
		}
		thumbURL := srv.ThumbnailURL("large.jpg", "image/jpeg", 1600, 800)
		thumbResp, _ := fetchMedia(t, thumbURL)
		if vary := thumbResp.Header.Values("Vary"); len(vary) != 1 || vary[0] != "Origin" {
			t.Fatalf("GET /thumb without Origin Vary = %#v, want [\"Origin\"]", vary)
		}
		thumbHead, err := http.Head(thumbURL)
		if err != nil {
			t.Fatal(err)
		}
		thumbHead.Body.Close()
		if vary := thumbHead.Header.Values("Vary"); len(vary) != 1 || vary[0] != "Origin" {
			t.Fatalf("HEAD /thumb without Origin Vary = %#v, want [\"Origin\"]", vary)
		}
		for _, skip := range []struct {
			name, mime string
			w, h       int
		}{{"small.png", "image/png", 512, 300}, {"anim.gif", "image/gif", 2000, 2000}} {
			if got := srv.ThumbnailURL(skip.name, skip.mime, skip.w, skip.h); got != "" {
				t.Errorf("ThumbnailURL(%s) = %q", skip.name, got)
			}
		}
		wantVideoThumb := runtime.GOOS == "linux" || runtime.GOOS == "darwin"
		if got := srv.ThumbnailURL("clip.mp4", "video/mp4", 1920, 1080); (got != "") != wantVideoThumb {
			t.Errorf("ThumbnailURL(video/mp4) = %q, wantNonEmpty=%v", got, wantVideoThumb)
		}
		if got := srv.ThumbnailURL("clip.webm", "video/webm", 0, 0); (got != "") != wantVideoThumb {
			t.Errorf("ThumbnailURL(video/webm) = %q, wantNonEmpty=%v", got, wantVideoThumb)
		}
		if resp, fb := fetchMedia(t, srv.ThumbnailURL("broken.png", "image/png", 2000, 2000)); resp.StatusCode != 200 || string(fb) != "not an image" {
			t.Fatalf("fallback = %d %q", resp.StatusCode, fb)
		}
		for _, p := range platform.ThumbnailPaths("blob.png") {
			if src, ok := platform.ThumbnailSource(p); !ok || src != "blob.png" {
				t.Errorf("ThumbnailSource(%q) = %q, %v", p, src, ok)
			}
		}
		if _, ok := platform.ThumbnailSource("blob.png"); ok {
			t.Error("ThumbnailSource accepted managed file")
		}
	})
}
