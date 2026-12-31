package node_test

import (
	"context"
	"iter"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

type textProtocolStep struct {
	event generation.StreamEvent
	err   error
	ack   chan struct{}
	close bool
}

type scriptedTextProtocol struct {
	id       string
	steps    chan textProtocolStep
	started  chan struct{}
	requests chan generation.LLMRequest
	once     sync.Once
}

func newScriptedTextProtocol(id string) *scriptedTextProtocol {
	return &scriptedTextProtocol{
		id:       id,
		steps:    make(chan textProtocolStep),
		started:  make(chan struct{}),
		requests: make(chan generation.LLMRequest, 8),
	}
}

func (protocol *scriptedTextProtocol) Spec() generation.LLMProtocolSpec {
	return generation.LLMProtocolSpec{ProtocolID: protocol.id, DisplayName: "Scripted Text"}
}

func (protocol *scriptedTextProtocol) Stream(
	ctx context.Context,
	conn generation.Connection,
	request generation.LLMRequest,
) iter.Seq2[generation.StreamEvent, error] {
	_ = conn
	return func(yield func(generation.StreamEvent, error) bool) {
		select {
		case protocol.requests <- request:
		default:
		}
		protocol.once.Do(func() { close(protocol.started) })
		for {
			select {
			case <-ctx.Done():
				return
			case step, ok := <-protocol.steps:
				if !ok || step.close {
					return
				}
				if step.err != nil {
					yield(generation.StreamEvent{}, step.err)
					return
				}
				if !yield(step.event, nil) {
					return
				}
				if step.ack != nil {
					step.ack <- struct{}{}
				}
			}
		}
	}
}

func (protocol *scriptedTextProtocol) send(t *testing.T, event generation.StreamEvent) {
	t.Helper()
	ack := make(chan struct{}, 1)
	select {
	case protocol.steps <- textProtocolStep{event: event, ack: ack}:
	case <-waitDeadline(t):
		t.Fatal("timed out sending stream event")
	}
	select {
	case <-ack:
	case <-waitDeadline(t):
		t.Fatal("timed out waiting for stream event acknowledgement")
	}
}

func (protocol *scriptedTextProtocol) finish(t *testing.T, reason generation.FinishReason) {
	t.Helper()
	select {
	case protocol.steps <- textProtocolStep{event: generation.StreamEvent{Kind: generation.EventDone, FinishReason: reason}}:
	case <-waitDeadline(t):
		t.Fatal("timed out finishing stream")
	}
}

func (protocol *scriptedTextProtocol) fail(t *testing.T, err error) {
	t.Helper()
	select {
	case protocol.steps <- textProtocolStep{err: err}:
	case <-waitDeadline(t):
		t.Fatal("timed out failing stream")
	}
}

func (protocol *scriptedTextProtocol) eof(t *testing.T) {
	t.Helper()
	select {
	case protocol.steps <- textProtocolStep{close: true}:
	case <-waitDeadline(t):
		t.Fatal("timed out closing stream")
	}
}

type manualAfter struct {
	mu        sync.Mutex
	chans     []chan time.Time
	requested chan time.Duration
}

func newManualAfter() *manualAfter {
	return &manualAfter{requested: make(chan time.Duration, 32)}
}

func (clock *manualAfter) After(duration time.Duration) <-chan time.Time {
	ch := make(chan time.Time, 1)
	clock.mu.Lock()
	clock.chans = append(clock.chans, ch)
	clock.mu.Unlock()
	select {
	case clock.requested <- duration:
	default:
	}
	return ch
}

func (clock *manualAfter) pendingCount() int {
	clock.mu.Lock()
	defer clock.mu.Unlock()
	return len(clock.chans)
}

func (clock *manualAfter) fireNext(t *testing.T) {
	t.Helper()
	clock.mu.Lock()
	if len(clock.chans) == 0 {
		clock.mu.Unlock()
		t.Fatal("no flush timer scheduled")
	}
	ch := clock.chans[0]
	clock.chans = clock.chans[1:]
	clock.mu.Unlock()
	ch <- time.Now()
}

func newScriptedTextFixture(
	t *testing.T,
	protocol generation.LLMProtocol,
	options generation.EngineOptions,
) (*taskEngineFixture, *undo.Service, chan generation.TextStreamEvent) {
	t.Helper()
	ctx := context.Background()
	store := testkit.OpenStore(t, allNodeMigrations()...)
	media := testkit.NewMediaServer(t)
	changes := testkit.NewChanges(t)
	assets := asset.New(store, changes, media)
	catalog := generation.New(store, changes, t.TempDir())
	if err := catalog.Registry().RegisterLLMProtocol(protocol); err != nil {
		t.Fatal(err)
	}
	if err := catalog.Registry().Freeze(); err != nil {
		t.Fatal(err)
	}
	if err := catalog.LoadProviders(); err != nil {
		t.Fatal(err)
	}
	nodes := node.New(store, assets, changes, catalog)
	projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
	published := make(chan generation.TextStreamEvent, 128)
	if options.Hooks == nil {
		options.Hooks = &generation.EngineTestHooks{}
	}
	previousHook := options.Hooks.OnStreamBatchPublished
	options.Hooks.OnStreamBatchPublished = func(event generation.TextStreamEvent) {
		if previousHook != nil {
			previousHook(event)
		}
		published <- event
	}
	catalog.AttachAssets(assets)
	outcomeBuilder := node.NewOutcomeStatementBuilder(nodes)
	catalog.AttachOutcomeStatementBuilder(outcomeBuilder)
	catalog.AttachRetryNodeVerifier(outcomeBuilder)
	catalog.AttachLiveNodeLister(outcomeBuilder)
	assets.RegisterUsageChecker(nodes)
	assets.RegisterUsageChecker(catalog)
	undoService := undo.New(projects, nodes, assets, catalog, changes)
	catalog.AttachTextOverwriteCoordinator(undoService)
	if err := catalog.Start(ctx, options); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = catalog.Close() })
	return &taskEngineFixture{
		ctx: ctx, store: store, changes: changes, media: media,
		assets: assets, nodes: nodes, catalog: catalog, projects: projects,
	}, undoService, published
}

func createScriptedTextProvider(t *testing.T, f *taskEngineFixture, protocolID string) (generation.ProviderSummary, string) {
	t.Helper()
	modelID := "scripted-model"
	vision := true
	reasoning := true
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name:    "scripted-provider",
		BaseURL: "http://127.0.0.1:1",
		APIKey:  "scripted-key",
		Models: []generation.ProviderModelInput{{
			ModelID: modelID, NodeKind: generation.NodeKindText,
			Source: generation.ModelSourceManual, Enabled: true,
			Binding: "llm/" + protocolID,
			Text:    &generation.TextModelInput{Overrides: &generation.TextOverrides{Vision: &vision, Reasoning: &reasoning}},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return provider, modelID
}

func saveScriptedTextConfig(t *testing.T, f *taskEngineFixture, nodeID string, provider generation.ProviderSummary, modelID string) {
	t.Helper()
	savePromptConfig(t, f, nodeID, provider.ID, modelID, "script", nil, []generation.PromptToken{promptTextToken("生成旁白")})
}

func waitStarted(t *testing.T, protocol *scriptedTextProtocol) {
	t.Helper()
	select {
	case <-protocol.started:
	case <-waitDeadline(t):
		t.Fatal("timed out waiting for stream start")
	}
}

func nextStreamEvent(t *testing.T, events <-chan generation.TextStreamEvent) generation.TextStreamEvent {
	t.Helper()
	select {
	case event := <-events:
		return event
	case <-waitDeadline(t):
		t.Fatal("timed out waiting for textStream event")
		return generation.TextStreamEvent{}
	}
}

func waitTaskTerminal(t *testing.T, f *taskEngineFixture, taskID string) generation.TaskSummary {
	t.Helper()
	return waitForTask(t, f.catalog, taskID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
}

func TestTextStreamBatchSeqAndAttachInterleavings(t *testing.T) {
	t.Parallel()
	t.Run("mid_throttle_attach_keepalive_and_terminal_flush", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_mid")
		clock := newManualAfter()
		f, _, events := newScriptedTextFixture(t, protocol, generation.EngineOptions{
			TextBatchInterval: 60 * time.Millisecond,
			After:             clock.After,
		})
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		_, _ = f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "旧正文")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		revisionBefore := f.changes.CurrentRevision()

		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "你"})
		select {
		case duration := <-clock.requested:
			if duration != 60*time.Millisecond {
				t.Fatalf("flush interval = %s, want 60ms", duration)
			}
		case <-waitDeadline(t):
			t.Fatal("missing flush timer request")
		}
		mid := f.catalog.AttachTextTaskStream(task.ID)
		if !mid.Attached || mid.Phase != generation.TextStreamPhaseStreaming || mid.SnapshotSeq != 0 ||
			mid.Text != "" || mid.Reasoning != "" || mid.StartedAt == 0 || mid.TaskID != task.ID || mid.NodeID != target.ID {
			t.Fatalf("mid throttle snapshot = %#v", mid)
		}
		clock.fireNext(t)
		first := nextStreamEvent(t, events)
		if first.Seq != 1 || first.TextDelta != "你" || first.ReasoningDelta != "" ||
			first.Phase != generation.TextStreamPhaseStreaming || first.TaskID != task.ID ||
			first.ProjectID != "project" || first.NodeID != target.ID {
			t.Fatalf("first batch = %#v", first)
		}
		if got := f.changes.CurrentRevision(); got != revisionBefore {
			t.Fatalf("textStream batch bumped revision %d -> %d", revisionBefore, got)
		}
		afterFirst := f.catalog.AttachTextTaskStream(task.ID)
		if !afterFirst.Attached || afterFirst.SnapshotSeq != 1 || afterFirst.Text != "你" || afterFirst.Reasoning != "" {
			t.Fatalf("snapshot after first batch = %#v", afterFirst)
		}

		protocol.send(t, generation.StreamEvent{Kind: generation.EventKeepalive})
		if pending := clock.pendingCount(); pending != 0 {
			t.Fatalf("keepalive scheduled %d flush timers", pending)
		}
		if got := f.catalog.AttachTextTaskStream(task.ID); !got.Attached || got.SnapshotSeq != 1 || got.Text != "你" {
			t.Fatalf("snapshot after keepalive = %#v", got)
		}

		protocol.send(t, generation.StreamEvent{Kind: generation.EventReasoningDelta, Reasoning: "思"})
		clock.fireNext(t)
		second := nextStreamEvent(t, events)
		if second.Seq != 2 || second.TextDelta != "" || second.ReasoningDelta != "思" ||
			second.Phase != generation.TextStreamPhaseStreaming {
			t.Fatalf("second batch = %#v", second)
		}
		afterSecond := f.catalog.AttachTextTaskStream(task.ID)
		if !afterSecond.Attached || afterSecond.SnapshotSeq != 2 || afterSecond.Text != "你" || afterSecond.Reasoning != "思" {
			t.Fatalf("snapshot after second batch = %#v", afterSecond)
		}

		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "好"})
		protocol.send(t, generation.StreamEvent{Kind: generation.EventReasoningDelta, Reasoning: "考"})
		protocol.finish(t, generation.FinishReasonStop)
		terminal := waitTaskTerminal(t, f, task.ID)
		if terminal.Status != generation.TaskStatusSucceeded || terminal.OutputAssetID == "" {
			t.Fatalf("terminal = %#v", terminal)
		}
		third := nextStreamEvent(t, events)
		if third.Seq != 3 || third.TextDelta != "好" || third.ReasoningDelta != "考" ||
			third.Phase != generation.TextStreamPhaseStreaming {
			t.Fatalf("terminal-adjacent batch = %#v", third)
		}
		closed := nextStreamEvent(t, events)
		if closed.Seq != 4 || closed.Phase != generation.TextStreamPhaseClosed ||
			closed.TextDelta != "" || closed.ReasoningDelta != "" {
			t.Fatalf("closed event = %#v", closed)
		}
		if late := f.catalog.AttachTextTaskStream(task.ID); late.Attached || late.Phase != generation.TextStreamPhaseClosed {
			t.Fatalf("late snapshot = %#v", late)
		}
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "你好" || detail.CurrentAssetID != terminal.OutputAssetID {
			t.Fatalf("final node = %#v", detail)
		}
	})

	t.Run("pending_batch_adjacent_to_terminal", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_adjacent")
		clock := newManualAfter()
		f, _, events := newScriptedTextFixture(t, protocol, generation.EngineOptions{
			TextBatchInterval: 60 * time.Millisecond,
			After:             clock.After,
		})
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "尾"})
		if clock.pendingCount() != 1 {
			t.Fatalf("pending flush timers = %d", clock.pendingCount())
		}
		protocol.finish(t, generation.FinishReasonStop)
		terminal := waitTaskTerminal(t, f, task.ID)
		if terminal.Status != generation.TaskStatusSucceeded {
			t.Fatalf("terminal = %#v", terminal)
		}
		first := nextStreamEvent(t, events)
		second := nextStreamEvent(t, events)
		if first.Seq != 1 || first.TextDelta != "尾" || first.Phase != generation.TextStreamPhaseStreaming ||
			second.Seq != 2 || second.Phase != generation.TextStreamPhaseClosed {
			t.Fatalf("adjacent events = %#v / %#v", first, second)
		}
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "尾" {
			t.Fatalf("body = %#v", detail)
		}
	})

	t.Run("late_snapshot_after_terminal", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_late")
		clock := newManualAfter()
		f, _, events := newScriptedTextFixture(t, protocol, generation.EngineOptions{
			TextBatchInterval: 60 * time.Millisecond,
			After:             clock.After,
		})
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		_, _ = f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "旧正文")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "新正文"})
		protocol.finish(t, generation.FinishReasonStop)
		terminal := waitTaskTerminal(t, f, task.ID)
		if terminal.Status != generation.TaskStatusSucceeded {
			t.Fatalf("terminal = %#v", terminal)
		}
		first := nextStreamEvent(t, events)
		second := nextStreamEvent(t, events)
		if first.Seq != 1 || first.TextDelta != "新正文" || second.Seq != 2 ||
			second.Phase != generation.TextStreamPhaseClosed {
			t.Fatalf("events = %#v / %#v", first, second)
		}
		snapshot := f.catalog.AttachTextTaskStream(task.ID)
		if snapshot.Attached || snapshot.TaskID != task.ID || snapshot.Phase != generation.TextStreamPhaseClosed ||
			snapshot.SnapshotSeq != 0 || snapshot.Text != "" || snapshot.Reasoning != "" || snapshot.FrozenText != "" {
			t.Fatalf("late snapshot = %#v", snapshot)
		}
	})
}

func TestTextStreamFinishReasonProtectionAndUndo(t *testing.T) {
	t.Parallel()
	t.Run("length_overwrites_and_undo_restores", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_length")
		f, undoService, events := newScriptedTextFixture(t, protocol, generation.EngineOptions{TextBatchInterval: 60 * time.Millisecond})
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		before, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "旧剧本")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "截断正文"})
		protocol.finish(t, generation.FinishReasonLength)
		terminal := waitTaskTerminal(t, f, task.ID)
		if terminal.Status != generation.TaskStatusSucceeded || terminal.FinishReason != "length" ||
			terminal.OutputAssetID == "" || terminal.ErrorCode != "" {
			t.Fatalf("length terminal = %#v", terminal)
		}
		nextStreamEvent(t, events)
		nextStreamEvent(t, events)
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "截断正文" || detail.CurrentAssetID != terminal.OutputAssetID {
			t.Fatalf("node after length = %#v", detail)
		}
		state, err := undoService.State(f.ctx, "project")
		if err != nil || !state.CanUndo || state.Depth != 1 || state.NextKind != undo.KindTextBody {
			t.Fatalf("undo state = %#v, %v", state, err)
		}
		result, err := undoService.Undo(f.ctx, "project")
		if err != nil || !result.Applied || result.Kind != undo.KindTextBody || result.TargetNodeID != target.ID {
			t.Fatalf("undo result = %#v, %v", result, err)
		}
		restored, _ := f.nodes.GetNode(f.ctx, target.ID)
		if restored.TextBody != "旧剧本" || restored.CurrentAssetID != before.CurrentAssetID {
			t.Fatalf("restored node = %#v", restored)
		}
	})

	t.Run("content_filter_with_partial_and_reasoning_preserves_body", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_filter")
		f, undoService, events := newScriptedTextFixture(t, protocol, generation.EngineOptions{TextBatchInterval: 60 * time.Millisecond})
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		before, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "保留正文")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		protocol.send(t, generation.StreamEvent{Kind: generation.EventReasoningDelta, Reasoning: "思考中"})
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "半截正文"})
		protocol.finish(t, generation.FinishReasonContentFilter)
		terminal := waitTaskTerminal(t, f, task.ID)
		if terminal.Status != generation.TaskStatusFailed || terminal.ErrorCode != "content_filtered" ||
			terminal.FinishReason != "content_filter" || terminal.OutputAssetID != "" {
			t.Fatalf("content filter terminal = %#v", terminal)
		}
		reasoningDelta, textDelta := "", ""
		var closed generation.TextStreamEvent
		seq := uint64(0)
		for {
			event := nextStreamEvent(t, events)
			if event.Seq != seq+1 {
				t.Fatalf("non-monotonic seq %d after %d", event.Seq, seq)
			}
			seq = event.Seq
			reasoningDelta += event.ReasoningDelta
			textDelta += event.TextDelta
			if event.Phase == generation.TextStreamPhaseClosed {
				closed = event
				break
			}
		}
		if reasoningDelta != "思考中" || textDelta != "半截正文" || closed.ReasoningDelta != "" {
			t.Fatalf("content filter deltas = reasoning %q text %q closed %#v", reasoningDelta, textDelta, closed)
		}
		if late := f.catalog.AttachTextTaskStream(task.ID); late.Attached || late.Phase != generation.TextStreamPhaseClosed || late.Reasoning != "" {
			t.Fatalf("late snapshot after filter = %#v", late)
		}
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "保留正文" || detail.CurrentAssetID != before.CurrentAssetID {
			t.Fatalf("content filter mutated node = %#v", detail)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
			t.Fatalf("content filter pushed undo: %#v", state)
		}
	})

	t.Run("content_filter_empty_and_length_empty", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name       string
			finish     generation.FinishReason
			wantCode   string
			wantReason string
		}{
			{name: "content_filter_empty", finish: generation.FinishReasonContentFilter, wantCode: "content_filtered", wantReason: "content_filter"},
			{name: "length_empty", finish: generation.FinishReasonLength, wantCode: "empty_text_output", wantReason: ""},
		} {
			tc := tc
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				protocol := newScriptedTextProtocol("scripted_" + tc.name)
				f, undoService, events := newScriptedTextFixture(t, protocol, generation.EngineOptions{TextBatchInterval: 60 * time.Millisecond})
				provider, modelID := createScriptedTextProvider(t, f, protocol.id)
				target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
				before, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "保留正文")
				saveScriptedTextConfig(t, f, target.ID, provider, modelID)
				task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
				if err != nil {
					t.Fatal(err)
				}
				waitStarted(t, protocol)
				protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: " \n\t "})
				protocol.finish(t, tc.finish)
				terminal := waitTaskTerminal(t, f, task.ID)
				if terminal.Status != generation.TaskStatusFailed || terminal.ErrorCode != tc.wantCode ||
					terminal.FinishReason != tc.wantReason {
					t.Fatalf("terminal = %#v", terminal)
				}
				first := nextStreamEvent(t, events)
				closed := nextStreamEvent(t, events)
				if first.Seq != 1 || closed.Seq != 2 || closed.Phase != generation.TextStreamPhaseClosed {
					t.Fatalf("events = %#v / %#v", first, closed)
				}
				detail, _ := f.nodes.GetNode(f.ctx, target.ID)
				if detail.TextBody != "保留正文" || detail.CurrentAssetID != before.CurrentAssetID {
					t.Fatalf("node mutated = %#v", detail)
				}
				if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
					t.Fatalf("failed path pushed undo: %#v", state)
				}
			})
		}
	})

	t.Run("truncated_eof_and_error_preserve_body", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name       string
			wantCode   string
			wantParams map[string]string
			terminate  func(*testing.T, *scriptedTextProtocol)
		}{
			{
				name: "truncated_eof", wantCode: "stream_truncated", wantParams: map[string]string{},
				terminate: func(t *testing.T, p *scriptedTextProtocol) { p.eof(t) },
			},
			{
				name: "stream_error", wantCode: "text_stream_error_detail",
				wantParams: map[string]string{"detail": "流失败"},
				terminate: func(t *testing.T, p *scriptedTextProtocol) {
					p.fail(t, &generation.TaskError{Code: "text_stream_error_detail", Params: map[string]string{"detail": "流失败"}})
				},
			},
		} {
			tc := tc
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				protocol := newScriptedTextProtocol("scripted_" + tc.name)
				f, undoService, events := newScriptedTextFixture(t, protocol, generation.EngineOptions{TextBatchInterval: 60 * time.Millisecond})
				provider, modelID := createScriptedTextProvider(t, f, protocol.id)
				target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
				before, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "保留正文")
				saveScriptedTextConfig(t, f, target.ID, provider, modelID)
				task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
				if err != nil {
					t.Fatal(err)
				}
				waitStarted(t, protocol)
				protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "半截"})
				tc.terminate(t, protocol)
				terminal := waitTaskTerminal(t, f, task.ID)
				if terminal.Status != generation.TaskStatusFailed || terminal.ErrorCode != tc.wantCode ||
					terminal.FinishReason != "" || !mapsEqual(terminal.ErrorParams, tc.wantParams) {
					t.Fatalf("terminal = %#v", terminal)
				}
				first := nextStreamEvent(t, events)
				closed := nextStreamEvent(t, events)
				if first.TextDelta != "半截" || closed.Phase != generation.TextStreamPhaseClosed {
					t.Fatalf("events = %#v / %#v", first, closed)
				}
				detail, _ := f.nodes.GetNode(f.ctx, target.ID)
				if detail.TextBody != "保留正文" || detail.CurrentAssetID != before.CurrentAssetID {
					t.Fatalf("failed stream mutated node = %#v", detail)
				}
				if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
					t.Fatalf("failed stream pushed undo: %#v", state)
				}
			})
		}
	})

	t.Run("empty_node_first_generation_not_undone", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_empty_node")
		f, undoService, events := newScriptedTextFixture(t, protocol, generation.EngineOptions{TextBatchInterval: 60 * time.Millisecond})
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "首版正文"})
		protocol.finish(t, generation.FinishReasonStop)
		terminal := waitTaskTerminal(t, f, task.ID)
		if terminal.Status != generation.TaskStatusSucceeded || terminal.FinishReason != "" {
			t.Fatalf("terminal = %#v", terminal)
		}
		nextStreamEvent(t, events)
		nextStreamEvent(t, events)
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "首版正文" {
			t.Fatalf("node = %#v", detail)
		}
		if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
			t.Fatalf("empty node generation pushed undo: %#v", state)
		}
	})

	t.Run("undo_guard_skips_when_body_edited_after_generation", func(t *testing.T) {
		t.Parallel()
		protocol := newScriptedTextProtocol("scripted_guard")
		f, undoService, events := newScriptedTextFixture(t, protocol, generation.EngineOptions{TextBatchInterval: 60 * time.Millisecond})
		provider, modelID := createScriptedTextProvider(t, f, protocol.id)
		target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
		_, _ = f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "旧正文")
		saveScriptedTextConfig(t, f, target.ID, provider, modelID)
		task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		waitStarted(t, protocol)
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "生成正文"})
		protocol.finish(t, generation.FinishReasonStop)
		terminal := waitTaskTerminal(t, f, task.ID)
		if terminal.Status != generation.TaskStatusSucceeded {
			t.Fatalf("terminal = %#v", terminal)
		}
		nextStreamEvent(t, events)
		nextStreamEvent(t, events)
		if _, err := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "人工改稿"); err != nil {
			t.Fatal(err)
		}
		result, err := undoService.Undo(f.ctx, "project")
		if err != nil || result.Applied || result.NoticeCode != undo.NoticeTextChangedSkipped {
			t.Fatalf("guarded undo = %#v, %v", result, err)
		}
		detail, _ := f.nodes.GetNode(f.ctx, target.ID)
		if detail.TextBody != "人工改稿" {
			t.Fatalf("manual edit clobbered: %#v", detail)
		}
	})
}

func mapsEqual(left, right map[string]string) bool {
	if len(left) != len(right) {
		return false
	}
	for key, value := range left {
		if right[key] != value {
			return false
		}
	}
	return true
}

func TestTextStreamReasoningOnlyEmptyFails(t *testing.T) {
	t.Parallel()
	protocol := newScriptedTextProtocol("scripted_reasoning_only")
	f, _, events := newScriptedTextFixture(t, protocol, generation.EngineOptions{TextBatchInterval: 60 * time.Millisecond})
	provider, modelID := createScriptedTextProvider(t, f, protocol.id)
	target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
	before, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "保留正文")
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
	first := nextStreamEvent(t, events)
	closed := nextStreamEvent(t, events)
	if first.ReasoningDelta != "只有思考" || closed.Phase != generation.TextStreamPhaseClosed {
		t.Fatalf("events = %#v / %#v", first, closed)
	}
	detail, _ := f.nodes.GetNode(f.ctx, target.ID)
	if detail.TextBody != "保留正文" || detail.CurrentAssetID != before.CurrentAssetID {
		t.Fatalf("reasoning-only mutated node = %#v", detail)
	}
	if late := f.catalog.AttachTextTaskStream(task.ID); late.Attached || late.Reasoning != "" {
		t.Fatalf("reasoning retained after terminal: %#v", late)
	}
}

func TestTextStreamConcurrentAttachSafe(t *testing.T) {
	t.Parallel()
	protocol := newScriptedTextProtocol("scripted_concurrent")
	clock := newManualAfter()
	f, _, events := newScriptedTextFixture(t, protocol, generation.EngineOptions{
		TextBatchInterval: 60 * time.Millisecond,
		After:             clock.After,
	})
	provider, modelID := createScriptedTextProvider(t, f, protocol.id)
	target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
	saveScriptedTextConfig(t, f, target.ID, provider, modelID)
	task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	waitStarted(t, protocol)
	stopAttach := make(chan struct{})
	attachDone := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer close(attachDone)
		for {
			select {
			case <-stopAttach:
				return
			default:
				snapshot := f.catalog.AttachTextTaskStream(task.ID)
				if snapshot.Attached {
					if snapshot.Phase != generation.TextStreamPhaseStreaming && snapshot.Phase != generation.TextStreamPhaseAwaitingDecision {
						panic("unexpected attached phase")
					}
					if snapshot.SnapshotSeq == 0 && (snapshot.Text != "" || snapshot.Reasoning != "") {
						panic("inconsistent snapshot seq 0")
					}
				}
			}
		}
	}()
	for index := 0; index < 12; index++ {
		protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "x"})
		if clock.pendingCount() > 0 {
			clock.fireNext(t)
			nextStreamEvent(t, events)
		}
	}
	protocol.finish(t, generation.FinishReasonStop)
	terminal := waitTaskTerminal(t, f, task.ID)
	if terminal.Status != generation.TaskStatusSucceeded {
		t.Fatalf("terminal = %#v", terminal)
	}
	close(stopAttach)
	wg.Wait()
	<-attachDone
	for {
		event := nextStreamEvent(t, events)
		if event.Phase == generation.TextStreamPhaseClosed {
			break
		}
	}
}

func TestTextStreamCommitWriteFailureSettlesFailedAndClosesSession(t *testing.T) {
	t.Parallel()
	protocol := newScriptedTextProtocol("scripted_commit_failure")
	clock := newManualAfter()
	f, undoService, events := newScriptedTextFixture(t, protocol, generation.EngineOptions{
		TextBatchInterval: 60 * time.Millisecond,
		After:             clock.After,
	})
	provider, modelID := createScriptedTextProvider(t, f, protocol.id)
	target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
	before, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "原正文保留")
	saveScriptedTextConfig(t, f, target.ID, provider, modelID)
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `CREATE TRIGGER reject_success BEFORE UPDATE OF status ON generation_tasks
			WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'reject success'); END`,
	}}); err != nil {
		t.Fatal(err)
	}
	task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	waitStarted(t, protocol)
	protocol.send(t, generation.StreamEvent{Kind: generation.EventTextDelta, Text: "待写库正文"})
	protocol.finish(t, generation.FinishReasonStop)
	terminal := waitTaskTerminal(t, f, task.ID)
	if terminal.Status != generation.TaskStatusFailed || terminal.ErrorCode != "task_state_write_failed" ||
		terminal.OutputAssetID != "" || terminal.FinishedAt == 0 {
		t.Fatalf("terminal = %#v", terminal)
	}
	receivedText := ""
	for {
		event := nextStreamEvent(t, events)
		receivedText += event.TextDelta
		if event.Phase == generation.TextStreamPhaseClosed {
			break
		}
	}
	if receivedText != "待写库正文" {
		t.Fatalf("received text = %q", receivedText)
	}
	detail, err := f.nodes.GetNode(f.ctx, target.ID)
	if err != nil || detail.TextBody != "原正文保留" || detail.CurrentAssetID != before.CurrentAssetID {
		t.Fatalf("node after commit failure = %#v err=%v", detail, err)
	}
	if state, _ := undoService.State(f.ctx, "project"); state.Depth != 0 {
		t.Fatalf("failed commit pushed undo: %#v", state)
	}
	if late := f.catalog.AttachTextTaskStream(task.ID); late.Attached || late.Phase != generation.TextStreamPhaseClosed {
		t.Fatalf("late stream snapshot = %#v", late)
	}
}

func TestTextStreamTotalTimeoutSettlesRequestTimeout(t *testing.T) {
	t.Parallel()
	protocol := newScriptedTextProtocol("scripted_total_timeout")
	f, _, events := newScriptedTextFixture(t, protocol, generation.EngineOptions{
		TextBatchInterval: 60 * time.Millisecond,
		TextStreamTimeout: 50 * time.Millisecond,
	})
	provider, modelID := createScriptedTextProvider(t, f, protocol.id)
	target, _ := f.nodes.CreateNodeForTest(f.ctx, "project", "text")
	before, _ := f.nodes.UpdateTextNodeBody(f.ctx, target.ID, "超时保留原文")
	saveScriptedTextConfig(t, f, target.ID, provider, modelID)
	task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	waitStarted(t, protocol)
	terminal := waitTaskTerminal(t, f, task.ID)
	if terminal.Status != generation.TaskStatusFailed || terminal.ErrorCode != "request_timeout" ||
		terminal.OutputAssetID != "" {
		t.Fatalf("terminal = %#v", terminal)
	}
	for event := nextStreamEvent(t, events); event.Phase != generation.TextStreamPhaseClosed; event = nextStreamEvent(t, events) {
	}
	detail, err := f.nodes.GetNode(f.ctx, target.ID)
	if err != nil || detail.TextBody != "超时保留原文" || detail.CurrentAssetID != before.CurrentAssetID {
		t.Fatalf("node after timeout = %#v err=%v", detail, err)
	}
}
