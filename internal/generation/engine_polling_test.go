package generation_test

import (
	"bytes"
	"context"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func (fixture *mediaTestFixture) waitTaskRecord(
	taskID string,
	predicate func(generation.TaskRecord) bool,
) generation.TaskRecord {
	fixture.t.Helper()
	events := make(chan struct{}, 64)
	unsub := fixture.changes.Subscribe(func(change platform.Change) {
		if change.Resource == platform.TaskResource && change.ID == taskID {
			select {
			case events <- struct{}{}:
			default:
			}
		}
	})
	defer unsub()
	check := func() (generation.TaskRecord, bool) {
		record := fixture.taskRecord(taskID)
		return record, predicate(record)
	}
	if record, ok := check(); ok {
		return record
	}
	deadline := time.NewTimer(3 * time.Second)
	defer deadline.Stop()
	for {
		select {
		case <-events:
			if record, ok := check(); ok {
				return record
			}
		case <-deadline.C:
			record := fixture.taskRecord(taskID)
			fixture.t.Fatalf("timed out waiting task record %s; last=%#v", taskID, record)
		}
	}
}

func archivedPromptPlain(tokens []asset.ArchivedPromptToken) string {
	var builder strings.Builder
	for _, token := range tokens {
		if token.Type == asset.ArchivedPromptTokenTypeText {
			builder.WriteString(token.Text)
		}
	}
	return builder.String()
}

func TestMediaRemoteHandleReleasesSlotImmediatelyAndHonorsNextPollAfter(t *testing.T) {
	t.Parallel()
	var calls atomic.Int64
	secondEntered := make(chan struct{})
	secondRelease := make(chan struct{})
	var enterOnce sync.Once
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.options.GlobalSlotLimit = 1
		f.options.PerProviderSlotLimit = 1
		f.protocol.setSubmit(func(ctx context.Context, _ generation.Connection, _ generation.SubmitRequest) (generation.SubmitOutcome, error) {
			call := calls.Add(1)
			if call == 1 {
				return generation.SubmitOutcome{
					Remote: &generation.RemoteHandle{ID: "remote-1"}, InitialStatus: generation.RemoteStatusQueued,
					NextPollAfter: 7 * time.Second,
				}, nil
			}
			enterOnce.Do(func() { close(secondEntered) })
			select {
			case <-secondRelease:
			case <-ctx.Done():
				return generation.SubmitOutcome{}, ctx.Err()
			}
			return generation.SubmitOutcome{
				Remote: &generation.RemoteHandle{ID: "remote-2"}, InitialStatus: generation.RemoteStatusRunning,
			}, nil
		})
	})
	first := fixture.submitTextOnly("node-slot-1", "槽位一")
	firstQueued := fixture.waitTaskStatus(first.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-1" &&
			task.SubmitEvidence == generation.SubmitEvidenceAccepted
	})
	firstRecord := fixture.taskRecord(firstQueued.ID)
	if firstRecord.NextPollAt-firstRecord.CreatedAt != 7000 {
		t.Fatalf("first next_poll_at delta = %d, want 7000", firstRecord.NextPollAt-firstRecord.CreatedAt)
	}
	second := fixture.submitTextOnly("node-slot-2", "槽位二")
	select {
	case <-secondEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("second task could not claim released slot while first task was queued")
	}
	close(secondRelease)
	secondQueued := fixture.waitTaskStatus(second.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusRunning && task.RemoteTaskID == "remote-2" &&
			task.SubmitEvidence == generation.SubmitEvidenceAccepted
	})
	secondRecord := fixture.taskRecord(secondQueued.ID)
	if secondRecord.NextPollAt-secondRecord.CreatedAt != 2000 {
		t.Fatalf("default initial poll delta = %d, want 2000", secondRecord.NextPollAt-secondRecord.CreatedAt)
	}
}

func TestMediaControlLoopDefaultLadderAndPollOverride(t *testing.T) {
	t.Parallel()
	var fixture *mediaTestFixture
	var pollIndex atomic.Int64
	fixture = newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
			return generation.SubmitOutcome{
				Remote: &generation.RemoteHandle{ID: "remote-ladder"}, InitialStatus: generation.RemoteStatusQueued,
			}, nil
		})
		f.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
			call := pollIndex.Add(1)
			result := generation.PollResult{Status: generation.RemoteStatusRunning, Progress: float64(call) / 10}
			if call == 3 {
				result.NextPollAfter = 7 * time.Second
			}
			return result, nil
		})
	})
	summary := fixture.submitTextOnly("node-ladder", "默认阶梯")
	queued := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-ladder"
	})
	initial := fixture.taskRecord(queued.ID)
	if initial.NextPollAt-initial.CreatedAt != 2000 {
		t.Fatalf("initial poll interval = %d, want 2000", initial.NextPollAt-initial.CreatedAt)
	}

	fixture.clock.Advance(10 * time.Second)
	first := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusRunning && task.Progress == 0.1
	})
	firstRecord := fixture.taskRecord(first.ID)
	if delta := firstRecord.NextPollAt - fixture.clock.NowMs(); delta != 3000 {
		t.Fatalf("interval at 10s elapsed = %d, want 3000", delta)
	}
	if firstRecord.UpdatedAt <= initial.UpdatedAt {
		t.Fatalf("observable poll did not advance updated_at: %d <= %d", firstRecord.UpdatedAt, initial.UpdatedAt)
	}

	fixture.clock.Advance(30 * time.Second)
	second := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Progress == 0.2
	})
	secondRecord := fixture.taskRecord(second.ID)
	if delta := secondRecord.NextPollAt - fixture.clock.NowMs(); delta != 5000 {
		t.Fatalf("interval at >=30s elapsed = %d, want 5000", delta)
	}

	fixture.clock.Advance(100 * time.Second)
	third := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Progress == 0.3
	})
	thirdRecord := fixture.taskRecord(third.ID)
	if delta := thirdRecord.NextPollAt - fixture.clock.NowMs(); delta != 7000 {
		t.Fatalf("NextPollAfter override = %d, want 7000", delta)
	}

	fixture.clock.Advance(7 * time.Second)
	fourth := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Progress == 0.4
	})
	fourthRecord := fixture.taskRecord(fourth.ID)
	if delta := fourthRecord.NextPollAt - fixture.clock.NowMs(); delta != 5000 {
		t.Fatalf("interval after override = %d, want 5000", delta)
	}
	if fixture.protocol.pollCount() != 4 {
		t.Fatalf("poll count = %d, want 4", fixture.protocol.pollCount())
	}
}

func TestMediaRepeatedRemoteStatusDoesNotNotifyOrAdvanceUpdatedAt(t *testing.T) {
	t.Parallel()
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
			return generation.SubmitOutcome{
				Remote: &generation.RemoteHandle{ID: "remote-repeat"}, InitialStatus: generation.RemoteStatusQueued,
			}, nil
		})
		f.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
			return generation.PollResult{Status: generation.RemoteStatusQueued}, nil
		})
	})
	summary := fixture.submitTextOnly("node-repeat", "重复状态")
	queued := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-repeat"
	})
	updates := make(chan platform.Change, 16)
	unsub := fixture.changes.Subscribe(func(change platform.Change) {
		if change.Resource == platform.TaskResource && change.ID == summary.ID && change.Kind == "updated" {
			select {
			case updates <- change:
			default:
			}
		}
	})
	defer unsub()
	baseRecord := fixture.taskRecord(queued.ID)
	marker := fixture.clock.AfterSeq()

	fixture.clock.Advance(10 * time.Second)
	fixture.clock.WaitAfterSince(t, marker, 3*time.Second)
	firstPoll := fixture.taskRecord(summary.ID)
	if firstPoll.UpdatedAt != baseRecord.UpdatedAt || firstPoll.NextPollAt != fixture.clock.NowMs()+3000 ||
		fixture.protocol.pollCount() != 1 {
		t.Fatalf("first duplicate poll record = %#v baseUpdated=%d", firstPoll, baseRecord.UpdatedAt)
	}
	select {
	case event := <-updates:
		t.Fatalf("duplicate status published event: %#v", event)
	default:
	}

	marker = fixture.clock.AfterSeq()
	fixture.clock.Advance(3 * time.Second)
	fixture.clock.WaitAfterSince(t, marker, 3*time.Second)
	secondPoll := fixture.taskRecord(summary.ID)
	if secondPoll.UpdatedAt != baseRecord.UpdatedAt || secondPoll.NextPollAt != fixture.clock.NowMs()+3000 ||
		fixture.protocol.pollCount() != 2 {
		t.Fatalf("second duplicate poll record = %#v", secondPoll)
	}
	select {
	case event := <-updates:
		t.Fatalf("second duplicate status published event: %#v", event)
	default:
	}
}

func TestMediaPollErrorBackoffRetryAfterAndReset(t *testing.T) {
	t.Parallel()
	var pollIndex atomic.Int64
	fixture := newMediaTestFixture(t, nil)
	fixture.setRemoteSubmit("remote-backoff", 0)
	fixture.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
		switch pollIndex.Add(1) {
		case 1:
			return generation.PollResult{}, &generation.TaskError{
				Code: "rate_limited", Retryable: true, RetryAfter: 3 * time.Second,
			}
		case 2:
			return generation.PollResult{}, &generation.TaskError{Code: "remote_server_error", Retryable: true}
		default:
			return generation.PollResult{Status: generation.RemoteStatusRunning, Progress: 0.5}, nil
		}
	})
	summary := fixture.submitTextOnly("node-backoff", "退避重置")
	fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-backoff"
	})
	fixture.advanceToNextPoll(summary.ID)
	firstRecord := fixture.waitTaskRecord(summary.ID, func(record generation.TaskRecord) bool {
		return record.PollFailCount == 1
	})
	if delta := firstRecord.NextPollAt - fixture.clock.NowMs(); delta != 3000 {
		t.Fatalf("Retry-After backoff = %d, want 3000", delta)
	}
	fixture.clock.WaitPendingTimerAt(t, time.UnixMilli(firstRecord.NextPollAt))
	fixture.clock.Advance(3 * time.Second)
	secondRecord := fixture.waitTaskRecord(summary.ID, func(record generation.TaskRecord) bool {
		return record.PollFailCount == 2
	})
	if delta := secondRecord.NextPollAt - fixture.clock.NowMs(); delta != 4000 {
		t.Fatalf("exponential backoff fail=2 = %d, want 4000", delta)
	}
	fixture.clock.WaitPendingTimerAt(t, time.UnixMilli(secondRecord.NextPollAt))
	fixture.clock.Advance(4 * time.Second)
	fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusRunning && task.Progress == 0.5
	})
	resetRecord := fixture.taskRecord(summary.ID)
	if resetRecord.PollFailCount != 0 || resetRecord.NextPollAt-resetRecord.CreatedAt == 0 {
		t.Fatalf("poll success did not reset fail count: %#v", resetRecord)
	}
	if delta := resetRecord.NextPollAt - fixture.clock.NowMs(); delta != 2000 {
		t.Fatalf("default interval after reset = %d, want 2000", delta)
	}
	if fixture.protocol.pollCount() != 3 {
		t.Fatalf("poll count = %d", fixture.protocol.pollCount())
	}
}

func TestMediaPollErrorsReachThresholdAndStopPolling(t *testing.T) {
	t.Parallel()
	var pollIndex atomic.Int64
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.options.PollMaxFailCount = 3
		f.protocol.setSubmit(func(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
			return generation.SubmitOutcome{
				Remote: &generation.RemoteHandle{ID: "remote-threshold"}, InitialStatus: generation.RemoteStatusQueued,
			}, nil
		})
		f.protocol.setPoll(func(context.Context, generation.Connection, generation.RemoteHandle) (generation.PollResult, error) {
			call := pollIndex.Add(1)
			if call == 1 {
				return generation.PollResult{}, &generation.TaskError{
					Code: "rate_limited", Retryable: true, RetryAfter: 45 * time.Second,
				}
			}
			return generation.PollResult{}, &generation.TaskError{Code: "transport_error", Retryable: true}
		})
	})
	input := fixture.importImageInput(0)
	summary := fixture.submit("node-threshold", "错误阈值", []generation.FrozenInput{input})
	fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-threshold"
	})
	fixture.advanceToNextPoll(summary.ID)
	firstRecord := fixture.waitTaskRecord(summary.ID, func(record generation.TaskRecord) bool {
		return record.PollFailCount == 1
	})
	if delta := firstRecord.NextPollAt - fixture.clock.NowMs(); delta != 45000 {
		t.Fatalf("retry-after preserve = %d, want 45000", delta)
	}
	fixture.advanceToNextPoll(summary.ID)
	secondRecord := fixture.waitTaskRecord(summary.ID, func(record generation.TaskRecord) bool {
		return record.PollFailCount == 2
	})
	if delta := secondRecord.NextPollAt - fixture.clock.NowMs(); delta != 4000 {
		t.Fatalf("fail=2 backoff = %d, want 4000", delta)
	}
	fixture.advanceToNextPoll(summary.ID)
	final := fixture.waitTaskStatus(summary.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusUncertain
	})
	if final.SubmitEvidence != generation.SubmitEvidenceAccepted || final.ErrorCode != "transport_error" ||
		final.FinishedAt != 0 {
		t.Fatalf("final = %#v", final)
	}
	record := fixture.taskRecord(summary.ID)
	if record.PollFailCount != 3 || record.NextPollAt != 0 {
		t.Fatalf("record = %#v", record)
	}
	if count := fixture.rowsCount("SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", summary.ID); count != 1 {
		t.Fatalf("uncertain inputs = %d", count)
	}
	fixture.clock.Advance(1000 * time.Second)
	if fixture.protocol.pollCount() != 3 {
		t.Fatalf("polling continued after uncertain: count=%d", fixture.protocol.pollCount())
	}
	count, err := fixture.service.ActiveLocalTaskCount(fixture.ctx)
	if err != nil || count != 0 {
		t.Fatalf("active count after uncertain = %d err=%v", count, err)
	}
}

func TestMediaControlLoopNoHeadOfLineBlocking(t *testing.T) {
	t.Parallel()
	var submitIndex atomic.Int64
	aEntered := make(chan struct{})
	bEntered := make(chan struct{})
	aRelease := make(chan struct{})
	var aEnterOnce, bEnterOnce sync.Once
	var bPollIndex atomic.Int64
	fixture := newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.protocol.setSubmit(func(_ context.Context, _ generation.Connection, _ generation.SubmitRequest) (generation.SubmitOutcome, error) {
			id := "remote-a"
			if submitIndex.Add(1) == 2 {
				id = "remote-b"
			}
			return generation.SubmitOutcome{
				Remote: &generation.RemoteHandle{ID: id}, InitialStatus: generation.RemoteStatusQueued,
			}, nil
		})
		f.protocol.setPoll(func(ctx context.Context, _ generation.Connection, handle generation.RemoteHandle) (generation.PollResult, error) {
			if handle.ID == "remote-a" {
				aEnterOnce.Do(func() { close(aEntered) })
				select {
				case <-aRelease:
				case <-ctx.Done():
					return generation.PollResult{}, ctx.Err()
				}
				return generation.PollResult{Status: generation.RemoteStatusRunning, Progress: 0.1}, nil
			}
			bEnterOnce.Do(func() { close(bEntered) })
			call := bPollIndex.Add(1)
			return generation.PollResult{Status: generation.RemoteStatusRunning, Progress: float64(call) * 0.3}, nil
		})
	})
	taskA := fixture.submitTextOnly("node-hol-a", "任务A")
	fixture.waitTaskStatus(taskA.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-a"
	})
	taskB := fixture.submitTextOnly("node-hol-b", "任务B")
	fixture.waitTaskStatus(taskB.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-b"
	})
	fixture.advanceToNextPoll(taskA.ID)
	select {
	case <-aEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("task A poll did not start")
	}
	select {
	case <-bEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("task B poll was blocked by task A in-flight poll")
	}
	fixture.waitTaskStatus(taskB.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusRunning && task.Progress == 0.3
	})
	fixture.advanceToNextPoll(taskB.ID)
	fixture.waitTaskStatus(taskB.ID, func(task generation.TaskSummary) bool {
		return task.Progress == 0.6
	})
	if fixture.protocol.pollCount() != 3 {
		t.Fatalf("poll count while A blocked = %d, want 3 (A once, B twice)", fixture.protocol.pollCount())
	}
	close(aRelease)
	fixture.waitTaskStatus(taskA.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusRunning && task.Progress == 0.1
	})
}

func TestMediaArchiveQueueWaitsForSlotsAndSkipsBlockedProvider(t *testing.T) {
	t.Parallel()
	a1SubmitEntered := make(chan struct{})
	a1SubmitRelease := make(chan struct{})
	a2PollEntered := make(chan struct{})
	a2PollRelease := make(chan struct{})
	b1PollEntered := make(chan struct{})
	b1PollRelease := make(chan struct{})
	a2Downloaded := make(chan struct{})
	b1Downloaded := make(chan struct{})
	var a1SubmitOnce, a2PollOnce, b1PollOnce, a2DownloadOnce, b1DownloadOnce sync.Once
	var fixture *mediaTestFixture
	fixture = newMediaTestFixture(t, func(f *mediaTestFixture) {
		f.options.GlobalSlotLimit = 2
		f.options.PerProviderSlotLimit = 1
		f.protocol.setSubmit(func(ctx context.Context, _ generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
			prompt := archivedPromptPlain(req.Prompt)
			switch prompt {
			case "A1":
				a1SubmitOnce.Do(func() { close(a1SubmitEntered) })
				select {
				case <-a1SubmitRelease:
				case <-ctx.Done():
					return generation.SubmitOutcome{}, ctx.Err()
				}
				return generation.SubmitOutcome{
					Remote: &generation.RemoteHandle{ID: "remote-a1"}, InitialStatus: generation.RemoteStatusQueued,
				}, nil
			case "A2":
				return generation.SubmitOutcome{
					Remote: &generation.RemoteHandle{ID: "remote-a2"}, InitialStatus: generation.RemoteStatusQueued,
				}, nil
			default:
				return generation.SubmitOutcome{
					Remote: &generation.RemoteHandle{ID: "remote-b1"}, InitialStatus: generation.RemoteStatusQueued,
				}, nil
			}
		})
		f.protocol.setPoll(func(ctx context.Context, _ generation.Connection, handle generation.RemoteHandle) (generation.PollResult, error) {
			switch handle.ID {
			case "remote-a2":
				a2PollOnce.Do(func() { close(a2PollEntered) })
				select {
				case <-a2PollRelease:
				case <-ctx.Done():
					return generation.PollResult{}, ctx.Err()
				}
				return generation.PollResult{Status: generation.RemoteStatusCompleted}, nil
			case "remote-b1":
				b1PollOnce.Do(func() { close(b1PollEntered) })
				select {
				case <-b1PollRelease:
				case <-ctx.Done():
					return generation.PollResult{}, ctx.Err()
				}
				return generation.PollResult{Status: generation.RemoteStatusCompleted}, nil
			default:
				return generation.PollResult{Status: generation.RemoteStatusQueued}, nil
			}
		})
		f.protocol.setDownload(func(_ context.Context, _ generation.Connection, handle generation.RemoteHandle) (*generation.ArtifactStream, error) {
			switch handle.ID {
			case "remote-a2":
				a2DownloadOnce.Do(func() { close(a2Downloaded) })
			case "remote-b1":
				b1DownloadOnce.Do(func() { close(b1Downloaded) })
			}
			return &generation.ArtifactStream{
				Body: io.NopCloser(bytes.NewReader(testkit.PNG(4, 4))), Name: handle.ID + ".png", MIMEType: "image/png",
			}, nil
		})
	})
	providerB := fixture.createProvider("Provider B", fixture.baseURL)
	a2 := fixture.submitTextOnly("node-a2", "A2")
	fixture.waitTaskStatus(a2.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-a2"
	})
	a1 := fixture.submitTextOnly("node-a1", "A1")
	select {
	case <-a1SubmitEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("A1 submit did not start")
	}
	b1 := fixture.submitForProvider("node-b1", "B1", providerB.ID, "text-to-image", nil)
	fixture.waitTaskStatus(b1.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-b1"
	})
	fixture.advanceToNextPoll(a2.ID)
	select {
	case <-a2PollEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("A2 poll did not start")
	}
	select {
	case <-b1PollEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("B1 poll did not start")
	}
	close(a2PollRelease)
	fixture.waitTaskStatus(a2.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusArchiving
	})
	close(b1PollRelease)
	fixture.waitTaskStatus(b1.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusArchiving || task.Status == generation.TaskStatusSucceeded
	})
	select {
	case <-b1Downloaded:
	case <-time.After(3 * time.Second):
		t.Fatal("B1 download was head-of-line blocked by provider-full A2")
	}
	fixture.waitTaskStatus(b1.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	select {
	case <-a2Downloaded:
		t.Fatal("A2 downloaded while provider A slot was still occupied")
	default:
	}
	a2During := fixture.taskRecord(a2.ID)
	if a2During.Status != generation.TaskStatusArchiving {
		t.Fatalf("A2 status while waiting = %s", a2During.Status)
	}
	close(a1SubmitRelease)
	fixture.waitTaskStatus(a1.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusQueued && task.RemoteTaskID == "remote-a1"
	})
	select {
	case <-a2Downloaded:
	case <-time.After(3 * time.Second):
		t.Fatal("A2 download did not resume after provider A slot was released")
	}
	fixture.waitTaskStatus(a2.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	fixture.protocol.mu.Lock()
	downloadIDs := make([]string, 0, len(fixture.protocol.downloads))
	for _, handle := range fixture.protocol.downloads {
		downloadIDs = append(downloadIDs, handle.ID)
	}
	fixture.protocol.mu.Unlock()
	if strings.Join(downloadIDs, ",") != "remote-b1,remote-a2" {
		t.Fatalf("download order = %v, want remote-b1 then remote-a2", downloadIDs)
	}
	if fixture.protocol.submitCount() != 3 {
		t.Fatalf("submit count = %d, want 3", fixture.protocol.submitCount())
	}
}
