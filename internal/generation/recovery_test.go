package generation_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

const corruptProviderConfig = `{"schema_version":1,"providers":[`

type recoverySeed struct {
	id             string
	nodeID         string
	nodeKind       string
	status         string
	providerID     string
	modelID        string
	inputMode      string
	submitEvidence string
	remoteTaskID   string
	remoteMeta     string
	snapshot       string
	errorCode      string
	nextPollAt     int64
	createdAt      int64
	frozenAssetID  string
}

func mockRecoverySnapshot(t *testing.T, providerID, baseURL string) string {
	t.Helper()
	snapshot := generation.ExecutionSnapshot{
		Version: 1, ProviderID: providerID, ProviderKind: "preset", PresetID: "mockpreset",
		EffectiveBaseURL: baseURL, ModelID: "mock-image",
		Binding:  generation.ModelBinding("mock", "mock-image").String(),
		NodeKind: generation.NodeKindImage, InputMode: "reference",
		Params: map[string]string{}, CancelCapability: generation.CancelCapabilityNone,
	}
	encoded, err := json.Marshal(snapshot)
	noErr(t, err)
	return string(encoded)
}

func seedRecoveryAsset(t *testing.T, fixture *mediaTestFixture, id, body string) {
	t.Helper()
	mustExec(t, fixture.store, sqlite.Statement{
		SQL:  `INSERT INTO project_assets(id,project_id,kind,text_body,created_at) VALUES(?,'project','text',?,1)`,
		Args: []any{id, body},
	})
}

func seedRecoveryTask(t *testing.T, fixture *mediaTestFixture, seed recoverySeed) {
	t.Helper()
	if seed.nodeKind == "" {
		seed.nodeKind = generation.NodeKindImage
	}
	if seed.providerID == "" {
		seed.providerID = fixture.provider.ID
	}
	if seed.modelID == "" {
		seed.modelID = fixture.modelID
	}
	if seed.inputMode == "" {
		seed.inputMode = "reference"
	}
	if seed.submitEvidence == "" {
		switch generation.TaskStatus(seed.status) {
		case generation.TaskStatusPending:
			seed.submitEvidence = string(generation.SubmitEvidenceNotSent)
		case generation.TaskStatusQueued, generation.TaskStatusRunning, generation.TaskStatusArchiving:
			seed.submitEvidence = string(generation.SubmitEvidenceAccepted)
		case generation.TaskStatusUncertain:
			seed.submitEvidence = string(generation.SubmitEvidenceAmbiguous)
		default:
			seed.submitEvidence = string(generation.SubmitEvidenceNotSent)
		}
	}
	if seed.remoteMeta == "" {
		seed.remoteMeta = "{}"
	}
	if seed.snapshot == "" {
		if seed.nodeKind == generation.NodeKindText {
			seed.snapshot = "{}"
		} else {
			seed.snapshot = mockRecoverySnapshot(t, seed.providerID, fixture.baseURL)
		}
	}
	if seed.createdAt == 0 {
		seed.createdAt = 1
	}
	mustExec(t, fixture.store, sqlite.Statement{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
			prompt,params_json,execution_snapshot_json,submit_evidence,cancel_capability,
			remote_task_id,remote_meta_json,next_poll_at,poll_fail_count,progress,
			finish_reason,error_code,error_params,output_asset_id,created_at,updated_at,finished_at
		) VALUES(?,?,?,?,?,?,?,?,?,'{}',?,?,'none',?,?,?,0,0,'',?,'{}',NULL,?,?,0)`,
		Args: []any{
			seed.id, "project", seed.nodeID, seed.nodeKind, seed.status, seed.providerID,
			seed.modelID, seed.inputMode, "[]", seed.snapshot, seed.submitEvidence,
			seed.remoteTaskID, seed.remoteMeta, seed.nextPollAt, seed.errorCode,
			seed.createdAt, seed.createdAt,
		},
	})
	if seed.nodeKind != generation.NodeKindText {
		mustExec(t, fixture.store, sqlite.Statement{
			SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,remote_task_id,
				remote_meta_json,next_poll_at,poll_fail_count,progress,error_code,
				error_params,output_asset_id,created_at,updated_at,finished_at
			) VALUES(?,?,0,?,?,?,?,?,0,0,?,'{}',NULL,?,?,0)`,
			Args: []any{
				seed.id + "-c0", seed.id, seed.status, seed.submitEvidence,
				seed.remoteTaskID, seed.remoteMeta, seed.nextPollAt, seed.errorCode,
				seed.createdAt, seed.createdAt,
			},
		})
	}
	if seed.frozenAssetID != "" {
		mustExec(t, fixture.store, sqlite.Statement{
			SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
				VALUES(?,0,'reference','text','冻结输入',?,NULL)`,
			Args: []any{seed.id, seed.frozenAssetID},
		})
	}
}

func mustHaveProviderTaskChange(t *testing.T, events []platform.Change, taskID, providerID string) {
	t.Helper()
	for _, event := range events {
		if event.Resource == platform.TaskResource && event.ID == taskID && event.Kind == "updated" {
			continue
		}
		if event.Resource == platform.ProviderResource && event.ID == providerID && event.Kind == "tasks_changed" {
			// Keep checking that the task update event also exists in the same snapshot.
			for _, other := range events {
				if other.Resource == platform.TaskResource && other.ID == taskID && other.Kind == "updated" {
					return
				}
			}
		}
	}
	t.Fatalf("missing task/updated + provider/tasks_changed for %s/%s in %#v", taskID, providerID, events)
}

func TestStartupRecoveryFourTierAndProtectExitFlows(t *testing.T) {
	t.Parallel()

	t.Run("normal_startup_matrix_and_quiet_uncertain", func(t *testing.T) {
		t.Parallel()
		fixture := prepareMediaTestFixture(t, func(f *mediaTestFixture) {
			f.options.GlobalSlotLimit = 8
			f.options.PerProviderSlotLimit = 8
		})
		ctx := fixture.ctx
		validProviderID := fixture.provider.ID
		missingProviderID := "ghost-provider"

		seedRecoveryAsset(t, fixture, "asset-text-p1", "原正文")
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "p1-pending", nodeID: "node-p1-pending", status: string(generation.TaskStatusPending),
			frozenAssetID: "asset-text-p1", createdAt: 1,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "p1-submitting", nodeID: "node-p1-submitting", status: string(generation.TaskStatusSubmitting),
			submitEvidence: string(generation.SubmitEvidenceNotSent), frozenAssetID: "asset-text-p1", createdAt: 2,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "p1-text", nodeID: "node-p1-text", nodeKind: generation.NodeKindText,
			status: string(generation.TaskStatusRunning), inputMode: "script",
			frozenAssetID: "asset-text-p1", createdAt: 3,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "p1-archiving-body", nodeID: "node-p1-archiving-body", status: string(generation.TaskStatusArchiving),
			frozenAssetID: "asset-text-p1", createdAt: 4,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "p2-submitting", nodeID: "node-p2-submitting", status: string(generation.TaskStatusSubmitting),
			submitEvidence: string(generation.SubmitEvidenceAmbiguous), frozenAssetID: "asset-text-p1", createdAt: 5,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "p3-queued", nodeID: "node-p3-queued", status: string(generation.TaskStatusQueued),
			remoteTaskID: "remote-queued", createdAt: 6,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "p3-running", nodeID: "node-p3-running", status: string(generation.TaskStatusRunning),
			remoteTaskID: "remote-running", createdAt: 7,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "p3-archiving", nodeID: "node-p3-archiving", status: string(generation.TaskStatusArchiving),
			remoteTaskID: "remote-archiving", createdAt: 8,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "p3-uncertain", nodeID: "node-p3-uncertain", status: string(generation.TaskStatusUncertain),
			remoteTaskID: "remote-uncertain", errorCode: "remote_status_unconfirmed",
			nextPollAt: 7777, createdAt: 9,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "p4-queued", nodeID: "node-p4-queued", status: string(generation.TaskStatusQueued),
			providerID: missingProviderID, remoteTaskID: "remote-missing", createdAt: 10,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "p4-running", nodeID: "node-p4-running", status: string(generation.TaskStatusRunning),
			providerID: missingProviderID, remoteTaskID: "remote-missing-running", createdAt: 11,
		})

		fixture.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
			return generation.PollResult{Status: generation.RemoteStatusRunning}, nil
		})
		fixture.protocol.setDownload(func(context.Context, generation.Connection, generation.RemoteHandle) (*generation.ArtifactStream, error) {
			return newPNGArtifactStream(t, testkit.PNG(4, 3)), nil
		})
		rec := testkit.NewChangeRecorder(t, fixture.changes)
		noErr(t, fixture.service.Start(ctx, fixture.options))

		for _, tc := range []struct {
			id, code string
			status   generation.TaskStatus
		}{
			{"p1-pending", generation.CodeLocalQueuedInterrupted, generation.TaskStatusFailed},
			{"p1-submitting", generation.CodeLocalQueuedInterrupted, generation.TaskStatusFailed},
			{"p1-text", generation.CodeTextInterruptedOnRestart, generation.TaskStatusFailed},
			{"p1-archiving-body", generation.CodeSyncArchiveInterrupted, generation.TaskStatusFailed},
		} {
			got, err := fixture.service.GetTask(ctx, tc.id)
			noErr(t, err)
			if got.Status != tc.status || got.ErrorCode != tc.code || got.FinishedAt == 0 ||
				got.ErrorParams == nil || len(got.AllowedActions) != 0 {
				t.Fatalf("%s = %#v", tc.id, got)
			}
			if got := testkit.RowCount(t, fixture.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", tc.id); got != 0 {
				t.Fatalf("%s retained %d frozen inputs", tc.id, got)
			}
			noErr(t, generation.EnsureNodeWritable(ctx, fixture.store, "node-"+tc.id))
		}
		bodyRows := mustQuery(t, fixture.store, "SELECT text_body FROM project_assets WHERE id='asset-text-p1'")
		if len(bodyRows.Values) != 1 || bodyRows.Values[0][0] != "原正文" {
			t.Fatalf("text body mutated: %#v", bodyRows.Values)
		}
		events := rec.Snapshot()
		for _, id := range []string{"p1-pending", "p1-submitting", "p1-text", "p1-archiving-body"} {
			mustHaveProviderTaskChange(t, events, id, validProviderID)
		}

		p2, err := fixture.service.GetTask(ctx, "p2-submitting")
		noErr(t, err)
		if p2.Status != generation.TaskStatusUncertain || p2.ErrorCode != generation.CodeSubmitInterruptedUncertain ||
			p2.SubmitEvidence != generation.SubmitEvidenceAmbiguous || p2.ProtectedMode ||
			!slices.Equal(p2.AllowedActions, []generation.TaskAllowedAction{generation.TaskActionAbandon}) {
			t.Fatalf("p2 = %#v", p2)
		}
		if count := testkit.RowCount(t, fixture.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='p2-submitting'"); count != 1 {
			t.Fatalf("p2 frozen inputs = %d", count)
		}
		if err := generation.EnsureNodeWritable(ctx, fixture.store, "node-p2-submitting"); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("p2 node lock = %v", err)
		}
		if record := fixture.taskRecord("p2-submitting"); record.NextPollAt != 0 {
			t.Fatalf("p2 next_poll_at = %d", record.NextPollAt)
		}

		startNow := fixture.clock.NowMs()
		for _, tc := range []struct{ id, remoteID string }{
			{"p3-queued", "remote-queued"},
			{"p3-running", "remote-running"},
		} {
			got, err := fixture.service.GetTask(ctx, tc.id)
			noErr(t, err)
			if got.Status != generation.TaskStatusQueued && got.Status != generation.TaskStatusRunning {
				t.Fatalf("%s status = %#v", tc.id, got)
			}
			if got.RemoteTaskID != tc.remoteID {
				t.Fatalf("%s remote = %q", tc.id, got.RemoteTaskID)
			}
			record := fixture.taskRecord(tc.id)
			if record.NextPollAt != startNow+2000 {
				t.Fatalf("%s next_poll_at = %d, want %d", tc.id, record.NextPollAt, startNow+2000)
			}
		}
		archived := fixture.waitTaskStatus("p3-archiving", func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusSucceeded
		})
		if archived.OutputAssetID == "" || fixture.protocol.downloadCount() != 1 || fixture.protocol.submitCount() != 0 {
			t.Fatalf("archiving recovery = %#v download=%d submit=%d", archived, fixture.protocol.downloadCount(), fixture.protocol.submitCount())
		}
		if fixture.protocol.pollCount() != 0 {
			t.Fatalf("recovery polled before next_poll_at: %d", fixture.protocol.pollCount())
		}
		quiet, err := fixture.service.GetTask(ctx, "p3-uncertain")
		noErr(t, err)
		if quiet.Status != generation.TaskStatusUncertain || quiet.ErrorCode != "remote_status_unconfirmed" ||
			quiet.RemoteTaskID != "remote-uncertain" {
			t.Fatalf("quiet uncertain = %#v", quiet)
		}
		if record := fixture.taskRecord("p3-uncertain"); record.NextPollAt != 0 {
			t.Fatalf("quiet uncertain next_poll_at = %d", record.NextPollAt)
		}

		for _, id := range []string{"p4-queued", "p4-running"} {
			got, err := fixture.service.GetTask(ctx, id)
			noErr(t, err)
			if got.Status != generation.TaskStatusUncertain || got.ErrorCode != generation.CodeProviderMissing ||
				got.ProtectedMode ||
				!slices.Equal(got.AllowedActions, []generation.TaskAllowedAction{
					generation.TaskActionOpenSettings, generation.TaskActionAbandon,
				}) {
				t.Fatalf("%s = %#v", id, got)
			}
			if record := fixture.taskRecord(id); record.NextPollAt != 0 || record.RemoteTaskID == "" {
				t.Fatalf("%s record = %#v", id, record)
			}
		}

		fixture.clock.WaitPendingTimerAt(t, time.UnixMilli(startNow+2000))
		fixture.clock.Advance(2000 * time.Millisecond)
		testkit.Eventually(t, 3*time.Second, "resumed polling", func() bool {
			return fixture.protocol.pollCount() == 2
		})
		if fixture.protocol.pollCount() != 2 {
			t.Fatalf("poll count = %d", fixture.protocol.pollCount())
		}
	})

	t.Run("direct_url_resumes_across_restart_without_submit", func(t *testing.T) {
		t.Parallel()
		png := testkit.PNG(5, 4)
		var requests atomic.Int64
		server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
			requests.Add(1)
			writer.Header().Set("Content-Type", "image/png")
			_, _ = writer.Write(png)
		}))
		t.Cleanup(server.Close)
		fixture := prepareMediaTestFixture(t, func(f *mediaTestFixture) {
			f.baseURL = server.URL
		})
		meta, err := json.Marshal(generation.PersistedRemoteMeta{
			DirectOutput: &generation.PersistedDirectOutput{
				URL: server.URL + "/artifact.png", Name: "artifact.png", MIMEType: "image/png",
			},
		})
		noErr(t, err)
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "direct-url-archiving", nodeID: "node-direct-url",
			status: string(generation.TaskStatusArchiving), remoteMeta: string(meta),
		})
		noErr(t, fixture.service.Start(fixture.ctx, fixture.options))
		finished := fixture.waitTaskStatus("direct-url-archiving", func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusSucceeded || task.Status == generation.TaskStatusFailed
		})
		if finished.Status != generation.TaskStatusSucceeded || finished.OutputAssetID == "" ||
			fixture.protocol.submitCount() != 0 || requests.Load() != 1 {
			t.Fatalf("direct url recovery = %#v submit=%d requests=%d", finished, fixture.protocol.submitCount(), requests.Load())
		}
		archived, err := fixture.assets.GetAsset(fixture.ctx, finished.OutputAssetID)
		noErr(t, err)
		reader, err := fixture.assets.OpenBlob(fixture.ctx, archived.BlobID)
		noErr(t, err)
		data, readErr := io.ReadAll(reader)
		_ = reader.Close()
		noErr(t, readErr)
		if !bytes.Equal(data, png) {
			t.Fatal("archived direct URL bytes mismatch")
		}
	})

	t.Run("protected_mode_suspends_then_reload_resumes_and_marks_missing", func(t *testing.T) {
		t.Parallel()
		fixture := prepareMediaTestFixture(t, func(f *mediaTestFixture) {
			f.options.GlobalSlotLimit = 8
			f.options.PerProviderSlotLimit = 8
		})
		ctx := fixture.ctx
		primaryPath := filepath.Join(fixture.dataDir, "providers.json")
		backupPath := filepath.Join(fixture.dataDir, "providers.json.bak")
		validPrimary, err := os.ReadFile(primaryPath)
		noErr(t, err)
		noErr(t, os.WriteFile(primaryPath, []byte(corruptProviderConfig), 0o600))
		noErr(t, os.WriteFile(backupPath, []byte(corruptProviderConfig), 0o600))
		noErr(t, fixture.service.LoadProviders())
		state, err := fixture.service.GetProvidersState(ctx)
		noErr(t, err)
		if state.Status != generation.ProviderStoreStatusReadOnlyProtected {
			t.Fatalf("protected status = %s", state.Status)
		}

		seedRecoveryAsset(t, fixture, "asset-protected", "保护态原正文")
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "protected-queued", nodeID: "node-protected-queued", status: string(generation.TaskStatusQueued),
			remoteTaskID: "remote-p-queued", nextPollAt: 999, createdAt: 1,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "protected-running", nodeID: "node-protected-running", status: string(generation.TaskStatusRunning),
			remoteTaskID: "remote-p-running", nextPollAt: 888, createdAt: 2,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "protected-archiving", nodeID: "node-protected-archiving", status: string(generation.TaskStatusArchiving),
			remoteTaskID: "remote-p-archiving", createdAt: 3,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "protected-uncertain", nodeID: "node-protected-uncertain", status: string(generation.TaskStatusUncertain),
			remoteTaskID: "remote-p-uncertain", errorCode: "remote_status_unconfirmed",
			nextPollAt: 777, createdAt: 4,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "protected-missing", nodeID: "node-protected-missing", status: string(generation.TaskStatusQueued),
			providerID: "ghost-provider", remoteTaskID: "remote-p-missing", nextPollAt: 666, createdAt: 5,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "protected-p1", nodeID: "node-protected-p1", status: string(generation.TaskStatusPending),
			frozenAssetID: "asset-protected", createdAt: 6,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "protected-p2", nodeID: "node-protected-p2", status: string(generation.TaskStatusSubmitting),
			submitEvidence: string(generation.SubmitEvidenceAmbiguous), createdAt: 7,
		})
		fixture.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
			return generation.PollResult{Status: generation.RemoteStatusRunning}, nil
		})
		fixture.protocol.setDownload(func(context.Context, generation.Connection, generation.RemoteHandle) (*generation.ArtifactStream, error) {
			return newPNGArtifactStream(t, testkit.PNG(4, 3)), nil
		})
		noErr(t, fixture.service.Start(ctx, fixture.options))

		openSettingsAbandon := []generation.TaskAllowedAction{
			generation.TaskActionOpenSettings, generation.TaskActionAbandon,
		}
		for _, id := range []string{"protected-queued", "protected-running", "protected-archiving", "protected-uncertain", "protected-missing"} {
			got, err := fixture.service.GetTask(ctx, id)
			noErr(t, err)
			if !got.ProtectedMode || !slices.Equal(got.AllowedActions, openSettingsAbandon) {
				t.Fatalf("%s protected projection = %#v", id, got)
			}
		}
		for _, id := range []string{"protected-queued", "protected-running", "protected-uncertain", "protected-missing"} {
			if record := fixture.taskRecord(id); record.NextPollAt != 0 {
				t.Fatalf("%s protected next_poll_at = %d", id, record.NextPollAt)
			}
		}
		missing, err := fixture.service.GetTask(ctx, "protected-missing")
		noErr(t, err)
		if missing.Status != generation.TaskStatusQueued || missing.ErrorCode != "" {
			t.Fatalf("protected missing = %#v", missing)
		}
		p1, err := fixture.service.GetTask(ctx, "protected-p1")
		noErr(t, err)
		if p1.Status != generation.TaskStatusFailed || p1.ErrorCode != generation.CodeLocalQueuedInterrupted ||
			!p1.ProtectedMode || !slices.Equal(p1.AllowedActions, []generation.TaskAllowedAction{}) {
			t.Fatalf("protected p1 = %#v", p1)
		}
		p2, err := fixture.service.GetTask(ctx, "protected-p2")
		noErr(t, err)
		if p2.Status != generation.TaskStatusUncertain || p2.ErrorCode != generation.CodeSubmitInterruptedUncertain ||
			!p2.ProtectedMode || !slices.Equal(p2.AllowedActions, openSettingsAbandon) {
			t.Fatalf("protected p2 = %#v", p2)
		}
		fixture.clock.Advance(200 * time.Second)
		if fixture.protocol.pollCount() != 0 || fixture.protocol.downloadCount() != 0 || fixture.protocol.submitCount() != 0 {
			t.Fatalf("protected outbound calls poll=%d download=%d submit=%d",
				fixture.protocol.pollCount(), fixture.protocol.downloadCount(), fixture.protocol.submitCount())
		}

		noErr(t, os.WriteFile(primaryPath, validPrimary, 0o600))
		reloaded, err := fixture.service.ReloadProviders(ctx)
		noErr(t, err)
		if reloaded.Status != generation.ProviderStoreStatusReady {
			t.Fatalf("reloaded status = %s", reloaded.Status)
		}
		archived := fixture.waitTaskStatus("protected-archiving", func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusSucceeded
		})
		if archived.OutputAssetID == "" || fixture.protocol.downloadCount() != 1 || fixture.protocol.submitCount() != 0 {
			t.Fatalf("reloaded archive = %#v download=%d submit=%d", archived, fixture.protocol.downloadCount(), fixture.protocol.submitCount())
		}
		now := fixture.clock.NowMs()
		for _, id := range []string{"protected-queued", "protected-running"} {
			got, err := fixture.service.GetTask(ctx, id)
			noErr(t, err)
			if got.ProtectedMode || got.Status != generation.TaskStatusQueued && got.Status != generation.TaskStatusRunning {
				t.Fatalf("%s after reload = %#v", id, got)
			}
			record := fixture.taskRecord(id)
			if record.NextPollAt != now+2000 {
				t.Fatalf("%s after reload next_poll_at = %d, want %d", id, record.NextPollAt, now+2000)
			}
		}
		quiet, err := fixture.service.GetTask(ctx, "protected-uncertain")
		noErr(t, err)
		if quiet.Status != generation.TaskStatusUncertain || quiet.ErrorCode != "remote_status_unconfirmed" ||
			quiet.ProtectedMode {
			t.Fatalf("uncertain after reload = %#v", quiet)
		}
		missingAfter, err := fixture.service.GetTask(ctx, "protected-missing")
		noErr(t, err)
		if missingAfter.Status != generation.TaskStatusUncertain ||
			missingAfter.ErrorCode != generation.CodeProviderMissing || missingAfter.ProtectedMode ||
			!slices.Equal(missingAfter.AllowedActions, openSettingsAbandon) {
			t.Fatalf("missing after reload = %#v", missingAfter)
		}
		if record := fixture.taskRecord("protected-missing"); record.NextPollAt != 0 {
			t.Fatalf("missing after reload next_poll_at = %d", record.NextPollAt)
		}
		fixture.clock.WaitPendingTimerAt(t, time.UnixMilli(now+2000))
		fixture.clock.Advance(2000 * time.Millisecond)
		testkit.Eventually(t, 3*time.Second, "reloaded polling", func() bool {
			return fixture.protocol.pollCount() == 2
		})
		if fixture.protocol.pollCount() != 2 {
			t.Fatalf("reloaded poll count = %d", fixture.protocol.pollCount())
		}
	})

	t.Run("reset_providers_from_protected_marks_provider_missing", func(t *testing.T) {
		t.Parallel()
		fixture := prepareMediaTestFixture(t, nil)
		ctx := fixture.ctx
		primaryPath := filepath.Join(fixture.dataDir, "providers.json")
		backupPath := filepath.Join(fixture.dataDir, "providers.json.bak")
		noErr(t, os.WriteFile(primaryPath, []byte(corruptProviderConfig), 0o600))
		noErr(t, os.WriteFile(backupPath, []byte(corruptProviderConfig), 0o600))
		noErr(t, fixture.service.LoadProviders())
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "reset-queued", nodeID: "node-reset-queued", status: string(generation.TaskStatusQueued),
			remoteTaskID: "remote-reset", nextPollAt: 500,
		})
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "reset-archiving", nodeID: "node-reset-archiving", status: string(generation.TaskStatusArchiving),
			remoteTaskID: "remote-reset-archive",
		})
		noErr(t, fixture.service.Start(ctx, fixture.options))
		before := fixture.taskRecord("reset-queued")
		if before.Status != generation.TaskStatusQueued || before.NextPollAt != 0 {
			t.Fatalf("protected reset-queued = %#v", before)
		}
		rec := testkit.NewChangeRecorder(t, fixture.changes)
		reset, err := fixture.service.ResetProvidersConfig(ctx)
		noErr(t, err)
		if reset.State.Status != generation.ProviderStoreStatusReady || len(reset.State.Providers) != 0 {
			t.Fatalf("reset result = %#v", reset)
		}
		for _, id := range []string{"reset-queued", "reset-archiving"} {
			got, err := fixture.service.GetTask(ctx, id)
			noErr(t, err)
			if got.Status != generation.TaskStatusUncertain || got.ErrorCode != generation.CodeProviderMissing ||
				got.ProtectedMode ||
				!slices.Equal(got.AllowedActions, []generation.TaskAllowedAction{
					generation.TaskActionOpenSettings, generation.TaskActionAbandon,
				}) {
				t.Fatalf("%s after reset = %#v", id, got)
			}
			if record := fixture.taskRecord(id); record.NextPollAt != 0 {
				t.Fatalf("%s after reset next_poll_at = %d", id, record.NextPollAt)
			}
			rec.WaitFor(t, 2*time.Second, "reset task update", func(change platform.Change) bool {
				return change.Resource == platform.TaskResource && change.ID == id && change.Kind == "updated"
			})
		}
		fixture.clock.Advance(100 * time.Second)
		if fixture.protocol.pollCount() != 0 || fixture.protocol.downloadCount() != 0 || fixture.protocol.submitCount() != 0 {
			t.Fatalf("reset outbound calls poll=%d download=%d submit=%d",
				fixture.protocol.pollCount(), fixture.protocol.downloadCount(), fixture.protocol.submitCount())
		}
	})

	t.Run("backup_rollback_missing_provider_marks_provider_missing", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, nil)
		ctx := fixture.ctx
		seedRecoveryTask(t, fixture, recoverySeed{
			id: "rollback-running", nodeID: "node-rollback-running", status: string(generation.TaskStatusRunning),
			remoteTaskID: "remote-rollback", nextPollAt: 0,
		})
		emptyBackup := []byte("{\n  \"schema_version\": 1,\n  \"providers\": []\n}\n")
		primaryPath := filepath.Join(fixture.dataDir, "providers.json")
		backupPath := filepath.Join(fixture.dataDir, "providers.json.bak")
		noErr(t, os.WriteFile(primaryPath, []byte(corruptProviderConfig), 0o600))
		noErr(t, os.WriteFile(backupPath, emptyBackup, 0o600))
		fixture.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
			return generation.PollResult{}, errors.New("unexpected poll after backup rollback")
		})
		state, err := fixture.service.ReloadProviders(ctx)
		noErr(t, err)
		if state.Status != generation.ProviderStoreStatusRecoveredFromBackup || len(state.Providers) != 0 {
			t.Fatalf("rollback state = %#v", state)
		}
		got, err := fixture.service.GetTask(ctx, "rollback-running")
		noErr(t, err)
		if got.Status != generation.TaskStatusUncertain || got.ErrorCode != generation.CodeProviderMissing ||
			!slices.Equal(got.AllowedActions, []generation.TaskAllowedAction{
				generation.TaskActionOpenSettings, generation.TaskActionAbandon,
			}) {
			t.Fatalf("rollback task = %#v", got)
		}
		fixture.clock.Advance(100 * time.Second)
		if fixture.protocol.pollCount() != 0 || fixture.protocol.submitCount() != 0 {
			t.Fatalf("rollback polled=%d submitted=%d", fixture.protocol.pollCount(), fixture.protocol.submitCount())
		}
	})
}

func TestProviderMissingTaskClearsWhenProviderReturns(t *testing.T) {
	t.Parallel()
	fixture := prepareMediaTestFixture(t, nil)
	ctx := fixture.ctx
	primaryPath := filepath.Join(fixture.dataDir, "providers.json")
	backupPath := filepath.Join(fixture.dataDir, "providers.json.bak")
	validPrimary, err := os.ReadFile(primaryPath)
	noErr(t, err)
	noErr(t, os.WriteFile(primaryPath, []byte(corruptProviderConfig), 0o600))
	noErr(t, os.WriteFile(backupPath, []byte(corruptProviderConfig), 0o600))
	noErr(t, fixture.service.LoadProviders())
	seedRecoveryTask(t, fixture, recoverySeed{
		id: "returns-running", nodeID: "node-returns-running", status: string(generation.TaskStatusRunning),
		providerID: fixture.provider.ID, remoteTaskID: "remote-returns", nextPollAt: 111,
	})
	fixture.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
		return generation.PollResult{Status: generation.RemoteStatusRunning}, nil
	})
	noErr(t, fixture.service.Start(ctx, fixture.options))
	emptyConfig := []byte("{\n  \"schema_version\": 1,\n  \"providers\": []\n}\n")
	noErr(t, os.WriteFile(primaryPath, emptyConfig, 0o600))
	noErr(t, os.Remove(backupPath))
	_, err = fixture.service.ReloadProviders(ctx)
	noErr(t, err)
	missing, err := fixture.service.GetTask(ctx, "returns-running")
	noErr(t, err)
	if missing.Status != generation.TaskStatusUncertain || missing.ErrorCode != generation.CodeProviderMissing ||
		!slices.Equal(missing.AllowedActions, []generation.TaskAllowedAction{
			generation.TaskActionOpenSettings, generation.TaskActionAbandon,
		}) {
		t.Fatalf("missing task before provider return = %#v", missing)
	}

	rec := testkit.NewChangeRecorder(t, fixture.changes)
	noErr(t, os.WriteFile(primaryPath, validPrimary, 0o600))
	_, err = fixture.service.ReloadProviders(ctx)
	noErr(t, err)
	rec.WaitFor(t, 2*time.Second, "cleared provider_missing task update", func(change platform.Change) bool {
		return change.Resource == platform.TaskResource && change.ID == "returns-running" && change.Kind == "updated"
	})
	cleared, err := fixture.service.GetTask(ctx, "returns-running")
	noErr(t, err)
	if cleared.Status != generation.TaskStatusUncertain || cleared.ErrorCode != "" ||
		len(cleared.ErrorParams) != 0 {
		t.Fatalf("task after provider return = %#v", cleared)
	}
	if record := fixture.taskRecord("returns-running"); record.NextPollAt != 0 || record.ErrorCode != "" {
		t.Fatalf("task record after provider return = %#v", record)
	}
	fixture.clock.Advance(100 * time.Second)
	if fixture.protocol.pollCount() != 0 {
		t.Fatalf("cleared uncertain task resumed polling: %d", fixture.protocol.pollCount())
	}
}

func TestActiveLocalTaskCountExcludesUncertainAndTerminal(t *testing.T) {
	t.Parallel()
	fixture := prepareMediaTestFixture(t, nil)
	statuses := []generation.TaskStatus{
		generation.TaskStatusPending,
		generation.TaskStatusSubmitting,
		generation.TaskStatusQueued,
		generation.TaskStatusRunning,
		generation.TaskStatusArchiving,
		generation.TaskStatusUncertain,
		generation.TaskStatusSucceeded,
		generation.TaskStatusFailed,
		generation.TaskStatusCancelled,
		generation.TaskStatusAbandoned,
	}
	for index, status := range statuses {
		seed := recoverySeed{
			id: "count-task-" + string(status), nodeID: "count-node-" + string(status),
			status: string(status), remoteTaskID: "remote-count", createdAt: int64(index + 1),
		}
		if status == generation.TaskStatusPending || status == generation.TaskStatusSubmitting {
			seed.remoteTaskID = ""
		}
		if status == generation.TaskStatusArchiving {
			seed.remoteTaskID = "remote-archive"
		}
		if status == generation.TaskStatusUncertain {
			seed.remoteTaskID = ""
			seed.submitEvidence = string(generation.SubmitEvidenceAmbiguous)
		}
		seedRecoveryTask(t, fixture, seed)
	}
	count, err := fixture.service.ActiveLocalTaskCount(fixture.ctx)
	noErr(t, err)
	if count != 5 {
		t.Fatalf("active local count = %d, want 5", count)
	}
}
