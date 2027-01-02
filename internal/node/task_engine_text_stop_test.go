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

func TestTextStopOutcomes(t *testing.T) {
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
			result.Task.OutputAssetID != terminal.OutputAssetID {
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
			result.Task.ErrorCode != "empty_text_output" {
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
			len(result.Task.AllowedActions) != 0 {
			t.Fatalf("stop unchanged result = %#v", result)
		}
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "保留正文" || detail.CurrentAssetID != before.CurrentAssetID {
			t.Fatalf("unchanged stop mutated node = %#v", detail)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
			t.Fatalf("unchanged stop undo = %#v", state)
		}
		if err := generation.EnsureNodeWritable(f.ctx, f.store, target.ID); err != nil {
			t.Fatalf("stop did not unlock node: %v", err)
		}
		if late := f.catalog.AttachTextTaskStream(task.ID); late.Attached || late.Phase != generation.TextStreamPhaseClosed {
			t.Fatalf("late attach = %#v", late)
		}
		closed := waitStreamPhase(t, events, generation.TextStreamPhaseClosed)
		if closed.TaskID != task.ID || closed.TextDelta != "" || closed.ReasoningDelta != "" {
			t.Fatalf("closed event = %#v", closed)
		}
	})

	t.Run("cancelled_keeps_empty_node_unchanged", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_stop_empty_node")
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
		if result.Outcome != generation.StopTextCancelledUnchanged || result.Task.Status != generation.TaskStatusCancelled ||
			len(result.Task.AllowedActions) != 0 || result.Task.FinishedAt == 0 {
			t.Fatalf("stop empty node result = %#v", result)
		}
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "" || detail.CurrentAssetID != "" {
			t.Fatalf("stop on empty node persisted partial content: %#v", detail)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
			t.Fatalf("empty node stop pushed undo: %#v", state)
		}
		if err := generation.EnsureNodeWritable(f.ctx, f.store, target.ID); err != nil {
			t.Fatalf("stop did not unlock empty node: %v", err)
		}
		if late := f.catalog.AttachTextTaskStream(task.ID); late.Attached || late.Phase != generation.TextStreamPhaseClosed {
			t.Fatalf("late attach = %#v", late)
		}
		closed := waitStreamPhase(t, events, generation.TextStreamPhaseClosed)
		if closed.TaskID != task.ID {
			t.Fatalf("closed event = %#v", closed)
		}
	})

	t.Run("cancelled_keeps_non_empty_node_body_without_undo", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_stop_non_empty")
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
		var (
			mu       sync.Mutex
			recorded []platform.Change
		)
		unsubscribe := f.changes.Subscribe(func(change platform.Change) {
			mu.Lock()
			recorded = append(recorded, change)
			mu.Unlock()
		})
		defer unsubscribe()

		result, err := f.catalog.StopTextTask(f.ctx, task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if result.Outcome != generation.StopTextCancelledUnchanged ||
			result.Task.Status != generation.TaskStatusCancelled ||
			len(result.Task.AllowedActions) != 0 || result.Task.FinishedAt == 0 {
			t.Fatalf("stop non-empty result = %#v", result)
		}
		cancelled, err := f.catalog.GetTask(f.ctx, task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if cancelled.Status != generation.TaskStatusCancelled || len(cancelled.AllowedActions) != 0 {
			t.Fatalf("cancelled task = %#v", cancelled)
		}
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "旧剧本" || detail.CurrentAssetID != before.CurrentAssetID {
			t.Fatalf("stop mutated non-empty node = %#v", detail)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
			t.Fatalf("stop pushed undo: %#v", state)
		}
		if err := generation.EnsureNodeWritable(f.ctx, f.store, target.ID); err != nil {
			t.Fatalf("stop did not unlock node: %v", err)
		}
		if late := f.catalog.AttachTextTaskStream(task.ID); late.Attached || late.Phase != generation.TextStreamPhaseClosed {
			t.Fatalf("late attach = %#v", late)
		}
		closed := waitStreamPhase(t, events, generation.TextStreamPhaseClosed)
		if closed.TaskID != task.ID || closed.TextDelta != "" || closed.ReasoningDelta != "" {
			t.Fatalf("closed event = %#v", closed)
		}
		var sawTaskUpdated, sawProviderTasksChanged, sawNodeChanged bool
		mu.Lock()
		for _, change := range recorded {
			if change.Resource == platform.TaskResource && change.ID == task.ID && change.Kind == "updated" {
				sawTaskUpdated = true
			}
			if change.Resource == platform.ProviderResource && change.ID == provider.ID && change.Kind == "tasks_changed" {
				sawProviderTasksChanged = true
			}
			if change.Resource == platform.NodeResource && change.ID == target.ID {
				sawNodeChanged = true
			}
		}
		mu.Unlock()
		if !sawTaskUpdated || !sawProviderTasksChanged || sawNodeChanged {
			t.Fatalf("stop changes = task:%v provider:%v node:%v", sawTaskUpdated, sawProviderTasksChanged, sawNodeChanged)
		}

		repeated, err := f.catalog.StopTextTask(f.ctx, task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if repeated.Outcome != generation.StopTextAlreadyTerminal || repeated.Task.Status != generation.TaskStatusCancelled {
			t.Fatalf("repeated stop = %#v", repeated)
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

func TestTextStopLateSignalsAndWriteRetries(t *testing.T) {
	t.Parallel()

	for _, mode := range []string{"late_eof", "late_event_done", "cancel_error"} {
		mode := mode
		t.Run("late_"+mode+"_ignored", func(t *testing.T) {
			t.Parallel()
			protocol := newStopBarrierProtocol("stop_barrier_"+mode, mode)
			var releaseOnce sync.Once
			release := func() { releaseOnce.Do(func() { close(protocol.release) }) }
			defer release()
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
			if stopped.Outcome != generation.StopTextCancelledUnchanged ||
				stopped.Task.Status != generation.TaskStatusCancelled ||
				len(stopped.Task.AllowedActions) != 0 {
				t.Fatalf("stop = %#v", stopped)
			}
			repeated, err := f.catalog.StopTextTask(f.ctx, task.ID)
			if err != nil || repeated.Outcome != generation.StopTextAlreadyTerminal ||
				repeated.Task.Status != generation.TaskStatusCancelled {
				t.Fatalf("repeated stop = %#v, %v", repeated, err)
			}
			release()
			if err := f.catalog.Close(); err != nil {
				t.Fatal(err)
			}
			taskState, err := f.catalog.GetTask(f.ctx, task.ID)
			if err != nil {
				t.Fatal(err)
			}
			if taskState.Status != generation.TaskStatusCancelled || len(taskState.AllowedActions) != 0 {
				t.Fatalf("late %s changed task = %#v", mode, taskState)
			}
			detail, _ := f.nodes.GetNode(f.ctx, target.ID)
			if detail.TextBody != "原正文" || detail.CurrentAssetID != before.CurrentAssetID {
				t.Fatalf("late %s mutated node = %#v", mode, detail)
			}
			if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
				t.Fatalf("late %s pushed undo: %#v", mode, state)
			}
			if late := f.catalog.AttachTextTaskStream(task.ID); late.Attached || late.Phase != generation.TextStreamPhaseClosed {
				t.Fatalf("late %s snapshot = %#v", mode, late)
			}
			drained := drainStreamEvents(events)
			if len(drained) != 1 || drained[0].Phase != generation.TextStreamPhaseClosed ||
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
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "未完成正文"})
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
		if detail, _ := f.nodes.GetNode(f.ctx, target.ID); detail.TextBody != "原正文" || detail.CurrentAssetID != before.CurrentAssetID {
			t.Fatalf("retried stop mutated node = %#v", detail)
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
}

func TestTextStreamPauseForQuitSettlesStreaming(t *testing.T) {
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
}
