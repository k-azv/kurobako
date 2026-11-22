package generation

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

func newRestartStore(test *testing.T) *platform.Store {
	test.Helper()
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "restart.db"))
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = store.Close() })
	migrations := append(asset.Migrations(), Migrations()...)
	if err := store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	return store
}

func seedTextTask(
	test *testing.T,
	store *platform.Store,
	taskID, nodeID, status, remoteTaskID, outputAssetID string,
) {
	test.Helper()
	ctx := context.Background()
	bodyAssetID := "body-" + taskID
	inputAssetID := "input-" + taskID
	statements := []sqlite.Statement{
		{SQL: `INSERT INTO project_assets(id,project_id,kind,text_body,name,created_at)
			VALUES(?,'project','text','旧正文','旧正文',1)`, Args: []any{bodyAssetID}},
		{SQL: `INSERT INTO project_assets(id,project_id,kind,text_body,name,created_at)
			VALUES(?,'project','text','参考正文','参考正文',1)`, Args: []any{inputAssetID}},
	}
	var output any
	if outputAssetID != "" {
		output = outputAssetID
	}
	statements = append(statements, sqlite.Statement{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			remote_task_id,output_asset_id,created_at,updated_at
		) VALUES(?,'project',?,'text',?,'provider','model','script',?,?,1,1)`,
		Args: []any{taskID, nodeID, status, remoteTaskID, output},
	}, sqlite.Statement{
		SQL: `INSERT INTO generation_task_inputs(
			task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
		) VALUES(?,0,'reference','text','参考正文',?,NULL)`,
		Args: []any{taskID, inputAssetID},
	})
	if _, err := store.Transaction(ctx, statements); err != nil {
		test.Fatal(err)
	}
}

func seedImageTask(test *testing.T, store *platform.Store, taskID, nodeID, status, remoteTaskID string) {
	test.Helper()
	ctx := context.Background()
	blobID := "blob-" + taskID
	assetID := "asset-" + taskID
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at)
			VALUES(?,'image','image/png',?,1,1)`, Args: []any{blobID, blobID + ".png"}},
		{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,name,created_at)
			VALUES(?,'project','image',?,'参考图',1)`, Args: []any{assetID, blobID}},
		{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			remote_task_id,created_at,updated_at
		) VALUES(?,'project',?,'image',?,'provider','model','image-to-image',?,1,1)`,
			Args: []any{taskID, nodeID, status, remoteTaskID}},
		{SQL: `INSERT INTO generation_task_inputs(
			task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
		) VALUES(?,0,'reference','image','参考图',?,?)`, Args: []any{taskID, assetID, blobID}},
	}); err != nil {
		test.Fatal(err)
	}
}

type publishedChanges struct {
	mu     sync.Mutex
	values []platform.Change
}

func (published *publishedChanges) record(change platform.Change) {
	published.mu.Lock()
	published.values = append(published.values, change)
	published.mu.Unlock()
}

func (published *publishedChanges) snapshot() []platform.Change {
	published.mu.Lock()
	defer published.mu.Unlock()
	return append([]platform.Change(nil), published.values...)
}

func TestStartReconcilesRunningTextTaskWithoutRemoteID(test *testing.T) {
	ctx := context.Background()
	store := newRestartStore(test)
	seedTextTask(test, store, "task-running", "node-running", "running", "", "body-task-running")

	changes := platform.NewChanges()
	published := &publishedChanges{}
	unsubscribe := changes.Subscribe(published.record)
	test.Cleanup(unsubscribe)
	test.Cleanup(changes.Close)
	service := New(store, changes, "")
	if err := service.Start(ctx, TaskEngineOptions{}); err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = service.Close() })

	task, err := service.GetTask(ctx, "task-running")
	if err != nil {
		test.Fatal(err)
	}
	if task.Status != TaskStatusFailed {
		test.Fatalf("status = %s, want failed", task.Status)
	}
	if task.ErrorMessage != "文本生成因应用重启中断，已保留原正文" {
		test.Fatalf("error message = %q", task.ErrorMessage)
	}
	if task.OutputAssetID != "body-task-running" {
		test.Fatalf("output asset = %q", task.OutputAssetID)
	}
	if task.FinishedAt <= 0 || task.UpdatedAt != task.FinishedAt {
		test.Fatalf("timestamps = updated %d, finished %d", task.UpdatedAt, task.FinishedAt)
	}
	if countFrozenInputs(test, store, "task-running") != 0 {
		test.Fatal("interrupted text task kept frozen inputs")
	}
	if err := EnsureNodeWritable(ctx, store, "node-running"); err != nil {
		test.Fatalf("node stayed locked: %v", err)
	}
	rows, err := store.Query(ctx, "SELECT text_body FROM project_assets WHERE id='body-task-running'")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0] != "旧正文" {
		test.Fatalf("original body = %#v", rows.Values)
	}
	events := published.snapshot()
	if len(events) != 2 ||
		events[0] != (platform.Change{Resource: platform.TaskResource, ID: "task-running", Kind: "updated"}) ||
		events[1] != (platform.Change{Resource: platform.NodeResource, ID: "node-running", Kind: "updated"}) {
		test.Fatalf("published changes = %#v", events)
	}
}

func TestStartReconcilesLocalQueuedTextTaskWithoutRemoteID(test *testing.T) {
	ctx := context.Background()
	store := newRestartStore(test)
	seedTextTask(test, store, "task-local-queued", "node-local-queued",
		"local_queued", "", "body-task-local-queued")

	service := New(store, platform.NewChanges(), "")
	if err := service.Start(ctx, TaskEngineOptions{}); err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = service.Close() })

	task, err := service.GetTask(ctx, "task-local-queued")
	if err != nil {
		test.Fatal(err)
	}
	if task.Status != TaskStatusFailed {
		test.Fatalf("status = %s, want failed", task.Status)
	}
	if task.ErrorMessage != "文本生成因应用重启中断，已保留原正文" {
		test.Fatalf("error message = %q", task.ErrorMessage)
	}
	if task.OutputAssetID != "body-task-local-queued" {
		test.Fatalf("output asset = %q", task.OutputAssetID)
	}
	if countFrozenInputs(test, store, "task-local-queued") != 0 {
		test.Fatal("interrupted local_queued text task kept frozen inputs")
	}
	if err := EnsureNodeWritable(ctx, store, "node-local-queued"); err != nil {
		test.Fatalf("node stayed locked: %v", err)
	}
}

func TestStartReconcilesInterruptedMediaSubmittingAndRemoteTasks(test *testing.T) {
	ctx := context.Background()
	store := newRestartStore(test)
	seedImageTask(test, store, "image-running", "node-image-running", "running", "")
	seedImageTask(test, store, "image-submitting", "node-image-submitting", "submitting", "")
	seedTextTask(test, store, "text-remote", "node-text-remote", "running", "remote-task-1", "body-text-remote")
	seedTextTask(test, store, "text-submitting", "node-text-submitting", "submitting", "", "body-text-submitting")

	service := New(store, platform.NewChanges(), "")
	provider, err := service.CreateProvider(ctx, CreateProviderInput{
		Name: "恢复文本账号", Track: TrackText, Protocol: ProtocolOpenAIChat, BaseURL: "http://127.0.0.1:1/v1",
	})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL:  "UPDATE generation_tasks SET provider_id=? WHERE id='text-remote'",
		Args: []any{provider.ID},
	}}); err != nil {
		test.Fatal(err)
	}
	remoteDriver := &emptyTextStreamDriver{}
	if err := service.RegisterTextDriver(ProtocolOpenAIChat, remoteDriver); err != nil {
		test.Fatal(err)
	}
	if err := service.Start(ctx, TaskEngineOptions{PollInterval: time.Hour}); err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = service.Close() })

	for _, expected := range []struct {
		taskID string
		nodeID string
		status TaskStatus
		inputs int64
		locked bool
		msg    string
	}{
		{
			taskID: "image-running", nodeID: "node-image-running", status: TaskStatusFailed,
			inputs: 0, locked: false, msg: "应用重启，文本生成流已中断",
		},
		{
			taskID: "image-submitting", nodeID: "node-image-submitting", status: TaskStatusUncertain,
			inputs: 1, locked: true, msg: "提交期间应用中断，远端状态待确认",
		},
		{
			taskID: "text-submitting", nodeID: "node-text-submitting", status: TaskStatusUncertain,
			inputs: 1, locked: true, msg: "提交期间应用中断，远端状态待确认",
		},
	} {
		task, err := service.GetTask(ctx, expected.taskID)
		if err != nil {
			test.Fatal(err)
		}
		if task.Status != expected.status || task.ErrorMessage != expected.msg {
			test.Fatalf("task %s = %#v, want status %s message %q",
				expected.taskID, task, expected.status, expected.msg)
		}
		if countFrozenInputs(test, store, expected.taskID) != expected.inputs {
			test.Fatalf("task %s frozen inputs = %d, want %d",
				expected.taskID, countFrozenInputs(test, store, expected.taskID), expected.inputs)
		}
		lockErr := EnsureNodeWritable(ctx, store, expected.nodeID)
		if expected.locked && !errors.Is(lockErr, ErrNodeLocked) {
			test.Fatalf("task %s lock = %v, want ErrNodeLocked", expected.taskID, lockErr)
		}
		if !expected.locked && lockErr != nil {
			test.Fatalf("task %s stayed locked: %v", expected.taskID, lockErr)
		}
	}

	// text-remote has a remote_task_id, so reconcileInterruptedTextTasks leaves it
	// for scanInterruptedTasks; recovery calls GetTask (which fails on
	// emptyTextStreamDriver's empty RemoteStatus -> failed, not interruptedTextMessage).
	deadline := time.Now().Add(3 * time.Second)
	for {
		remoteTask, err := service.GetTask(ctx, "text-remote")
		if err != nil {
			test.Fatal(err)
		}
		if remoteTask.Status != TaskStatusRunning {
			if remoteTask.ErrorMessage == interruptedTextMessage {
				test.Fatalf("text-remote was prematurely reconciled by text-only startup pass: %#v", remoteTask)
			}
			break
		}
		if time.Now().After(deadline) {
			test.Fatalf("timed out waiting for text-remote recovery: %#v", remoteTask)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestTextTemperatureRejectsNonFiniteAndIgnoresBlank(test *testing.T) {
	var calls atomic.Int64
	bodies := make(chan []byte, 4)
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		calls.Add(1)
		body, _ := io.ReadAll(request.Body)
		bodies <- body
		response.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(response, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\n")
	}))
	test.Cleanup(server.Close)

	driver := textDriverForProtocol(test, ProtocolOpenAIChat)
	connection := Connection{
		Protocol: ProtocolOpenAIChat,
		BaseURL:  server.URL,
		ModelID:  "test-model",
		Client:   platform.NewLoopbackHTTPClient(2 * time.Second),
	}
	cases := []struct {
		name    string
		raw     string
		wantErr bool
	}{
		{name: "empty", raw: ""},
		{name: "blank", raw: "   "},
		{name: "nan", raw: "NaN", wantErr: true},
		{name: "positive infinity", raw: "Inf", wantErr: true},
		{name: "negative infinity", raw: "-Inf", wantErr: true},
	}
	for _, testCase := range cases {
		test.Run(testCase.name, func(test *testing.T) {
			before := calls.Load()
			err := driver.StreamText(context.Background(), connection, ExecutionRequest{
				ModelID: "test-model",
				Prompt:  "hi",
				Params:  map[string]string{"temperature": testCase.raw},
			}, func(string) error { return nil })
			if testCase.wantErr {
				var operationErr *TaskError
				if !errors.As(err, &operationErr) || operationErr.Code != "invalid_temperature" {
					test.Fatalf("error = %v, want invalid_temperature", err)
				}
				if calls.Load() != before {
					test.Fatal("invalid temperature reached the provider")
				}
				return
			}
			if err != nil {
				test.Fatal(err)
			}
			if calls.Load() != before+1 {
				test.Fatalf("provider calls = %d, want %d", calls.Load(), before+1)
			}
			select {
			case body := <-bodies:
				if strings.Contains(string(body), `"temperature"`) {
					test.Fatalf("blank temperature was sent: %s", body)
				}
			default:
				test.Fatal("provider request body was not captured")
			}
		})
	}
}

func TestOpenAIChatDispatchesPendingEventAtEOF(test *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		response.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(response, "data: {\"choices\":[{\"delta\":{\"content\":\"结尾\"}}]}\n\n")
		_, _ = io.WriteString(response, "data: [DONE]")
	}))
	test.Cleanup(server.Close)

	var emitted strings.Builder
	err := textDriverForProtocol(test, ProtocolOpenAIChat).StreamText(
		context.Background(),
		Connection{
			Protocol: ProtocolOpenAIChat,
			BaseURL:  server.URL,
			ModelID:  "test-model",
			Client:   platform.NewLoopbackHTTPClient(2 * time.Second),
		},
		ExecutionRequest{ModelID: "test-model", Prompt: "hi"},
		func(delta string) error {
			emitted.WriteString(delta)
			return nil
		},
	)
	if err != nil {
		test.Fatal(err)
	}
	if emitted.String() != "结尾" {
		test.Fatalf("emitted = %q", emitted.String())
	}
}

func countFrozenInputs(test *testing.T, store *platform.Store, taskID string) int64 {
	test.Helper()
	rows, err := store.Query(context.Background(),
		"SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", taskID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		test.Fatalf("frozen input count rows = %#v", rows.Values)
	}
	count, ok := rows.Values[0][0].(int64)
	if !ok {
		test.Fatalf("frozen input count has type %T", rows.Values[0][0])
	}
	return count
}
