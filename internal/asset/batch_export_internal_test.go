package asset

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
)

type cancellingReader struct {
	data   []byte
	offset int
	cancel context.CancelFunc
	calls  int
}

func (r *cancellingReader) Read(p []byte) (int, error) {
	if r.calls == 1 {
		r.cancel()
	}
	r.calls++
	if r.offset >= len(r.data) {
		return 0, errors.New("unexpected EOF")
	}
	n := copy(p, r.data[r.offset:])
	r.offset += n
	return n, nil
}

// serial: 临时替换包内 linkExportFile 验证硬链不支持时回退 O_CREATE|O_EXCL，不启用 t.Parallel()
func TestExportFallsBackToExclusiveCreateWhenHardLinkUnsupported(t *testing.T) {
	media, err := platform.NewMediaServer(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = media.Close() })
	svc := New(nil, nil, media)

	payload := bytes.Repeat([]byte("kurobako-export-fallback-"), 4096)
	if err := os.WriteFile(filepath.Join(media.Root(), "src.bin"), payload, 0o600); err != nil {
		t.Fatal(err)
	}
	targetDir := t.TempDir()
	existing := []byte("keep-me")
	if err := os.WriteFile(filepath.Join(targetDir, "item.bin"), existing, 0o600); err != nil {
		t.Fatal(err)
	}

	previous := linkExportFile
	linkExportFile = func(string, string) error { return syscall.ENOTSUP }
	t.Cleanup(func() { linkExportFile = previous })

	name, path, err := svc.ExportMediaToDirectory(context.Background(), "src.bin", targetDir, "item.bin", ".bin", "image")
	if err != nil || name != "item (2).bin" {
		t.Fatalf("fallback export = (%q, %q, %v)", name, path, err)
	}
	if got, _ := os.ReadFile(filepath.Join(targetDir, "item.bin")); !bytes.Equal(got, existing) {
		t.Fatalf("existing file mutated under fallback: %q", got)
	}
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("fallback file mismatch: err=%v len=%d", err, len(got))
	}
	entries, _ := os.ReadDir(targetDir)
	if len(entries) != 2 {
		t.Fatalf("fallback left stray files: %v", entries)
	}

	// 验证分段可取消拷贝在真实 .kurobako-export-*.tmp 写入首块后取消会立即中止且不留下残片
	cancelDir := t.TempDir()
	cancelCtx, cancel := context.WithCancel(context.Background())
	reader := &cancellingReader{data: make([]byte, 256*1024), cancel: cancel}
	sawPartialTmp := false
	svc.SetBatchExportChunkHook(func(tmpPath string, written int64) {
		info, statErr := os.Stat(tmpPath)
		if statErr == nil && info.Size() == written && written > 0 && written < int64(len(reader.data)) {
			sawPartialTmp = true
		}
	})
	t.Cleanup(func() { svc.SetBatchExportChunkHook(nil) })
	_, _, err = svc.writeExportFileToDirectory(cancelCtx, cancelDir, "large", ".bin", int64(len(reader.data)), func(ctx context.Context, dst *os.File, onChunk func(int64)) error {
		return copyCancellable(ctx, dst, reader, int64(len(reader.data)), onChunk)
	})
	appErr, ok := platform.AsAppError(err)
	if !ok || appErr.Code != "export_cancelled" {
		t.Fatalf("mid-copy cancel err = %v, want export_cancelled", err)
	}
	if !sawPartialTmp {
		t.Fatal("expected partial .kurobako-export-*.tmp file to exist before cancellation")
	}
	if entries, _ := os.ReadDir(cancelDir); len(entries) != 0 {
		t.Fatalf("cancelled fallback left files: %v", entries)
	}
}
