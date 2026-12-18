package generation_test

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func (fixture *mediaTestFixture) setRemoteSubmit(remoteID string, nextPollAfter time.Duration) {
	fixture.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
		return generation.SubmitOutcome{
			Remote:        &generation.RemoteHandle{ID: remoteID},
			InitialStatus: generation.RemoteStatusQueued,
			NextPollAfter: nextPollAfter,
		}, nil
	})
}

func (fixture *mediaTestFixture) advanceToNextPoll(taskID string) {
	fixture.t.Helper()
	record := fixture.taskRecord(taskID)
	if record.NextPollAt == 0 {
		fixture.t.Fatalf("task %s has no next_poll_at", taskID)
	}
	delta := record.NextPollAt - fixture.clock.NowMs()
	if delta > 0 {
		fixture.clock.WaitPendingTimerAt(fixture.t, time.UnixMilli(record.NextPollAt))
		fixture.clock.Advance(time.Duration(delta) * time.Millisecond)
	}
}

func TestMediaDirectURLArchivesWithScopedAuthAndContentType(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name        string
		contentType string
		directMIME  string
		wantMIME    string
	}{
		{name: "content_type_wins", contentType: "image/png", directMIME: "audio/mpeg", wantMIME: "image/png"},
		{name: "fallback_direct_mime", contentType: "application/octet-stream", directMIME: "image/png", wantMIME: "image/png"},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			pngBytes := testkit.PNG(7, 5)
			var mu sync.Mutex
			var authHeaders []string
			var userAgents []string
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				mu.Lock()
				authHeaders = append(authHeaders, request.Header.Get("Authorization"))
				userAgents = append(userAgents, request.Header.Get("User-Agent"))
				mu.Unlock()
				writer.Header().Set("Content-Type", tc.contentType)
				_, _ = writer.Write(pngBytes)
			}))
			t.Cleanup(server.Close)
			var fixture *mediaTestFixture
			fixture = newMediaTestFixture(t, func(f *mediaTestFixture) {
				f.baseURL = server.URL
				f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
					return generation.SubmitOutcome{Direct: &generation.DirectOutput{
						URL: server.URL + "/media/output", Name: "remote-output.png", MIMEType: tc.directMIME,
					}}, nil
				})
			})
			input := fixture.importImageInput(0)
			summary := fixture.submit("node-direct-url", "直出URL", []generation.FrozenInput{input})
			final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
				return task.Status == generation.TaskStatusSucceeded || task.Status == generation.TaskStatusFailed
			})
			if final.Status != generation.TaskStatusSucceeded || final.OutputAssetID == "" {
				t.Fatalf("final = %#v", final)
			}
			archived, err := fixture.assets.GetAsset(fixture.ctx, final.OutputAssetID)
			if err != nil {
				t.Fatal(err)
			}
			if archived.MIMEType != tc.wantMIME || archived.Name != "asset-V1.png" {
				t.Fatalf("archived = %#v", archived)
			}
			reader, err := fixture.assets.OpenBlob(fixture.ctx, archived.BlobID)
			if err != nil {
				t.Fatal(err)
			}
			data, _ := io.ReadAll(reader)
			_ = reader.Close()
			if !bytes.Equal(data, pngBytes) {
				t.Fatal("archived bytes mismatch")
			}
			mu.Lock()
			defer mu.Unlock()
			if len(authHeaders) != 1 || authHeaders[0] != "Bearer test-mock-key-1" ||
				userAgents[0] != "Kurobako/0.1" {
				t.Fatalf("auth=%v ua=%v", authHeaders, userAgents)
			}
			if fixture.protocol.submitCount() != 1 {
				t.Fatalf("submit count = %d", fixture.protocol.submitCount())
			}
		})
	}
}

func TestMediaDirectURLExpiredAndRejectedStatusFailWithoutRetry(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name     string
		status   int
		wantCode string
		params   map[string]string
	}{
		{name: "forbidden", status: http.StatusForbidden, wantCode: generation.CodeDirectOutputURLExpired},
		{name: "not_found", status: http.StatusNotFound, wantCode: generation.CodeDirectOutputURLExpired},
		{name: "gone", status: http.StatusGone, wantCode: generation.CodeDirectOutputURLExpired},
		{
			name: "bad_request", status: http.StatusBadRequest, wantCode: "remote_rejected_request",
			params: map[string]string{"status": "400"},
		},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var requests atomic.Int64
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				requests.Add(1)
				http.Error(writer, `{"error":{"message":"rejected"}}`, tc.status)
			}))
			t.Cleanup(server.Close)
			var fixture *mediaTestFixture
			fixture = newMediaTestFixture(t, func(f *mediaTestFixture) {
				f.baseURL = server.URL
				f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
					return generation.SubmitOutcome{Direct: &generation.DirectOutput{
						URL: server.URL + "/expired", Name: "expired.png", MIMEType: "image/png",
					}}, nil
				})
			})
			recorder := testkit.NewChangeRecorder(t, fixture.changes)
			input := fixture.importImageInput(0)
			summary := fixture.submit("node-direct-status-"+tc.name, "状态失败", []generation.FrozenInput{input})
			final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
				return task.Status == generation.TaskStatusFailed
			})
			if final.SubmitEvidence != generation.SubmitEvidenceAccepted || final.ErrorCode != tc.wantCode ||
				!equalStringMaps(final.ErrorParams, tc.params) || final.FinishedAt == 0 || final.OutputAssetID != "" {
				t.Fatalf("final = %#v", final)
			}
			if requests.Load() != 1 || fixture.protocol.submitCount() != 1 {
				t.Fatalf("requests=%d submits=%d", requests.Load(), fixture.protocol.submitCount())
			}
			if count := fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID); count != 0 {
				t.Fatalf("inputs left = %d", count)
			}
			foundProviderEvent := false
			for _, change := range recorder.Snapshot() {
				if change.Resource == platform.ProviderResource && change.ID == fixture.provider.ID &&
					change.Kind == "tasks_changed" {
					foundProviderEvent = true
				}
			}
			if !foundProviderEvent {
				t.Fatal("missing provider tasks_changed terminal event")
			}
		})
	}
}

func TestMediaDirectURLRetriesExhaustToUncertain(t *testing.T) {
	t.Parallel()
	var requests atomic.Int64
	var mu sync.Mutex
	var auths []string
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		mu.Lock()
		auths = append(auths, request.Header.Get("Authorization"))
		mu.Unlock()
		count := requests.Add(1)
		switch count {
		case 1:
			writer.Header().Set("Retry-After", "5")
			writer.WriteHeader(http.StatusTooManyRequests)
		case 2:
			writer.WriteHeader(http.StatusServiceUnavailable)
		case 3:
			writer.WriteHeader(http.StatusBadGateway)
		default:
			writer.WriteHeader(http.StatusInternalServerError)
		}
		_, _ = writer.Write([]byte("busy"))
	}))
	t.Cleanup(server.Close)
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.baseURL = server.URL
		f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
			return generation.SubmitOutcome{Direct: &generation.DirectOutput{
				URL: server.URL + "/busy", Name: "busy.png", MIMEType: "image/png",
			}}, nil
		})
	})
	input := fixture.importImageInput(0)
	marker := fixture.clock.AfterSeq()
	summary := fixture.submit("node-direct-retry", "重试耗尽", []generation.FrozenInput{input})
	marker = fixture.clock.WaitAfterSince(t, marker, 5*time.Second)
	for _, want := range []time.Duration{2 * time.Second, 4 * time.Second} {
		fixture.clock.Advance(5 * time.Second)
		marker = fixture.clock.WaitAfterSince(t, marker, want)
	}
	fixture.clock.Advance(5 * time.Second)
	final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusUncertain
	})
	if final.SubmitEvidence != generation.SubmitEvidenceAccepted || final.ErrorCode != "remote_server_error" ||
		final.ErrorParams["status"] != "500" || final.FinishedAt != 0 {
		t.Fatalf("final = %#v", final)
	}
	record := fixture.taskRecord(summary.ID)
	if record.RemoteMeta.DirectOutput == nil || record.RemoteMeta.DirectOutput.URL != server.URL+"/busy" ||
		record.NextPollAt != 0 {
		t.Fatalf("direct url locator not retained: %#v next=%d", record.RemoteMeta, record.NextPollAt)
	}
	if count := fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID); count != 1 {
		t.Fatalf("uncertain inputs = %d, want 1", count)
	}
	if requests.Load() != 4 || fixture.protocol.submitCount() != 1 {
		t.Fatalf("requests=%d submits=%d", requests.Load(), fixture.protocol.submitCount())
	}
	mu.Lock()
	defer mu.Unlock()
	if len(auths) != 4 {
		t.Fatalf("auth count = %d", len(auths))
	}
	for _, auth := range auths {
		if auth != "Bearer test-mock-key-1" {
			t.Fatalf("auth = %q", auth)
		}
	}
}

func TestMediaDirectURLBodyTruncationRetriesAndSucceeds(t *testing.T) {
	t.Parallel()
	pngBytes := testkit.PNG(8, 6)
	var requests atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "image/png")
		if requests.Add(1) == 1 {
			writer.Header().Set("Content-Length", strconv.Itoa(len(pngBytes)))
			writer.WriteHeader(http.StatusOK)
			_, _ = writer.Write(pngBytes[:len(pngBytes)/2])
			if flusher, ok := writer.(http.Flusher); ok {
				flusher.Flush()
			}
			if hijacker, ok := writer.(http.Hijacker); ok {
				if conn, _, err := hijacker.Hijack(); err == nil {
					_ = conn.Close()
				}
			}
			return
		}
		_, _ = writer.Write(pngBytes)
	}))
	t.Cleanup(server.Close)
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.baseURL = server.URL
		f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
			return generation.SubmitOutcome{Direct: &generation.DirectOutput{
				URL: server.URL + "/truncated.png", Name: "truncated.png", MIMEType: "image/png",
			}}, nil
		})
	})
	summary := fixture.submitTextOnly("node-direct-truncated-body", "正文断流重试")
	fixture.clock.WaitAfterSince(t, 0, time.Second)
	fixture.clock.Advance(time.Second)
	final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded || task.Status == generation.TaskStatusFailed
	})
	if final.Status != generation.TaskStatusSucceeded || final.OutputAssetID == "" ||
		requests.Load() != 2 || fixture.protocol.submitCount() != 1 ||
		fixture.rowsCount("SELECT COUNT(*) FROM generation_versions") != 1 {
		t.Fatalf("final=%#v requests=%d submits=%d", final, requests.Load(), fixture.protocol.submitCount())
	}
}

func TestMediaDownloadAttemptTimeoutRetriesSameURL(t *testing.T) {
	t.Parallel()
	pngBytes := testkit.PNG(7, 5)
	var requests atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "image/png")
		if requests.Add(1) == 1 {
			writer.WriteHeader(http.StatusOK)
			if flusher, ok := writer.(http.Flusher); ok {
				flusher.Flush()
			}
			<-request.Context().Done()
			return
		}
		_, _ = writer.Write(pngBytes)
	}))
	t.Cleanup(server.Close)
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.baseURL = server.URL
		f.options.DownloadAttemptTimeout = 100 * time.Millisecond
		f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
			return generation.SubmitOutcome{Direct: &generation.DirectOutput{
				URL: server.URL + "/timeout.png", Name: "timeout.png", MIMEType: "image/png",
			}}, nil
		})
	})
	summary := fixture.submitTextOnly("node-direct-attempt-timeout", "单次超时重试")
	fixture.clock.WaitAfterSince(t, 0, time.Second)
	fixture.clock.Advance(time.Second)
	final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded || task.Status == generation.TaskStatusFailed
	})
	if final.Status != generation.TaskStatusSucceeded || final.OutputAssetID == "" ||
		requests.Load() != 2 || fixture.protocol.submitCount() != 1 {
		t.Fatalf("final=%#v requests=%d submits=%d", final, requests.Load(), fixture.protocol.submitCount())
	}
}

func TestMediaDirectURLAbandonCancelsStreamingDownload(t *testing.T) {
	t.Parallel()
	pngBytes := testkit.PNG(6, 4)
	started := make(chan struct{})
	handlerDone := make(chan struct{})
	var startOnce sync.Once
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "image/png")
		writer.WriteHeader(http.StatusOK)
		if flusher, ok := writer.(http.Flusher); ok {
			flusher.Flush()
		}
		startOnce.Do(func() { close(started) })
		<-request.Context().Done()
		close(handlerDone)
	}))
	t.Cleanup(server.Close)
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.baseURL = server.URL
		f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
			return generation.SubmitOutcome{Direct: &generation.DirectOutput{
				URL: server.URL + "/stream", Name: "stream.png", MIMEType: "image/png",
			}}, nil
		})
	})
	summary := fixture.submitTextOnly("node-direct-abandon", "直出取消")
	fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusArchiving
	})
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("direct URL request did not start")
	}
	abandoned, err := fixture.service.AbandonTask(fixture.ctx, summary.ID)
	if err != nil || abandoned.Status != generation.TaskStatusAbandoned {
		t.Fatalf("abandon = %#v err=%v", abandoned, err)
	}
	select {
	case <-handlerDone:
	case <-time.After(3 * time.Second):
		t.Fatal("streaming download was not canceled by abandon")
	}
	_ = fixture.service.Close()
	final, err := fixture.service.GetTask(fixture.ctx, summary.ID)
	if err != nil || final.Status != generation.TaskStatusAbandoned {
		t.Fatalf("final = %#v err=%v", final, err)
	}
	if fixture.rowsCount("SELECT COUNT(*) FROM generation_versions") != 0 ||
		fixture.rowsCount("SELECT COUNT(*) FROM asset_metadata") != 0 ||
		fixture.rowsCount("SELECT COUNT(*) FROM project_assets") != 0 ||
		len(fixture.mediaFiles()) != 0 || len(pngBytes) == 0 {
		t.Fatalf("abandoned direct URL archived rows/assets: files=%v", fixture.mediaFiles())
	}
}

func TestMediaArchiveInvalidMediaAndTransactionRollback(t *testing.T) {
	t.Parallel()
	t.Run("invalid_media_fails_and_releases_inputs", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
				return generation.SubmitOutcome{Direct: &generation.DirectOutput{
					Body: io.NopCloser(strings.NewReader("not an image")), Name: "broken.png", MIMEType: "image/png",
				}}, nil
			})
		})
		input := fixture.importImageInput(0)
		baselineFiles := len(fixture.mediaFiles())
		summary := fixture.submit("node-invalid-media", "无效媒体", []generation.FrozenInput{input})
		final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusFailed
		})
		if final.SubmitEvidence != generation.SubmitEvidenceAccepted ||
			final.ErrorCode != generation.CodeInvalidOutputMedia || final.OutputAssetID != "" {
			t.Fatalf("final = %#v", final)
		}
		if count := fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID); count != 0 {
			t.Fatalf("inputs left = %d", count)
		}
		if fixture.rowsCount("SELECT COUNT(*) FROM generation_versions") != 0 ||
			fixture.rowsCount("SELECT COUNT(*) FROM asset_metadata") != 0 ||
			len(fixture.mediaFiles()) != baselineFiles {
			t.Fatalf("invalid media leaked archive state files=%v", fixture.mediaFiles())
		}
	})

	t.Run("transaction_failure_rolls_back_and_removes_staged_file", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
				return generation.SubmitOutcome{Direct: &generation.DirectOutput{
					Body: io.NopCloser(bytes.NewReader(testkit.PNG(8, 5))), Name: "rollback.png", MIMEType: "image/png",
				}}, nil
			})
		})
		fixture.exec(sqlite.Statement{SQL: `CREATE TRIGGER reject_success BEFORE UPDATE OF status ON generation_tasks
			WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'reject success'); END`})
		input := fixture.importImageInput(0)
		baselineFiles := len(fixture.mediaFiles())
		baselineAssets := fixture.rowsCount("SELECT COUNT(*) FROM project_assets")
		baselineBlobs := fixture.rowsCount("SELECT COUNT(*) FROM blobs")
		recorder := testkit.NewChangeRecorder(t, fixture.changes)
		summary := fixture.submit("node-rollback", "事务回滚", []generation.FrozenInput{input})
		final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusFailed
		})
		if final.SubmitEvidence != generation.SubmitEvidenceAccepted || final.ErrorCode != "sync_archive_failed" ||
			final.OutputAssetID != "" {
			t.Fatalf("final = %#v", final)
		}
		if fixture.rowsCount("SELECT COUNT(*) FROM project_assets") != baselineAssets ||
			fixture.rowsCount("SELECT COUNT(*) FROM blobs") != baselineBlobs ||
			fixture.rowsCount("SELECT COUNT(*) FROM generation_versions") != 0 ||
			fixture.rowsCount("SELECT COUNT(*) FROM asset_metadata") != 0 ||
			len(fixture.mediaFiles()) != baselineFiles {
			t.Fatalf("rollback leaked state files=%v", fixture.mediaFiles())
		}
		for _, change := range recorder.Snapshot() {
			if change.Resource == platform.AssetResource && change.Kind == "created" {
				t.Fatalf("failed archive published asset created: %#v", change)
			}
		}
	})

	t.Run("remote_archive_failure_stays_uncertain_with_locator", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, nil)
		fixture.setRemoteSubmit("remote-rollback", 0)
		fixture.protocol.setPoll(func(_ context.Context, _ generation.Connection, handle generation.RemoteHandle) (generation.PollResult, error) {
			return generation.PollResult{
				Status: generation.RemoteStatusCompleted, UpdatedMeta: map[string]string{"url": "https://cdn.example.test/out.png"},
			}, nil
		})
		fixture.protocol.setDownload(func(context.Context, generation.Connection, generation.RemoteHandle) (*generation.ArtifactStream, error) {
			return &generation.ArtifactStream{
				Body: io.NopCloser(bytes.NewReader(testkit.PNG(5, 5))), Name: "remote.png", MIMEType: "image/png",
			}, nil
		})
		fixture.exec(sqlite.Statement{SQL: `CREATE TRIGGER reject_success BEFORE UPDATE OF status ON generation_tasks
			WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'reject success'); END`})
		input := fixture.importImageInput(0)
		baselineFiles := len(fixture.mediaFiles())
		baselineAssets := fixture.rowsCount("SELECT COUNT(*) FROM project_assets")
		summary := fixture.submit("node-remote-rollback", "远端归档失败", []generation.FrozenInput{input})
		fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-rollback"
		})
		fixture.advanceToNextPoll(summary.ID)
		final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusUncertain
		})
		if final.SubmitEvidence != generation.SubmitEvidenceAccepted || final.ErrorCode != "sync_archive_failed" ||
			final.RemoteTaskID != "remote-rollback" || final.OutputAssetID != "" {
			t.Fatalf("final = %#v", final)
		}
		record := fixture.taskRecord(summary.ID)
		if record.RemoteMeta.HandleMeta["url"] != "https://cdn.example.test/out.png" {
			t.Fatalf("handle meta lost: %#v", record.RemoteMeta)
		}
		if fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID) != 1 ||
			fixture.rowsCount("SELECT COUNT(*) FROM project_assets") != baselineAssets ||
			fixture.rowsCount("SELECT COUNT(*) FROM generation_versions") != 0 ||
			fixture.rowsCount("SELECT COUNT(*) FROM asset_metadata") != 0 ||
			len(fixture.mediaFiles()) != baselineFiles {
			t.Fatalf("remote rollback state files=%v", fixture.mediaFiles())
		}
	})
}

func TestMediaAbandonWinsArchiveCASAndReleasesPreparedFile(t *testing.T) {
	t.Parallel()
	pngBytes := testkit.PNG(6, 6)
	hookEntered := make(chan struct{})
	hookRelease := make(chan struct{})
	var enterOnce sync.Once
	var fixture *mediaTestFixture
	fixture = newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.options.Hooks = &generation.EngineTestHooks{
			OnBeforeArchiveCommit: func(_ context.Context, _ string) {
				enterOnce.Do(func() { close(hookEntered) })
				<-hookRelease
			},
		}
		f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
			return generation.SubmitOutcome{Remote: &generation.RemoteHandle{ID: "remote-cas"}}, nil
		})
		f.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
			return generation.PollResult{Status: generation.RemoteStatusCompleted}, nil
		})
		f.protocol.setDownload(func(context.Context, generation.Connection, generation.RemoteHandle) (*generation.ArtifactStream, error) {
			return &generation.ArtifactStream{
				Body: io.NopCloser(bytes.NewReader(pngBytes)), Name: "cas.png", MIMEType: "image/png",
			}, nil
		})
	})
	summary := fixture.submitTextOnly("node-abandon-cas", "归档竞争")
	fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-cas"
	})
	fixture.advanceToNextPoll(summary.ID)
	select {
	case <-hookEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("archive hook was not reached")
	}
	abandoned, err := fixture.service.AbandonTask(fixture.ctx, summary.ID)
	if err != nil || abandoned.Status != generation.TaskStatusAbandoned {
		t.Fatalf("abandon = %#v err=%v", abandoned, err)
	}
	close(hookRelease)
	_ = fixture.service.Close()
	final, err := fixture.service.GetTask(fixture.ctx, summary.ID)
	if err != nil || final.Status != generation.TaskStatusAbandoned || final.OutputAssetID != "" {
		t.Fatalf("final = %#v err=%v", final, err)
	}
	if fixture.rowsCount("SELECT COUNT(*) FROM project_assets") != 0 ||
		fixture.rowsCount("SELECT COUNT(*) FROM blobs") != 0 ||
		fixture.rowsCount("SELECT COUNT(*) FROM asset_metadata") != 0 ||
		fixture.rowsCount("SELECT COUNT(*) FROM generation_versions") != 0 ||
		len(fixture.mediaFiles()) != 0 {
		t.Fatalf("orphan archive artifacts left files=%v", fixture.mediaFiles())
	}
}

func TestMediaRemoteDownloadRetriesAndExpires(t *testing.T) {
	t.Parallel()
	t.Run("retry_then_succeed", func(t *testing.T) {
		t.Parallel()
		var downloads atomic.Int64
		fixture := newMediaTestFixture(t, nil)
		fixture.setRemoteSubmit("remote-dl-retry", 0)
		fixture.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
			return generation.PollResult{Status: generation.RemoteStatusCompleted}, nil
		})
		fixture.protocol.setDownload(func(context.Context, generation.Connection, generation.RemoteHandle) (*generation.ArtifactStream, error) {
			switch downloads.Add(1) {
			case 1:
				return nil, &generation.TaskError{Code: "remote_server_error", Retryable: true}
			case 2:
				return nil, &generation.TaskError{Code: "transport_error", Retryable: true}
			default:
				return &generation.ArtifactStream{
					Body: io.NopCloser(bytes.NewReader(testkit.PNG(4, 4))), Name: "retry.png", MIMEType: "image/png",
				}, nil
			}
		})
		summary := fixture.submitTextOnly("node-dl-retry", "远端下载重试")
		fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-dl-retry"
		})
		marker := fixture.clock.AfterSeq()
		fixture.advanceToNextPoll(summary.ID)
		marker = fixture.clock.WaitAfterSince(t, marker, time.Second)
		fixture.clock.Advance(time.Second)
		marker = fixture.clock.WaitAfterSince(t, marker, 2*time.Second)
		fixture.clock.Advance(2 * time.Second)
		final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusSucceeded || task.Status == generation.TaskStatusFailed
		})
		if final.Status != generation.TaskStatusSucceeded || final.OutputAssetID == "" ||
			downloads.Load() != 3 || fixture.protocol.submitCount() != 1 ||
			fixture.rowsCount("SELECT COUNT(*) FROM generation_versions") != 1 {
			t.Fatalf("final=%#v downloads=%d submits=%d", final, downloads.Load(), fixture.protocol.submitCount())
		}
	})

	t.Run("expired_url_fails_without_retry", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, nil)
		fixture.setRemoteSubmit("remote-dl-expired", 0)
		fixture.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
			return generation.PollResult{Status: generation.RemoteStatusCompleted}, nil
		})
		fixture.protocol.setDownload(func(context.Context, generation.Connection, generation.RemoteHandle) (*generation.ArtifactStream, error) {
			return nil, &generation.TaskError{
				Code: generation.CodeDirectOutputURLExpired, Retryable: false,
				Disposition: generation.FailureDirectURLExpired,
			}
		})
		input := fixture.importImageInput(0)
		summary := fixture.submit("node-dl-expired", "远端下载过期", []generation.FrozenInput{input})
		fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-dl-expired"
		})
		fixture.advanceToNextPoll(summary.ID)
		final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusFailed
		})
		if final.SubmitEvidence != generation.SubmitEvidenceAccepted ||
			final.ErrorCode != generation.CodeDirectOutputURLExpired ||
			fixture.protocol.downloadCount() != 1 || fixture.protocol.submitCount() != 1 ||
			fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID) != 0 {
			t.Fatalf("final=%#v downloads=%d", final, fixture.protocol.downloadCount())
		}
	})
}

func equalStringMaps(left, right map[string]string) bool {
	if len(left) != len(right) {
		return false
	}
	for key, value := range left {
		if right[key] != value {
			return false
		}
	}
	return true
}
