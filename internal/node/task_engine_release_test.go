package node_test

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestAbandonAndCloseReleaseLateMediaOnce(t *testing.T) {
	t.Parallel()
	t.Run("abandon_during_remote_download", func(t *testing.T) {
		t.Parallel()
		downloadEntered, downloadCanceled := make(chan struct{}), make(chan struct{})
		releaseGate := make(chan struct{})
		release := gateReleaser(t, releaseGate)
		var srv *httptest.Server
		srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/v2/video_generation":
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"task_id":"late-download"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v2/query/video_generation/late-download":
				w.Header().Set("Content-Type", "application/json")
				_, _ = fmt.Fprintf(w, `{"task_id":"late-download","status":"succeeded","content":{"url":%q}}`, srv.URL+"/media/late.mp4")
			case r.Method == http.MethodGet && r.URL.Path == "/media/late.mp4":
				select {
				case downloadEntered <- struct{}{}:
				default:
				}
				select {
				case <-r.Context().Done():
					close(downloadCanceled)
				case <-releaseGate:
				}
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(func() {
			release()
			srv.Close()
		})
		f := newMiniMaxEnv(t, defaultEngineOptions())
		provider := createMiniMaxProvider(t, f, "晚到下载", srv.URL, "late-download-key")
		var successes atomic.Int64
		unsub := f.changes.Subscribe(func(c platform.Change) {
			if c.Resource == platform.TaskResource && c.Kind == "updated" {
				if task, err := f.catalog.GetTask(context.Background(), c.ID); err == nil && task.Status == generation.TaskStatusSucceeded {
					successes.Add(1)
				}
			}
		})
		defer unsub()

		task := createProviderAndSubmit(t, f, "project", "video", provider.ID, "MiniMax-H3", "text-to-video", "晚到下载", nil)
		select {
		case <-downloadEntered:
		case <-waitDeadline(t):
			t.Fatal("download did not start")
		}
		abandoned, err := f.catalog.AbandonTask(f.ctx, task.ID)
		if err != nil || abandoned.Status != generation.TaskStatusAbandoned || abandoned.FinishedAt == 0 {
			t.Fatalf("abandon = %#v err=%v", abandoned, err)
		}
		select {
		case <-downloadCanceled:
		case <-waitDeadline(t):
			t.Fatal("late download was not canceled")
		}
		awaitEngineClose(t, f.catalog, release)
		cur, err := f.catalog.GetTask(f.ctx, task.ID)
		if err != nil || cur.Status != generation.TaskStatusAbandoned || cur.OutputAssetID != "" ||
			successes.Load() != 0 || countRows(t, f, "generation_versions") != 0 ||
			countRows(t, f, "project_assets") != 0 || countRows(t, f, "blobs") != 0 {
			t.Fatalf("late download task=%#v successes=%d versions=%d assets=%d blobs=%d err=%v",
				cur, successes.Load(), countRows(t, f, "generation_versions"), countRows(t, f, "project_assets"), countRows(t, f, "blobs"), err)
		}
	})

	t.Run("abandon_before_archive_commit_releases_prepared_file", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetInitialV2Status("succeeded")
		fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
		archiveReady := make(chan struct{}, 1)
		releaseArchive := make(chan struct{})
		release := gateReleaser(t, releaseArchive)
		var readyOnce sync.Once
		options := defaultEngineOptions()
		options.Hooks = &generation.EngineTestHooks{
			OnBeforeArchiveCommit: func(ctx context.Context, _ string) {
				readyOnce.Do(func() {
					select {
					case archiveReady <- struct{}{}:
					default:
					}
				})
				select {
				case <-releaseArchive:
				case <-ctx.Done():
					// 保持屏障直到测试显式释放，确保 Abandon 先赢得写锁 CAS
					<-releaseArchive
				}
			},
		}
		f := newMiniMaxEnv(t, options)
		provider := createMiniMaxProvider(t, f, "晚到归档", fake.URL(), "late-archive-key")
		var successes atomic.Int64
		unsub := f.changes.Subscribe(func(c platform.Change) {
			if c.Resource == platform.TaskResource && c.Kind == "updated" {
				if task, err := f.catalog.GetTask(context.Background(), c.ID); err == nil && task.Status == generation.TaskStatusSucceeded {
					successes.Add(1)
				}
			}
		})
		defer unsub()

		task := createProviderAndSubmit(t, f, "project", "video", provider.ID, "MiniMax-H3", "text-to-video", "晚到归档", nil)
		select {
		case <-archiveReady:
		case <-waitDeadline(t):
			t.Fatal("archive commit barrier did not fire")
		}
		abandoned, err := f.catalog.AbandonTask(f.ctx, task.ID)
		if err != nil || abandoned.Status != generation.TaskStatusAbandoned {
			t.Fatalf("abandon = %#v err=%v", abandoned, err)
		}
		release()
		awaitEngineClose(t, f.catalog, release)
		cur, err := f.catalog.GetTask(f.ctx, task.ID)
		if err != nil || cur.Status != generation.TaskStatusAbandoned || cur.OutputAssetID != "" ||
			successes.Load() != 0 || countRows(t, f, "generation_versions") != 0 ||
			countRows(t, f, "project_assets") != 0 || countRows(t, f, "blobs") != 0 ||
			countRows(t, f, "generation_task_inputs") != 0 || mediaFileNames(t, f) != "" {
			t.Fatalf("late archive task=%#v successes=%d versions=%d assets=%d blobs=%d files=%q err=%v",
				cur, successes.Load(), countRows(t, f, "generation_versions"), countRows(t, f, "project_assets"),
				countRows(t, f, "blobs"), mediaFileNames(t, f), err)
		}
		if fake.Count("/v2/video_generation") != 1 {
			t.Fatalf("submit count = %d", fake.Count("/v2/video_generation"))
		}
	})

	t.Run("close_waits_for_late_submit_and_keeps_ambiguous", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetMediaBytes(nil, nil, cachedTestMP4(t))
		submitReady := make(chan struct{}, 1)
		hookCtxDone := make(chan struct{})
		releaseHook := make(chan struct{})
		release := gateReleaser(t, releaseHook)
		var readyOnce sync.Once
		var ctxOnce sync.Once
		options := defaultEngineOptions()
		options.Hooks = &generation.EngineTestHooks{
			OnBeforeSubmitHTTP: func(ctx context.Context, _ string) {
				readyOnce.Do(func() {
					select {
					case submitReady <- struct{}{}:
					default:
					}
				})
				go func() {
					<-ctx.Done()
					ctxOnce.Do(func() { close(hookCtxDone) })
				}()
				<-releaseHook
			},
		}
		f := newMiniMaxEnv(t, options)
		provider := createMiniMaxProvider(t, f, "关闭提交", fake.URL(), "close-submit-key")
		task := createProviderAndSubmit(t, f, "project", "video", provider.ID, "MiniMax-H3", "text-to-video", "关闭提交", nil)
		select {
		case <-submitReady:
		case <-waitDeadline(t):
			t.Fatal("submit hook did not fire")
		}
		closeResult, closeDone := make(chan error, 1), make(chan struct{})
		go func() {
			defer close(closeDone)
			closeResult <- f.catalog.Close()
		}()
		t.Cleanup(func() {
			release()
			select {
			case <-closeDone:
			case <-waitDeadline(t):
				t.Error("engine close did not finish after release")
			}
		})
		select {
		case <-hookCtxDone:
		case <-waitDeadline(t):
			t.Fatal("engine close did not cancel in-flight submit")
		}
		select {
		case <-closeDone:
			t.Fatal("engine close returned while submit worker was still blocked")
		default:
		}
		release()
		select {
		case <-closeDone:
			if err := <-closeResult; err != nil {
				t.Fatal(err)
			}
		case <-waitDeadline(t):
			t.Fatal("engine close did not return after late submit release")
		}
		cur, err := f.catalog.GetTask(f.ctx, task.ID)
		if err != nil || cur.Status != generation.TaskStatusUncertain || cur.SubmitEvidence != generation.SubmitEvidenceAmbiguous ||
			cur.RemoteTaskID != "" || cur.OutputAssetID != "" || cur.ErrorCode == "" ||
			countRows(t, f, "generation_task_inputs") != 0 || countRows(t, f, "generation_versions") != 0 ||
			countRows(t, f, "project_assets") != 0 || fake.Count("/v2/video_generation") != 0 {
			t.Fatalf("closed ambiguous task=%#v inputs=%d versions=%d assets=%d submits=%d err=%v",
				cur, countRows(t, f, "generation_task_inputs"), countRows(t, f, "generation_versions"),
				countRows(t, f, "project_assets"), fake.Count("/v2/video_generation"), err)
		}
	})
}

// serial: 工单 25 恢复的刷新与远端过期测试将使用共享回环守卫，禁止并行执行
func TestRefreshAwakensNonBlockingAndRemoteExpiry(t *testing.T) {
	t.Skip("TODO(issue-25): restore manual RefreshTask wake, busy guard and remote expiry tests")
}
