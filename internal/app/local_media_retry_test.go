package app

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/testkit"
)

func verifyOutputDiskMedia(t *testing.T, s *Services, assetID, expectedKind string) string {
	t.Helper()
	ctx := context.Background()
	rec := must(s.Assets.GetAsset(ctx, assetID))(t)
	if rec.Kind != expectedKind || rec.BlobID == "" {
		t.Fatalf("output asset %s = %+v, want kind=%s with blob", assetID, rec, expectedKind)
	}
	diskPath := must(s.Assets.ResolveBlobPath(ctx, rec.BlobID))(t)
	info, err := os.Stat(diskPath)
	mustOK(t, err)
	if info.Size() == 0 {
		t.Fatalf("output blob file on disk is empty: %s", diskPath)
	}
	probe, err := exec.Command("ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", diskPath).CombinedOutput()
	if err != nil {
		t.Fatalf("ffprobe failed on %s: %v %s", diskPath, err, probe)
	}
	if strings.TrimSpace(string(probe)) == "" {
		t.Fatalf("ffprobe returned empty duration for %s", diskPath)
	}
	return diskPath
}

func TestPostRestartManualRetryMultiLineAndDualInputWithWindowPromotion(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("includes video_overlay_text burn-in retry which requires Linux fontconfig/libass; non-Linux support is tracked in TODO.md")
	}
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	// Break providers.json to verify local media tasks run, recover, and retry in read-only protected mode.
	mustOK(t, os.WriteFile(filepath.Join(dataDir, "providers.json"), []byte(`{corrupt`), 0o600))
	mustOK(t, os.WriteFile(filepath.Join(dataDir, "providers.json.bak"), []byte(`{corrupt`), 0o600))

	gateDir := t.TempDir()
	startedFile := filepath.Join(gateDir, "started")
	releaseFile := filepath.Join(gateDir, "release")

	// Session 1: submit multi-line subtitle, library-reused mux audio, and library-reused watermark.
	s1 := openAppServicesAt(t, dataDir, dbPath, func(opts *Options) {
		opts.LocalMedia.FFmpegPath = writeGatedRealFFmpeg(t, startedFile, releaseFile)
		opts.Engine.LocalSlotLimit = 1
	})
	if s1.Catalog.StoreStatus() != generation.ProviderStoreStatusReadOnlyProtected {
		t.Fatalf("store status = %s, want read_only_protected", s1.Catalog.StoreStatus())
	}

	proj := must(s1.Projects.CreateProject(ctx, "Restart Local Retry"))(t)
	video := must(s1.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
	srcNode := must(s1.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, video.ID, 60, 80))(t)
	libAudio := must(s1.Libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, Name: "BGM", SourcePath: writeAppAudioWAV(t, "0.6"),
	}))(t)
	libImage := must(s1.Libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, Name: "Logo", SourcePath: testkit.WritePNG(t, "", "logo.png", 24, 24),
	}))(t)

	multiLineText := "Line One\nLine Two"
	textTask := must(s1.SubmitVideoOverlayText(ctx, SubmitVideoOverlayTextRequest{
		ProjectID:     proj.ID,
		SourceNodeID:  srcNode.Node.ID,
		SourceAssetID: video.ID,
		Items:         sampleOverlayTextItems(video.DurationMS, multiLineText),
	}))(t)
	muxTask := must(s1.SubmitVideoMuxAudio(ctx, SubmitVideoMuxAudioRequest{
		ProjectID:          proj.ID,
		SourceNodeID:       srcNode.Node.ID,
		SourceAssetID:      video.ID,
		AudioLibraryItemID: libAudio.ID,
		Mode:               mediajob.VideoMuxModeReplace,
		AudioVolumePct:     100,
		DurationPolicy:     mediajob.VideoMuxDurationMatchVideo,
	}))(t)
	wmTask := must(s1.SubmitVideoOverlayWatermark(ctx, SubmitVideoOverlayWatermarkRequest{
		ProjectID:              proj.ID,
		SourceNodeID:           srcNode.Node.ID,
		SourceAssetID:          video.ID,
		WatermarkLibraryItemID: libImage.ID,
		ScalePct:               20,
		OpacityPct:             80,
		PositionXPermille:      900,
		PositionYPermille:      900,
	}))(t)

	testkit.Eventually(t, 10*time.Second, "first local ffmpeg started", func() bool {
		_, err := os.Stat(startedFile)
		return err == nil
	})
	// Simulate crash/restart before completion: close s1 without releasing ffmpeg gate.
	mustOK(t, os.WriteFile(releaseFile, []byte("abort"), 0o600))
	mustOK(t, s1.Catalog.PauseForQuit(ctx, 2*time.Second))
	mustOK(t, s1.Close())

	// Push original created_at of textTask far behind 12 newer completed tasks so window promotion is verified by finished_at DESC.
	oldCreatedAt := int64(1_000)
	s2 := openAppServicesAt(t, dataDir, dbPath, func(opts *Options) {
		opts.Engine.LocalSlotLimit = 2
	})
	mustExec(t, s2.Store, sqlite.Statement{
		SQL:  `UPDATE generation_tasks SET created_at=?, finished_at=? WHERE id=?`,
		Args: []any{oldCreatedAt, oldCreatedAt + 10, textTask.ID},
	})
	for i := range 12 {
		ts := int64(100_000 + i*1000)
		mustExec(t, s2.Store, sqlite.Statement{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,target_kind,driver_kind,operation,
				status,provider_id,model_id,input_mode,created_at,updated_at,finished_at,hidden_at
			) VALUES(?,?,'','video','derived','local','video_trim','succeeded','','','',?,?,?,0)`,
			Args: []any{"recent-done-" + string(rune('a'+i)), proj.ID, ts, ts, ts},
		})
	}
	// Force all three interrupted tasks to failed(local_queued_interrupted) (pending ones stayed pending across PauseForQuit).
	mustOK(t, s2.Close())

	// Session 3: real startup reconciliation settles all remaining non-terminal local tasks to failed(local_queued_interrupted) without auto-retrying.
	s3 := openAppServicesAt(t, dataDir, dbPath, func(opts *Options) {
		opts.Engine.LocalSlotLimit = 2
	})
	for _, id := range []string{textTask.ID, muxTask.ID, wmTask.ID} {
		rec := must(s3.Catalog.GetTask(ctx, id))(t)
		if rec.Status != generation.TaskStatusFailed || rec.ErrorCode != generation.CodeLocalQueuedInterrupted {
			t.Fatalf("after restart task %s = %s/%s, want failed/%s", id, rec.Status, rec.ErrorCode, generation.CodeLocalQueuedInterrupted)
		}
		if len(rec.AllowedActions) != 1 || rec.AllowedActions[0] != generation.TaskActionRetry {
			t.Fatalf("after restart task %s AllowedActions = %v, want [retry]", id, rec.AllowedActions)
		}
		if count := testkit.RowCount(t, s3.Store, `SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?`, id); count != 0 {
			t.Fatalf("interrupted task %s did not release generation_task_inputs: %d", id, count)
		}
	}

	// Retry all three tasks in read-only protected mode using persisted execution snapshots.
	for _, id := range []string{textTask.ID, muxTask.ID, wmTask.ID} {
		retried := must(s3.Catalog.RetryTask(ctx, id))(t)
		if retried.Status != generation.TaskStatusPending {
			t.Fatalf("RetryTask(%s) = %s, want pending", id, retried.Status)
		}
	}
	waitLocal := func(taskID string) generation.TaskSummary {
		var last generation.TaskSummary
		testkit.Eventually(t, 30*time.Second, "retried local task "+taskID, func() bool {
			last = must(s3.Catalog.GetTask(ctx, taskID))(t)
			return last.Status == generation.TaskStatusSucceeded || last.Status == generation.TaskStatusFailed
		})
		return last
	}
	settledText := waitLocal(textTask.ID)
	settledMux := waitLocal(muxTask.ID)
	settledWM := waitLocal(wmTask.ID)
	for _, res := range []generation.TaskSummary{settledText, settledMux, settledWM} {
		if res.Status != generation.TaskStatusSucceeded || res.OutputNodeID == "" || res.OutputAssetID == "" {
			t.Fatalf("retried local task %s (%s) = %+v, want succeeded with output", res.ID, res.Operation, res)
		}
	}

	// Original created_at of older failed task is preserved, yet finished_at-ordered recent completed window surfaces it.
	if settledText.CreatedAt != oldCreatedAt {
		t.Fatalf("retried text task created_at = %d, want preserved %d", settledText.CreatedAt, oldCreatedAt)
	}
	snapshot := must(s3.Catalog.GetProjectTasksSnapshot(ctx, proj.ID, 10))(t)
	foundInWindow := false
	for _, item := range snapshot.ListTasks {
		if item.ID == textTask.ID {
			foundInWindow = true
			if item.OutputNodeID == "" {
				t.Fatalf("promoted task missing output_node_id: %+v", item)
			}
		}
	}
	if !foundInWindow {
		t.Fatalf("retried older task %s missing from recent completed snapshot of 10 units", textTask.ID)
	}

	// Verify multi-line subtitle snapshot, dual-input derivations, and actual playable disk outputs.
	textDeriv := must(s3.Assets.GetAssetDerivation(ctx, settledText.OutputAssetID))(t)
	var textOut mediajob.VideoOverlayTextOutputParams
	mustOK(t, json.Unmarshal([]byte(textDeriv.ParamsJSON), &textOut))
	if textOut.ItemCount != 1 || !strings.Contains(textOut.PreviewText, "Line One") {
		t.Fatalf("retried multi-line subtitle derivation = %+v", textOut)
	}
	verifyOutputDiskMedia(t, s3, settledText.OutputAssetID, "video")

	muxDeriv := must(s3.Assets.GetAssetDerivation(ctx, settledMux.OutputAssetID))(t)
	if muxDeriv == nil || len(muxDeriv.Inputs) != 2 || muxDeriv.Inputs[1].Role != "audio" {
		t.Fatalf("retried mux derivation = %#v", muxDeriv)
	}
	verifyOutputDiskMedia(t, s3, settledMux.OutputAssetID, "video")

	wmDeriv := must(s3.Assets.GetAssetDerivation(ctx, settledWM.OutputAssetID))(t)
	if wmDeriv == nil || len(wmDeriv.Inputs) != 2 || wmDeriv.Inputs[1].Role != "watermark" {
		t.Fatalf("retried watermark derivation = %#v", wmDeriv)
	}
	verifyOutputDiskMedia(t, s3, settledWM.OutputAssetID, "video")
}
