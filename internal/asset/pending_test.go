package asset_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/testkit"
)

type blockingReader struct {
	prefix  []byte
	entered chan struct{}
	release chan struct{}
	rest    []byte
	stage   int
	offset  int
}

func (reader *blockingReader) Read(p []byte) (int, error) {
	switch reader.stage {
	case 0:
		n := copy(p, reader.prefix[reader.offset:])
		reader.offset += n
		if reader.offset >= len(reader.prefix) {
			reader.stage = 1
			reader.offset = 0
			close(reader.entered)
		}
		return n, nil
	case 1:
		<-reader.release
		reader.stage = 2
		fallthrough
	default:
		if reader.offset >= len(reader.rest) {
			return 0, io.EOF
		}
		n := copy(p, reader.rest[reader.offset:])
		reader.offset += n
		return n, nil
	}
}

func TestPendingUploadLifecycleAndReadyQueries(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)
	f.service.RegisterProjectChecker(projectCheckerFunc(func(_ context.Context, projectID string) (bool, error) {
		return projectID == "project-1", nil
	}))

	if _, err := f.service.BeginPendingUpload(f.ctx, "project-1", "text", "bad.txt"); err == nil {
		t.Fatal("expected error for text pending upload")
	}
	if _, err := f.service.BeginPendingUpload(f.ctx, "missing-project", "image", "bad.png"); err == nil {
		t.Fatal("expected error for missing project")
	}

	pending, err := f.service.BeginPendingUpload(f.ctx, "project-1", "image", "shot.png")
	if err != nil {
		t.Fatal(err)
	}
	if pending.ID == "" || pending.Status != asset.StatusPending || pending.BlobID != "" || pending.Name != "shot.png" {
		t.Fatalf("pending = %#v", pending)
	}

	// pending 素材不计入就绪统计、封面、预览、摘要与项目素材列表，仅在单条 GetAsset 中可见其 pending 状态
	counts, err := f.service.CountProjectMediaAssets(f.ctx, []string{"project-1"})
	if err != nil || counts["project-1"] != 0 {
		t.Fatalf("counts while pending = %#v, err=%v", counts, err)
	}
	covers, err := f.service.FirstProjectCovers(f.ctx, []string{"project-1"})
	if err != nil || len(covers) != 0 {
		t.Fatalf("covers while pending = %#v, err=%v", covers, err)
	}
	previews, err := f.service.GetMediaPreviews(f.ctx, []string{pending.ID})
	if err != nil || len(previews) != 0 {
		t.Fatalf("previews while pending = %#v, err=%v", previews, err)
	}
	summaries, err := f.service.GetAssetSummaries(f.ctx, []string{pending.ID})
	if err != nil || len(summaries) != 0 {
		t.Fatalf("summaries while pending = %#v, err=%v", summaries, err)
	}
	list, err := f.service.ListProjectAssets(f.ctx, "project-1")
	if err != nil || len(list) != 0 {
		t.Fatalf("ListProjectAssets while pending = %#v, err=%v", list, err)
	}
	gotPending, err := f.service.GetAsset(f.ctx, pending.ID)
	if err != nil || gotPending.Status != asset.StatusPending {
		t.Fatalf("GetAsset while pending = %#v, err=%v", gotPending, err)
	}

	pngBytes := testkit.PNG(6, 5)
	target := "/upload?" + url.Values{"asset_id": {pending.ID}, "name": {"final.png"}}.Encode()
	req := httptest.NewRequest(http.MethodPost, target, bytes.NewReader(pngBytes)).WithContext(f.ctx)
	req.Header.Set("Content-Type", "image/png")
	rec := httptest.NewRecorder()
	asset.MediaUploadHandler(f.service).ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("complete pending status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var ready asset.Asset
	if err := json.NewDecoder(rec.Body).Decode(&ready); err != nil {
		t.Fatal(err)
	}
	if ready.ID != pending.ID || ready.Status != asset.StatusReady || ready.BlobID == "" ||
		ready.Width != 6 || ready.Height != 5 || ready.Name != "final.png" {
		t.Fatalf("ready asset = %#v", ready)
	}
	if got := fetchBody(t, ready.MediaURL); !bytes.Equal(got, pngBytes) {
		t.Fatal("uploaded media content mismatch")
	}

	counts, err = f.service.CountProjectMediaAssets(f.ctx, []string{"project-1"})
	if err != nil || counts["project-1"] != 1 {
		t.Fatalf("counts after ready = %#v, err=%v", counts, err)
	}
	covers, err = f.service.FirstProjectCovers(f.ctx, []string{"project-1"})
	if err != nil || len(covers) != 1 {
		t.Fatalf("covers after ready = %#v, err=%v", covers, err)
	}
	if _, err := f.service.CompletePendingUpload(f.ctx, ready.ID, "again.png", "image/png", bytes.NewReader(pngBytes)); !errors.Is(err, asset.ErrUploadNotPending) {
		t.Fatalf("second complete err = %v, want ErrUploadNotPending", err)
	}
	if err := f.service.CleanupFailedUpload(f.ctx, ready.ID); !errors.Is(err, asset.ErrAssetNotRemovableUpload) {
		t.Fatalf("cleanup ready err = %v, want ErrAssetNotRemovableUpload", err)
	}
}

func TestPendingUploadFailureAndCleanup(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)

	corrupt, err := f.service.BeginPendingUpload(f.ctx, "project-1", "image", "corrupt.png")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.CompletePendingUpload(f.ctx, corrupt.ID, "corrupt.png", "image/png", bytes.NewReader([]byte("not-a-png"))); err == nil {
		t.Fatal("expected corrupt upload to fail")
	}
	got, err := f.service.GetAsset(f.ctx, corrupt.ID)
	if err != nil || got.Status != asset.StatusFailed || got.BlobID != "" {
		t.Fatalf("corrupt asset = %#v, err=%v", got, err)
	}
	if err := f.service.CleanupFailedUpload(f.ctx, corrupt.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.GetAsset(f.ctx, corrupt.ID); !errors.Is(err, asset.ErrAssetNotFound) {
		t.Fatalf("cleaned failed asset err = %v, want ErrAssetNotFound", err)
	}

	aborted, err := f.service.BeginPendingUpload(f.ctx, "project-1", "video", "clip.mp4")
	if err != nil {
		t.Fatal(err)
	}
	failed, err := f.service.FailPendingUpload(f.ctx, aborted.ID)
	if err != nil || failed.Status != asset.StatusFailed {
		t.Fatalf("FailPendingUpload = %#v, err=%v", failed, err)
	}
	// 幂等再次标记失败不报错
	if again, err := f.service.FailPendingUpload(f.ctx, aborted.ID); err != nil || again.Status != asset.StatusFailed {
		t.Fatalf("second FailPendingUpload = %#v, err=%v", again, err)
	}
	if err := f.service.CleanupFailedUpload(f.ctx, aborted.ID); err != nil {
		t.Fatal(err)
	}
	// 对已清理的记录重复清理保持幂等
	if err := f.service.CleanupFailedUpload(f.ctx, aborted.ID); err != nil {
		t.Fatalf("idempotent cleanup err = %v", err)
	}
}

func TestPendingUploadExcludedDuringRuntimeGCAndCleanedOnRestart(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)

	keptReady := uploadTestPNG(t, f, "project-1", "ready.png", 12)
	activePending, err := f.service.BeginPendingUpload(f.ctx, "project-1", "image", "streaming.png")
	if err != nil {
		t.Fatal(err)
	}
	pngBytes := testkit.PNG(8, 4)
	reader := &blockingReader{
		prefix:  pngBytes[:8],
		rest:    pngBytes[8:],
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}

	var (
		completed asset.Asset
		uploadErr error
		wg        sync.WaitGroup
	)
	wg.Add(1)
	go func() {
		defer wg.Done()
		completed, uploadErr = f.service.CompletePendingUpload(f.ctx, activePending.ID, "streaming.png", "image/png", reader)
	}()

	<-reader.entered
	// 写入一个无关的孤儿临时文件，验证运行期 GC 会清理孤儿文件但绝不触碰活跃 pending 记录与在途临时文件
	orphanTmp := filepath.Join(f.media.Root(), "orphan-leftover.tmp")
	if err := os.WriteFile(orphanTmp, []byte("orphan"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := f.service.CleanupIncompleteArchives(f.ctx); err != nil {
		t.Fatal(err)
	}
	requireMissing(t, orphanTmp)
	if stillPending, err := f.service.GetAsset(f.ctx, activePending.ID); err != nil || stillPending.Status != asset.StatusPending {
		t.Fatalf("active pending harmed by runtime GC: %#v, err=%v", stillPending, err)
	}

	close(reader.release)
	wg.Wait()
	if uploadErr != nil || completed.Status != asset.StatusReady || completed.BlobID == "" {
		t.Fatalf("completed = %#v, err=%v", completed, uploadErr)
	}
	if _, err := os.Stat(managedPath(f, completed.RelativePath)); err != nil {
		t.Fatalf("completed blob missing: %v", err)
	}

	// 制造残留的 pending 与 failed 记录，然后模拟应用重启（新 Service 实例的 activePending 为空）
	stalePending, err := f.service.BeginPendingUpload(f.ctx, "project-1", "image", "stale.png")
	if err != nil {
		t.Fatal(err)
	}
	staleFailed, err := f.service.BeginPendingUpload(f.ctx, "project-1", "audio", "failed.wav")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.FailPendingUpload(f.ctx, staleFailed.ID); err != nil {
		t.Fatal(err)
	}

	f.reopen(t)
	if err := f.service.CleanupIncompleteArchives(f.ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.GetAsset(f.ctx, stalePending.ID); !errors.Is(err, asset.ErrAssetNotFound) {
		t.Fatalf("stale pending survived restart cleanup: err=%v", err)
	}
	if _, err := f.service.GetAsset(f.ctx, staleFailed.ID); !errors.Is(err, asset.ErrAssetNotFound) {
		t.Fatalf("stale failed survived restart cleanup: err=%v", err)
	}
	if got, err := f.service.GetAsset(f.ctx, keptReady.ID); err != nil || got.Status != asset.StatusReady {
		t.Fatalf("ready asset lost after restart cleanup: %#v, err=%v", got, err)
	}
	if got, err := f.service.GetAsset(f.ctx, completed.ID); err != nil || got.Status != asset.StatusReady {
		t.Fatalf("completed asset lost after restart cleanup: %#v, err=%v", got, err)
	}
}

func assertBlobContent(t *testing.T, f *mediaFixture, blobID string, want []byte) {
	t.Helper()
	reader, err := f.service.OpenBlob(f.ctx, blobID)
	if err != nil {
		t.Fatalf("OpenBlob(%s) failed: %v", blobID, err)
	}
	defer reader.Close()
	got, err := io.ReadAll(reader)
	if err != nil {
		t.Fatalf("read blob %s failed: %v", blobID, err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("blob %s content mismatch: got %d bytes, want %d bytes", blobID, len(got), len(want))
	}
}

func TestPendingUploadConcurrentReclaimAndCleanup(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)

	const (
		uploadWorkers    = 6
		uploadsPerWorker = 6
		cleanupWorkers   = 4
		totalUploads     = uploadWorkers * uploadsPerWorker
	)

	var (
		uploadWG  sync.WaitGroup
		cleanupWG sync.WaitGroup
		stopGC    atomic.Bool
		gcRuns    atomic.Int64
		mu        sync.Mutex
		expected  = make(map[string][]byte, totalUploads)
		errs      = make(chan error, totalUploads*4+cleanupWorkers*4)
	)

	for range cleanupWorkers {
		cleanupWG.Add(1)
		go func() {
			defer cleanupWG.Done()
			for !stopGC.Load() {
				if err := f.service.CleanupIncompleteArchives(f.ctx); err != nil {
					errs <- err
					return
				}
				gcRuns.Add(1)
			}
		}()
	}

	for worker := range uploadWorkers {
		uploadWG.Add(1)
		go func(workerID int) {
			defer uploadWG.Done()
			for round := range uploadsPerWorker {
				shade := uint8(workerID*uploadsPerWorker + round + 1)
				payload := testkit.PNGShade(4, 3, shade)
				name := fmt.Sprintf("concurrent-%d-%d.png", workerID, round)

				pending, err := f.service.BeginPendingUpload(f.ctx, "project-1", "image", name)
				if err != nil {
					errs <- err
					return
				}
				ready, err := f.service.CompletePendingUpload(f.ctx, pending.ID, name, "image/png", bytes.NewReader(payload))
				if err != nil {
					errs <- err
					return
				}
				mu.Lock()
				expected[ready.ID] = payload
				mu.Unlock()

				if err := f.service.ReclaimUnreferencedBlobs(f.ctx, []string{ready.BlobID}); err != nil {
					errs <- err
					return
				}
			}
		}(worker)
	}

	uploadWG.Wait()
	stopGC.Store(true)
	cleanupWG.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	if gcRuns.Load() == 0 {
		t.Fatal("expected concurrent cleanup workers to run at least once")
	}

	// 收尾再跑一次清理，验证所有已提交资产及其磁盘文件在后续清理中依然完整存在
	if err := f.service.CleanupIncompleteArchives(f.ctx); err != nil {
		t.Fatal(err)
	}

	assets, err := f.service.ListProjectAssets(f.ctx, "project-1")
	if err != nil || len(assets) != totalUploads {
		t.Fatalf("assets = %d, want %d, err=%v", len(assets), totalUploads, err)
	}
	for _, record := range assets {
		if record.Status != asset.StatusReady || record.BlobID == "" {
			t.Fatalf("unexpected asset state: %#v", record)
		}
		want, ok := expected[record.ID]
		if !ok {
			t.Fatalf("unexpected asset id %s", record.ID)
		}
		assertBlobContent(t, f, record.BlobID, want)
	}
}

func TestPendingUploadCommitSurvivesConcurrentCleanupWithOrphans(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)

	// 预先放置一批孤儿文件，拉长 CleanupIncompleteArchives 的目录遍历时间，放大与提交/注销的交错窗口
	orphans := make([]string, 0, 40)
	for i := range 20 {
		tmpOrphan := filepath.Join(f.media.Root(), fmt.Sprintf("import-stale-%02d.tmp", i))
		pngOrphan := filepath.Join(f.media.Root(), fmt.Sprintf("orphan-%02d.png", i))
		if err := os.WriteFile(tmpOrphan, []byte("stale-tmp"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(pngOrphan, []byte("stale-png"), 0o600); err != nil {
			t.Fatal(err)
		}
		orphans = append(orphans, tmpOrphan, pngOrphan)
	}

	const (
		uploadWorkers    = 4
		uploadsPerWorker = 8
		cleanupWorkers   = 3
		totalUploads     = uploadWorkers * uploadsPerWorker
	)

	var (
		uploadWG  sync.WaitGroup
		cleanupWG sync.WaitGroup
		stopGC    atomic.Bool
		mu        sync.Mutex
		committed = make(map[string]struct {
			blobID  string
			payload []byte
		}, totalUploads)
		errs = make(chan error, totalUploads*2+cleanupWorkers*2)
	)

	for range cleanupWorkers {
		cleanupWG.Add(1)
		go func() {
			defer cleanupWG.Done()
			for !stopGC.Load() {
				if err := f.service.CleanupIncompleteArchives(f.ctx); err != nil {
					errs <- err
					return
				}
			}
		}()
	}

	for worker := range uploadWorkers {
		uploadWG.Add(1)
		go func(workerID int) {
			defer uploadWG.Done()
			for round := range uploadsPerWorker {
				payload := testkit.PNGShade(5, 4, uint8(workerID*uploadsPerWorker+round+10))
				name := fmt.Sprintf("commit-race-%d-%d.png", workerID, round)

				pending, err := f.service.BeginPendingUpload(f.ctx, "project-1", "image", name)
				if err != nil {
					errs <- err
					return
				}
				ready, err := f.service.CompletePendingUpload(f.ctx, pending.ID, name, "image/png", bytes.NewReader(payload))
				if err != nil {
					errs <- err
					return
				}
				mu.Lock()
				committed[ready.ID] = struct {
					blobID  string
					payload []byte
				}{blobID: ready.BlobID, payload: payload}
				mu.Unlock()
			}
		}(worker)
	}

	uploadWG.Wait()
	stopGC.Store(true)
	cleanupWG.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}

	if err := f.service.CleanupIncompleteArchives(f.ctx); err != nil {
		t.Fatal(err)
	}
	for _, orphanPath := range orphans {
		requireMissing(t, orphanPath)
	}

	if len(committed) != totalUploads {
		t.Fatalf("committed = %d, want %d", len(committed), totalUploads)
	}
	for assetID, want := range committed {
		got, err := f.service.GetAsset(f.ctx, assetID)
		if err != nil || got.Status != asset.StatusReady || got.BlobID != want.blobID {
			t.Fatalf("asset %s = %#v, err=%v", assetID, got, err)
		}
		assertBlobContent(t, f, want.blobID, want.payload)
	}
}

func TestPendingUploadConcurrentClaimFailedPruningAndRegularArchiveProtection(t *testing.T) {
	t.Parallel()
	f := openMediaFixture(t)

	// 1. 同一 asset_id 的两个并发 CompletePendingUpload 仅允许一个认领上传权
	pending, err := f.service.BeginPendingUpload(f.ctx, "project-1", "image", "race.png")
	if err != nil {
		t.Fatal(err)
	}
	pngBytes := testkit.PNG(6, 5)
	slowReader := &blockingReader{
		prefix:  pngBytes[:8],
		rest:    pngBytes[8:],
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	var (
		firstRes asset.Asset
		firstErr error
		wg       sync.WaitGroup
	)
	wg.Add(1)
	go func() {
		defer wg.Done()
		firstRes, firstErr = f.service.CompletePendingUpload(f.ctx, pending.ID, "race.png", "image/png", slowReader)
	}()
	<-slowReader.entered

	// 第二条并发上传必须立即被拒绝为 ErrUploadInProgress，且不得将占位改标 failed
	if _, secondErr := f.service.CompletePendingUpload(f.ctx, pending.ID, "dup.png", "image/png", bytes.NewReader([]byte("broken"))); !errors.Is(secondErr, asset.ErrUploadInProgress) {
		t.Fatalf("concurrent duplicate upload err = %v, want ErrUploadInProgress", secondErr)
	}
	close(slowReader.release)
	wg.Wait()
	if firstErr != nil || firstRes.Status != asset.StatusReady || firstRes.BlobID == "" {
		t.Fatalf("first upload failed after concurrent duplicate: res=%#v err=%v", firstRes, firstErr)
	}

	// 2. 连续失败的占位在下一次 BeginPendingUpload 时自动回收，不累积也不进入 ListProjectAssets
	fail1, err := f.service.BeginPendingUpload(f.ctx, "project-1", "image", "fail1.png")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.FailPendingUpload(f.ctx, fail1.ID); err != nil {
		t.Fatal(err)
	}
	fail2, err := f.service.BeginPendingUpload(f.ctx, "project-1", "image", "fail2.png")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.GetAsset(f.ctx, fail1.ID); !errors.Is(err, asset.ErrAssetNotFound) {
		t.Fatalf("previous failed placeholder not pruned on next BeginPendingUpload: err=%v", err)
	}
	if list, err := f.service.ListProjectAssets(f.ctx, "project-1"); err != nil || len(list) != 1 || list[0].ID != firstRes.ID {
		t.Fatalf("ListProjectAssets should only return ready assets: %#v, err=%v", list, err)
	}
	f.service.UnregisterProjectPending("project-1")
	if err := f.service.CleanupIncompleteArchives(f.ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.GetAsset(f.ctx, fail2.ID); !errors.Is(err, asset.ErrAssetNotFound) {
		t.Fatalf("unregistered pending survived cleanup: err=%v", err)
	}

	// 3. 普通媒体归档（PrepareMedia）同样受活跃路径保护，并发运行期 CleanupIncompleteArchives 不得误删其文件
	regularBytes := testkit.PNG(9, 7)
	regReader := &blockingReader{
		prefix:  regularBytes[:8],
		rest:    regularBytes[8:],
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	var (
		prepared *asset.PreparedMedia
		prepErr  error
	)
	wg.Add(1)
	go func() {
		defer wg.Done()
		prepared, prepErr = f.service.PrepareMedia(f.ctx, "project-1", "regular.png", "image/png", regReader, "image")
	}()
	<-regReader.entered
	if err := f.service.CleanupIncompleteArchives(f.ctx); err != nil {
		t.Fatal(err)
	}
	close(regReader.release)
	wg.Wait()
	if prepErr != nil {
		t.Fatalf("PrepareMedia failed under concurrent cleanup: %v", prepErr)
	}
	defer prepared.Release()
	// PrepareMedia 返回后、SQLite 提交前再次执行运行期 GC，正式目标文件仍应受保护不被误删
	if err := f.service.CleanupIncompleteArchives(f.ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(managedPath(f, prepared.Blob.RelativePath)); err != nil {
		t.Fatalf("regular archive target deleted before DB commit: %v", err)
	}
	if _, err := f.store.Transaction(f.ctx, prepared.Statements); err != nil {
		t.Fatal(err)
	}
	prepared.Commit()
	assertBlobContent(t, f, prepared.Blob.ID, regularBytes)
}
