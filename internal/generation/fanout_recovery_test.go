package generation_test

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestFanoutStartupVsProviderRecoveryMixedStates(t *testing.T) {
	t.Parallel()

	t.Run("startup_recovery_four_tier_mixed_siblings", func(t *testing.T) {
		t.Parallel()
		mp4 := sampleMP4Bytes(t)
		fixture := prepareFanoutTestFixture(t, generation.NodeKindVideo, func(f *mediaTestFixture) {
			f.options.GlobalSlotLimit = 4
			f.options.PerProviderSlotLimit = 4
			f.withUploader = false
			f.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
				return generation.PollResult{Status: generation.RemoteStatusRunning}, nil
			})
			f.protocol.setDownload(func(_ context.Context, _ generation.Connection, handle generation.RemoteHandle) (*generation.ArtifactStream, error) {
				return &generation.ArtifactStream{
					Body: io.NopCloser(bytes.NewReader(mp4)), Name: handle.ID + ".mp4", MIMEType: "video/mp4",
				}, nil
			})
		})
		seedRecoveryAsset(t, fixture.mediaTestFixture, "asset-sr-in", "input")
		snap := fmt.Sprintf(`{"version":1,"provider_id":%q,"provider_kind":"preset","preset_id":"mockpreset","effective_base_url":%q,"model_id":%q,"binding":%q,"node_kind":"video","input_mode":"text-to-video","params":{},"cancel_capability":"none"}`,
			fixture.provider.ID, fixture.baseURL, fixture.modelID, generation.ModelBinding("mock", fixture.modelID).String(),
		)
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('b-sr0','video','video/mp4','sr0.mp4',1,1)`},
			sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,name,created_at) VALUES('a-sr0','project','video','b-sr0','','sr0',1)`},
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,remote_task_id,output_asset_id,next_poll_at,created_at,updated_at,finished_at
			) VALUES
				('sr-0','project','node-sr-mix','video','sr-mix',0,'succeeded',?,?,'text-to-video',?,'accepted','none','','a-sr0',0,1,1,1),
				('sr-1','project','node-sr-mix','video','sr-mix',1,'pending',?,?,'text-to-video',?,'not_sent','none','',NULL,0,1,1,0),
				('sr-2','project','node-sr-mix','video','sr-mix',2,'submitting',?,?,'text-to-video',?,'ambiguous','none','',NULL,0,1,1,0),
				('sr-3','project','node-sr-mix','video','sr-mix',3,'queued',?,?,'text-to-video',?,'accepted','none','remote-sr-3',NULL,100,1,1,0),
				('sr-4','project','node-sr-mix','video','sr-mix',4,'archiving',?,?,'text-to-video',?,'accepted','none','remote-sr-4',NULL,0,1,1,0)`,
				Args: []any{
					fixture.provider.ID, fixture.modelID, snap,
					fixture.provider.ID, fixture.modelID, snap,
					fixture.provider.ID, fixture.modelID, snap,
					fixture.provider.ID, fixture.modelID, snap,
					fixture.provider.ID, fixture.modelID, snap,
				},
			},
			sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at)
				VALUES('v-sr0','project','node-sr-mix','sr-0',99,'a-sr0',1)`},
			sqlite.Statement{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
				VALUES('sr-3',0,'reference','text','输入','asset-sr-in',NULL)`},
		)

		startNow := fixture.clock.NowMs()
		noErr(t, fixture.service.Start(fixture.ctx, fixture.options))
		testkit.Eventually(t, 5*time.Second, "sr-4 archiving resumes to succeeded", func() bool {
			rows, err := fixture.service.ListBatchTasks(fixture.ctx, "sr-mix")
			return err == nil && len(rows) == 5 && rows[4].Status == generation.TaskStatusSucceeded
		})
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, "sr-mix")
		noErr(t, err)
		if rows[0].VersionID != "v-sr0" ||
			rows[1].Status != generation.TaskStatusFailed ||
			rows[1].ErrorCode != generation.CodeLocalQueuedInterrupted ||
			rows[2].Status != generation.TaskStatusUncertain ||
			rows[2].ErrorCode != generation.CodeSubmitInterruptedUncertain ||
			rows[3].Status != generation.TaskStatusQueued {
			t.Fatalf("sr-mix rows = %#v", rows)
		}
		if fixture.protocol.submitCount() != 0 {
			t.Fatalf("startup recovery re-submitted: %d", fixture.protocol.submitCount())
		}
		if fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='sr-3'") != 1 {
			t.Fatal("frozen inputs dropped while sr-3 still non-terminal")
		}
		pollRows := mustQuery(t, fixture.store, `SELECT next_poll_at FROM generation_tasks WHERE id='sr-3'`).Values
		if pollRows[0][0].(int64) != startNow+2000 {
			t.Fatalf("sr-3 next_poll_at = %v, want %d", pollRows[0][0], startNow+2000)
		}
	})

	t.Run("provider_recovery_skips_local_tiers", func(t *testing.T) {
		t.Parallel()
		fixture := prepareFanoutTestFixture(t, generation.NodeKindVideo, func(f *mediaTestFixture) {
			f.options.GlobalSlotLimit = 1
			f.options.PerProviderSlotLimit = 1
			f.withUploader = false
		})
		primaryPath := filepath.Join(fixture.dataDir, "providers.json")
		backupPath := filepath.Join(fixture.dataDir, "providers.json.bak")
		validPrimary, err := os.ReadFile(primaryPath)
		noErr(t, err)
		noErr(t, os.WriteFile(primaryPath, []byte(corruptProviderConfig), 0o600))
		noErr(t, os.WriteFile(backupPath, []byte(corruptProviderConfig), 0o600))
		noErr(t, fixture.service.LoadProviders())
		noErr(t, fixture.service.Start(fixture.ctx, fixture.options))

		noErr(t, fixture.service.PauseForQuit(fixture.ctx, time.Second))
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,remote_task_id,next_poll_at,created_at,updated_at
			) VALUES
				('pr-0','project','node-pr-mix','video','pr-mix',0,'pending',?,?,'text-to-video','{}','not_sent','none','',0,1,1),
				('pr-1','project','node-pr-mix','video','pr-mix',1,'submitting',?,?,'text-to-video','{}','not_sent','none','',0,1,1),
				('pr-2','project','node-pr-mix','video','pr-mix',2,'submitting',?,?,'text-to-video','{}','ambiguous','none','',0,1,1),
				('pr-3','project','node-pr-mix','video','pr-mix',3,'queued',?,?,'text-to-video','{}','accepted','none','remote-pr-3',0,1,1)`,
				Args: []any{
					fixture.provider.ID, fixture.modelID,
					fixture.provider.ID, fixture.modelID,
					fixture.provider.ID, fixture.modelID,
					fixture.provider.ID, fixture.modelID,
				},
			},
		)

		now := fixture.clock.NowMs()
		noErr(t, os.WriteFile(primaryPath, validPrimary, 0o600))
		reloaded, err := fixture.service.ReloadProviders(fixture.ctx)
		noErr(t, err)
		if reloaded.Status != generation.ProviderStoreStatusReady {
			t.Fatalf("reloaded = %#v", reloaded)
		}
		rows, err := fixture.service.ListBatchTasks(fixture.ctx, "pr-mix")
		noErr(t, err)
		if rows[0].Status != generation.TaskStatusPending ||
			rows[1].Status != generation.TaskStatusSubmitting ||
			rows[1].SubmitEvidence != generation.SubmitEvidenceNotSent ||
			rows[2].Status != generation.TaskStatusSubmitting ||
			rows[2].SubmitEvidence != generation.SubmitEvidenceAmbiguous ||
			rows[3].Status != generation.TaskStatusQueued {
			t.Fatalf("provider recovery mutated local siblings: %#v", rows)
		}
		pollRows := mustQuery(t, fixture.store, `SELECT next_poll_at FROM generation_tasks WHERE id='pr-3'`).Values
		if pollRows[0][0].(int64) != now+2000 {
			t.Fatalf("pr-3 next_poll_at = %v, want %d", pollRows[0][0], now+2000)
		}
	})
}

func TestFanoutPauseForQuitAndResumeMixedStates(t *testing.T) {
	t.Parallel()

	t.Run("pause_converges_preupload_and_ambiguous_independently", func(t *testing.T) {
		t.Parallel()
		uploadStarted := make(chan struct{})
		uploadCanceled := make(chan struct{})
		uploadRelease := make(chan struct{})
		var closeUpload sync.Once
		unlockUpload := func() { closeUpload.Do(func() { close(uploadRelease) }) }
		var onceUpload sync.Once

		fixture := newFanoutTestFixture(t, generation.NodeKindAudio, func(f *mediaTestFixture) {
			f.options.GlobalSlotLimit = 4
			f.options.PerProviderSlotLimit = 4
			f.uploader.setUploadFn(func(ctx context.Context, _ generation.Connection, _ generation.FileUploadInput) (string, error) {
				onceUpload.Do(func() { close(uploadStarted) })
				<-ctx.Done()
				close(uploadCanceled)
				<-uploadRelease
				return "", ctx.Err()
			})
			f.protocol.setSubmit(func(ctx context.Context, _ generation.Connection, _ generation.SubmitRequest) (generation.SubmitOutcome, error) {
				return generation.SubmitOutcome{}, ctx.Err()
			})
		})
		t.Cleanup(unlockUpload)
		input := fixture.importImageInput(0)

		noErr(t, fixture.service.PauseForQuit(fixture.ctx, time.Second))
		snap := fmt.Sprintf(`{"version":1,"provider_id":%q,"provider_kind":"preset","preset_id":"mockpreset","effective_base_url":%q,"model_id":%q,"binding":%q,"node_kind":"audio","input_mode":"reference","params":{},"inputs":[{"slot_index":0,"role":"reference","kind":"image","name":%q,"asset_id":%q,"blob_id":%q}],"cancel_capability":"none","upload_purposes":["test_input"]}`,
			fixture.provider.ID, fixture.baseURL, fixture.modelID,
			generation.ModelBinding("mock", fixture.modelID).String(),
			input.Name, input.AssetID, input.BlobID,
		)
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('b-pq0','audio','audio/wav','pq0.wav',1,1)`},
			sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,name,created_at) VALUES('a-pq0','project','audio','b-pq0','','pq0',1)`},
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,remote_task_id,output_asset_id,next_poll_at,created_at,updated_at,finished_at
			) VALUES
				('pq-0','project','node-pq-mix','audio','pq-mix',0,'succeeded',?,?,'reference',?,'accepted','none','','a-pq0',0,1,1,1),
				('pq-1','project','node-pq-mix','audio','pq-mix',1,'pending',?,?,'reference',?,'not_sent','none','',NULL,0,1,1,0),
				('pq-2','project','node-pq-mix','audio','pq-mix',2,'queued',?,?,'reference',?,'accepted','none','remote-pq-2',NULL,9999999999999,1,1,0)`,
				Args: []any{
					fixture.provider.ID, fixture.modelID, snap,
					fixture.provider.ID, fixture.modelID, snap,
					fixture.provider.ID, fixture.modelID, snap,
				},
			},
			sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at)
				VALUES('v-pq0','project','node-pq-mix','pq-0',99,'a-pq0',1)`},
			sqlite.Statement{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
				VALUES('pq-1',0,'reference','image',?,?,?),('pq-2',0,'reference','image',?,?,?)`,
				Args: []any{input.Name, input.AssetID, input.BlobID, input.Name, input.AssetID, input.BlobID},
			},
		)
		fixture.service.ResumeFromQuit()
		waitChannel(t, uploadStarted, "pq-1 entered pre-upload")

		noErr(t, fixture.service.PauseForQuit(fixture.ctx, 25*time.Millisecond))
		waitChannel(t, uploadCanceled, "pq-1 pre-upload canceled")

		rows, err := fixture.service.ListBatchTasks(fixture.ctx, "pq-mix")
		noErr(t, err)
		if rows[0].Status != generation.TaskStatusSucceeded ||
			rows[1].Status != generation.TaskStatusFailed ||
			rows[1].ErrorCode != generation.CodeLocalQueuedInterrupted ||
			rows[2].Status != generation.TaskStatusQueued {
			t.Fatalf("after pause pq-mix (before upload release) = %#v", rows)
		}
		unlockUpload()
		if fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='pq-2'") != 1 {
			t.Fatal("pq-2 lost frozen inputs while still queued")
		}
		if fixture.protocol.submitCount() != 0 {
			t.Fatalf("pq-mix submitted unexpectedly: %d", fixture.protocol.submitCount())
		}
	})

	t.Run("resume_reconciles_orphan_siblings_even_when_sibling_exec_active", func(t *testing.T) {
		t.Parallel()
		submitEntered := make(chan struct{})
		releaseSubmit := make(chan struct{})
		var onceSubmit, closeSubmit sync.Once
		unlockSubmit := func() { closeSubmit.Do(func() { close(releaseSubmit) }) }
		fixture := newFanoutTestFixture(t, generation.NodeKindVideo, func(f *mediaTestFixture) {
			f.options.GlobalSlotLimit = 4
			f.options.PerProviderSlotLimit = 4
			f.withUploader = false
			f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
				onceSubmit.Do(func() { close(submitEntered) })
				<-releaseSubmit
				return generation.SubmitOutcome{
					Remote:        &generation.RemoteHandle{ID: "remote-live-0"},
					InitialStatus: generation.RemoteStatusQueued,
					NextPollAfter: time.Hour,
				}, nil
			})
		})
		t.Cleanup(unlockSubmit)

		snap := fmt.Sprintf(`{"version":1,"provider_id":%q,"provider_kind":"preset","preset_id":"mockpreset","effective_base_url":%q,"model_id":%q,"binding":%q,"node_kind":"video","input_mode":"text-to-video","params":{},"cancel_capability":"none"}`,
			fixture.provider.ID, fixture.baseURL, fixture.modelID, generation.ModelBinding("mock", fixture.modelID).String(),
		)
		noErr(t, fixture.service.PauseForQuit(fixture.ctx, time.Second))
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,batch_id,batch_index,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,remote_task_id,created_at,updated_at
			) VALUES
				('of-0','project','node-orphan-fanout','video','orphan-fanout',0,'pending',?,?,'text-to-video',?,'not_sent','none','',1,1),
				('of-1','project','node-orphan-fanout','video','orphan-fanout',1,'queued',?,?,'text-to-video',?,'accepted','none','r-temp-1',1,1),
				('of-2','project','node-orphan-fanout','video','orphan-fanout',2,'queued',?,?,'text-to-video',?,'accepted','none','r-temp-2',1,1)`,
				Args: []any{
					fixture.provider.ID, fixture.modelID, snap,
					fixture.provider.ID, fixture.modelID, snap,
					fixture.provider.ID, fixture.modelID, snap,
				},
			},
		)
		fixture.service.ResumeFromQuit()
		waitChannel(t, submitEntered, "of-0 live in submit")

		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		noErr(t, fixture.service.PauseForQuit(canceledCtx, 4*time.Second))
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `UPDATE generation_tasks SET status='submitting', submit_evidence='ambiguous', remote_task_id='' WHERE id='of-1'`},
			sqlite.Statement{SQL: `UPDATE generation_tasks SET status='submitting', submit_evidence='not_sent', remote_task_id='' WHERE id='of-2'`},
		)
		fixture.service.ResumeFromQuit()

		rows, err := fixture.service.ListBatchTasks(fixture.ctx, "orphan-fanout")
		noErr(t, err)
		if rows[1].Status != generation.TaskStatusUncertain ||
			rows[1].ErrorCode != generation.CodeSubmitInterruptedUncertain ||
			rows[2].Status != generation.TaskStatusFailed ||
			rows[2].ErrorCode != generation.CodeLocalQueuedInterrupted {
			t.Fatalf("orphan fanout siblings not converged while sibling active: %#v", rows)
		}
		unlockSubmit()
		testkit.Eventually(t, 5*time.Second, "of-0 settles queued", func() bool {
			cur, err := fixture.service.GetTask(fixture.ctx, "of-0")
			return err == nil && cur.Status == generation.TaskStatusQueued
		})
		if fixture.protocol.submitCount() != 1 {
			t.Fatalf("orphan-fanout submitCount = %d, want 1", fixture.protocol.submitCount())
		}
	})
}
