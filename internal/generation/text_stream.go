package generation

import (
	"context"
	"strings"
	"sync"

	"github.com/egoist/mygo"
)

type TextStreamPhase string

const (
	TextStreamPhaseStreaming        TextStreamPhase = "streaming"
	TextStreamPhaseAwaitingDecision TextStreamPhase = "awaiting_decision"
	TextStreamPhaseClosed           TextStreamPhase = "closed"
)

type TextStreamEvent struct {
	TaskID         string          `json:"task_id"`
	ProjectID      string          `json:"project_id"`
	NodeID         string          `json:"node_id"`
	Seq            uint64          `json:"seq"`
	TextDelta      string          `json:"text_delta,omitempty"`
	ReasoningDelta string          `json:"reasoning_delta,omitempty"`
	Phase          TextStreamPhase `json:"phase"`
}

type TextStreamSnapshot struct {
	Attached    bool            `json:"attached"`
	TaskID      string          `json:"task_id"`
	NodeID      string          `json:"node_id"`
	Phase       TextStreamPhase `json:"phase"`
	SnapshotSeq uint64          `json:"snapshot_seq"`
	Text        string          `json:"text"`
	Reasoning   string          `json:"reasoning"`
	StartedAt   int64           `json:"started_at"`
	FrozenText  string          `json:"frozen_text,omitempty"`
}

// TextStream 是独立于 resourceChanged 的高频文本流事件频道，不参与全局 revision。
var TextStream = mygo.NewEvent[TextStreamEvent]("textStream")

type textStreamHub struct {
	mu      sync.Mutex
	queue   []TextStreamEvent
	notify  chan struct{}
	stop    chan struct{}
	done    chan struct{}
	started bool
	closed  bool
	hook    func(TextStreamEvent)
}

func newTextStreamHub() *textStreamHub {
	return &textStreamHub{}
}

func (hub *textStreamHub) start(hooks *EngineTestHooks) {
	if hub == nil {
		return
	}
	hub.mu.Lock()
	if hooks != nil && hooks.OnStreamBatchPublished != nil {
		hub.hook = hooks.OnStreamBatchPublished
	}
	if hub.started || hub.closed {
		hub.mu.Unlock()
		return
	}
	hub.started = true
	hub.notify = make(chan struct{}, 1)
	hub.stop = make(chan struct{})
	hub.done = make(chan struct{})
	hub.mu.Unlock()
	go hub.run()
}

func (hub *textStreamHub) startLocked() {
	hub.started = true
	hub.notify = make(chan struct{}, 1)
	hub.stop = make(chan struct{})
	hub.done = make(chan struct{})
	go hub.run()
}

func (hub *textStreamHub) enqueue(event TextStreamEvent) {
	if hub == nil {
		return
	}
	hub.mu.Lock()
	if hub.closed {
		hub.mu.Unlock()
		return
	}
	if !hub.started {
		hub.startLocked()
	}
	hub.queue = append(hub.queue, event)
	select {
	case hub.notify <- struct{}{}:
	default:
	}
	hub.mu.Unlock()
}

func (hub *textStreamHub) close() {
	if hub == nil {
		return
	}
	hub.mu.Lock()
	if hub.closed {
		hub.mu.Unlock()
		return
	}
	hub.closed = true
	started := hub.started
	stop := hub.stop
	done := hub.done
	hub.mu.Unlock()
	if !started {
		return
	}
	close(stop)
	<-done
}

func (hub *textStreamHub) run() {
	defer close(hub.done)
	for {
		hub.mu.Lock()
		if len(hub.queue) > 0 {
			event := hub.queue[0]
			hub.queue[0] = TextStreamEvent{}
			hub.queue = hub.queue[1:]
			hook := hub.hook
			hub.mu.Unlock()
			if hook != nil {
				hook(event)
			}
			_ = TextStream.Broadcast(event)
			continue
		}
		if hub.closed {
			hub.mu.Unlock()
			return
		}
		notify := hub.notify
		stop := hub.stop
		hub.mu.Unlock()
		select {
		case <-notify:
		case <-stop:
		}
	}
}

type textStreamSession struct {
	taskID    string
	projectID string
	nodeID    string
	startedAt int64

	mu                 sync.Mutex
	phase              TextStreamPhase
	stopClaimed        bool
	publishedSeq       uint64
	publishedText      strings.Builder
	publishedReasoning strings.Builder
	pendingText        strings.Builder
	pendingReasoning   strings.Builder
	frozenText         string
	stopFrozen         bool
	flushScheduled     bool
	flushStop          chan struct{}
	flushGen           uint64
	streamCancel       context.CancelFunc
}

func (session *textStreamSession) stopFlushTimerLocked() {
	if session.flushScheduled {
		session.flushScheduled = false
		session.flushGen++
	}
	if session.flushStop != nil {
		close(session.flushStop)
		session.flushStop = nil
	}
}

// claimStopLocked 在 session.mu 内冻结首次完整正文并阻断后续流发布；写库失败重试沿用同一冻结快照
func (session *textStreamSession) claimStopLocked() (string, context.CancelFunc) {
	if !session.stopFrozen {
		session.frozenText = session.publishedText.String() + session.pendingText.String()
		session.stopFrozen = true
	}
	session.stopClaimed = true
	session.stopFlushTimerLocked()
	return session.frozenText, session.streamCancel
}

// textStreamAllowsTerminalCommit 在持有 taskMu 时复核内存 phase 门控，拦截 Stop/退出接管后的迟到终态写入
func textStreamAllowsTerminalCommit(session *textStreamSession) bool {
	if session == nil {
		return false
	}
	session.mu.Lock()
	defer session.mu.Unlock()
	return session.phase == TextStreamPhaseStreaming && !session.stopClaimed
}

func (engine *taskEngine) scheduleTextFlushLocked(session *textStreamSession) {
	if session.flushScheduled || session.phase != TextStreamPhaseStreaming || session.stopClaimed {
		return
	}
	session.flushGen++
	gen := session.flushGen
	stop := make(chan struct{})
	session.flushStop = stop
	session.flushScheduled = true
	wait := engine.options.After(engine.options.TextBatchInterval)
	go func() {
		select {
		case <-wait:
			engine.flushTextSession(session, gen)
		case <-stop:
		}
	}()
}

func (engine *taskEngine) publishPendingTextLocked(session *textStreamSession) {
	if session.pendingText.Len() == 0 && session.pendingReasoning.Len() == 0 {
		return
	}
	textDelta := session.pendingText.String()
	reasoningDelta := session.pendingReasoning.String()
	session.pendingText.Reset()
	session.pendingReasoning.Reset()
	session.publishedText.WriteString(textDelta)
	session.publishedReasoning.WriteString(reasoningDelta)
	session.publishedSeq++
	engine.textHub.enqueue(TextStreamEvent{
		TaskID:         session.taskID,
		ProjectID:      session.projectID,
		NodeID:         session.nodeID,
		Seq:            session.publishedSeq,
		TextDelta:      textDelta,
		ReasoningDelta: reasoningDelta,
		Phase:          session.phase,
	})
}

func (engine *taskEngine) flushTextSession(session *textStreamSession, gen uint64) {
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.flushGen != gen || !session.flushScheduled {
		return
	}
	if session.flushStop != nil {
		close(session.flushStop)
		session.flushStop = nil
	}
	session.flushScheduled = false
	session.flushGen++
	if session.phase != TextStreamPhaseStreaming || session.stopClaimed {
		return
	}
	engine.publishPendingTextLocked(session)
}

func (engine *taskEngine) appendTextDelta(session *textStreamSession, delta string) {
	if session == nil || delta == "" {
		return
	}
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.phase != TextStreamPhaseStreaming || session.stopClaimed {
		return
	}
	session.pendingText.WriteString(delta)
	engine.scheduleTextFlushLocked(session)
}

func (engine *taskEngine) appendReasoningDelta(session *textStreamSession, delta string) {
	if session == nil || delta == "" {
		return
	}
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.phase != TextStreamPhaseStreaming || session.stopClaimed {
		return
	}
	session.pendingReasoning.WriteString(delta)
	engine.scheduleTextFlushLocked(session)
}

// flushTextForTerminal 将末尾未推增量作为一个有序批次发布并返回完整正文；只在流循环结束的裁决阶段调用。
func (engine *taskEngine) flushTextForTerminal(session *textStreamSession) (string, bool) {
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.phase != TextStreamPhaseStreaming || session.stopClaimed {
		return "", false
	}
	session.stopFlushTimerLocked()
	engine.publishPendingTextLocked(session)
	return session.publishedText.String(), true
}

func (engine *taskEngine) registerTextStream(session *textStreamSession) {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	if engine.closed {
		return
	}
	if engine.textStreams == nil {
		engine.textStreams = map[string]*textStreamSession{}
	}
	engine.textStreams[session.taskID] = session
}

func (engine *taskEngine) discardTextStream(session *textStreamSession) {
	if session == nil {
		return
	}
	var cancel context.CancelFunc
	session.mu.Lock()
	session.stopFlushTimerLocked()
	session.phase = TextStreamPhaseClosed
	session.publishedReasoning.Reset()
	session.pendingReasoning.Reset()
	session.publishedText.Reset()
	session.pendingText.Reset()
	session.frozenText = ""
	cancel = session.streamCancel
	session.streamCancel = nil
	session.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	engine.mu.Lock()
	if engine.textStreams[session.taskID] == session {
		delete(engine.textStreams, session.taskID)
	}
	engine.mu.Unlock()
}

// closeAndDetachTextStream 只能在 SQLite 终态事务提交成功后调用，负责关闭流并立即释放思考内存。
func (engine *taskEngine) closeAndDetachTextStream(session *textStreamSession) {
	if session == nil {
		return
	}
	var cancel context.CancelFunc
	session.mu.Lock()
	if session.phase != TextStreamPhaseClosed {
		session.stopFlushTimerLocked()
		session.phase = TextStreamPhaseClosed
		session.publishedSeq++
		event := TextStreamEvent{
			TaskID:    session.taskID,
			ProjectID: session.projectID,
			NodeID:    session.nodeID,
			Seq:       session.publishedSeq,
			Phase:     TextStreamPhaseClosed,
		}
		session.publishedReasoning.Reset()
		session.pendingReasoning.Reset()
		session.publishedText.Reset()
		session.pendingText.Reset()
		session.frozenText = ""
		engine.textHub.enqueue(event)
		cancel = session.streamCancel
		session.streamCancel = nil
	}
	session.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	engine.mu.Lock()
	if engine.textStreams[session.taskID] == session {
		delete(engine.textStreams, session.taskID)
	}
	engine.mu.Unlock()
}

func (engine *taskEngine) textStreamFor(taskID string) *textStreamSession {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	return engine.textStreams[taskID]
}

func (engine *taskEngine) attachTextStream(taskID string) TextStreamSnapshot {
	inactive := TextStreamSnapshot{Attached: false, TaskID: taskID, Phase: TextStreamPhaseClosed}
	session := engine.textStreamFor(taskID)
	if session == nil {
		return inactive
	}
	session.mu.Lock()
	defer session.mu.Unlock()
	switch session.phase {
	case TextStreamPhaseStreaming:
		return TextStreamSnapshot{
			Attached:    true,
			TaskID:      session.taskID,
			NodeID:      session.nodeID,
			Phase:       session.phase,
			SnapshotSeq: session.publishedSeq,
			Text:        session.publishedText.String(),
			Reasoning:   session.publishedReasoning.String(),
			StartedAt:   session.startedAt,
		}
	case TextStreamPhaseAwaitingDecision:
		return TextStreamSnapshot{
			Attached:    true,
			TaskID:      session.taskID,
			NodeID:      session.nodeID,
			Phase:       session.phase,
			SnapshotSeq: session.publishedSeq,
			Text:        session.publishedText.String(),
			Reasoning:   "",
			StartedAt:   session.startedAt,
			FrozenText:  session.frozenText,
		}
	default:
		return inactive
	}
}
