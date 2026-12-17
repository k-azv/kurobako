package generation

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type cancelTestDriver struct {
	client                                  *http.Client
	server                                  *httptest.Server
	statusCount, downloadCount, cancelCount atomic.Int64
}

func (d *cancelTestDriver) Submit(ctx context.Context, _ Connection, _ ExecutionRequest) (SubmitResult, error) {
	p, err := d.getJSON(ctx, http.MethodPost, "/submit")
	return SubmitResult{Mode: SubmitModeAsyncMedia, RemoteTaskID: p.ID, Status: RemoteStatus(p.Status)}, err
}

func (d *cancelTestDriver) GetTask(ctx context.Context, _ Connection, remoteID string) (RemoteTask, error) {
	d.statusCount.Add(1)
	p, err := d.getJSON(ctx, http.MethodGet, "/status")
	return RemoteTask{RemoteTaskID: p.ID, Status: RemoteStatus(p.Status), Output: &RemoteOutput{ID: remoteID}}, err
}

func (d *cancelTestDriver) Download(ctx context.Context, _ Connection, _ string, _ *RemoteOutput) (*MediaOutput, error) {
	d.downloadCount.Add(1)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, d.server.URL+"/download", nil)
	if err != nil {
		return nil, err
	}
	resp, err := d.client.Do(req)
	if err != nil {
		return nil, err
	}
	return &MediaOutput{Body: resp.Body, Name: "t6.png", MIMEType: "image/png"}, nil
}

func (d *cancelTestDriver) Cancel(ctx context.Context, _ Connection, _ string) (CancelResult, error) {
	d.cancelCount.Add(1)
	if d.server == nil {
		return CancelResult{Accepted: true}, nil
	}
	p, err := d.getJSON(ctx, http.MethodPost, "/cancel")
	return CancelResult{Accepted: p.Accepted, Status: RemoteStatus(p.Status)}, err
}

func (d *cancelTestDriver) StreamText(context.Context, Connection, ExecutionRequest, func(string) error) error {
	return errors.New("unexpected text stream")
}

type cancelJSON struct {
	ID, Status string
	Accepted   bool
}

func (d *cancelTestDriver) getJSON(ctx context.Context, method, path string) (cancelJSON, error) {
	var p cancelJSON
	req, err := http.NewRequestWithContext(ctx, method, d.server.URL+path, nil)
	if err != nil {
		return p, err
	}
	resp, err := d.client.Do(req)
	if err != nil {
		return p, err
	}
	defer resp.Body.Close()
	return p, json.NewDecoder(resp.Body).Decode(&p)
}

type t6OutcomeBuilder struct{ calls atomic.Int64 }

func (b *t6OutcomeBuilder) BuildMediaOutcomeStatements(context.Context, MediaOutcome) (MediaOutcomePlan, error) {
	b.calls.Add(1)
	return MediaOutcomePlan{VersionNumber: 1}, nil
}

func (b *t6OutcomeBuilder) BuildTextOutcomeStatements(context.Context, TextOutcome) (TextOutcomePlan, error) {
	return TextOutcomePlan{}, errors.New("unexpected text outcome")
}

func TestExpiredCancelCommandAfterConnectionResolutionKeepsPolling(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name       string
		resolveErr error
	}{{"resolution succeeds", nil}, {"resolution fails", errors.New("late provider read")}} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			store := testkit.OpenStore(t, append(asset.Migrations(), Migrations()...)...)
			service := New(store, testkit.NewChanges(t), t.TempDir())
			now := time.Now().UnixMilli()
			_, err := store.Transaction(ctx, []sqlite.Statement{{
				SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,remote_task_id,supports_cancel,created_at,updated_at) VALUES('boundary-task','project','node','image','queued','provider','image-01','text-to-image','boundary-remote',1,?,?)`,
				Args: []any{now, now},
			}})
			mustOK(t, err)
			job, driver := &taskJob{id: "boundary-task", ctx: ctx}, &cancelTestDriver{}
			entered, release := make(chan struct{}), make(chan struct{})
			resolve := func(taskRecord) (Driver, Connection, error) {
				close(entered)
				<-release
				return driver, Connection{}, tc.resolveErr
			}
			deadline := time.Now().Add(40 * time.Millisecond)
			cmd, res := taskCommand{deadline: deadline, reply: make(chan taskCommandReply, 1)}, make(chan bool, 1)
			go func() { res <- service.handleCancelCommandWith(job, cmd, resolve) }()
			<-entered
			time.Sleep(time.Until(deadline) + 20*time.Millisecond)
			close(release)
			if !<-res {
				t.Fatal("expired command stopped ordinary polling")
			}
			if task, err := service.loadTaskRecord(ctx, job.id); err != nil || task.Status != TaskStatusQueued || driver.cancelCount.Load() != 0 || len(cmd.reply) != 0 {
				t.Fatalf("after expired cancel = %#v, err=%v, cancels=%d, replies=%d", task, err, driver.cancelCount.Load(), len(cmd.reply))
			}
		})
	}
}

func TestCancelDuringOrdinaryQueryReturnsRunningAndContinuesPolling(t *testing.T) {
	t.Parallel()
	outputPNG := testkit.PNG(6, 4)
	firstEntered, secondEntered := make(chan struct{}, 1), make(chan struct{}, 1)
	firstGate, secondGate := make(chan struct{}), make(chan struct{})
	var cancelHTTP, statusCalls atomic.Int64

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/submit":
			_ = json.NewEncoder(w).Encode(map[string]string{"id": "t6-remote", "status": "queued"})
		case "/status":
			entered, gate, status := secondEntered, secondGate, "completed"
			if statusCalls.Add(1) == 1 {
				entered, gate, status = firstEntered, firstGate, "running"
			}
			select {
			case entered <- struct{}{}:
			default:
			}
			select {
			case <-gate:
			case <-r.Context().Done():
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"id": "t6-remote", "status": status})
		case "/download":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(outputPNG)
		case "/cancel":
			cancelHTTP.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"accepted": true, "status": "queued"})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	ctx := context.Background()
	store := testkit.OpenStore(t, append(asset.Migrations(), Migrations()...)...)
	changes := testkit.NewChanges(t)
	service := New(store, changes, "")
	registerInternalTestRegistry(t, service)
	service.AttachAssets(asset.New(store, changes, testkit.NewMediaServer(t)))
	builder := &t6OutcomeBuilder{}
	service.AttachOutcomeStatementBuilder(builder)
	driver := &cancelTestDriver{client: platform.NewLoopbackHTTPClient(2 * time.Second), server: srv}
	mustOK(t, service.RegisterMediaDriver("minimax", "image-01", driver))
	provider, err := service.CreateProvider(ctx, CreateProviderInput{Name: "T6 回环账号", PresetID: "minimax", SiteID: "cn"})
	mustOK(t, err)
	mustOK(t, service.Start(ctx, TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 40 * time.Millisecond,
		RequestTimeout: 2 * time.Second, CancelTimeout: 2 * time.Second, DownloadTimeout: 2 * time.Second,
	}))
	t.Cleanup(func() { _ = service.Close() })
	var once1, once2 sync.Once
	releaseFirst := func() { once1.Do(func() { close(firstGate) }) }
	releaseSecond := func() { once2.Do(func() { close(secondGate) }) }
	t.Cleanup(func() { releaseFirst(); releaseSecond() })

	summary, commit, err := service.SubmitTask(ctx, TaskSubmission{
		ProjectID: "project", NodeID: "node", NodeKind: NodeKindImage,
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image", Prompt: asset.ArchivedPromptTokensFromText("T6 取消交界"), SupportsCancel: true,
	})
	mustOK(t, err)
	commit()
	<-firstEntered
	if before, err := service.GetTask(ctx, summary.ID); err != nil || before.Status != TaskStatusQueued {
		t.Fatalf("persisted while first query blocked = %#v, %v", before, err)
	}

	type cancelRes struct {
		summary TaskSummary
		err     error
	}
	finishedCancel := make(chan cancelRes, 1)
	go func() { cur, err := service.CancelTask(ctx, summary.ID); finishedCancel <- cancelRes{cur, err} }()
	testkit.Eventually(t, 3*time.Second, "queued cancel command", func() bool {
		service.tasks.mu.Lock()
		job := service.tasks.jobs[summary.ID]
		queued := job != nil && len(job.commands) > 0
		service.tasks.mu.Unlock()
		return queued
	})
	releaseFirst()

	if res := <-finishedCancel; !errors.Is(res.err, ErrTaskStateConflict) || res.summary.Status != TaskStatusRunning || res.summary.ID != summary.ID {
		t.Fatalf("cancel result = %#v, err=%v", res.summary, res.err)
	}
	if cur, err := service.GetTask(ctx, summary.ID); err != nil || cur.Status != TaskStatusRunning || driver.cancelCount.Load() != 0 || cancelHTTP.Load() != 0 {
		t.Fatalf("after cancel cur=%#v err=%v cancels=%d/%d", cur, err, driver.cancelCount.Load(), cancelHTTP.Load())
	}

	<-secondEntered
	releaseSecond()
	testkit.Eventually(t, 5*time.Second, "task succeeded", func() bool {
		cur, err := service.GetTask(ctx, summary.ID)
		return err == nil && cur.Status == TaskStatusSucceeded
	})
	mustOK(t, service.Close())
	finished, err := service.GetTask(ctx, summary.ID)
	mustOK(t, err)
	versions := testkit.RowCount(t, store, "SELECT COUNT(*) FROM generation_versions WHERE task_id=?", summary.ID)
	if finished.OutputAssetID == "" || driver.downloadCount.Load() != 1 || builder.calls.Load() != 1 ||
		driver.statusCount.Load() < 2 || versions != 1 || driver.cancelCount.Load() != 0 || cancelHTTP.Load() != 0 {
		t.Fatalf("completed = %#v status=%d dl=%d out=%d ver=%d cancel=%d/%d",
			finished, driver.statusCount.Load(), driver.downloadCount.Load(), builder.calls.Load(), versions, driver.cancelCount.Load(), cancelHTTP.Load())
	}
}
