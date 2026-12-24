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
)

func TestFanoutStartupVsProviderRecoveryMixedStates(t *testing.T) {
	t.Parallel()

	t.Run("startup_recovery_four_tier_mixed_candidates", func(t *testing.T) {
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
		snap := fmt.Sprintf(`{"version":1,"provider_id":%q,"provider_kind":"preset","preset_id":"mockpreset","effective_base_url":%q,"model_id":%q,"binding":%q,"node_kind":"video","input_mode":"text-to-video","params":{},"cancel_capability":"none","requested_count":5,"execution_mode":"fanout"}`,
			fixture.provider.ID, fixture.baseURL, fixture.modelID, generation.ModelBinding("mock", fixture.modelID).String(),
		)
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('b-sr0','video','video/mp4','sr0.mp4',1,1)`},
			sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,name,created_at) VALUES('a-sr0','project','video','b-sr0','','sr0',1)`},
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,requested_count,execution_mode,
				succeeded_count,adopted_version_id,output_asset_id,created_at,updated_at
			) VALUES('sr-mix','project','node-sr-mix','video','submitting',?,?,'text-to-video',
				?,'ambiguous','none',5,'fanout',1,'v-sr0','a-sr0',1,1)`,
				Args: []any{fixture.provider.ID, fixture.modelID, snap},
			},
			sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,candidate_index,version_number,output_asset_id,created_at)
				VALUES('v-sr0','project','node-sr-mix','sr-mix',0,99,'a-sr0',1)`},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,remote_task_id,output_asset_id,next_poll_at,created_at,updated_at,finished_at
			) VALUES
				('sr-0','sr-mix',0,'succeeded','accepted','','a-sr0',0,1,1,1),
				('sr-1','sr-mix',1,'pending','not_sent','',NULL,0,1,1,0),
				('sr-2','sr-mix',2,'submitting','ambiguous','',NULL,0,1,1,0),
				('sr-3','sr-mix',3,'queued','accepted','remote-sr-3',NULL,100,1,1,0),
				('sr-4','sr-mix',4,'archiving','accepted','remote-sr-4',NULL,0,1,1,0)`},
			sqlite.Statement{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
				VALUES('sr-mix',0,'reference','text','输入','asset-sr-in',NULL)`},
		)

		startNow := fixture.clock.NowMs()
		noErr(t, fixture.service.Start(fixture.ctx, fixture.options))
		recovered := fixture.waitTaskStatus("sr-mix", func(task generation.TaskSummary) bool {
			return task.Candidates[4].Status == generation.TaskStatusSucceeded
		})
		if recovered.Status != generation.TaskStatusQueued ||
			recovered.SucceededCount != 2 || recovered.FailedCount != 1 || recovered.UncertainCount != 1 {
			t.Fatalf("sr-mix recovered = %#v", recovered)
		}
		if recovered.Candidates[0].VersionID != "v-sr0" ||
			recovered.Candidates[1].Status != generation.TaskStatusFailed ||
			recovered.Candidates[1].ErrorCode != generation.CodeLocalQueuedInterrupted ||
			recovered.Candidates[2].Status != generation.TaskStatusUncertain ||
			recovered.Candidates[2].ErrorCode != generation.CodeSubmitInterruptedUncertain ||
			recovered.Candidates[3].Status != generation.TaskStatusQueued {
			t.Fatalf("sr-mix candidates = %#v", recovered.Candidates)
		}
		if fixture.protocol.submitCount() != 0 {
			t.Fatalf("startup recovery re-submitted: %d", fixture.protocol.submitCount())
		}
		if fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='sr-mix'") != 1 {
			t.Fatal("frozen inputs dropped while task still non-terminal")
		}
		pollRows := mustQuery(t, fixture.store, `SELECT next_poll_at FROM generation_task_candidates WHERE task_id='sr-mix' AND candidate_index=3`).Values
		if pollRows[0][0].(int64) != startNow+2000 {
			t.Fatalf("c3 next_poll_at = %v, want %d", pollRows[0][0], startNow+2000)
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

		// 在 live 保护态下直接植入含本地存活候选（pending/submitting）与挂起远端候选的记录，
		// 退出保护态执行 provider recovery（仅 3/4 级）绝不能误判本地候选
		noErr(t, fixture.service.PauseForQuit(fixture.ctx, time.Second))
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,requested_count,execution_mode,
				created_at,updated_at
			) VALUES('pr-mix','project','node-pr-mix','video','submitting',?,?,'text-to-video',
				'{}','ambiguous','none',4,'fanout',1,1)`,
				Args: []any{fixture.provider.ID, fixture.modelID},
			},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,remote_task_id,next_poll_at,created_at,updated_at
			) VALUES
				('pr-0','pr-mix',0,'pending','not_sent','',0,1,1),
				('pr-1','pr-mix',1,'submitting','not_sent','',0,1,1),
				('pr-2','pr-mix',2,'submitting','ambiguous','',0,1,1),
				('pr-3','pr-mix',3,'queued','accepted','remote-pr-3',0,1,1)`},
		)

		now := fixture.clock.NowMs()
		noErr(t, os.WriteFile(primaryPath, validPrimary, 0o600))
		reloaded, err := fixture.service.ReloadProviders(fixture.ctx)
		noErr(t, err)
		if reloaded.Status != generation.ProviderStoreStatusReady {
			t.Fatalf("reloaded = %#v", reloaded)
		}
		got, err := fixture.service.GetTask(fixture.ctx, "pr-mix")
		noErr(t, err)
		if got.Candidates[0].Status != generation.TaskStatusPending ||
			got.Candidates[1].Status != generation.TaskStatusSubmitting ||
			got.Candidates[1].SubmitEvidence != generation.SubmitEvidenceNotSent ||
			got.Candidates[2].Status != generation.TaskStatusSubmitting ||
			got.Candidates[2].SubmitEvidence != generation.SubmitEvidenceAmbiguous ||
			got.Candidates[3].Status != generation.TaskStatusQueued {
			t.Fatalf("provider recovery mutated local candidates: %#v", got.Candidates)
		}
		pollRows := mustQuery(t, fixture.store, `SELECT next_poll_at FROM generation_task_candidates WHERE task_id='pr-mix' AND candidate_index=3`).Values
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
		snap := fmt.Sprintf(`{"version":1,"provider_id":%q,"provider_kind":"preset","preset_id":"mockpreset","effective_base_url":%q,"model_id":%q,"binding":%q,"node_kind":"audio","input_mode":"reference","params":{},"inputs":[{"slot_index":0,"role":"reference","kind":"image","name":%q,"asset_id":%q,"blob_id":%q}],"cancel_capability":"none","requested_count":3,"execution_mode":"fanout","upload_purposes":["test_input"]}`,
			fixture.provider.ID, fixture.baseURL, fixture.modelID,
			generation.ModelBinding("mock", fixture.modelID).String(),
			input.Name, input.AssetID, input.BlobID,
		)
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('b-pq0','audio','audio/wav','pq0.wav',1,1)`},
			sqlite.Statement{SQL: `INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,name,created_at) VALUES('a-pq0','project','audio','b-pq0','','pq0',1)`},
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,requested_count,execution_mode,
				succeeded_count,adopted_version_id,output_asset_id,created_at,updated_at
			) VALUES('pq-mix','project','node-pq-mix','audio','queued',?,?,'reference',
				?,'accepted','none',3,'fanout',1,'v-pq0','a-pq0',1,1)`,
				Args: []any{fixture.provider.ID, fixture.modelID, snap},
			},
			sqlite.Statement{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,candidate_index,version_number,output_asset_id,created_at)
				VALUES('v-pq0','project','node-pq-mix','pq-mix',0,99,'a-pq0',1)`},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,remote_task_id,output_asset_id,next_poll_at,created_at,updated_at,finished_at
			) VALUES
				('pq-0','pq-mix',0,'succeeded','accepted','','a-pq0',0,1,1,1),
				('pq-1','pq-mix',1,'pending','not_sent','',NULL,0,1,1,0),
				('pq-2','pq-mix',2,'queued','accepted','remote-pq-2',NULL,9999999999999,1,1,0)`},
			sqlite.Statement{SQL: `INSERT INTO generation_task_inputs(task_id,slot_index,role,kind,name,input_asset_id,input_blob_id)
				VALUES('pq-mix',0,'reference','image',?,?,?)`,
				Args: []any{input.Name, input.AssetID, input.BlobID},
			},
		)
		fixture.service.ResumeFromQuit()
		waitChannel(t, uploadStarted, "pq-1 entered pre-upload")

		noErr(t, fixture.service.PauseForQuit(fixture.ctx, 25*time.Millisecond))
		waitChannel(t, uploadCanceled, "pq-1 pre-upload canceled")

		// 故意在 unlockUpload() 之前断言：settlePreUploadForQuit 必须不等待执行协程回包即当场结算 pq-1
		afterPause, err := fixture.service.GetTask(fixture.ctx, "pq-mix")
		noErr(t, err)
		if afterPause.Candidates[0].Status != generation.TaskStatusSucceeded ||
			afterPause.Candidates[1].Status != generation.TaskStatusFailed ||
			afterPause.Candidates[1].ErrorCode != generation.CodeLocalQueuedInterrupted ||
			afterPause.Candidates[2].Status != generation.TaskStatusQueued {
			t.Fatalf("after pause pq-mix (before upload release) = %#v", afterPause.Candidates)
		}
		unlockUpload()
		if fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id='pq-mix'") != 1 {
			t.Fatal("pq-mix lost frozen inputs while c2 still queued")
		}
		if fixture.protocol.submitCount() != 0 {
			t.Fatalf("pq-mix submitted unexpectedly: %d", fixture.protocol.submitCount())
		}
	})

	t.Run("resume_reconciles_orphan_candidates_even_when_sibling_exec_active", func(t *testing.T) {
		t.Parallel()
		submitEntered := make(chan struct{})
		releaseSubmit := make(chan struct{})
		var onceSubmit, closeSubmit sync.Once
		unlockSubmit := func() { closeSubmit.Do(func() { close(releaseSubmit) }) }
		fixture := newFanoutTestFixture(t, generation.NodeKindVideo, func(f *mediaTestFixture) {
			f.options.GlobalSlotLimit = 4
			f.options.PerProviderSlotLimit = 4
			f.withUploader = false
			f.protocol.setSubmit(func(ctx context.Context, _ generation.Connection, _ generation.SubmitRequest) (generation.SubmitOutcome, error) {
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

		snap := fmt.Sprintf(`{"version":1,"provider_id":%q,"provider_kind":"preset","preset_id":"mockpreset","effective_base_url":%q,"model_id":%q,"binding":%q,"node_kind":"video","input_mode":"text-to-video","params":{},"cancel_capability":"none","requested_count":3,"execution_mode":"fanout"}`,
			fixture.provider.ID, fixture.baseURL, fixture.modelID, generation.ModelBinding("mock", fixture.modelID).String(),
		)
		noErr(t, fixture.service.PauseForQuit(fixture.ctx, time.Second))
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,
				execution_snapshot_json,submit_evidence,cancel_capability,requested_count,execution_mode,
				created_at,updated_at
			) VALUES('orphan-fanout','project','node-orphan-fanout','video','pending',?,?,'text-to-video',
				?,'not_sent','none',3,'fanout',1,1)`,
				Args: []any{fixture.provider.ID, fixture.modelID, snap},
			},
			sqlite.Statement{SQL: `INSERT INTO generation_task_candidates(
				id,task_id,candidate_index,status,submit_evidence,remote_task_id,created_at,updated_at
			) VALUES
				('of-0','orphan-fanout',0,'pending','not_sent','',1,1),
				('of-1','orphan-fanout',1,'queued','accepted','r-temp-1',1,1),
				('of-2','orphan-fanout',2,'queued','accepted','r-temp-2',1,1)`},
		)
		// 先恢复让 of-0 活在 Submit 中，再暂停并在 of-0 仍活跃时把 of-1/of-2 改成无 activeExec 的孤儿 submitting
		fixture.service.ResumeFromQuit()
		waitChannel(t, submitEntered, "of-0 live in submit")

		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		noErr(t, fixture.service.PauseForQuit(canceledCtx, 4*time.Second))
		mustExec(t, fixture.store,
			sqlite.Statement{SQL: `UPDATE generation_task_candidates SET status='submitting', submit_evidence='ambiguous', remote_task_id='' WHERE id='of-1'`},
			sqlite.Statement{SQL: `UPDATE generation_task_candidates SET status='submitting', submit_evidence='not_sent', remote_task_id='' WHERE id='of-2'`},
		)
		// 此时 of-0 仍在 activeExec（尚未放行 releaseSubmit），of-1 和 of-2 无 activeExec
		fixture.service.ResumeFromQuit()

		got, err := fixture.service.GetTask(fixture.ctx, "orphan-fanout")
		noErr(t, err)
		if got.Candidates[1].Status != generation.TaskStatusUncertain ||
			got.Candidates[1].ErrorCode != generation.CodeSubmitInterruptedUncertain ||
			got.Candidates[2].Status != generation.TaskStatusFailed ||
			got.Candidates[2].ErrorCode != generation.CodeLocalQueuedInterrupted {
			t.Fatalf("orphan fanout candidates not converged while sibling active: %#v", got.Candidates)
		}
		unlockSubmit()
		fixture.waitTaskStatus("orphan-fanout", func(task generation.TaskSummary) bool {
			return task.Candidates[0].Status == generation.TaskStatusQueued
		})
		if fixture.protocol.submitCount() != 1 {
			t.Fatalf("orphan-fanout submitCount = %d, want 1", fixture.protocol.submitCount())
		}
	})
}
