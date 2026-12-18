package generation_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestMediaSubmitDirectBodyArchivesAtomically(t *testing.T) {
	t.Parallel()
	pngBytes := testkit.PNG(9, 6)
	body := newTrackedTestBody(pngBytes)
	var fixture *mediaTestFixture
	fixture = newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.protocol.setSubmit(func(_ context.Context, _ generation.Connection, _ generation.SubmitRequest) (generation.SubmitOutcome, error) {
			return generation.SubmitOutcome{Direct: &generation.DirectOutput{
				Body: body, Name: "generated.png", MIMEType: "image/png",
			}}, nil
		})
	})
	recorder := testkit.NewChangeRecorder(t, fixture.changes)
	input := fixture.importImageInput(0)
	summary := fixture.submit("node-direct", "直接归档", []generation.FrozenInput{input})
	finished := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded || task.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded || finished.SubmitEvidence != generation.SubmitEvidenceAccepted ||
		finished.ErrorCode != "" || finished.OutputAssetID == "" || finished.Progress != 1 ||
		finished.FinishedAt == 0 || finished.UpdatedAt != finished.FinishedAt {
		t.Fatalf("finished task = %#v", finished)
	}
	reads, closes := body.snapshot()
	if reads == 0 || closes != 1 {
		t.Fatalf("body reads=%d closes=%d", reads, closes)
	}
	if fixture.protocol.submitCount() != 1 || fixture.uploader.uploadCount() != 1 {
		t.Fatalf("submit=%d uploads=%d", fixture.protocol.submitCount(), fixture.uploader.uploadCount())
	}
	fixture.protocol.mu.Lock()
	req := fixture.protocol.submitCalls[0]
	fixture.protocol.mu.Unlock()
	if len(req.Inputs) != 1 || req.Inputs[0].BlobID != input.BlobID || req.Inputs[0].UploadedRef == "" {
		t.Fatalf("submit inputs = %#v", req.Inputs)
	}
	record := fixture.taskRecord(summary.ID)
	if record.Status != generation.TaskStatusSucceeded || record.SubmitEvidence != generation.SubmitEvidenceAccepted ||
		record.OutputAssetID != finished.OutputAssetID {
		t.Fatalf("task record = %#v", record)
	}
	if count := fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID); count != 0 {
		t.Fatalf("frozen inputs left = %d", count)
	}
	for table, want := range map[string]int64{
		"project_assets": 2, "blobs": 2, "asset_metadata": 1,
		"asset_metadata_inputs": 1, "generation_versions": 1,
	} {
		if got := fixture.rowsCount("SELECT COUNT(*) FROM " + table); got != want {
			t.Fatalf("%s rows = %d, want %d", table, got, want)
		}
	}
	archived, err := fixture.assets.GetAsset(fixture.ctx, finished.OutputAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if archived.Name != "asset-V1.png" || archived.MIMEType != "image/png" || archived.Kind != generation.NodeKindImage {
		t.Fatalf("archived asset = %#v", archived)
	}
	reader, err := fixture.assets.OpenBlob(fixture.ctx, archived.BlobID)
	if err != nil {
		t.Fatal(err)
	}
	archivedBytes, _ := io.ReadAll(reader)
	_ = reader.Close()
	if !bytes.Equal(archivedBytes, pngBytes) {
		t.Fatal("archived bytes mismatch")
	}
	metadata, err := fixture.assets.GetAssetMetadata(fixture.ctx, finished.OutputAssetID)
	if err != nil || metadata == nil {
		t.Fatalf("metadata=%#v err=%v", metadata, err)
	}
	if metadata.ProviderID != fixture.provider.ID || metadata.ModelID != fixture.modelID ||
		metadata.InputMode != "reference" || len(metadata.Inputs) != 1 ||
		metadata.Inputs[0].InputAssetID != input.AssetID || metadata.Inputs[0].InputBlobID != input.BlobID ||
		!asset.ArchivedPromptTokensEqual(metadata.Prompt, asset.ArchivedPromptTokensFromText("直接归档")) {
		t.Fatalf("metadata = %#v", metadata)
	}
	rows := mustQuery(t, fixture.store, `SELECT version_number,output_asset_id,task_id,project_id,node_id FROM generation_versions WHERE task_id=?`, summary.ID)
	if len(rows.Values) != 1 || rows.Values[0][0] != int64(1) || rows.Values[0][1] != finished.OutputAssetID ||
		rows.Values[0][2] != summary.ID || rows.Values[0][3] != "project" || rows.Values[0][4] != "node-direct" {
		t.Fatalf("version rows = %#v", rows.Values)
	}
	events := recorder.Snapshot()
	foundTerminalPair := false
	for index := len(events) - 2; index >= 0; index-- {
		first, second := events[index], events[index+1]
		if first.Resource == platform.TaskResource && first.ID == summary.ID && first.Kind == "updated" &&
			second.Resource == platform.ProviderResource && second.ID == fixture.provider.ID &&
			second.Kind == "tasks_changed" && second.Revision == first.Revision+1 {
			foundTerminalPair = true
			break
		}
	}
	if !foundTerminalPair {
		t.Fatalf("terminal provider batch missing: %#v", events)
	}
}

func TestMediaSubmitAmbiguousWriteFailureBlocksSubmit(t *testing.T) {
	t.Parallel()
	fixture := newMediaTestFixture(t, nil)
	fixture.exec(sqlite.Statement{SQL: `CREATE TRIGGER reject_ambiguous BEFORE UPDATE OF submit_evidence ON generation_tasks
		WHEN NEW.submit_evidence='ambiguous' BEGIN SELECT RAISE(ABORT,'reject ambiguous'); END`})
	var submitCalled int
	fixture.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
		submitCalled++
		return generation.SubmitOutcome{}, errors.New("must not be called")
	})
	input := fixture.importImageInput(0)
	summary := fixture.submit("node-ambiguous-fail", "写盘失败", []generation.FrozenInput{input})
	final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusFailed
	})
	if final.SubmitEvidence != generation.SubmitEvidenceNotSent || final.ErrorCode != "task_state_write_failed" ||
		final.FinishedAt == 0 || submitCalled != 0 || fixture.protocol.submitCount() != 0 {
		t.Fatalf("final=%#v submitCalled=%d", final, submitCalled)
	}
	if count := fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID); count != 0 {
		t.Fatalf("inputs left = %d", count)
	}
	record := fixture.taskRecord(summary.ID)
	if record.SubmitEvidence != generation.SubmitEvidenceNotSent || record.NextPollAt != 0 {
		t.Fatalf("stored record = %#v", record)
	}
}

func TestMediaSubmitErrorClassification(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name     string
		submit   func() error
		status   generation.TaskStatus
		evidence generation.SubmitEvidence
		code     string
		params   map[string]string
		retains  bool
	}{
		{
			name: "not_sent",
			submit: func() error {
				return &generation.TaskError{Code: "local_prep", Disposition: generation.FailureNotSent}
			},
			status: generation.TaskStatusFailed, evidence: generation.SubmitEvidenceNotSent, code: "local_prep",
		},
		{
			name: "rejected",
			submit: func() error {
				return &generation.TaskError{
					Code: "bad_request", Params: map[string]string{"field": "prompt"},
					Disposition: generation.FailureRejected,
				}
			},
			status: generation.TaskStatusFailed, evidence: generation.SubmitEvidenceRejected,
			code: "bad_request", params: map[string]string{"field": "prompt"},
		},
		{
			name: "ambiguous",
			submit: func() error {
				return &generation.TaskError{Code: "transport_error", Retryable: true}
			},
			status: generation.TaskStatusUncertain, evidence: generation.SubmitEvidenceAmbiguous,
			code: "transport_error", retains: true,
		},
		{
			name: "raw_network_error",
			submit: func() error {
				return errors.New("connection reset")
			},
			status: generation.TaskStatusUncertain, evidence: generation.SubmitEvidenceAmbiguous,
			code: "request_failed", retains: true,
		},
	}
	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
				f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
					return generation.SubmitOutcome{}, tc.submit()
				})
			})
			input := fixture.importImageInput(0)
			summary := fixture.submit("node-"+tc.name, "错误分类", []generation.FrozenInput{input})
			final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
				return task.Status == tc.status
			})
			if final.SubmitEvidence != tc.evidence || final.ErrorCode != tc.code ||
				!reflect.DeepEqual(final.ErrorParams, expectedTaskParams(tc.params)) {
				t.Fatalf("final = %#v", final)
			}
			if fixture.protocol.submitCount() != 1 {
				t.Fatalf("submit count = %d", fixture.protocol.submitCount())
			}
			inputsLeft := fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID)
			if tc.retains {
				if inputsLeft != 1 || final.FinishedAt != 0 ||
					fixture.taskRecord(summary.ID).NextPollAt != 0 {
					t.Fatalf("uncertain state lost inputs or poll schedule: %#v inputs=%d", final, inputsLeft)
				}
				count, err := fixture.service.ActiveLocalTaskCount(fixture.ctx)
				if err != nil || count != 0 {
					t.Fatalf("active count = %d err=%v", count, err)
				}
			} else if inputsLeft != 0 || final.FinishedAt == 0 {
				t.Fatalf("terminal failed state = %#v inputs=%d", final, inputsLeft)
			}
		})
	}
}

func expectedTaskParams(params map[string]string) map[string]string {
	if params == nil {
		return map[string]string{}
	}
	return params
}

func TestMediaPreUploadFailureAndFallback(t *testing.T) {
	t.Parallel()
	t.Run("upload_error_fails_not_sent_without_submit", func(t *testing.T) {
		t.Parallel()
		var openedBytes int
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.uploader.setUploadFn(func(_ context.Context, conn generation.Connection, input generation.FileUploadInput) (string, error) {
				if input.Open == nil {
					return "", errors.New("missing open")
				}
				reader, err := input.Open(context.Background())
				if err != nil {
					return "", err
				}
				data, _ := io.ReadAll(reader)
				_ = reader.Close()
				openedBytes = len(data)
				if conn.APIKey != "test-mock-key-1" || input.Purpose != "test_input" ||
					input.Kind != generation.NodeKindImage || input.MaxBytes != 1<<20 {
					return "", errors.New("unexpected upload context")
				}
				return "", &generation.TaskError{Code: "upload_denied", Disposition: generation.FailureNotSent}
			})
			f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
				t.Error("submit must not be called after upload failure")
				return generation.SubmitOutcome{}, nil
			})
		})
		input := fixture.importImageInput(0)
		summary := fixture.submit("node-upload-fail", "预上传失败", []generation.FrozenInput{input})
		final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusFailed
		})
		if final.SubmitEvidence != generation.SubmitEvidenceNotSent || final.ErrorCode != "upload_denied" ||
			openedBytes == 0 || fixture.protocol.submitCount() != 0 || fixture.uploader.uploadCount() != 1 {
			t.Fatalf("final=%#v opened=%d submit=%d uploads=%d", final, openedBytes, fixture.protocol.submitCount(), fixture.uploader.uploadCount())
		}
	})

	t.Run("missing_uploader_falls_back_to_direct_submit", func(t *testing.T) {
		t.Parallel()
		var submittedBlobLen int
		var submittedRef string
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.withUploader = false
			f.protocol.setSubmit(func(_ context.Context, _ generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
				if len(req.Inputs) != 1 {
					return generation.SubmitOutcome{}, errors.New("missing input")
				}
				submittedRef = req.Inputs[0].UploadedRef
				if req.Inputs[0].Open != nil {
					reader, err := req.Inputs[0].Open(context.Background())
					if err != nil {
						return generation.SubmitOutcome{}, err
					}
					data, _ := io.ReadAll(reader)
					_ = reader.Close()
					submittedBlobLen = len(data)
				}
				return generation.SubmitOutcome{Direct: &generation.DirectOutput{
					Body: io.NopCloser(bytes.NewReader(testkit.PNG(4, 4))), Name: "fallback.png", MIMEType: "image/png",
				}}, nil
			})
		})
		input := fixture.importImageInput(0)
		summary := fixture.submit("node-no-uploader", "直传降级", []generation.FrozenInput{input})
		final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusSucceeded || task.Status == generation.TaskStatusFailed
		})
		if final.Status != generation.TaskStatusSucceeded || submittedRef != "" || submittedBlobLen == 0 {
			t.Fatalf("final=%#v ref=%q blobLen=%d", final, submittedRef, submittedBlobLen)
		}
	})
}

func TestMediaFileExpiredSingleRetryAndRotation(t *testing.T) {
	t.Parallel()
	var fixture *mediaTestFixture
	var attempt int
	var evidenceMutex sync.Mutex
	var beforeWrite []string
	var beforeSubmit []string
	uploaderRefs := []string{"ref-1", "ref-2"}
	fixture = newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.options.Hooks = &generation.EngineTestHooks{
			OnBeforeAmbiguousWrite: func(_ context.Context, _ string) {
				raw := fixture.submitEvidence()
				evidenceMutex.Lock()
				beforeWrite = append(beforeWrite, raw)
				evidenceMutex.Unlock()
			},
			OnBeforeSubmitHTTP: func(_ context.Context, _ string) {
				raw := fixture.submitEvidence()
				evidenceMutex.Lock()
				beforeSubmit = append(beforeSubmit, raw)
				evidenceMutex.Unlock()
			},
		}
		f.uploader.setUploadFn(func(_ context.Context, _ generation.Connection, _ generation.FileUploadInput) (string, error) {
			f.uploader.mu.Lock()
			seq := f.uploader.seq
			f.uploader.mu.Unlock()
			if seq == 1 {
				return uploaderRefs[0], nil
			}
			return uploaderRefs[1], nil
		})
		f.uploader.setInvalidateFn(func(_ context.Context, _ generation.Connection, _, _, _ string) error {
			_, err := f.service.UpdateProvider(f.ctx, generation.UpdateProviderInput{
				ID: f.provider.ID, Name: f.provider.Name, BaseURL: f.baseURL,
				APIKeyMode: generation.UpdateAPIKeyModeReplace, APIKey: "{{SECRET_e7cd0450}}",
				Models: []generation.ProviderModelInput{{
					ModelID: f.modelID, NodeKind: generation.NodeKindImage,
					Source: generation.ModelSourceBuiltin, Enabled: true,
				}},
			})
			return err
		})
		f.protocol.setSubmit(func(_ context.Context, conn generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
			f.protocol.mu.Lock()
			callIndex := len(f.protocol.submitCalls) - 1
			f.protocol.mu.Unlock()
			if callIndex == 0 {
				if len(req.Inputs) != 1 || req.Inputs[0].UploadedRef != "ref-1" || conn.APIKey != "test-mock-key-1" {
					return generation.SubmitOutcome{}, &generation.TaskError{Code: "unexpected_first_attempt", Disposition: generation.FailureNotSent}
				}
				return generation.SubmitOutcome{}, &generation.TaskError{
					Code:        "uploaded_file_expired",
					Params:      map[string]string{"uploaded_ref": "ref-1"},
					Disposition: generation.FailureFileExpired,
				}
			}
			attempt++
			if len(req.Inputs) != 1 || req.Inputs[0].UploadedRef != "ref-2" || conn.APIKey != "{{SECRET_e7cd0450}}" {
				return generation.SubmitOutcome{}, &generation.TaskError{Code: "unexpected_second_attempt", Disposition: generation.FailureNotSent}
			}
			return generation.SubmitOutcome{Direct: &generation.DirectOutput{
				Body: io.NopCloser(bytes.NewReader(testkit.PNG(5, 5))), Name: "retry.png", MIMEType: "image/png",
			}}, nil
		})
	})
	input := fixture.importImageInput(0)
	summary := fixture.submit("node-file-expired", "文件过期重传", []generation.FrozenInput{input})
	final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded || task.Status == generation.TaskStatusFailed
	})
	if final.Status != generation.TaskStatusSucceeded || final.SubmitEvidence != generation.SubmitEvidenceAccepted {
		t.Fatalf("final = %#v", final)
	}
	if attempt != 1 || fixture.protocol.submitCount() != 2 || fixture.uploader.uploadCount() != 2 {
		t.Fatalf("attempts=%d submits=%d uploads=%d", attempt, fixture.protocol.submitCount(), fixture.uploader.uploadCount())
	}
	uploads := fixture.uploader.uploadCalls()
	if uploads[0].Conn.APIKey != "test-mock-key-1" || uploads[1].Conn.APIKey != "{{SECRET_e7cd0450}}" {
		t.Fatalf("upload conns = %q / %q", uploads[0].Conn.APIKey, uploads[1].Conn.APIKey)
	}
	invalidates := fixture.uploader.invalidationCalls()
	if len(invalidates) != 1 || invalidates[0].Conn.APIKey != uploads[0].Conn.APIKey ||
		invalidates[0].BlobID != input.BlobID || invalidates[0].Purpose != "test_input" ||
		invalidates[0].ExpectedRef != "ref-1" {
		t.Fatalf("invalidates = %#v", invalidates)
	}
	evidenceMutex.Lock()
	gotBeforeWrite := append([]string(nil), beforeWrite...)
	gotBeforeSubmit := append([]string(nil), beforeSubmit...)
	evidenceMutex.Unlock()
	if !reflect.DeepEqual(gotBeforeWrite, []string{"not_sent", "not_sent"}) ||
		!reflect.DeepEqual(gotBeforeSubmit, []string{"ambiguous", "ambiguous"}) {
		t.Fatalf("evidence hooks beforeWrite=%v beforeSubmit=%v", gotBeforeWrite, gotBeforeSubmit)
	}
}

func TestMediaFileExpiredRetryExhaustedAndNoUpload(t *testing.T) {
	t.Parallel()
	t.Run("retry_exhausted_rejects_without_retaining_ambiguous", func(t *testing.T) {
		t.Parallel()
		var fixture *mediaTestFixture
		fixture = newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.uploader.setUploadFn(func(_ context.Context, _ generation.Connection, _ generation.FileUploadInput) (string, error) {
				f.uploader.mu.Lock()
				seq := f.uploader.seq
				f.uploader.mu.Unlock()
				return fmt.Sprintf("expired-ref-%d", seq), nil
			})
			f.protocol.setSubmit(func(_ context.Context, _ generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
				ref := ""
				if len(req.Inputs) > 0 {
					ref = req.Inputs[0].UploadedRef
				}
				return generation.SubmitOutcome{}, &generation.TaskError{
					Code:        "uploaded_file_expired",
					Params:      map[string]string{"uploaded_ref": ref},
					Disposition: generation.FailureFileExpired,
				}
			})
		})
		input := fixture.importImageInput(0)
		summary := fixture.submit("node-expired-twice", "重传仍过期", []generation.FrozenInput{input})
		final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusFailed
		})
		if final.SubmitEvidence != generation.SubmitEvidenceRejected || final.ErrorCode != "uploaded_file_expired" ||
			fixture.protocol.submitCount() != 2 || fixture.uploader.uploadCount() != 2 ||
			len(fixture.uploader.invalidationCalls()) != 1 {
			t.Fatalf("final=%#v submits=%d uploads=%d invalidates=%d", final,
				fixture.protocol.submitCount(), fixture.uploader.uploadCount(), len(fixture.uploader.invalidationCalls()))
		}
		record := fixture.taskRecord(summary.ID)
		if record.SubmitEvidence != generation.SubmitEvidenceRejected {
			t.Fatalf("stored evidence = %s", record.SubmitEvidence)
		}
	})

	t.Run("file_expired_without_uploads_rejected_once", func(t *testing.T) {
		t.Parallel()
		fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
			f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
				return generation.SubmitOutcome{}, &generation.TaskError{
					Code: "uploaded_file_expired", Disposition: generation.FailureFileExpired,
				}
			})
		})
		summary := fixture.submitTextOnly("node-expired-no-upload", "无上传过期")
		final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusFailed
		})
		if final.SubmitEvidence != generation.SubmitEvidenceRejected || final.ErrorCode != "uploaded_file_expired" ||
			fixture.protocol.submitCount() != 1 || fixture.uploader.uploadCount() != 0 {
			t.Fatalf("final=%#v submits=%d uploads=%d", final, fixture.protocol.submitCount(), fixture.uploader.uploadCount())
		}
	})
}

func (fixture *mediaTestFixture) submitEvidence() string {
	fixture.t.Helper()
	rows := mustQuery(fixture.t, fixture.store, `SELECT submit_evidence FROM generation_tasks LIMIT 1`)
	if len(rows.Values) != 1 {
		return ""
	}
	value, _ := rows.Values[0][0].(string)
	return value
}

func TestTaskConnectionDropsProviderKeyOnOriginDrift(t *testing.T) {
	t.Parallel()
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
			return generation.SubmitOutcome{
				Remote:        &generation.RemoteHandle{ID: "remote-origin"},
				InitialStatus: generation.RemoteStatusQueued,
				NextPollAfter: time.Hour,
			}, nil
		})
	})
	task := fixture.submitTextOnly("node-origin-drift", "origin drift")
	fixture.waitTaskStatus(task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued &&
			summary.SubmitEvidence == generation.SubmitEvidenceAccepted &&
			summary.RemoteTaskID == "remote-origin"
	})
	if conn := fixture.protocol.lastSubmitConn(); conn.BaseURL != fixture.baseURL || conn.APIKey != "test-mock-key-1" {
		t.Fatalf("matched-origin submit connection = %#v", conn)
	}

	providersPath := filepath.Join(fixture.dataDir, "providers.json")
	raw, err := os.ReadFile(providersPath)
	noErr(t, err)
	driftedBaseURL := "https://drifted.example.test"
	noErr(t, os.WriteFile(providersPath, []byte(strings.ReplaceAll(string(raw), fixture.baseURL, driftedBaseURL)), 0o600))
	noErr(t, fixture.service.LoadProviders())

	var mu sync.Mutex
	pollConns := []generation.Connection{}
	fixture.protocol.setPoll(func(_ context.Context, conn generation.Connection, _ generation.RemoteHandle) (generation.PollResult, error) {
		mu.Lock()
		pollConns = append(pollConns, conn)
		mu.Unlock()
		return generation.PollResult{Status: generation.RemoteStatusRunning}, nil
	})
	if _, err := fixture.service.RefreshTask(fixture.ctx, task.ID); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	first := pollConns[len(pollConns)-1]
	mu.Unlock()
	if first.BaseURL != fixture.baseURL || first.APIKey != "" {
		t.Fatalf("drifted-origin poll connection = %#v", first)
	}

	noErr(t, os.WriteFile(providersPath, raw, 0o600))
	noErr(t, fixture.service.LoadProviders())
	if _, err := fixture.service.RefreshTask(fixture.ctx, task.ID); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	second := pollConns[len(pollConns)-1]
	mu.Unlock()
	if second.BaseURL != fixture.baseURL || second.APIKey != "test-mock-key-1" {
		t.Fatalf("restored-origin poll connection = %#v", second)
	}
}
