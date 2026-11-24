package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

var archiveOwnedTables = []string{
	"blobs",
	"project_assets",
	"asset_metadata",
	"asset_metadata_inputs",
	"generation_versions",
}

type archiveChangeLog struct {
	mu        sync.Mutex
	changes   []platform.Change
	wake      chan struct{}
	watchRes  string
	watchKind string
	watched   chan struct{}
}

func newArchiveChangeLog() *archiveChangeLog {
	return &archiveChangeLog{wake: make(chan struct{}, 1)}
}

func (log *archiveChangeLog) record(change platform.Change) {
	log.mu.Lock()
	log.changes = append(log.changes, change)
	if log.watched != nil && change.Resource == log.watchRes && change.Kind == log.watchKind {
		select {
		case log.watched <- struct{}{}:
		default:
		}
		log.watched = nil
	}
	log.mu.Unlock()
	select {
	case log.wake <- struct{}{}:
	default:
	}
}

func (log *archiveChangeLog) watchNext(resource, kind string) <-chan struct{} {
	log.mu.Lock()
	defer log.mu.Unlock()
	watched := make(chan struct{}, 1)
	log.watchRes = resource
	log.watchKind = kind
	log.watched = watched
	return watched
}

func (log *archiveChangeLog) snapshot() []platform.Change {
	log.mu.Lock()
	defer log.mu.Unlock()
	return append([]platform.Change(nil), log.changes...)
}

func (log *archiveChangeLog) waitFrom(
	test *testing.T,
	from int,
	description string,
	predicate func([]platform.Change) bool,
) []platform.Change {
	test.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		all := log.snapshot()
		if from >= 0 && from <= len(all) && predicate(all[from:]) {
			return append([]platform.Change(nil), all[from:]...)
		}
		if !time.Now().Before(deadline) {
			test.Fatalf("timed out waiting for %s; events=%#v", description, all)
		}
		timer := time.NewTimer(10 * time.Millisecond)
		select {
		case <-log.wake:
		case <-timer.C:
		}
		timer.Stop()
	}
}

func archiveChangeMatches(change platform.Change, resource, id, kind string) bool {
	return change.Resource == resource && change.ID == id && change.Kind == kind
}

func archiveWaitTaskStatus(
	test *testing.T,
	catalog *generation.Service,
	taskID string,
	want generation.TaskStatus,
) generation.TaskSummary {
	test.Helper()
	deadline := time.Now().Add(5 * time.Second)
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for {
		task, err := catalog.GetTask(context.Background(), taskID)
		if err != nil {
			test.Fatal(err)
		}
		if task.Status == want {
			return task
		}
		if time.Now().After(deadline) {
			test.Fatalf("task %s status = %s, want %s; task=%#v",
				taskID, task.Status, want, task)
		}
		<-ticker.C
	}
}

func archiveWaitStoredStatus(
	test *testing.T,
	store *platform.Store,
	taskID string,
	want generation.TaskStatus,
) {
	test.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		rows, err := store.Query(context.Background(),
			"SELECT status FROM generation_tasks WHERE id=?", taskID)
		if err != nil {
			test.Fatal(err)
		}
		if len(rows.Values) == 1 {
			status, ok := rows.Values[0][0].(string)
			if !ok {
				test.Fatalf("stored task status has type %T", rows.Values[0][0])
			}
			if status == string(want) {
				return
			}
		}
		if time.Now().After(deadline) {
			test.Fatalf("stored task status = %#v, want %s", rows.Values, want)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

func archiveRowCount(test *testing.T, store *platform.Store, table string) int64 {
	test.Helper()
	rows, err := store.Query(context.Background(), "SELECT COUNT(*) FROM "+table)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		test.Fatalf("%s count = %#v", table, rows.Values)
	}
	count, ok := rows.Values[0][0].(int64)
	if !ok {
		test.Fatalf("%s count has type %T", table, rows.Values[0][0])
	}
	return count
}

func archiveSnapshotCounts(
	test *testing.T,
	store *platform.Store,
	tables []string,
) map[string]int64 {
	test.Helper()
	counts := make(map[string]int64, len(tables))
	for _, table := range tables {
		counts[table] = archiveRowCount(test, store, table)
	}
	return counts
}

func archiveAssertCounts(
	test *testing.T,
	got map[string]int64,
	want map[string]int64,
	label string,
) {
	test.Helper()
	keys := make([]string, 0, len(want))
	for table := range want {
		keys = append(keys, table)
	}
	sort.Strings(keys)
	for _, table := range keys {
		if got[table] != want[table] {
			test.Fatalf("%s %s count = %d, want %d",
				label, table, got[table], want[table])
		}
	}
}

type archiveFrozenInput struct {
	SlotIndex int
	Role      string
	Kind      string
	Name      string
	AssetID   string
	BlobID    string
}

func archiveLoadFrozenInputs(
	test *testing.T,
	store *platform.Store,
	taskID string,
) []archiveFrozenInput {
	test.Helper()
	rows, err := store.Query(context.Background(), `SELECT
		slot_index,role,kind,name,input_asset_id,COALESCE(input_blob_id,'')
		FROM generation_task_inputs WHERE task_id=? ORDER BY slot_index`, taskID)
	if err != nil {
		test.Fatal(err)
	}
	inputs := make([]archiveFrozenInput, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 6 {
			test.Fatalf("frozen input row = %#v", row)
		}
		slot, slotOK := row[0].(int64)
		role, roleOK := row[1].(string)
		kind, kindOK := row[2].(string)
		name, nameOK := row[3].(string)
		assetID, assetOK := row[4].(string)
		blobID, blobOK := row[5].(string)
		if !slotOK || !roleOK || !kindOK || !nameOK || !assetOK || !blobOK {
			test.Fatalf("frozen input row types = %#v", row)
		}
		inputs = append(inputs, archiveFrozenInput{
			SlotIndex: int(slot), Role: role, Kind: kind, Name: name,
			AssetID: assetID, BlobID: blobID,
		})
	}
	return inputs
}

func archiveManagedFiles(test *testing.T, root string) []string {
	test.Helper()
	if _, err := os.Stat(root); errors.Is(err, os.ErrNotExist) {
		return []string{}
	} else if err != nil {
		test.Fatal(err)
	}
	files := []string{}
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			return nil
		}
		relative, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		files = append(files, filepath.ToSlash(relative))
		return nil
	})
	if err != nil {
		test.Fatal(err)
	}
	sort.Strings(files)
	for _, path := range files {
		if strings.HasSuffix(path, ".tmp") {
			test.Fatalf("managed media left a temporary file: %s", path)
		}
	}
	return files
}

func archiveAssertForeignKeys(test *testing.T, store *platform.Store) {
	test.Helper()
	rows, err := store.Query(context.Background(), "PRAGMA foreign_key_check")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 0 {
		test.Fatalf("foreign key violations = %#v", rows.Values)
	}
}

func archiveDropTrigger(test *testing.T, store *platform.Store, name string) {
	test.Helper()
	if _, err := store.Transaction(context.Background(), []sqlite.Statement{{
		SQL: "DROP TRIGGER " + name,
	}}); err != nil {
		test.Fatal(err)
	}
}

type archiveMediaDriver struct {
	output          []byte
	remoteID        string
	submits         atomic.Int64
	downloads       atomic.Int64
	downloadEntered chan struct{}
	downloadGate    chan struct{}
	enteredOnce     sync.Once

	mu        sync.Mutex
	statusIDs []string
}

func (driver *archiveMediaDriver) Submit(
	context.Context,
	generation.Connection,
	generation.ExecutionRequest,
) (generation.SubmitResult, error) {
	driver.submits.Add(1)
	return generation.SubmitResult{
		Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: driver.remoteID,
		Status: generation.RemoteStatusQueued,
	}, nil
}

func (driver *archiveMediaDriver) GetTask(
	_ context.Context,
	_ generation.Connection,
	remoteID string,
) (generation.RemoteTask, error) {
	driver.mu.Lock()
	driver.statusIDs = append(driver.statusIDs, remoteID)
	driver.mu.Unlock()
	return generation.RemoteTask{
		RemoteTaskID: remoteID,
		Status:       generation.RemoteStatusCompleted,
		Output: &generation.RemoteOutput{
			ID: "baseline-output", Name: "baseline.png", MIMEType: "image/png",
		},
	}, nil
}

func (driver *archiveMediaDriver) Download(
	ctx context.Context,
	_ generation.Connection,
	_ string,
	_ *generation.RemoteOutput,
) (*generation.MediaOutput, error) {
	if driver.downloads.Add(1) == 1 {
		driver.enteredOnce.Do(func() { close(driver.downloadEntered) })
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-driver.downloadGate:
		}
	}
	return &generation.MediaOutput{
		Body: io.NopCloser(bytes.NewReader(driver.output)),
		Name: "baseline.png", MIMEType: "image/png",
	}, nil
}

func (driver *archiveMediaDriver) Cancel(
	context.Context,
	generation.Connection,
	string,
) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (driver *archiveMediaDriver) StreamText(
	context.Context,
	generation.Connection,
	generation.ExecutionRequest,
	func(string) error,
) error {
	return nil
}

func TestAssembledMediaArchiveFailureRollsBackAndRefreshRecovers(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	mediaRoot := filepath.Join(dataDir, "media")
	dbPath := filepath.Join(dataDir, "kurobako.db")
	output := assemblyPNG(t)
	driver := &archiveMediaDriver{
		output: output, remoteID: "remote-media-baseline",
		downloadEntered: make(chan struct{}), downloadGate: make(chan struct{}),
	}
	var releaseOnce sync.Once
	releaseDownload := func() {
		releaseOnce.Do(func() { close(driver.downloadGate) })
	}
	var services *appServices
	t.Cleanup(func() { _ = closeAssembledServices(services) })
	t.Cleanup(releaseDownload)
	services, err := assembleAppServices(ctx, appServiceOptions{
		DataDir: dataDir, DBPath: dbPath, MediaRoot: mediaRoot,
		Engine: generation.TaskEngineOptions{
			PollInterval:    10 * time.Millisecond,
			RequestTimeout:  5 * time.Second,
			DownloadTimeout: 10 * time.Second,
			CancelTimeout:   time.Second,
		},
		RegisterDrivers: func(catalog *generation.Service) error {
			return catalog.RegisterMediaDriver("minimax", "image-01", driver)
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	projectRecord, err := services.projects.CreateProject(ctx, "媒体归档失败基线")
	if err != nil {
		t.Fatal(err)
	}
	canvasNode, err := services.projects.CreateCanvasNode(
		ctx, projectRecord.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	inputPath := filepath.Join(dataDir, "reference.png")
	if err := os.WriteFile(inputPath, assemblyPNG(t), 0o600); err != nil {
		t.Fatal(err)
	}
	reference, err := services.assets.ImportImageFile(
		ctx, projectRecord.ID, inputPath)
	if err != nil {
		t.Fatal(err)
	}
	provider, err := services.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "媒体归档失败基线账号", Track: generation.TrackMedia,
		PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		t.Fatal(err)
	}
	model, err := services.catalog.ResolveProviderModel(
		ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := services.nodes.SaveNodeDraft(ctx, canvasNode.Node.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "reference",
		Prompt: "媒体归档失败基线", Params: generation.DefaultParams(model, "reference"),
		References: []node.ReferenceSlot{{
			Kind: "independent_asset", AssetID: reference.ID, Role: "reference",
		}},
	}); err != nil {
		t.Fatal(err)
	}

	beforeNode, err := services.nodes.GetNode(ctx, canvasNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	beforeCounts := archiveSnapshotCounts(t, services.store, archiveOwnedTables)
	archiveAssertCounts(t, beforeCounts, map[string]int64{
		"blobs": 1, "project_assets": 1, "asset_metadata": 0,
		"asset_metadata_inputs": 0, "generation_versions": 0,
	}, "before submit")
	beforeFiles := archiveManagedFiles(t, mediaRoot)

	eventLog := newArchiveChangeLog()
	t.Cleanup(services.changes.Subscribe(eventLog.record))
	if _, err := services.store.Transaction(ctx, []sqlite.Statement{{
		SQL: `CREATE TEMP TRIGGER reject_media_archive_success
			BEFORE UPDATE OF status ON generation_tasks
			WHEN NEW.status='succeeded'
			BEGIN SELECT RAISE(ABORT,'reject media archive success'); END`,
	}}); err != nil {
		t.Fatal(err)
	}

	task, err := services.nodes.SubmitNodeTask(ctx, canvasNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-driver.downloadEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("media archive did not reach the download stage")
	}
	archiveWaitStoredStatus(t, services.store, task.ID,
		generation.TaskStatusDownloadingArchiving)
	eventLog.waitFrom(t, 0, "downloading archive task notification",
		func(changes []platform.Change) bool {
			return len(changes) > 0 && archiveChangeMatches(
				changes[len(changes)-1], platform.TaskResource, task.ID, "updated")
		})
	failureMark := len(eventLog.snapshot())
	releaseDownload()

	uncertain := archiveWaitTaskStatus(t, services.catalog, task.ID,
		generation.TaskStatusUncertain)
	if uncertain.RemoteTaskID != driver.remoteID {
		t.Fatalf("uncertain task = %#v", uncertain)
	}
	if driver.downloads.Load() != 1 {
		t.Fatalf("first archive download count = %d, want 1", driver.downloads.Load())
	}
	failureNotifications := eventLog.waitFrom(t, failureMark,
		"uncertain task notification", func(changes []platform.Change) bool {
			return len(changes) == 1 && archiveChangeMatches(
				changes[0], platform.TaskResource, task.ID, "updated")
		})
	if len(failureNotifications) != 1 {
		t.Fatalf("uncertain notifications = %#v", failureNotifications)
	}

	afterNode, err := services.nodes.GetNode(ctx, canvasNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterNode.CurrentAssetID != beforeNode.CurrentAssetID ||
		afterNode.SelectedVersionID != beforeNode.SelectedVersionID ||
		afterNode.TypeLocked != beforeNode.TypeLocked ||
		afterNode.NextVersionNumber != beforeNode.NextVersionNumber {
		t.Fatalf("failed archive changed node: before=%#v after=%#v", beforeNode, afterNode)
	}
	if _, err := services.nodes.SetNodeContent(
		ctx, canvasNode.Node.ID, reference.ID,
	); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("uncertain archive node write = %v, want ErrNodeLocked", err)
	}
	frozenInputs := archiveLoadFrozenInputs(t, services.store, task.ID)
	wantInput := archiveFrozenInput{
		SlotIndex: 0, Role: "reference", Kind: "image",
		Name: filepath.Base(inputPath), AssetID: reference.ID, BlobID: reference.BlobID,
	}
	if len(frozenInputs) != 1 || frozenInputs[0] != wantInput {
		t.Fatalf("uncertain archive frozen inputs = %#v, want %#v", frozenInputs, wantInput)
	}
	afterCounts := archiveSnapshotCounts(t, services.store, archiveOwnedTables)
	archiveAssertCounts(t, afterCounts, beforeCounts, "failed archive")
	afterFiles := archiveManagedFiles(t, mediaRoot)
	if !slices.Equal(afterFiles, beforeFiles) {
		t.Fatalf("failed archive changed media files: before=%#v after=%#v",
			beforeFiles, afterFiles)
	}
	archiveAssertForeignKeys(t, services.store)
	failureEvents := eventLog.snapshot()
	for _, change := range failureEvents {
		if change.Resource == platform.AssetResource {
			t.Fatalf("failed archive published asset change: %#v", failureEvents)
		}
		taskChange := archiveChangeMatches(
			change, platform.TaskResource, task.ID, "created") ||
			archiveChangeMatches(change, platform.TaskResource, task.ID, "updated")
		nodeChange := archiveChangeMatches(
			change, platform.NodeResource, canvasNode.Node.ID, "updated")
		if !taskChange && !nodeChange {
			t.Fatalf("unexpected failed archive notification: %#v", failureEvents)
		}
	}

	successMark := len(eventLog.snapshot())
	outcomeNotification := eventLog.watchNext(platform.NodeResource, "updated")
	archiveDropTrigger(t, services.store, "reject_media_archive_success")
	refreshDeadline := time.Now().Add(5 * time.Second)
	for {
		_, err := services.catalog.RefreshTask(ctx, task.ID)
		if err == nil {
			break
		}
		if !errors.Is(err, generation.ErrTaskBusy) {
			t.Fatalf("refresh archived task: %v", err)
		}
		if time.Now().After(refreshDeadline) {
			t.Fatal("refresh kept returning ErrTaskBusy")
		}
		time.Sleep(5 * time.Millisecond)
	}
	select {
	case <-outcomeNotification:
		committed, err := services.catalog.GetTask(ctx, task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if committed.Status != generation.TaskStatusSucceeded {
			t.Fatalf("outcome notification preceded commit: task=%#v", committed)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("media outcome notification did not arrive")
	}
	finished := archiveWaitTaskStatus(t, services.catalog, task.ID,
		generation.TaskStatusSucceeded)
	if finished.OutputAssetID == "" || finished.Progress != 1 ||
		finished.ErrorMessage != "" || finished.RemoteTaskID != driver.remoteID ||
		finished.UpdatedAt != finished.FinishedAt {
		t.Fatalf("succeeded task = %#v, remote id %q", finished, driver.remoteID)
	}
	wantSuccessNotifications := []platform.Change{
		{Resource: platform.TaskResource, ID: task.ID, Kind: "updated"},
		{Resource: platform.NodeResource, ID: canvasNode.Node.ID, Kind: "updated"},
		{Resource: platform.AssetResource, ID: finished.OutputAssetID, Kind: "created"},
		{Resource: platform.TaskResource, ID: task.ID, Kind: "updated"},
	}
	successNotifications := eventLog.waitFrom(t, successMark,
		"successful archive notifications", func(changes []platform.Change) bool {
			return slices.Equal(changes, wantSuccessNotifications)
		})
	if !slices.Equal(successNotifications, wantSuccessNotifications) {
		t.Fatalf("successful archive notifications = %#v, want %#v",
			successNotifications, wantSuccessNotifications)
	}
	if driver.submits.Load() != 1 {
		t.Fatalf("remote submit count = %d, want 1", driver.submits.Load())
	}
	driver.mu.Lock()
	statusIDs := append([]string(nil), driver.statusIDs...)
	driver.mu.Unlock()
	if len(statusIDs) < 2 {
		t.Fatalf("remote status queries = %#v", statusIDs)
	}
	for _, remoteID := range statusIDs {
		if remoteID != driver.remoteID {
			t.Fatalf("remote status queries = %#v, want %s", statusIDs, driver.remoteID)
		}
	}

	archiveAssertCounts(t, archiveSnapshotCounts(t, services.store, archiveOwnedTables),
		map[string]int64{
			"blobs": 2, "project_assets": 2, "asset_metadata": 1,
			"asset_metadata_inputs": 1, "generation_versions": 1,
		}, "successful archive")
	if archiveRowCount(t, services.store, "generation_task_inputs") != 0 {
		t.Fatal("successful archive retained frozen inputs")
	}
	successFiles := archiveManagedFiles(t, mediaRoot)
	if len(successFiles) != len(beforeFiles)+1 {
		t.Fatalf("successful archive media files = %#v, before=%#v",
			successFiles, beforeFiles)
	}
	outputAsset, err := services.assets.GetAsset(ctx, finished.OutputAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if outputAsset.ProjectID != projectRecord.ID || outputAsset.Kind != "image" ||
		!slices.Contains(successFiles, filepath.ToSlash(outputAsset.RelativePath)) {
		t.Fatalf("successful archive output = %#v, files=%#v", outputAsset, successFiles)
	}
	body, err := services.assets.OpenBlob(ctx, outputAsset.BlobID)
	if err != nil {
		t.Fatal(err)
	}
	stored, readErr := io.ReadAll(body)
	closeErr := body.Close()
	if readErr != nil || closeErr != nil || !bytes.Equal(stored, output) {
		t.Fatalf("successful archive body = %d bytes, read=%v close=%v",
			len(stored), readErr, closeErr)
	}
	versions, err := services.nodes.ListNodeVersions(ctx, canvasNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(versions) != 1 {
		t.Fatalf("generation versions = %#v", versions)
	}
	version := versions[0]
	if version.ID == "" || version.TaskID != task.ID ||
		version.OutputAssetID != finished.OutputAssetID ||
		version.VersionNumber != 1 ||
		version.CreatedAt != finished.FinishedAt ||
		version.CreatedAt != finished.UpdatedAt {
		t.Fatalf("generation version = %#v, task=%#v", version, finished)
	}
	rows, err := services.store.Query(ctx, `SELECT id,task_id,output_asset_id,
		version_number,created_at FROM generation_versions WHERE node_id=?`,
		canvasNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 5 {
		t.Fatalf("stored generation versions = %#v", rows.Values)
	}
	storedVersion := rows.Values[0]
	if storedVersion[0] != version.ID || storedVersion[1] != version.TaskID ||
		storedVersion[2] != version.OutputAssetID ||
		storedVersion[3] != int64(version.VersionNumber) ||
		storedVersion[4] != version.CreatedAt {
		t.Fatalf("stored generation version = %#v, public=%#v", storedVersion, version)
	}
	finishedNode, err := services.nodes.GetNode(ctx, canvasNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if finishedNode.CurrentAssetID != finished.OutputAssetID ||
		finishedNode.SelectedVersionID != version.ID ||
		finishedNode.NextVersionNumber != 2 || !finishedNode.TypeLocked {
		t.Fatalf("successful archive node = %#v", finishedNode)
	}
	metadata, err := services.assets.GetAssetMetadata(ctx, finished.OutputAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if metadata == nil {
		t.Fatal("successful archive has no metadata")
	}
	var storedParams map[string]string
	if err := json.Unmarshal([]byte(metadata.ParamsJSON), &storedParams); err != nil {
		t.Fatalf("successful archive params = %q: %v", metadata.ParamsJSON, err)
	}
	wantParams := generation.DefaultParams(model, "reference")
	if metadata.AssetID != finished.OutputAssetID ||
		metadata.ProjectID != projectRecord.ID || metadata.ProviderID != provider.ID ||
		metadata.ModelID != "image-01" || metadata.InputMode != "reference" ||
		metadata.Prompt != "媒体归档失败基线" ||
		!maps.Equal(storedParams, wantParams) ||
		len(metadata.Inputs) != 1 ||
		metadata.Inputs[0].SlotIndex != wantInput.SlotIndex ||
		metadata.Inputs[0].Role != wantInput.Role ||
		metadata.Inputs[0].Kind != wantInput.Kind ||
		metadata.Inputs[0].Name != wantInput.Name ||
		metadata.Inputs[0].InputAssetID != wantInput.AssetID ||
		metadata.Inputs[0].InputBlobID != wantInput.BlobID ||
		metadata.Inputs[0].Removed {
		t.Fatalf("successful archive metadata = %#v", metadata)
	}
	draft, err := services.nodes.GetNodeDraft(ctx, canvasNode.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := services.nodes.SaveNodeDraft(ctx, canvasNode.Node.ID, draft); err != nil {
		t.Fatalf("successful archive kept the node locked: %v", err)
	}
}

func TestAssembledTextArchiveFailureRollsBackAndResubmitUsesCOW(t *testing.T) {
	setAssembledTextLoopbackGuard(t)
	ctx := context.Background()
	firstStarted := make(chan struct{})
	gate := make(chan struct{})
	var startedOnce sync.Once
	var gateOnce sync.Once
	releaseGate := func() {
		gateOnce.Do(func() { close(gate) })
	}
	var attempts atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(
		response http.ResponseWriter,
		request *http.Request,
	) {
		if request.Method != http.MethodPost ||
			request.URL.Path != "/chat/completions" {
			http.Error(response, "unexpected request", http.StatusBadRequest)
			return
		}
		if attempts.Add(1) == 1 {
			startedOnce.Do(func() { close(firstStarted) })
			select {
			case <-request.Context().Done():
				return
			case <-gate:
			}
			writeAssembledChatStream(response, "归档失败正文")
			return
		}
		writeAssembledChatStream(response, "重提成功的新正文")
	}))
	t.Cleanup(server.Close)
	dataDir := t.TempDir()
	mediaRoot := filepath.Join(dataDir, "media")
	dbPath := filepath.Join(dataDir, "kurobako.db")
	var services *appServices
	t.Cleanup(func() { _ = closeAssembledServices(services) })
	t.Cleanup(releaseGate)
	services, err := assembleAppServices(ctx, appServiceOptions{
		DataDir: dataDir, DBPath: dbPath, MediaRoot: mediaRoot,
		Engine: generation.TaskEngineOptions{
			PollInterval:   10 * time.Millisecond,
			RequestTimeout: 5 * time.Second,
			CancelTimeout:  time.Second,
		},
		RegisterDrivers: generation.RegisterTextDrivers,
	})
	if err != nil {
		t.Fatal(err)
	}

	projectRecord, err := services.projects.CreateProject(ctx, "文本归档失败基线")
	if err != nil {
		t.Fatal(err)
	}
	targetCanvas, err := services.projects.CreateCanvasNodeWithText(
		ctx, projectRecord.ID, "基线旧正文", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	upstreamCanvas, err := services.projects.CreateCanvasNodeWithText(
		ctx, projectRecord.ID, "上游参考正文", 0, 240)
	if err != nil {
		t.Fatal(err)
	}
	downstreamCanvas, err := services.projects.CreateCanvasNode(
		ctx, projectRecord.ID, "image", 240, 0)
	if err != nil {
		t.Fatal(err)
	}
	provider, modelID := createAssembledTextProvider(
		t, ctx, services, "文本归档失败基线账号", server.URL)
	saveAssembledTextDraft(t, ctx, services, targetCanvas.Node.ID,
		provider.ID, modelID, "文本归档失败基线")
	if err := services.nodes.AddNodeReference(
		ctx, upstreamCanvas.Node.ID, targetCanvas.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := services.nodes.AddNodeReference(
		ctx, targetCanvas.Node.ID, downstreamCanvas.Node.ID); err != nil {
		t.Fatal(err)
	}
	oldAssetID := targetCanvas.Node.CurrentAssetID
	if oldAssetID == "" {
		t.Fatal("initial text node has no current asset")
	}
	holder, err := services.assets.CreateText(ctx, projectRecord.ID, "归档正文")
	if err != nil {
		t.Fatal(err)
	}
	if err := services.assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: holder.ID, ProjectID: projectRecord.ID,
		ProviderID: provider.ID, ModelID: modelID, InputMode: "script",
		Prompt: "归档", ParamsJSON: "{}",
		Inputs: []asset.AssetMetadataInput{{
			SlotIndex: 0, Role: "reference", Kind: "text",
			Name: "基线旧正文", InputAssetID: oldAssetID,
		}},
	}); err != nil {
		t.Fatal(err)
	}
	baselineCounts := archiveSnapshotCounts(t, services.store, archiveOwnedTables)
	archiveAssertCounts(t, baselineCounts, map[string]int64{
		"blobs": 0, "project_assets": 3, "asset_metadata": 1,
		"asset_metadata_inputs": 1, "generation_versions": 0,
	}, "before submit")
	baselineFiles := archiveManagedFiles(t, mediaRoot)

	eventLog := newArchiveChangeLog()
	t.Cleanup(services.changes.Subscribe(eventLog.record))
	if _, err := services.store.Transaction(ctx, []sqlite.Statement{{
		SQL: `CREATE TEMP TRIGGER reject_text_archive_success
			BEFORE UPDATE OF status ON generation_tasks
			WHEN NEW.status='succeeded'
			BEGIN SELECT RAISE(ABORT,'reject text archive success'); END`,
	}}); err != nil {
		t.Fatal(err)
	}

	failedTask, err := services.nodes.SubmitNodeTask(ctx, targetCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-firstStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("text stream did not reach the loopback server")
	}
	archiveWaitStoredStatus(t, services.store, failedTask.ID,
		generation.TaskStatusRunning)
	frozenBeforeRelease := archiveLoadFrozenInputs(t, services.store, failedTask.ID)
	if len(frozenBeforeRelease) != 1 ||
		frozenBeforeRelease[0].Kind != "text" ||
		frozenBeforeRelease[0].AssetID != upstreamCanvas.Node.CurrentAssetID {
		t.Fatalf("running text frozen inputs = %#v", frozenBeforeRelease)
	}
	eventLog.waitFrom(t, 0, "running text task notification",
		func(changes []platform.Change) bool {
			return len(changes) >= 4 && archiveChangeMatches(
				changes[len(changes)-1], platform.TaskResource, failedTask.ID, "updated")
		})
	failureMark := len(eventLog.snapshot())
	releaseGate()

	failed := archiveWaitTaskStatus(t, services.catalog, failedTask.ID,
		generation.TaskStatusFailed)
	if failed.ErrorMessage != "生成服务请求失败" ||
		failed.OutputAssetID != "" ||
		archiveRowCount(t, services.store, "generation_task_inputs") != 0 {
		t.Fatalf("failed text task = %#v", failed)
	}
	failureNotifications := eventLog.waitFrom(t, failureMark,
		"failed text task notifications", func(changes []platform.Change) bool {
			return len(changes) == 2 &&
				archiveChangeMatches(
					changes[0], platform.TaskResource, failedTask.ID, "updated") &&
				archiveChangeMatches(
					changes[1], platform.NodeResource, targetCanvas.Node.ID, "updated")
		})
	if len(failureNotifications) != 2 {
		t.Fatalf("failed text notifications = %#v", failureNotifications)
	}

	targetNode, err := services.nodes.GetNode(ctx, targetCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if targetNode.CurrentAssetID != oldAssetID ||
		targetNode.TextBody != "基线旧正文" {
		t.Fatalf("failed text archive changed target node = %#v", targetNode)
	}
	targetDraft, err := services.nodes.GetNodeDraft(ctx, targetCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if targetDraft.ProviderID != provider.ID || targetDraft.ModelID != modelID ||
		len(targetDraft.References) != 1 ||
		targetDraft.References[0].SourceNodeID != upstreamCanvas.Node.ID ||
		targetDraft.References[0].AssetID != upstreamCanvas.Node.CurrentAssetID {
		t.Fatalf("failed text archive changed target draft = %#v", targetDraft)
	}
	downstreamNode, err := services.nodes.GetNode(ctx, downstreamCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(downstreamNode.NodeReferences) != 1 ||
		downstreamNode.NodeReferences[0].SourceNodeID != targetCanvas.Node.ID ||
		downstreamNode.NodeReferences[0].CurrentAssetID != oldAssetID {
		t.Fatalf("failed text archive changed downstream node = %#v", downstreamNode)
	}
	downstreamDraft, err := services.nodes.GetNodeDraft(ctx, downstreamCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(downstreamDraft.References) != 1 ||
		downstreamDraft.References[0].SourceNodeID != targetCanvas.Node.ID ||
		downstreamDraft.References[0].AssetID != oldAssetID {
		t.Fatalf("failed text archive changed downstream draft = %#v", downstreamDraft)
	}
	oldAsset, err := services.assets.GetAsset(ctx, oldAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if oldAsset.TextBody != "基线旧正文" {
		t.Fatalf("failed text archive changed the old asset = %#v", oldAsset)
	}
	if _, err := services.nodes.FillEmptyTextNode(
		ctx, targetCanvas.Node.ID, "不应覆盖",
	); !errors.Is(err, node.ErrNodeNotEmpty) {
		t.Fatalf("fill failed text node = %v, want ErrNodeNotEmpty", err)
	}
	archiveAssertCounts(t, archiveSnapshotCounts(t, services.store, archiveOwnedTables),
		baselineCounts, "failed text archive")
	failedFiles := archiveManagedFiles(t, mediaRoot)
	if !slices.Equal(failedFiles, baselineFiles) {
		t.Fatalf("failed text archive changed media files: before=%#v after=%#v",
			baselineFiles, failedFiles)
	}
	archiveAssertForeignKeys(t, services.store)
	failedEvents := eventLog.snapshot()
	for _, change := range failedEvents {
		if change.Resource == platform.AssetResource {
			t.Fatalf("failed text archive published an asset change: %#v", failedEvents)
		}
		taskChange := archiveChangeMatches(
			change, platform.TaskResource, failedTask.ID, "created") ||
			archiveChangeMatches(change, platform.TaskResource, failedTask.ID, "updated")
		nodeChange := archiveChangeMatches(
			change, platform.NodeResource, targetCanvas.Node.ID, "updated")
		if !taskChange && !nodeChange {
			t.Fatalf("unexpected failed text notification: %#v", failedEvents)
		}
	}

	successMark := len(eventLog.snapshot())
	outcomeNotification := eventLog.watchNext(platform.AssetResource, "created")
	archiveDropTrigger(t, services.store, "reject_text_archive_success")
	newTask, err := services.nodes.SubmitNodeTask(ctx, targetCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if newTask.ID == failedTask.ID {
		t.Fatalf("resubmit reused task id %s", newTask.ID)
	}
	select {
	case <-outcomeNotification:
		committed, err := services.catalog.GetTask(ctx, newTask.ID)
		if err != nil {
			t.Fatal(err)
		}
		if committed.Status != generation.TaskStatusSucceeded {
			t.Fatalf("outcome notification preceded commit: task=%#v", committed)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("text outcome notification did not arrive")
	}
	succeeded := archiveWaitTaskStatus(t, services.catalog, newTask.ID,
		generation.TaskStatusSucceeded)
	if succeeded.OutputAssetID == "" || succeeded.OutputAssetID == oldAssetID ||
		succeeded.Progress != 1 || succeeded.ErrorMessage != "" ||
		succeeded.UpdatedAt != succeeded.FinishedAt {
		t.Fatalf("resubmitted text task = %#v, old asset=%s",
			succeeded, oldAssetID)
	}
	wantSuccessNotifications := []platform.Change{
		{Resource: platform.TaskResource, ID: newTask.ID, Kind: "created"},
		{Resource: platform.NodeResource, ID: targetCanvas.Node.ID, Kind: "updated"},
		{Resource: platform.TaskResource, ID: newTask.ID, Kind: "updated"},
		{Resource: platform.TaskResource, ID: newTask.ID, Kind: "updated"},
		{Resource: platform.AssetResource, ID: succeeded.OutputAssetID, Kind: "created"},
		{Resource: platform.NodeResource, ID: targetCanvas.Node.ID, Kind: "updated"},
		{Resource: platform.TaskResource, ID: newTask.ID, Kind: "updated"},
	}
	successNotifications := eventLog.waitFrom(t, successMark,
		"successful text archive notifications", func(changes []platform.Change) bool {
			return slices.Equal(changes, wantSuccessNotifications)
		})
	if !slices.Equal(successNotifications, wantSuccessNotifications) {
		t.Fatalf("successful text notifications = %#v, want %#v",
			successNotifications, wantSuccessNotifications)
	}
	if attempts.Load() != 2 {
		t.Fatalf("text stream attempts = %d, want 2", attempts.Load())
	}

	reloadedFailedTask, err := services.catalog.GetTask(ctx, failedTask.ID)
	if err != nil {
		t.Fatal(err)
	}
	if reloadedFailedTask.Status != generation.TaskStatusFailed {
		t.Fatalf("original text task changed = %#v", reloadedFailedTask)
	}
	finalNode, err := services.nodes.GetNode(ctx, targetCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if finalNode.TextBody != "重提成功的新正文" ||
		finalNode.CurrentAssetID != succeeded.OutputAssetID {
		t.Fatalf("resubmitted text node = %#v", finalNode)
	}
	newAsset, err := services.assets.GetAsset(ctx, succeeded.OutputAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if newAsset.TextBody != "重提成功的新正文" {
		t.Fatalf("resubmitted text asset = %#v", newAsset)
	}
	preservedOldAsset, err := services.assets.GetAsset(ctx, oldAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if preservedOldAsset.TextBody != "基线旧正文" {
		t.Fatalf("copy-on-write polluted the old asset = %#v", preservedOldAsset)
	}
	finalDownstream, err := services.nodes.GetNode(ctx, downstreamCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(finalDownstream.NodeReferences) != 1 ||
		finalDownstream.NodeReferences[0].SourceNodeID != targetCanvas.Node.ID ||
		finalDownstream.NodeReferences[0].CurrentAssetID != succeeded.OutputAssetID {
		t.Fatalf("resubmitted downstream node = %#v", finalDownstream)
	}
	finalDownstreamDraft, err := services.nodes.GetNodeDraft(
		ctx, downstreamCanvas.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(finalDownstreamDraft.References) != 1 ||
		finalDownstreamDraft.References[0].SourceNodeID != targetCanvas.Node.ID ||
		finalDownstreamDraft.References[0].AssetID != succeeded.OutputAssetID {
		t.Fatalf("resubmitted downstream draft = %#v", finalDownstreamDraft)
	}
	successCounts := make(map[string]int64, len(baselineCounts))
	for table, count := range baselineCounts {
		successCounts[table] = count
	}
	successCounts["project_assets"]++
	archiveAssertCounts(t, archiveSnapshotCounts(t, services.store, archiveOwnedTables),
		successCounts, "successful text archive")
	if archiveRowCount(t, services.store, "generation_task_inputs") != 0 {
		t.Fatal("successful text archive retained frozen inputs")
	}
	successFiles := archiveManagedFiles(t, mediaRoot)
	if !slices.Equal(successFiles, baselineFiles) {
		t.Fatalf("successful text archive changed media files: before=%#v after=%#v",
			baselineFiles, successFiles)
	}
	metadata, err := services.assets.GetAssetMetadata(ctx, succeeded.OutputAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if metadata != nil {
		t.Fatalf("successful text archive created asset metadata = %#v", metadata)
	}
	archiveAssertForeignKeys(t, services.store)
}
