package node_test

import (
	"context"
	"errors"
	"fmt"
	"iter"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/undo"
)

func stopTestOptions(clock *manualAfter) generation.EngineOptions {
	return generation.EngineOptions{
		TextBatchInterval: 60 * time.Millisecond,
		After:             clock.After,
	}
}

func waitStreamPhase(t *testing.T, events <-chan generation.TextStreamEvent, phase generation.TextStreamPhase) generation.TextStreamEvent {
	t.Helper()
	for {
		select {
		case event := <-events:
			if event.Phase == phase {
				return event
			}
		case <-waitDeadline(t):
			t.Fatalf("timed out waiting for text stream phase %s", phase)
		}
	}
}

func drainStreamEvents(events <-chan generation.TextStreamEvent) []generation.TextStreamEvent {
	drained := []generation.TextStreamEvent{}
	for {
		select {
		case event := <-events:
			drained = append(drained, event)
		default:
			return drained
		}
	}
}

func assertTaskConflict(t *testing.T, name string, err error) {
	t.Helper()
	if !errors.Is(err, generation.ErrTaskStateConflict) {
		t.Fatalf("%s err = %v, want task_state_conflict", name, err)
	}
}

type stopBarrierProtocol struct {
	id           string
	delta        string
	mode         string
	deltaApplied chan struct{}
	release      chan struct{}
	applyOnce    sync.Once
}

func newStopBarrierProtocol(id, mode string) *stopBarrierProtocol {
	return &stopBarrierProtocol{
		id:           id,
		delta:        "生成正文",
		mode:         mode,
		deltaApplied: make(chan struct{}),
		release:      make(chan struct{}),
	}
}

func (protocol *stopBarrierProtocol) Spec() generation.LLMProtocolSpec {
	return generation.LLMProtocolSpec{ProtocolID: protocol.id, DisplayName: "Stop Barrier Text"}
}

func (protocol *stopBarrierProtocol) Stream(
	ctx context.Context,
	conn generation.Connection,
	request generation.LLMRequest,
) iter.Seq2[generation.StreamEvent, error] {
	_ = ctx
	_ = conn
	_ = request
	return func(yield func(generation.StreamEvent, error) bool) {
		if !yield(generation.StreamEvent{Kind: generation.EventTextDelta, Text: protocol.delta}, nil) {
			return
		}
		protocol.applyOnce.Do(func() { close(protocol.deltaApplied) })
		<-protocol.release
		switch protocol.mode {
		case "late_event_done":
			if !yield(generation.StreamEvent{Kind: generation.EventReasoningDelta, Reasoning: "迟到思考"}, nil) {
				return
			}
			yield(generation.StreamEvent{Kind: generation.EventDone, FinishReason: generation.FinishReasonStop}, nil)
		case "cancel_error":
			yield(generation.StreamEvent{}, context.Canceled)
		default:
		}
	}
}

func TestTextStopOutcomesAndKeepRestoreUndo(t *testing.T) {
	t.Parallel()

	t.Run("already_completed", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_stop_completed")
		clock := newManualAfter()
		f, undoService, _ := newScriptedTextFixture(t, protocol, stopTestOptions(clock))
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		_, _ = f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "旧剧本")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "新剧本"})
		protocol.finish(t, generation.FinishReasonStop)
		terminal := waitTaskTerminal(t, f, task.ID)
		if terminal.Status != generation.TaskStatusSucceeded || terminal.OutputAssetID == "" {
			t.Fatalf("terminal = %#v", terminal)
		}
		result, err := f.catalog.StopTextTask(f.ctx, task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if result.Outcome != generation.StopTextAlreadyCompleted || result.Task.Status != generation.TaskStatusSucceeded ||
			result.FrozenText != "" || result.Task.OutputAssetID != terminal.OutputAssetID {
			t.Fatalf("stop completed result = %#v", result)
		}
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "新剧本" {
			t.Fatalf("node body = %q", detail.TextBody)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 1 || state.NextKind != undo.KindTextBody {
			t.Fatalf("undo state = %#v", state)
		}
	})

	t.Run("already_terminal", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_stop_terminal")
		clock := newManualAfter()
		f, undoService, _ := newScriptedTextFixture(t, protocol, stopTestOptions(clock))
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		before, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "原正文")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		protocol.send(t, generation.StreamEvent{Kind: generation.EventReasoningDelta, Reasoning: "只有思考"})
		protocol.finish(t, generation.FinishReasonStop)
		terminal := waitTaskTerminal(t, f, task.ID)
		if terminal.Status != generation.TaskStatusFailed || terminal.ErrorCode != "empty_text_output" {
			t.Fatalf("terminal = %#v", terminal)
		}
		result, err := f.catalog.StopTextTask(f.ctx, task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if result.Outcome != generation.StopTextAlreadyTerminal || result.Task.Status != generation.TaskStatusFailed ||
			result.Task.ErrorCode != "empty_text_output" || result.FrozenText != "" {
			t.Fatalf("stop terminal result = %#v", result)
		}
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "原正文" || detail.CurrentAssetID != before.CurrentAssetID {
			t.Fatalf("failed terminal mutated node = %#v", detail)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
			t.Fatalf("failed terminal undo = %#v", state)
		}
	})

	t.Run("cancelled_unchanged", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_stop_unchanged")
		clock := newManualAfter()
		f, undoService, events := newScriptedTextFixture(t, protocol, stopTestOptions(clock))
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		before, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "保留正文")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		protocol.send(t, generation.StreamEvent{Kind: generation.EventReasoningDelta, Reasoning: "思考过程"})
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: " \n\t "})
		result, err := f.catalog.StopTextTask(f.ctx, task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if result.Outcome != generation.StopTextCancelledUnchanged || result.Task.Status != generation.TaskStatusCancelled ||
			len(result.Task.AllowedActions) != 0 || result.FrozenText != "" {
			t.Fatalf("stop unchanged result = %#v", result)
		}
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "保留正文" || detail.CurrentAssetID != before.CurrentAssetID {
			t.Fatalf("unchanged stop mutated node = %#v", detail)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
			t.Fatalf("unchanged stop undo = %#v", state)
		}
		if late := f.catalog.AttachTextTaskStream(task.ID); late.Attached || late.Phase != generation.TextStreamPhaseClosed {
			t.Fatalf("late attach = %#v", late)
		}
		closed := waitStreamPhase(t, events, generation.TextStreamPhaseClosed)
		if closed.TaskID != task.ID || closed.TextDelta != "" || closed.ReasoningDelta != "" {
			t.Fatalf("closed event = %#v", closed)
		}
	})

	t.Run("cancelled_saved_partial_on_empty_node", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_stop_partial")
		clock := newManualAfter()
		f, undoService, events := newScriptedTextFixture(t, protocol, stopTestOptions(clock))
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		protocol.send(t, generation.StreamEvent{Kind: generation.EventReasoningDelta, Reasoning: "思考"})
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "半截正文"})
		result, err := f.catalog.StopTextTask(f.ctx, task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if result.Outcome != generation.StopTextCancelledSavedPart || result.Task.Status != generation.TaskStatusCancelled ||
			len(result.Task.AllowedActions) != 0 || result.FrozenText != "" {
			t.Fatalf("stop partial result = %#v", result)
		}
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "半截正文" || detail.CurrentAssetID == "" {
			t.Fatalf("partial stop node = %#v", detail)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
			t.Fatalf("empty node partial stop pushed undo: %#v", state)
		}
		if late := f.catalog.AttachTextTaskStream(task.ID); late.Attached || late.Phase != generation.TextStreamPhaseClosed {
			t.Fatalf("late attach = %#v", late)
		}
		closed := waitStreamPhase(t, events, generation.TextStreamPhaseClosed)
		if closed.TaskID != task.ID {
			t.Fatalf("closed event = %#v", closed)
		}
	})

	t.Run("awaiting_decision_keep_overwrites_and_undo_restores_original", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_stop_keep")
		clock := newManualAfter()
		f, undoService, events := newScriptedTextFixture(t, protocol, stopTestOptions(clock))
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		before, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "旧剧本")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		protocol.send(t, generation.StreamEvent{Kind: generation.EventReasoningDelta, Reasoning: "思考"})
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "新"})
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "剧本"})
		result, err := f.catalog.StopTextTask(f.ctx, task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if result.Outcome != generation.StopTextAwaitingDecision || result.FrozenText != "新剧本" ||
			result.Task.Status != generation.TaskStatusRunning || len(result.Task.AllowedActions) != 1 ||
			result.Task.AllowedActions[0] != generation.TaskActionStop {
			t.Fatalf("stop awaiting result = %#v", result)
		}
		running, err := f.catalog.GetTask(f.ctx, task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if running.Status != generation.TaskStatusRunning || len(running.AllowedActions) != 1 ||
			running.AllowedActions[0] != generation.TaskActionStop {
			t.Fatalf("running task = %#v", running)
		}
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "旧剧本" || detail.CurrentAssetID != before.CurrentAssetID {
			t.Fatalf("awaiting decision mutated node = %#v", detail)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
			t.Fatalf("awaiting decision pushed undo: %#v", state)
		}
		snapshot := f.catalog.AttachTextTaskStream(task.ID)
		if !snapshot.Attached || snapshot.Phase != generation.TextStreamPhaseAwaitingDecision ||
			snapshot.FrozenText != "新剧本" || snapshot.Reasoning != "" || snapshot.SnapshotSeq != 1 {
			t.Fatalf("awaiting snapshot = %#v", snapshot)
		}
		awaiting := waitStreamPhase(t, events, generation.TextStreamPhaseAwaitingDecision)
		if awaiting.TaskID != task.ID || awaiting.Seq != 1 || awaiting.TextDelta != "" || awaiting.ReasoningDelta != "" {
			t.Fatalf("awaiting event = %#v", awaiting)
		}

		repeated, err := f.catalog.StopTextTask(f.ctx, task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if repeated.Outcome != generation.StopTextAwaitingDecision || repeated.FrozenText != "新剧本" ||
			repeated.Task.Status != generation.TaskStatusRunning {
			t.Fatalf("repeated stop = %#v", repeated)
		}
		if again := f.catalog.AttachTextTaskStream(task.ID); !again.Attached || again.SnapshotSeq != 1 || again.FrozenText != "新剧本" {
			t.Fatalf("repeated stop changed snapshot = %#v", again)
		}
		if _, err := f.catalog.AbandonTask(f.ctx, task.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("abandon in awaiting_decision err = %v", err)
		}
		if _, err := f.catalog.CancelTask(f.ctx, task.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("cancel in awaiting_decision err = %v", err)
		}
		if _, err := f.catalog.RefreshTask(f.ctx, task.ID); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("refresh in awaiting_decision err = %v", err)
		}
		if _, err := f.catalog.ResolveStoppedTextTask(f.ctx, task.ID, generation.StoppedTextDecision("discard")); err == nil {
			t.Fatal("invalid decision succeeded")
		} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "invalid_decision" {
			t.Fatalf("invalid decision err = %v", err)
		}
		if current, _ := f.nodes.GetNode(f.ctx, target.ID); current.TextBody != "旧剧本" {
			t.Fatalf("rejected controls mutated node = %#v", current)
		}

		summary, err := f.catalog.ResolveStoppedTextTask(f.ctx, task.ID, generation.StoppedTextDecisionKeep)
		if err != nil {
			t.Fatal(err)
		}
		if summary.Status != generation.TaskStatusCancelled || len(summary.AllowedActions) != 0 || summary.FinishedAt == 0 {
			t.Fatalf("resolved keep summary = %#v", summary)
		}
		kept, _ := f.nodes.GetNode(f.ctx, target.ID)
		if kept.TextBody != "新剧本" || kept.CurrentAssetID == "" {
			t.Fatalf("keep node = %#v", kept)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 1 || state.NextKind != undo.KindTextBody {
			t.Fatalf("keep undo state = %#v", state)
		}
		if late := f.catalog.AttachTextTaskStream(task.ID); late.Attached || late.Phase != generation.TextStreamPhaseClosed {
			t.Fatalf("late attach after keep = %#v", late)
		}
		closed := waitStreamPhase(t, events, generation.TextStreamPhaseClosed)
		if closed.TaskID != task.ID {
			t.Fatalf("closed event = %#v", closed)
		}
		if _, err := f.catalog.ResolveStoppedTextTask(f.ctx, task.ID, generation.StoppedTextDecisionRestore); !errors.Is(err, generation.ErrTaskStateConflict) {
			t.Fatalf("second resolve err = %v", err)
		}
		undone, err := undoService.Undo(f.ctx, "project")
		if err != nil || !undone.Applied || undone.Kind != undo.KindTextBody || undone.TargetNodeID != target.ID {
			t.Fatalf("undo keep = %#v, %v", undone, err)
		}
		restored, _ := f.nodes.GetNode(f.ctx, target.ID)
		if restored.TextBody != "旧剧本" || restored.CurrentAssetID != before.CurrentAssetID {
			t.Fatalf("restored node = %#v", restored)
		}
	})

	t.Run("awaiting_decision_restore_keeps_original_without_undo", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_stop_restore")
		clock := newManualAfter()
		f, undoService, events := newScriptedTextFixture(t, protocol, stopTestOptions(clock))
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		before, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "旧剧本")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "新剧本"})
		stopped, err := f.catalog.StopTextTask(f.ctx, task.ID)
		if err != nil || stopped.Outcome != generation.StopTextAwaitingDecision || stopped.FrozenText != "新剧本" {
			t.Fatalf("stop = %#v, %v", stopped, err)
		}
		summary, err := f.catalog.ResolveStoppedTextTask(f.ctx, task.ID, generation.StoppedTextDecisionRestore)
		if err != nil {
			t.Fatal(err)
		}
		if summary.Status != generation.TaskStatusCancelled || len(summary.AllowedActions) != 0 || summary.FinishedAt == 0 {
			t.Fatalf("restore summary = %#v", summary)
		}
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "旧剧本" || detail.CurrentAssetID != before.CurrentAssetID {
			t.Fatalf("restore mutated node = %#v", detail)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
			t.Fatalf("restore pushed undo: %#v", state)
		}
		if late := f.catalog.AttachTextTaskStream(task.ID); late.Attached || late.Phase != generation.TextStreamPhaseClosed {
			t.Fatalf("late attach after restore = %#v", late)
		}
		closed := waitStreamPhase(t, events, generation.TextStreamPhaseClosed)
		if closed.TaskID != task.ID {
			t.Fatalf("closed event = %#v", closed)
		}
	})

	t.Run("non_text_or_unknown_rejected", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_stop_conflict")
		clock := newManualAfter()
		f, _, _ := newScriptedTextFixture(t, protocol, stopTestOptions(clock))
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
			) VALUES('media-running','project','media-node','image','running','p','m','text-to-image',1,1)`,
		}}); err != nil {
			t.Fatal(err)
		}
		_, err := f.catalog.StopTextTask(f.ctx, "media-running")
		assertTaskConflict(t, "non-text stop", err)
		if _, err := f.catalog.StopTextTask(f.ctx, "missing-task"); !errors.Is(err, generation.ErrTaskNotFound) {
			t.Fatalf("missing stop err = %v", err)
		}
	})
}

func TestTextStopAwaitingDecisionLateSignalsAndWriteRetries(t *testing.T) {
	t.Parallel()

	for _, mode := range []string{"late_eof", "late_event_done", "cancel_error"} {
		mode := mode
		t.Run("late_"+mode+"_ignored", func(t *testing.T) {
			t.Parallel()
			protocol := newStopBarrierProtocol("stop_barrier_"+mode, mode)
			clock := newManualAfter()
			f, undoService, events := newScriptedTextFixture(t, protocol, stopTestOptions(clock))
			provider, modelID := createScriptedTextProvider(t, f, protocol.id)
			target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
			before, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "原正文")
			saveScriptedTextConfig(t, f, target.ID, provider, modelID)
			task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
			if err != nil {
				t.Fatal(err)
			}
			select {
			case <-protocol.deltaApplied:
			case <-waitDeadline(t):
				t.Fatal("timed out waiting for initial delta")
			}
			stopped, err := f.catalog.StopTextTask(f.ctx, task.ID)
			if err != nil {
				t.Fatal(err)
			}
			if stopped.Outcome != generation.StopTextAwaitingDecision || stopped.FrozenText != "生成正文" {
				t.Fatalf("stop = %#v", stopped)
			}
			repeated, err := f.catalog.StopTextTask(f.ctx, task.ID)
			if err != nil || repeated.Outcome != generation.StopTextAwaitingDecision || repeated.FrozenText != "生成正文" {
				t.Fatalf("repeated stop = %#v, %v", repeated, err)
			}
			close(protocol.release)
			if err := f.catalog.Close(); err != nil {
				t.Fatal(err)
			}
			taskState, err := f.catalog.GetTask(f.ctx, task.ID)
			if err != nil {
				t.Fatal(err)
			}
			if taskState.Status != generation.TaskStatusRunning || len(taskState.AllowedActions) != 1 ||
				taskState.AllowedActions[0] != generation.TaskActionStop {
				t.Fatalf("late %s changed task = %#v", mode, taskState)
			}
			detail, _ := f.nodes.GetNode(f.ctx, target.ID)
			if detail.TextBody != "原正文" || detail.CurrentAssetID != before.CurrentAssetID {
				t.Fatalf("late %s mutated node = %#v", mode, detail)
			}
			if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
				t.Fatalf("late %s pushed undo: %#v", mode, state)
			}
			snapshot := f.catalog.AttachTextTaskStream(task.ID)
			if !snapshot.Attached || snapshot.Phase != generation.TextStreamPhaseAwaitingDecision ||
				snapshot.FrozenText != "生成正文" || snapshot.Reasoning != "" {
				t.Fatalf("late %s snapshot = %#v", mode, snapshot)
			}
			drained := drainStreamEvents(events)
			if len(drained) != 1 || drained[0].Phase != generation.TextStreamPhaseAwaitingDecision ||
				drained[0].TaskID != task.ID {
				t.Fatalf("late %s events = %#v", mode, drained)
			}
		})
	}

	t.Run("stop_write_failure_keeps_session_open_for_retry", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_stop_write_retry")
		clock := newManualAfter()
		f, undoService, events := newScriptedTextFixture(t, protocol, stopTestOptions(clock))
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		before, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "原正文")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		protocol.send(t, generation.StreamEvent{Kind: generation.EventReasoningDelta, Reasoning: "只有思考"})
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: fmt.Sprintf(`CREATE TRIGGER reject_stop_update BEFORE UPDATE ON generation_tasks
				WHEN OLD.id='%s' BEGIN SELECT RAISE(ABORT,'inject stop failure'); END`, task.ID),
		}}); err != nil {
			t.Fatal(err)
		}
		if result, err := f.catalog.StopTextTask(f.ctx, task.ID); err == nil || !strings.Contains(err.Error(), "inject stop failure") {
			t.Fatalf("stop with write failure = %#v, %v", result, err)
		}
		still := f.catalog.AttachTextTaskStream(task.ID)
		if !still.Attached || still.Phase != generation.TextStreamPhaseStreaming {
			t.Fatalf("write failure closed or detached session = %#v", still)
		}
		if taskState, _ := f.catalog.GetTask(f.ctx, task.ID); taskState.Status != generation.TaskStatusRunning {
			t.Fatalf("write failure changed task = %#v", taskState)
		}
		if detail, _ := f.nodes.GetNode(f.ctx, target.ID); detail.TextBody != "原正文" || detail.CurrentAssetID != before.CurrentAssetID {
			t.Fatalf("write failure mutated node = %#v", detail)
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{SQL: `DROP TRIGGER reject_stop_update`}}); err != nil {
			t.Fatal(err)
		}
		result, err := f.catalog.StopTextTask(f.ctx, task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if result.Outcome != generation.StopTextCancelledUnchanged || result.Task.Status != generation.TaskStatusCancelled {
			t.Fatalf("retried stop = %#v", result)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
			t.Fatalf("retried stop undo = %#v", state)
		}
		if late := f.catalog.AttachTextTaskStream(task.ID); late.Attached || late.Phase != generation.TextStreamPhaseClosed {
			t.Fatalf("late attach after retry = %#v", late)
		}
		closed := waitStreamPhase(t, events, generation.TextStreamPhaseClosed)
		if closed.TaskID != task.ID {
			t.Fatalf("closed event = %#v", closed)
		}
	})

	t.Run("resolve_write_failure_retry_keeps_awaiting_decision", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_resolve_retry")
		clock := newManualAfter()
		f, undoService, events := newScriptedTextFixture(t, protocol, stopTestOptions(clock))
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		before, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "旧剧本")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "新剧本"})
		stopped, err := f.catalog.StopTextTask(f.ctx, task.ID)
		if err != nil || stopped.Outcome != generation.StopTextAwaitingDecision || stopped.FrozenText != "新剧本" {
			t.Fatalf("stop = %#v, %v", stopped, err)
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
			SQL: fmt.Sprintf(`CREATE TRIGGER reject_resolve_update BEFORE UPDATE ON generation_tasks
				WHEN OLD.id='%s' BEGIN SELECT RAISE(ABORT,'inject resolve failure'); END`, task.ID),
		}}); err != nil {
			t.Fatal(err)
		}
		if summary, err := f.catalog.ResolveStoppedTextTask(f.ctx, task.ID, generation.StoppedTextDecisionKeep); err == nil || !strings.Contains(err.Error(), "inject resolve failure") {
			t.Fatalf("resolve with write failure = %#v, %v", summary, err)
		}
		if taskState, _ := f.catalog.GetTask(f.ctx, task.ID); taskState.Status != generation.TaskStatusRunning || len(taskState.AllowedActions) != 1 ||
			taskState.AllowedActions[0] != generation.TaskActionStop {
			t.Fatalf("failed resolve changed task = %#v", taskState)
		}
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "旧剧本" || detail.CurrentAssetID != before.CurrentAssetID {
			t.Fatalf("failed resolve mutated node = %#v", detail)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
			t.Fatalf("failed resolve pushed undo: %#v", state)
		}
		still := f.catalog.AttachTextTaskStream(task.ID)
		if !still.Attached || still.Phase != generation.TextStreamPhaseAwaitingDecision || still.FrozenText != "新剧本" {
			t.Fatalf("failed resolve closed session = %#v", still)
		}
		repeated, err := f.catalog.StopTextTask(f.ctx, task.ID)
		if err != nil || repeated.Outcome != generation.StopTextAwaitingDecision || repeated.FrozenText != "新剧本" {
			t.Fatalf("repeated stop after failed resolve = %#v, %v", repeated, err)
		}
		if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{SQL: `DROP TRIGGER reject_resolve_update`}}); err != nil {
			t.Fatal(err)
		}
		summary, err := f.catalog.ResolveStoppedTextTask(f.ctx, task.ID, generation.StoppedTextDecisionKeep)
		if err != nil {
			t.Fatal(err)
		}
		if summary.Status != generation.TaskStatusCancelled {
			t.Fatalf("retried resolve summary = %#v", summary)
		}
		kept, _ := f.nodes.GetNode(f.ctx, target.ID)
		if kept.TextBody != "新剧本" || kept.CurrentAssetID == "" {
			t.Fatalf("retried resolve node = %#v", kept)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 1 || state.NextKind != undo.KindTextBody {
			t.Fatalf("retried resolve undo = %#v", state)
		}
		if late := f.catalog.AttachTextTaskStream(task.ID); late.Attached || late.Phase != generation.TextStreamPhaseClosed {
			t.Fatalf("late attach after retried resolve = %#v", late)
		}
		closed := waitStreamPhase(t, events, generation.TextStreamPhaseClosed)
		if closed.TaskID != task.ID {
			t.Fatalf("closed event = %#v", closed)
		}
	})
}

func TestTextStreamPauseForQuitSettlesStreamingAndAwaitingDecision(t *testing.T) {
	t.Parallel()

	t.Run("streaming_task", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_quit_streaming")
		clock := newManualAfter()
		f, undoService, events := newScriptedTextFixture(t, protocol, stopTestOptions(clock))
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		before, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "原正文")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "未完成"})
		if err := f.catalog.PauseForQuit(f.ctx, time.Second); err != nil {
			t.Fatal(err)
		}
		summary, err := f.catalog.GetTask(f.ctx, task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if summary.Status != generation.TaskStatusFailed || summary.ErrorCode != "text_stream_interrupted" ||
			len(summary.AllowedActions) != 1 || summary.AllowedActions[0] != generation.TaskActionRetry || summary.FinishedAt == 0 {
			t.Fatalf("quit summary = %#v", summary)
		}
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "原正文" || detail.CurrentAssetID != before.CurrentAssetID {
			t.Fatalf("quit mutated node = %#v", detail)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
			t.Fatalf("quit pushed undo: %#v", state)
		}
		if err := generation.EnsureNodeWritable(f.ctx, f.store, target.ID); err != nil {
			t.Fatalf("quit did not unlock node: %v", err)
		}
		if late := f.catalog.AttachTextTaskStream(task.ID); late.Attached || late.Phase != generation.TextStreamPhaseClosed {
			t.Fatalf("late attach after quit = %#v", late)
		}
		closed := waitStreamPhase(t, events, generation.TextStreamPhaseClosed)
		if closed.TaskID != task.ID {
			t.Fatalf("closed event = %#v", closed)
		}
		f.catalog.ResumeFromQuit()
		if after, _ := f.catalog.GetTask(f.ctx, task.ID); after.Status != generation.TaskStatusFailed {
			t.Fatalf("resume changed task = %#v", after)
		}
	})

	t.Run("awaiting_decision_task", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_quit_awaiting")
		clock := newManualAfter()
		f, undoService, events := newScriptedTextFixture(t, protocol, stopTestOptions(clock))
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		before, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "原正文")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "新正文"})
		stopped, err := f.catalog.StopTextTask(f.ctx, task.ID)
		if err != nil || stopped.Outcome != generation.StopTextAwaitingDecision {
			t.Fatalf("stop = %#v, %v", stopped, err)
		}
		if err := f.catalog.PauseForQuit(f.ctx, time.Second); err != nil {
			t.Fatal(err)
		}
		summary, err := f.catalog.GetTask(f.ctx, task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if summary.Status != generation.TaskStatusFailed || summary.ErrorCode != "text_stream_interrupted" {
			t.Fatalf("quit summary = %#v", summary)
		}
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "原正文" || detail.CurrentAssetID != before.CurrentAssetID {
			t.Fatalf("quit mutated node = %#v", detail)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
			t.Fatalf("quit pushed undo: %#v", state)
		}
		if late := f.catalog.AttachTextTaskStream(task.ID); late.Attached || late.Phase != generation.TextStreamPhaseClosed {
			t.Fatalf("late attach after quit = %#v", late)
		}
		closed := waitStreamPhase(t, events, generation.TextStreamPhaseClosed)
		if closed.TaskID != task.ID {
			t.Fatalf("closed event = %#v", closed)
		}
		f.catalog.ResumeFromQuit()
	})
}
