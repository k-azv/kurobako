package generation_test

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/png"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type startupTaskState struct {
	Status        string
	RemoteTaskID  string
	Progress      float64
	ErrorMessage  string
	OutputAssetID string
	CreatedAt     int64
	UpdatedAt     int64
	FinishedAt    int64
}

type startupSnapshot struct {
	tasks  map[string]startupTaskState
	frozen map[string]int64
	bodies map[string]string
	err    error
}

type startupChangeRecorder struct {
	ctx       context.Context
	store     *platform.Store
	captureAt map[int]bool

	mu        sync.Mutex
	events    []platform.Change
	snapshots map[int]startupSnapshot
}

func (recorder *startupChangeRecorder) record(change platform.Change) {
	recorder.mu.Lock()
	index := len(recorder.events)
	recorder.events = append(recorder.events, change)
	capture := recorder.captureAt[index]
	recorder.mu.Unlock()
	if !capture {
		return
	}
	snapshot := captureStartupSnapshot(recorder.ctx, recorder.store)
	recorder.mu.Lock()
	recorder.snapshots[index] = snapshot
	recorder.mu.Unlock()
}

func (recorder *startupChangeRecorder) eventsSnapshot() []platform.Change {
	recorder.mu.Lock()
	defer recorder.mu.Unlock()
	return append([]platform.Change(nil), recorder.events...)
}

func (recorder *startupChangeRecorder) snapshot(index int) startupSnapshot {
	recorder.mu.Lock()
	defer recorder.mu.Unlock()
	return recorder.snapshots[index]
}

func captureStartupSnapshot(ctx context.Context, store *platform.Store) startupSnapshot {
	snapshot := startupSnapshot{
		tasks:  map[string]startupTaskState{},
		frozen: map[string]int64{},
		bodies: map[string]string{},
	}
	rows, err := store.Query(ctx, `SELECT id,status,remote_task_id,progress,error_message,
		COALESCE(output_asset_id,''),created_at,updated_at,finished_at FROM generation_tasks`)
	if err != nil {
		snapshot.err = err
		return snapshot
	}
	for _, row := range rows.Values {
		if len(row) != 9 {
			snapshot.err = errors.New("unexpected task snapshot row width")
			return snapshot
		}
		id, idOK := row[0].(string)
		status, statusOK := row[1].(string)
		remoteTaskID, remoteOK := row[2].(string)
		errorMessage, messageOK := row[4].(string)
		outputAssetID, outputOK := row[5].(string)
		createdAt, createdOK := row[6].(int64)
		updatedAt, updatedOK := row[7].(int64)
		finishedAt, finishedOK := row[8].(int64)
		if !idOK || !statusOK || !remoteOK || !messageOK || !outputOK ||
			!createdOK || !updatedOK || !finishedOK {
			snapshot.err = errors.New("unexpected task snapshot column type")
			return snapshot
		}
		progress, ok := startupReal(row[3])
		if !ok {
			snapshot.err = errors.New("unexpected task progress type")
			return snapshot
		}
		snapshot.tasks[id] = startupTaskState{
			Status: status, RemoteTaskID: remoteTaskID, Progress: progress,
			ErrorMessage: errorMessage, OutputAssetID: outputAssetID,
			CreatedAt: createdAt, UpdatedAt: updatedAt, FinishedAt: finishedAt,
		}
	}
	rows, err = store.Query(ctx,
		"SELECT task_id,COUNT(*) FROM generation_task_inputs GROUP BY task_id")
	if err != nil {
		snapshot.err = err
		return snapshot
	}
	for _, row := range rows.Values {
		taskID, taskOK := row[0].(string)
		count, countOK := row[1].(int64)
		if !taskOK || !countOK {
			snapshot.err = errors.New("unexpected frozen input snapshot row")
			return snapshot
		}
		snapshot.frozen[taskID] = count
	}
	rows, err = store.Query(ctx,
		"SELECT id,text_body FROM project_assets WHERE kind='text'")
	if err != nil {
		snapshot.err = err
		return snapshot
	}
	for _, row := range rows.Values {
		assetID, assetOK := row[0].(string)
		body, bodyOK := row[1].(string)
		if !assetOK || !bodyOK {
			snapshot.err = errors.New("unexpected text asset snapshot row")
			return snapshot
		}
		snapshot.bodies[assetID] = body
	}
	return snapshot
}

func startupReal(value any) (float64, bool) {
	switch typed := value.(type) {
	case float64:
		return typed, true
	case int64:
		return float64(typed), true
	default:
		return 0, false
	}
}

func assertStartupTaskState(
	test *testing.T,
	snapshot startupSnapshot,
	taskID string,
	want startupTaskState,
	wantFrozen int64,
) {
	test.Helper()
	if got := snapshot.tasks[taskID]; got != want {
		test.Fatalf("%s state = %#v, want %#v", taskID, got, want)
	}
	if got := snapshot.frozen[taskID]; got != wantFrozen {
		test.Fatalf("%s frozen inputs = %d, want %d", taskID, got, wantFrozen)
	}
}

func assertStartupRawOutputAssetID(
	test *testing.T,
	ctx context.Context,
	store *platform.Store,
	taskID, want string,
) {
	test.Helper()
	rows, err := store.Query(ctx,
		"SELECT output_asset_id FROM generation_tasks WHERE id=?", taskID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		test.Fatalf("%s raw output row = %#v", taskID, rows.Values)
	}
	got, ok := rows.Values[0][0].(string)
	if !ok || got != want {
		test.Fatalf("%s raw output asset = %#v, want string %q",
			taskID, rows.Values[0][0], want)
	}
}

func seedStartupAsset(
	test *testing.T,
	stack *recoveryStack,
	projectID, assetID, kind, body string,
) {
	test.Helper()
	statements := []sqlite.Statement{}
	if kind == "text" {
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO project_assets(id,project_id,kind,text_body,name,created_at)
				VALUES(?,?,'text',?,?,1)`,
			Args: []any{assetID, projectID, body, assetID},
		})
	} else {
		blobID := "blob-" + assetID
		statements = append(statements,
			sqlite.Statement{
				SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at)
					VALUES(?,?,'image/png',?,1,1)`,
				Args: []any{blobID, kind, blobID + ".png"},
			},
			sqlite.Statement{
				SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,name,created_at)
					VALUES(?,?,?,?,?,1)`,
				Args: []any{assetID, projectID, kind, blobID, assetID},
			},
		)
	}
	if _, err := stack.store.Transaction(stack.ctx, statements); err != nil {
		test.Fatal(err)
	}
}

type startupTaskSeed struct {
	ID            string
	NodeID        string
	Kind          string
	Status        string
	ProviderID    string
	ModelID       string
	InputMode     string
	RemoteTaskID  string
	ErrorMessage  string
	Progress      float64
	OutputAssetID string
	CreatedAt     int64
	UpdatedAt     int64
	FinishedAt    int64
	FrozenInput   bool
}

func (seed startupTaskSeed) state() startupTaskState {
	return startupTaskState{
		Status: seed.Status, RemoteTaskID: seed.RemoteTaskID, Progress: seed.Progress,
		ErrorMessage: seed.ErrorMessage, OutputAssetID: seed.OutputAssetID,
		CreatedAt: seed.CreatedAt, UpdatedAt: seed.UpdatedAt, FinishedAt: seed.FinishedAt,
	}
}

func seedStartupTask(
	test *testing.T,
	stack *recoveryStack,
	projectID string,
	seed startupTaskSeed,
) {
	test.Helper()
	if seed.OutputAssetID != "" {
		seedStartupAsset(test, stack, projectID, seed.OutputAssetID, seed.Kind, "正文-"+seed.ID)
	}
	var inputAssetID, inputBlobID string
	if seed.FrozenInput {
		inputAssetID = "input-" + seed.ID
		seedStartupAsset(test, stack, projectID, inputAssetID, seed.Kind, "输入-"+seed.ID)
		if seed.Kind != "text" {
			inputBlobID = "blob-" + inputAssetID
		}
	}
	var outputAssetID any
	if seed.OutputAssetID != "" {
		outputAssetID = seed.OutputAssetID
	}
	statements := []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			remote_task_id,supports_cancel,progress,error_message,output_asset_id,
			created_at,updated_at,finished_at
		) VALUES(?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?)`,
		Args: []any{
			seed.ID, projectID, seed.NodeID, seed.Kind, seed.Status,
			seed.ProviderID, seed.ModelID, seed.InputMode, seed.RemoteTaskID,
			seed.Progress, seed.ErrorMessage, outputAssetID,
			seed.CreatedAt, seed.UpdatedAt, seed.FinishedAt,
		},
	}}
	if seed.FrozenInput {
		var inputBlob any
		if inputBlobID != "" {
			inputBlob = inputBlobID
		}
		statements = append(statements, sqlite.Statement{
			SQL: `INSERT INTO generation_task_inputs(
				task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
			) VALUES(?,0,'reference',?,'输入',?,?)`,
			Args: []any{seed.ID, seed.Kind, inputAssetID, inputBlob},
		})
	}
	if _, err := stack.store.Transaction(stack.ctx, statements); err != nil {
		test.Fatal(err)
	}
}

type mixedStartupDriver struct {
	mu sync.Mutex

	getIDs          []string
	submitCalls     int
	downloadIDs     []string
	downloadOutputs []*generation.RemoteOutput
	downloadBody    []byte
}

func (driver *mixedStartupDriver) Submit(
	context.Context, generation.Connection, generation.ExecutionRequest,
) (generation.SubmitResult, error) {
	driver.mu.Lock()
	driver.submitCalls++
	driver.mu.Unlock()
	return generation.SubmitResult{}, errors.New("unexpected remote submission")
}

func (driver *mixedStartupDriver) GetTask(
	_ context.Context, _ generation.Connection, remoteTaskID string,
) (generation.RemoteTask, error) {
	driver.mu.Lock()
	driver.getIDs = append(driver.getIDs, remoteTaskID)
	driver.mu.Unlock()
	if remoteTaskID == "remote-archiving-id" {
		return generation.RemoteTask{
			RemoteTaskID: remoteTaskID,
			Status:       generation.RemoteStatusCompleted,
			Output: &generation.RemoteOutput{
				ID: "fresh-locator", Name: "recovered.png", MIMEType: "image/png",
			},
		}, nil
	}
	return generation.RemoteTask{
		RemoteTaskID: remoteTaskID,
		Status:       generation.RemoteStatusNotFound,
	}, nil
}

func (driver *mixedStartupDriver) Download(
	_ context.Context, _ generation.Connection, remoteTaskID string, output *generation.RemoteOutput,
) (*generation.MediaOutput, error) {
	driver.mu.Lock()
	driver.downloadIDs = append(driver.downloadIDs, remoteTaskID)
	driver.downloadOutputs = append(driver.downloadOutputs, output)
	body := append([]byte(nil), driver.downloadBody...)
	driver.mu.Unlock()
	return &generation.MediaOutput{
		Body: io.NopCloser(bytes.NewReader(body)), Name: "recovered.png", MIMEType: "image/png",
	}, nil
}

func (driver *mixedStartupDriver) Cancel(
	context.Context, generation.Connection, string,
) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (driver *mixedStartupDriver) StreamText(
	context.Context, generation.Connection, generation.ExecutionRequest, func(string) error,
) error {
	return nil
}

func TestStartupRecoveryCommitsTextRestartPhaseBeforeMixedGeneralScan(test *testing.T) {
	stack := openRecoveryStack(test, test.TempDir(), false, nil)
	projectRecord, err := stack.projects.CreateProject(stack.ctx, "混合恢复项目")
	if err != nil {
		test.Fatal(err)
	}
	downloadNode, err := stack.projects.CreateCanvasNode(
		stack.ctx, projectRecord.ID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	mediaProvider, err := stack.catalog.CreateProvider(stack.ctx, generation.CreateProviderInput{
		Name: "混合恢复媒体账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	textProvider, err := stack.catalog.CreateProvider(stack.ctx, generation.CreateProviderInput{
		Name: "混合恢复文本账号", Track: generation.TrackText,
		Protocol: generation.ProtocolOpenAIChat, BaseURL: "http://127.0.0.1:1/v1",
	})
	if err != nil {
		test.Fatal(err)
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image.NewRGBA(image.Rect(0, 0, 5, 3))); err != nil {
		test.Fatal(err)
	}
	driver := &mixedStartupDriver{downloadBody: encoded.Bytes()}
	if err := stack.catalog.RegisterMediaDriver("minimax", "image-01", driver); err != nil {
		test.Fatal(err)
	}
	if err := stack.catalog.RegisterTextDriver(generation.ProtocolOpenAIChat, driver); err != nil {
		test.Fatal(err)
	}

	phase1Seeds := []startupTaskSeed{
		{
			ID: "phase1-b", NodeID: "node-phase1-b", Kind: "text", Status: "running",
			ProviderID: "provider", ModelID: "model", InputMode: "script",
			Progress: 0.6, OutputAssetID: "output-phase1-b",
			CreatedAt: 100, UpdatedAt: 100, FrozenInput: true,
		},
		{
			ID: "phase1-late", NodeID: "node-phase1-late", Kind: "text", Status: "running",
			ProviderID: "provider", ModelID: "model", InputMode: "script",
			Progress: 0.8, OutputAssetID: "output-phase1-late",
			CreatedAt: 200, UpdatedAt: 200, FrozenInput: true,
		},
		{
			ID: "phase1-a", NodeID: "node-phase1-a", Kind: "text", Status: "local_queued",
			ProviderID: "provider", ModelID: "model", InputMode: "script",
			Progress: 0.2, OutputAssetID: "output-phase1-a",
			CreatedAt: 100, UpdatedAt: 100, FrozenInput: true,
		},
	}
	phase2Seeds := []startupTaskSeed{
		{
			ID: "phase2-text-remote", NodeID: "node-phase2-text-remote", Kind: "text",
			Status: "running", ProviderID: textProvider.ID, ModelID: "text-model",
			InputMode: "script", RemoteTaskID: "remote-text-id",
			Progress: 0.55, OutputAssetID: "output-phase2-text-remote",
			CreatedAt: 300, UpdatedAt: 300, FinishedAt: 1111, FrozenInput: true,
		},
		{
			ID: "phase2-media-local", NodeID: "node-phase2-media-local", Kind: "image",
			Status: "local_queued", ProviderID: "provider", ModelID: "model",
			InputMode: "reference", Progress: 0.25, OutputAssetID: "output-phase2-media-local",
			CreatedAt: 310, UpdatedAt: 310, FinishedAt: 2222, FrozenInput: true,
		},
		{
			ID: "phase2-media-running", NodeID: "node-phase2-media-running", Kind: "image",
			Status: "running", ProviderID: "provider", ModelID: "model",
			InputMode: "reference", Progress: 0.45, OutputAssetID: "output-phase2-media-running",
			CreatedAt: 311, UpdatedAt: 311, FinishedAt: 3333, FrozenInput: true,
		},
		{
			ID: "phase2-media-archiving", NodeID: "node-phase2-media-archiving", Kind: "image",
			Status: "downloading_archiving", ProviderID: "provider", ModelID: "model",
			InputMode: "reference", Progress: 0.65, OutputAssetID: "output-phase2-media-archiving",
			CreatedAt: 312, UpdatedAt: 312, FinishedAt: 4444, FrozenInput: true,
		},
		{
			ID: "phase2-media-submitting", NodeID: "node-phase2-media-submitting", Kind: "image",
			Status: "submitting", ProviderID: "provider", ModelID: "model",
			InputMode: "reference", Progress: 0.75, OutputAssetID: "output-phase2-media-submitting",
			CreatedAt: 313, UpdatedAt: 313, FinishedAt: 5555, FrozenInput: true,
		},
		{
			ID: "phase2-media-uncertain", NodeID: "node-phase2-media-uncertain", Kind: "image",
			Status: "uncertain", ProviderID: "provider", ModelID: "model",
			InputMode: "reference", ErrorMessage: "既有待确认", Progress: 0.85,
			OutputAssetID: "output-phase2-media-uncertain",
			CreatedAt:     314, UpdatedAt: 314, FinishedAt: 6666, FrozenInput: true,
		},
		{
			ID: "phase2-remote-submitting", NodeID: "node-phase2-remote-submitting", Kind: "image",
			Status: "submitting", ProviderID: mediaProvider.ID, ModelID: "image-01",
			InputMode: "reference", RemoteTaskID: "remote-submitting-id",
			Progress: 0.95, OutputAssetID: "output-phase2-remote-submitting",
			CreatedAt: 320, UpdatedAt: 320, FinishedAt: 7777, FrozenInput: true,
		},
		{
			ID: "phase2-remote-archiving", NodeID: downloadNode.Node.ID, Kind: "image",
			Status: "downloading_archiving", ProviderID: mediaProvider.ID, ModelID: "image-01",
			InputMode: "reference", RemoteTaskID: "remote-archiving-id",
			Progress: 0.35, OutputAssetID: "output-phase2-remote-archiving",
			CreatedAt: 330, UpdatedAt: 330, FinishedAt: 8888, FrozenInput: true,
		},
	}
	for _, seed := range phase1Seeds {
		seedStartupTask(test, stack, projectRecord.ID, seed)
	}
	for _, seed := range phase2Seeds {
		seedStartupTask(test, stack, projectRecord.ID, seed)
	}
	phase2ByID := make(map[string]startupTaskSeed, len(phase2Seeds))
	for _, seed := range phase2Seeds {
		phase2ByID[seed.ID] = seed
	}

	phase1IDs := []string{"phase1-a", "phase1-b", "phase1-late"}
	lastPhase1Notification := 2*len(phase1IDs) - 1
	recorder := &startupChangeRecorder{
		ctx: stack.ctx, store: stack.store,
		captureAt: map[int]bool{
			0: true, lastPhase1Notification: true, 2 * len(phase1IDs): true,
		},
		snapshots: map[int]startupSnapshot{},
	}
	unsubscribe := stack.changes.Subscribe(recorder.record)
	test.Cleanup(unsubscribe)

	if err := stack.catalog.Start(stack.ctx, generation.TaskEngineOptions{
		MaxProviderTasks: 1,
		MaxGlobalTasks:   1,
		PollInterval:     10 * time.Millisecond,
		RequestTimeout:   time.Second,
		CancelTimeout:    time.Second,
		DownloadTimeout:  time.Second,
	}); err != nil {
		test.Fatal(err)
	}

	first := recorder.snapshot(0)
	if first.err != nil {
		test.Fatal(first.err)
	}
	if len(first.tasks) == 0 {
		test.Fatal("first text notification did not capture committed task rows")
	}
	phase1At := first.tasks[phase1IDs[0]].UpdatedAt
	for _, id := range phase1IDs {
		state := first.tasks[id]
		if state.Status != string(generation.TaskStatusFailed) ||
			state.ErrorMessage != "文本生成因应用重启中断，已保留原正文" {
			test.Fatalf("%s at first text notification = %#v", id, state)
		}
		if state.UpdatedAt != phase1At || state.FinishedAt != phase1At {
			test.Fatalf("%s phase one timestamps = updated %d finished %d, want %d",
				id, state.UpdatedAt, state.FinishedAt, phase1At)
		}
		var wantProgress float64
		switch id {
		case "phase1-a":
			wantProgress = 0.2
		case "phase1-b":
			wantProgress = 0.6
		default:
			wantProgress = 0.8
		}
		if state.Progress != wantProgress || state.OutputAssetID != "output-"+id {
			test.Fatalf("%s preserved fields = %#v", id, state)
		}
		if first.frozen[id] != 0 {
			test.Fatalf("%s kept %d frozen inputs", id, first.frozen[id])
		}
		if body := first.bodies["output-"+id]; body != "正文-"+id {
			test.Fatalf("%s original body = %q", id, body)
		}
	}
	for _, seed := range phase2Seeds {
		if state := first.tasks[seed.ID]; state != seed.state() {
			test.Fatalf("%s changed before the general scan: %#v, want %#v",
				seed.ID, state, seed.state())
		}
		if first.frozen[seed.ID] != 1 {
			test.Fatalf("%s frozen inputs before general scan = %d",
				seed.ID, first.frozen[seed.ID])
		}
	}

	lastPhase1 := recorder.snapshot(lastPhase1Notification)
	if lastPhase1.err != nil {
		test.Fatal(lastPhase1.err)
	}
	if len(lastPhase1.tasks) == 0 {
		test.Fatal("last text notification did not capture committed task rows")
	}
	for _, id := range phase1IDs {
		if state := lastPhase1.tasks[id]; state != first.tasks[id] {
			test.Fatalf("%s at last text notification = %#v, want committed %#v",
				id, state, first.tasks[id])
		}
		if lastPhase1.frozen[id] != 0 {
			test.Fatalf("%s kept %d frozen inputs at last text notification",
				id, lastPhase1.frozen[id])
		}
		if body := lastPhase1.bodies["output-"+id]; body != "正文-"+id {
			test.Fatalf("%s original body at last text notification = %q", id, body)
		}
	}
	for _, seed := range phase2Seeds {
		if state := lastPhase1.tasks[seed.ID]; state != seed.state() {
			test.Fatalf("%s changed before text notifications finished: %#v, want %#v",
				seed.ID, state, seed.state())
		}
		if lastPhase1.frozen[seed.ID] != 1 {
			test.Fatalf("%s frozen inputs before text notifications finished = %d",
				seed.ID, lastPhase1.frozen[seed.ID])
		}
	}

	events := recorder.eventsSnapshot()
	wantPrefix := make([]platform.Change, 0, 2*len(phase1IDs))
	for _, id := range phase1IDs {
		wantPrefix = append(wantPrefix,
			platform.Change{Resource: platform.TaskResource, ID: id, Kind: "updated"},
			platform.Change{Resource: platform.NodeResource, ID: "node-" + id, Kind: "updated"},
		)
	}
	wantGeneral := []platform.Change{
		{Resource: platform.TaskResource, ID: "phase2-media-local", Kind: "updated"},
		{Resource: platform.NodeResource, ID: "node-phase2-media-local", Kind: "updated"},
		{Resource: platform.TaskResource, ID: "phase2-media-running", Kind: "updated"},
		{Resource: platform.NodeResource, ID: "node-phase2-media-running", Kind: "updated"},
		{Resource: platform.TaskResource, ID: "phase2-media-archiving", Kind: "updated"},
		{Resource: platform.NodeResource, ID: "node-phase2-media-archiving", Kind: "updated"},
		{Resource: platform.TaskResource, ID: "phase2-media-submitting", Kind: "updated"},
		{Resource: platform.TaskResource, ID: "phase2-remote-submitting", Kind: "updated"},
	}
	wantEvents := append(append([]platform.Change(nil), wantPrefix...), wantGeneral...)
	if len(events) < len(wantEvents) {
		test.Fatalf("startup notifications = %#v, want prefix %#v", events, wantEvents)
	}
	for index, want := range wantEvents {
		if events[index] != want {
			test.Fatalf("startup notification %d = %#v, want %#v", index, events[index], want)
		}
	}

	second := recorder.snapshot(2 * len(phase1IDs))
	if second.err != nil {
		test.Fatal(second.err)
	}
	if len(second.tasks) == 0 {
		test.Fatal("first general notification did not capture committed task rows")
	}
	phase2At := second.tasks["phase2-media-local"].UpdatedAt
	failedPhase2 := map[string]string{
		"phase2-media-local":     "应用退出或重启，本地排队任务已中断",
		"phase2-media-running":   "应用重启，文本生成流已中断",
		"phase2-media-archiving": "应用重启，同步媒体归档未完成",
	}
	for id, message := range failedPhase2 {
		state := second.tasks[id]
		if state.Status != string(generation.TaskStatusFailed) || state.ErrorMessage != message {
			test.Fatalf("%s after general scan = %#v", id, state)
		}
		if state.UpdatedAt != phase2At || state.FinishedAt != phase2At {
			test.Fatalf("%s general timestamps = updated %d finished %d, want %d",
				id, state.UpdatedAt, state.FinishedAt, phase2At)
		}
		if state.OutputAssetID != "output-"+id || state.Progress == 0 {
			test.Fatalf("%s lost preserved fields: %#v", id, state)
		}
		if second.frozen[id] != 0 {
			test.Fatalf("%s kept %d frozen inputs", id, second.frozen[id])
		}
	}
	submitting := second.tasks["phase2-media-submitting"]
	if submitting.Status != string(generation.TaskStatusUncertain) ||
		submitting.ErrorMessage != "提交期间应用中断，远端状态待确认" ||
		submitting.UpdatedAt != phase2At || submitting.FinishedAt != 5555 ||
		submitting.Progress != 0.75 ||
		submitting.OutputAssetID != "output-phase2-media-submitting" {
		test.Fatalf("unidentified submitting task after general scan = %#v", submitting)
	}
	if second.frozen["phase2-media-submitting"] != 1 {
		test.Fatal("unidentified submitting task lost frozen inputs")
	}
	remoteSubmitting := second.tasks["phase2-remote-submitting"]
	if remoteSubmitting.Status != string(generation.TaskStatusQueued) ||
		remoteSubmitting.RemoteTaskID != "remote-submitting-id" ||
		remoteSubmitting.UpdatedAt != phase2At || remoteSubmitting.FinishedAt != 7777 ||
		remoteSubmitting.Progress != 0.95 ||
		remoteSubmitting.OutputAssetID != "output-phase2-remote-submitting" {
		test.Fatalf("identified submitting task after general scan = %#v", remoteSubmitting)
	}
	if second.frozen["phase2-remote-submitting"] != 1 {
		test.Fatal("identified submitting task lost frozen inputs")
	}
	for _, id := range []string{
		"phase2-text-remote", "phase2-media-uncertain", "phase2-remote-archiving",
	} {
		seed := phase2ByID[id]
		if state := second.tasks[id]; state != seed.state() {
			test.Fatalf("%s changed without an assigned column: %#v, want %#v",
				id, state, seed.state())
		}
		if second.frozen[id] != 1 {
			test.Fatalf("%s frozen inputs = %d", id, second.frozen[id])
		}
	}

	finished := waitRecoveryTask(test, stack.catalog, "phase2-remote-archiving",
		func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusSucceeded
		})
	driver.mu.Lock()
	getIDs := append([]string(nil), driver.getIDs...)
	submitCalls := driver.submitCalls
	downloadIDs := append([]string(nil), driver.downloadIDs...)
	downloadOutputs := append([]*generation.RemoteOutput(nil), driver.downloadOutputs...)
	driver.mu.Unlock()
	wantGetIDs := []string{"remote-text-id", "remote-submitting-id", "remote-archiving-id"}
	if len(getIDs) != len(wantGetIDs) {
		test.Fatalf("recovery GetTask order = %#v, want %#v", getIDs, wantGetIDs)
	}
	for index, want := range wantGetIDs {
		if getIDs[index] != want {
			test.Fatalf("recovery GetTask order = %#v, want %#v", getIDs, wantGetIDs)
		}
	}
	if submitCalls != 0 {
		test.Fatalf("startup recovery submitted remote work %d times", submitCalls)
	}
	if len(downloadIDs) != 1 || downloadIDs[0] != "remote-archiving-id" {
		test.Fatalf("recovery downloads = %#v", downloadIDs)
	}
	if len(downloadOutputs) != 1 || downloadOutputs[0] == nil ||
		downloadOutputs[0].ID != "fresh-locator" {
		test.Fatalf("recovery download output = %#v", downloadOutputs)
	}
	if finished.OutputAssetID == "" || finished.OutputAssetID == "output-phase2-remote-archiving" {
		test.Fatalf("recovered task output = %#v", finished)
	}
	nodeRecord, err := stack.nodes.GetNode(stack.ctx, downloadNode.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	if nodeRecord.CurrentAssetID != finished.OutputAssetID {
		test.Fatalf("recovered node content = %q, want %q",
			nodeRecord.CurrentAssetID, finished.OutputAssetID)
	}
}

type blockingStartupDriver struct {
	entered chan struct{}
	release chan struct{}

	mu          sync.Mutex
	getIDs      []string
	submitCalls int
}

func (driver *blockingStartupDriver) Submit(
	context.Context, generation.Connection, generation.ExecutionRequest,
) (generation.SubmitResult, error) {
	driver.mu.Lock()
	driver.submitCalls++
	driver.mu.Unlock()
	return generation.SubmitResult{}, errors.New("unexpected remote submission")
}

func (driver *blockingStartupDriver) GetTask(
	ctx context.Context, _ generation.Connection, remoteTaskID string,
) (generation.RemoteTask, error) {
	driver.mu.Lock()
	driver.getIDs = append(driver.getIDs, remoteTaskID)
	driver.mu.Unlock()
	select {
	case driver.entered <- struct{}{}:
	default:
	}
	select {
	case <-driver.release:
	case <-ctx.Done():
		return generation.RemoteTask{}, ctx.Err()
	}
	return generation.RemoteTask{
		RemoteTaskID: remoteTaskID,
		Status:       generation.RemoteStatusNotFound,
	}, nil
}

func (driver *blockingStartupDriver) Download(
	context.Context, generation.Connection, string, *generation.RemoteOutput,
) (*generation.MediaOutput, error) {
	return nil, errors.New("unexpected recovery download")
}

func (driver *blockingStartupDriver) Cancel(
	context.Context, generation.Connection, string,
) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (driver *blockingStartupDriver) StreamText(
	context.Context, generation.Connection, generation.ExecutionRequest, func(string) error,
) error {
	return nil
}

func TestStartupRecoveryGeneralScanWithoutWritesKeepsStateAndSilence(test *testing.T) {
	stack := openRecoveryStack(test, test.TempDir(), false, nil)
	projectRecord, err := stack.projects.CreateProject(stack.ctx, "空批次恢复项目")
	if err != nil {
		test.Fatal(err)
	}
	mediaProvider, err := stack.catalog.CreateProvider(stack.ctx, generation.CreateProviderInput{
		Name: "空批次媒体账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	driver := &blockingStartupDriver{
		entered: make(chan struct{}, 1), release: make(chan struct{}),
	}
	if err := stack.catalog.RegisterMediaDriver("minimax", "image-01", driver); err != nil {
		test.Fatal(err)
	}
	seeds := []startupTaskSeed{
		{
			ID: "empty-uncertain", NodeID: "node-empty-uncertain", Kind: "image",
			Status: "uncertain", ProviderID: "provider", ModelID: "model",
			InputMode: "reference", ErrorMessage: "既有待确认", Progress: 0.5,
			OutputAssetID: "output-empty-uncertain",
			CreatedAt:     100, UpdatedAt: 100, FinishedAt: 1234, FrozenInput: true,
		},
		{
			ID: "empty-remote-running", NodeID: "node-empty-remote-running", Kind: "image",
			Status: "running", ProviderID: mediaProvider.ID, ModelID: "image-01",
			InputMode: "reference", RemoteTaskID: "empty-remote-id",
			Progress: 0.6, OutputAssetID: "output-empty-remote-running",
			CreatedAt: 200, UpdatedAt: 200, FinishedAt: 2345, FrozenInput: true,
		},
	}
	for _, seed := range seeds {
		seedStartupTask(test, stack, projectRecord.ID, seed)
	}
	recorder := &startupChangeRecorder{
		ctx: stack.ctx, store: stack.store,
		captureAt: map[int]bool{}, snapshots: map[int]startupSnapshot{},
	}
	unsubscribe := stack.changes.Subscribe(recorder.record)
	test.Cleanup(unsubscribe)

	if err := stack.catalog.Start(stack.ctx, generation.TaskEngineOptions{
		MaxProviderTasks: 1,
		MaxGlobalTasks:   1,
		PollInterval:     10 * time.Millisecond,
		RequestTimeout:   time.Second,
		CancelTimeout:    time.Second,
		DownloadTimeout:  time.Second,
	}); err != nil {
		test.Fatal(err)
	}
	select {
	case <-driver.entered:
	case <-time.After(2 * time.Second):
		test.Fatal("identified task did not enter recovery")
	}
	if events := recorder.eventsSnapshot(); len(events) != 0 {
		test.Fatalf("general scan without statements published %#v", events)
	}
	snapshot := captureStartupSnapshot(stack.ctx, stack.store)
	if snapshot.err != nil {
		test.Fatal(snapshot.err)
	}
	for _, seed := range seeds {
		if state := snapshot.tasks[seed.ID]; state != seed.state() {
			test.Fatalf("%s changed by a silent general scan: %#v, want %#v",
				seed.ID, state, seed.state())
		}
		if snapshot.frozen[seed.ID] != 1 {
			test.Fatalf("%s frozen inputs = %d", seed.ID, snapshot.frozen[seed.ID])
		}
	}
	driver.mu.Lock()
	getIDs := append([]string(nil), driver.getIDs...)
	submitCalls := driver.submitCalls
	driver.mu.Unlock()
	if len(getIDs) != 1 || getIDs[0] != "empty-remote-id" {
		test.Fatalf("recovery GetTask calls = %#v", getIDs)
	}
	if submitCalls != 0 {
		test.Fatalf("empty batch recovery submitted remote work %d times", submitCalls)
	}

	close(driver.release)
	failed := waitRecoveryTask(test, stack.catalog, "empty-remote-running",
		func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusFailed
		})
	if failed.RemoteTaskID != "empty-remote-id" {
		test.Fatalf("recovered task = %#v", failed)
	}
	uncertain, err := stack.catalog.GetTask(stack.ctx, "empty-uncertain")
	if err != nil {
		test.Fatal(err)
	}
	if uncertain.Status != generation.TaskStatusUncertain ||
		uncertain.ErrorMessage != "既有待确认" ||
		uncertain.FinishedAt != 1234 {
		test.Fatalf("existing uncertain task = %#v", uncertain)
	}
}

func TestStartupRecoverySecondPhaseFailureKeepsTextRestartCommit(test *testing.T) {
	dataDir := test.TempDir()
	stack := openRecoveryStack(test, dataDir, false, nil)
	projectRecord, err := stack.projects.CreateProject(stack.ctx, "第二阶段回滚项目")
	if err != nil {
		test.Fatal(err)
	}
	phase1Seed := startupTaskSeed{
		ID: "rollback-phase1", NodeID: "node-rollback-phase1", Kind: "text",
		Status: "running", ProviderID: "provider", ModelID: "model",
		InputMode: "script", ErrorMessage: "旧的中断原因", Progress: 0.4,
		OutputAssetID: "output-rollback-phase1",
		CreatedAt:     100, UpdatedAt: 110, FinishedAt: 120, FrozenInput: true,
	}
	earlySeed := startupTaskSeed{
		ID: "rollback-phase2-early", NodeID: "node-rollback-phase2-early", Kind: "image",
		Status: "local_queued", ProviderID: "provider", ModelID: "model",
		InputMode: "reference", ErrorMessage: "旧的排队原因", Progress: 0.25,
		OutputAssetID: "output-rollback-phase2-early",
		CreatedAt:     200, UpdatedAt: 210, FinishedAt: 220, FrozenInput: true,
	}
	lateSeed := startupTaskSeed{
		ID: "rollback-phase2-late", NodeID: "node-rollback-phase2-late", Kind: "image",
		Status: "submitting", ProviderID: "provider", ModelID: "model",
		InputMode: "reference", ErrorMessage: "旧的提交原因", Progress: 0.75,
		OutputAssetID: "output-rollback-phase2-late",
		CreatedAt:     300, UpdatedAt: 310, FinishedAt: 320, FrozenInput: true,
	}
	for _, seed := range []startupTaskSeed{phase1Seed, earlySeed, lateSeed} {
		seedStartupTask(test, stack, projectRecord.ID, seed)
	}
	if _, err := stack.store.Transaction(stack.ctx, []sqlite.Statement{{
		SQL: `CREATE TRIGGER reject_late_phase_two_update
			BEFORE UPDATE OF status ON generation_tasks
			WHEN NEW.id='rollback-phase2-late'
			BEGIN
				SELECT CASE
					WHEN (SELECT status FROM generation_tasks
						WHERE id='rollback-phase2-early')='failed'
						AND NOT EXISTS (
							SELECT 1 FROM generation_task_inputs
							WHERE task_id='rollback-phase2-early'
						)
					THEN RAISE(ABORT,'simulated second phase batch failure')
					ELSE RAISE(ABORT,'earlier phase two task was not written first')
				END;
			END`,
	}}); err != nil {
		test.Fatal(err)
	}
	recorder := &startupChangeRecorder{
		ctx: stack.ctx, store: stack.store,
		captureAt: map[int]bool{}, snapshots: map[int]startupSnapshot{},
	}
	unsubscribe := stack.changes.Subscribe(recorder.record)
	test.Cleanup(unsubscribe)

	err = stack.catalog.Start(stack.ctx, generation.TaskEngineOptions{
		MaxProviderTasks: 1,
		MaxGlobalTasks:   1,
		PollInterval:     10 * time.Millisecond,
		RequestTimeout:   time.Second,
		CancelTimeout:    time.Second,
		DownloadTimeout:  time.Second,
	})
	if err == nil || !strings.Contains(err.Error(), "simulated second phase batch failure") {
		test.Fatalf("Start error = %v, want second phase failure", err)
	}
	if err := stack.catalog.PauseForQuit(context.Background(), 0); !errors.Is(err, generation.ErrTaskEngineNotStarted) {
		test.Fatalf("PauseForQuit after failed start = %v, want ErrTaskEngineNotStarted", err)
	}
	wantEvents := []platform.Change{
		{Resource: platform.TaskResource, ID: phase1Seed.ID, Kind: "updated"},
		{Resource: platform.NodeResource, ID: phase1Seed.NodeID, Kind: "updated"},
	}
	events := recorder.eventsSnapshot()
	if len(events) != len(wantEvents) {
		test.Fatalf("startup notifications = %#v, want %#v", events, wantEvents)
	}
	for index, want := range wantEvents {
		if events[index] != want {
			test.Fatalf("startup notification %d = %#v, want %#v",
				index, events[index], want)
		}
	}

	if err := stack.close(); err != nil {
		test.Fatal(err)
	}
	reopened := openRecoveryStack(test, dataDir, false, nil)
	snapshot := captureStartupSnapshot(reopened.ctx, reopened.store)
	if snapshot.err != nil {
		test.Fatal(snapshot.err)
	}
	phase1 := snapshot.tasks[phase1Seed.ID]
	if phase1.Status != string(generation.TaskStatusFailed) ||
		phase1.ErrorMessage != "文本生成因应用重启中断，已保留原正文" ||
		phase1.UpdatedAt <= 0 || phase1.UpdatedAt != phase1.FinishedAt ||
		phase1.CreatedAt != phase1Seed.CreatedAt ||
		phase1.Progress != phase1Seed.Progress ||
		phase1.OutputAssetID != phase1Seed.OutputAssetID {
		test.Fatalf("%s persisted phase one state = %#v", phase1Seed.ID, phase1)
	}
	if snapshot.frozen[phase1Seed.ID] != 0 {
		test.Fatalf("%s kept %d frozen inputs", phase1Seed.ID, snapshot.frozen[phase1Seed.ID])
	}
	if body := snapshot.bodies[phase1Seed.OutputAssetID]; body != "正文-"+phase1Seed.ID {
		test.Fatalf("%s original body = %q", phase1Seed.ID, body)
	}
	for _, seed := range []startupTaskSeed{earlySeed, lateSeed} {
		assertStartupTaskState(test, snapshot, seed.ID, seed.state(), 1)
	}
	publicPhase1, err := reopened.catalog.GetTask(reopened.ctx, phase1Seed.ID)
	if err != nil {
		test.Fatal(err)
	}
	if publicPhase1.Status != generation.TaskStatusFailed ||
		publicPhase1.ErrorMessage != "文本生成因应用重启中断，已保留原正文" ||
		publicPhase1.UpdatedAt != phase1.UpdatedAt ||
		publicPhase1.FinishedAt != phase1.FinishedAt ||
		publicPhase1.OutputAssetID != phase1Seed.OutputAssetID {
		test.Fatalf("public phase one state = %#v", publicPhase1)
	}
}

func TestStartupRecoveryTextRestartFailureAbortsBeforeGeneralScan(test *testing.T) {
	stack := openRecoveryStack(test, test.TempDir(), false, nil)
	projectRecord, err := stack.projects.CreateProject(stack.ctx, "第一阶段失败项目")
	if err != nil {
		test.Fatal(err)
	}
	phase1Seed := startupTaskSeed{
		ID: "abort-phase1", NodeID: "node-abort-phase1", Kind: "text",
		Status: "local_queued", ProviderID: "provider", ModelID: "model",
		InputMode: "script", ErrorMessage: "旧的排队原因", Progress: 0.3,
		OutputAssetID: "output-abort-phase1",
		CreatedAt:     100, UpdatedAt: 110, FinishedAt: 120, FrozenInput: true,
	}
	phase2Seed := startupTaskSeed{
		ID: "abort-phase2", NodeID: "node-abort-phase2", Kind: "image",
		Status: "running", ProviderID: "provider", ModelID: "model",
		InputMode: "reference", ErrorMessage: "旧的流式原因", Progress: 0.6,
		OutputAssetID: "output-abort-phase2",
		CreatedAt:     200, UpdatedAt: 210, FinishedAt: 220, FrozenInput: true,
	}
	for _, seed := range []startupTaskSeed{phase1Seed, phase2Seed} {
		seedStartupTask(test, stack, projectRecord.ID, seed)
	}
	if _, err := stack.store.Transaction(stack.ctx, []sqlite.Statement{{
		SQL: `CREATE TRIGGER reject_text_restart_update
			BEFORE UPDATE OF status ON generation_tasks
			WHEN NEW.id='abort-phase1'
			BEGIN
				SELECT RAISE(ABORT,'simulated text restart failure');
			END`,
	}}); err != nil {
		test.Fatal(err)
	}
	recorder := &startupChangeRecorder{
		ctx: stack.ctx, store: stack.store,
		captureAt: map[int]bool{}, snapshots: map[int]startupSnapshot{},
	}
	unsubscribe := stack.changes.Subscribe(recorder.record)
	test.Cleanup(unsubscribe)

	err = stack.catalog.Start(stack.ctx, generation.TaskEngineOptions{
		MaxProviderTasks: 1,
		MaxGlobalTasks:   1,
		PollInterval:     10 * time.Millisecond,
		RequestTimeout:   time.Second,
		CancelTimeout:    time.Second,
		DownloadTimeout:  time.Second,
	})
	if err == nil || !strings.Contains(err.Error(), "simulated text restart failure") {
		test.Fatalf("Start error = %v, want text restart failure", err)
	}
	if err := stack.catalog.PauseForQuit(context.Background(), 0); !errors.Is(err, generation.ErrTaskEngineNotStarted) {
		test.Fatalf("PauseForQuit after failed start = %v, want ErrTaskEngineNotStarted", err)
	}
	if events := recorder.eventsSnapshot(); len(events) != 0 {
		test.Fatalf("failed text restart published %#v", events)
	}
	snapshot := captureStartupSnapshot(stack.ctx, stack.store)
	if snapshot.err != nil {
		test.Fatal(snapshot.err)
	}
	for _, seed := range []startupTaskSeed{phase1Seed, phase2Seed} {
		assertStartupTaskState(test, snapshot, seed.ID, seed.state(), 1)
	}
	if body := snapshot.bodies[phase1Seed.OutputAssetID]; body != "正文-"+phase1Seed.ID {
		test.Fatalf("%s original body = %q", phase1Seed.ID, body)
	}
}

func TestStartupRecoveryWritesOnlyAssignedColumns(test *testing.T) {
	stack := openRecoveryStack(test, test.TempDir(), false, nil)
	projectRecord, err := stack.projects.CreateProject(stack.ctx, "窄列恢复项目")
	if err != nil {
		test.Fatal(err)
	}
	mediaProvider, err := stack.catalog.CreateProvider(stack.ctx, generation.CreateProviderInput{
		Name: "窄列恢复媒体账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	driver := &blockingStartupDriver{
		entered: make(chan struct{}, 1), release: make(chan struct{}),
	}
	if err := stack.catalog.RegisterMediaDriver("minimax", "image-01", driver); err != nil {
		test.Fatal(err)
	}
	phase1Seed := startupTaskSeed{
		ID: "columns-phase1", NodeID: "node-columns-phase1", Kind: "text",
		Status: "running", ProviderID: "provider", ModelID: "model",
		InputMode: "script", ErrorMessage: "旧专项原因", Progress: 0.35,
		OutputAssetID: "output-columns-phase1",
		CreatedAt:     100, UpdatedAt: 110, FinishedAt: 120, FrozenInput: true,
	}
	localSeed := startupTaskSeed{
		ID: "columns-local", NodeID: "node-columns-local", Kind: "image",
		Status: "local_queued", ProviderID: "provider", ModelID: "model",
		InputMode: "reference", ErrorMessage: "旧排队原因", Progress: 0.45,
		OutputAssetID: "output-columns-local",
		CreatedAt:     200, UpdatedAt: 210, FinishedAt: 220, FrozenInput: true,
	}
	runningSeed := startupTaskSeed{
		ID: "columns-running", NodeID: "node-columns-running", Kind: "image",
		Status: "running", ProviderID: "provider", ModelID: "model",
		InputMode: "reference", ErrorMessage: "旧流式原因", Progress: 0.55,
		OutputAssetID: "output-columns-running",
		CreatedAt:     300, UpdatedAt: 310, FinishedAt: 320, FrozenInput: true,
	}
	archivingSeed := startupTaskSeed{
		ID: "columns-archiving", NodeID: "node-columns-archiving", Kind: "image",
		Status: "downloading_archiving", ProviderID: "provider", ModelID: "model",
		InputMode: "reference", ErrorMessage: "旧归档原因", Progress: 0.65,
		OutputAssetID: "output-columns-archiving",
		CreatedAt:     400, UpdatedAt: 410, FinishedAt: 420, FrozenInput: true,
	}
	submittingSeed := startupTaskSeed{
		ID: "columns-submitting", NodeID: "node-columns-submitting", Kind: "image",
		Status: "submitting", ProviderID: "provider", ModelID: "model",
		InputMode: "reference", ErrorMessage: "旧提交原因", Progress: 0.75,
		CreatedAt: 500, UpdatedAt: 510, FinishedAt: 520, FrozenInput: true,
	}
	remoteSubmittingSeed := startupTaskSeed{
		ID: "columns-remote-submitting", NodeID: "node-columns-remote-submitting", Kind: "image",
		Status: "submitting", ProviderID: mediaProvider.ID, ModelID: "image-01",
		InputMode: "reference", RemoteTaskID: "remote-columns-submitting",
		ErrorMessage: "远端提交中的既有错误", Progress: 0.85,
		OutputAssetID: "output-columns-remote-submitting",
		CreatedAt:     600, UpdatedAt: 610, FinishedAt: 620, FrozenInput: true,
	}
	seeds := []startupTaskSeed{
		phase1Seed, localSeed, runningSeed, archivingSeed,
		submittingSeed, remoteSubmittingSeed,
	}
	for _, seed := range seeds {
		seedStartupTask(test, stack, projectRecord.ID, seed)
	}
	seedStartupAsset(test, stack, projectRecord.ID, "", "image", "")
	if _, err := stack.store.Transaction(stack.ctx, []sqlite.Statement{
		{
			SQL:  "UPDATE generation_tasks SET output_asset_id='' WHERE id=?",
			Args: []any{submittingSeed.ID},
		},
		{
			SQL: `CREATE TRIGGER reject_unassigned_recovery_columns
				BEFORE UPDATE OF progress,remote_task_id,output_asset_id ON generation_tasks
				BEGIN
					SELECT RAISE(ABORT,'recovery wrote an unassigned task column');
				END`,
		},
		{
			SQL: `CREATE TRIGGER reject_nonterminal_finished_at
				BEFORE UPDATE OF finished_at ON generation_tasks
				WHEN NEW.status IN ('submitting','queued','running','downloading_archiving','uncertain')
				BEGIN
					SELECT RAISE(ABORT,'recovery wrote finished_at for a nonterminal task');
				END`,
		},
	}); err != nil {
		test.Fatal(err)
	}

	if err := stack.catalog.Start(stack.ctx, generation.TaskEngineOptions{
		MaxProviderTasks: 1,
		MaxGlobalTasks:   1,
		PollInterval:     10 * time.Millisecond,
		RequestTimeout:   time.Second,
		CancelTimeout:    time.Second,
		DownloadTimeout:  time.Second,
	}); err != nil {
		test.Fatal(err)
	}
	select {
	case <-driver.entered:
	case <-time.After(2 * time.Second):
		test.Fatal("identified submitting task did not enter recovery")
	}
	snapshot := captureStartupSnapshot(stack.ctx, stack.store)
	if snapshot.err != nil {
		test.Fatal(snapshot.err)
	}

	phase1 := snapshot.tasks[phase1Seed.ID]
	if phase1.Status != string(generation.TaskStatusFailed) ||
		phase1.ErrorMessage != "文本生成因应用重启中断，已保留原正文" ||
		phase1.UpdatedAt <= phase1Seed.UpdatedAt || phase1.UpdatedAt != phase1.FinishedAt ||
		phase1.CreatedAt != phase1Seed.CreatedAt || phase1.Progress != phase1Seed.Progress ||
		phase1.OutputAssetID != phase1Seed.OutputAssetID {
		test.Fatalf("%s phase one state = %#v", phase1Seed.ID, phase1)
	}
	if snapshot.frozen[phase1Seed.ID] != 0 {
		test.Fatalf("%s kept frozen inputs", phase1Seed.ID)
	}
	if body := snapshot.bodies[phase1Seed.OutputAssetID]; body != "正文-"+phase1Seed.ID {
		test.Fatalf("%s original body = %q", phase1Seed.ID, body)
	}

	local := snapshot.tasks[localSeed.ID]
	phase2At := local.UpdatedAt
	for _, expected := range []struct {
		seed    startupTaskSeed
		message string
	}{
		{localSeed, "应用退出或重启，本地排队任务已中断"},
		{runningSeed, "应用重启，文本生成流已中断"},
		{archivingSeed, "应用重启，同步媒体归档未完成"},
	} {
		state := snapshot.tasks[expected.seed.ID]
		if state.Status != string(generation.TaskStatusFailed) ||
			state.ErrorMessage != expected.message ||
			state.UpdatedAt != phase2At || state.FinishedAt != phase2At ||
			state.CreatedAt != expected.seed.CreatedAt ||
			state.Progress != expected.seed.Progress ||
			state.OutputAssetID != expected.seed.OutputAssetID {
			test.Fatalf("%s failed branch state = %#v", expected.seed.ID, state)
		}
		if snapshot.frozen[expected.seed.ID] != 0 {
			test.Fatalf("%s kept frozen inputs", expected.seed.ID)
		}
	}

	submitting := snapshot.tasks[submittingSeed.ID]
	if submitting.Status != string(generation.TaskStatusUncertain) ||
		submitting.ErrorMessage != "提交期间应用中断，远端状态待确认" ||
		submitting.UpdatedAt != phase2At || submitting.FinishedAt != submittingSeed.FinishedAt ||
		submitting.CreatedAt != submittingSeed.CreatedAt ||
		submitting.Progress != submittingSeed.Progress ||
		submitting.OutputAssetID != "" {
		test.Fatalf("%s uncertain branch state = %#v", submittingSeed.ID, submitting)
	}
	if snapshot.frozen[submittingSeed.ID] != 1 {
		test.Fatalf("%s lost frozen inputs", submittingSeed.ID)
	}
	assertStartupRawOutputAssetID(test, stack.ctx, stack.store, submittingSeed.ID, "")

	remoteSubmitting := snapshot.tasks[remoteSubmittingSeed.ID]
	if remoteSubmitting.Status != string(generation.TaskStatusQueued) ||
		remoteSubmitting.ErrorMessage != remoteSubmittingSeed.ErrorMessage ||
		remoteSubmitting.RemoteTaskID != remoteSubmittingSeed.RemoteTaskID ||
		remoteSubmitting.UpdatedAt != phase2At ||
		remoteSubmitting.FinishedAt != remoteSubmittingSeed.FinishedAt ||
		remoteSubmitting.CreatedAt != remoteSubmittingSeed.CreatedAt ||
		remoteSubmitting.Progress != remoteSubmittingSeed.Progress ||
		remoteSubmitting.OutputAssetID != remoteSubmittingSeed.OutputAssetID {
		test.Fatalf("%s queued branch state = %#v", remoteSubmittingSeed.ID, remoteSubmitting)
	}
	if snapshot.frozen[remoteSubmittingSeed.ID] != 1 {
		test.Fatalf("%s lost frozen inputs", remoteSubmittingSeed.ID)
	}
	if err := stack.catalog.Close(); err != nil {
		test.Fatal(err)
	}
}
