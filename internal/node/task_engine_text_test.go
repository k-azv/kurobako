package node_test

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
)

type textDriver struct {
	mu           sync.Mutex
	chunks       []string
	err          error
	gate         chan struct{}
	ignoreCancel bool
	ready        chan struct{}
	request      generation.ExecutionRequest
	streamCount  atomic.Int64
}

func (driver *textDriver) Submit(context.Context, generation.Connection, generation.ExecutionRequest) (generation.SubmitResult, error) {
	return generation.SubmitResult{Mode: generation.SubmitModeText}, nil
}

func (driver *textDriver) GetTask(context.Context, generation.Connection, string) (generation.RemoteTask, error) {
	return generation.RemoteTask{}, nil
}

func (driver *textDriver) Download(context.Context, generation.Connection, string, *generation.RemoteOutput) (*generation.MediaOutput, error) {
	return nil, nil
}

func (driver *textDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (driver *textDriver) StreamText(ctx context.Context, _ generation.Connection, request generation.ExecutionRequest, emit func(string) error) error {
	driver.streamCount.Add(1)
	driver.mu.Lock()
	driver.request = request
	chunks := append([]string(nil), driver.chunks...)
	gate := driver.gate
	ignoreCancel := driver.ignoreCancel
	driver.mu.Unlock()
	for _, chunk := range chunks {
		if err := emit(chunk); err != nil {
			return err
		}
	}
	if driver.ready != nil {
		select {
		case driver.ready <- struct{}{}:
		default:
		}
	}
	if gate != nil {
		select {
		case <-gate:
		case <-ctx.Done():
			if ignoreCancel {
				<-gate
			} else {
				return ctx.Err()
			}
		}
	}
	return driver.err
}

func TestTextStreamCreatesBodyWithoutVersionOrMetadata(test *testing.T) {
	driver := &textDriver{chunks: []string{"第一段，", "第二段"}}
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterTextDriver(generation.ProtocolOpenAIChat, driver)
	})
	provider := createTextProvider(test, fixture, "文本成功账号")
	target, err := fixture.nodes.CreateNode(fixture.ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	downstream, err := fixture.nodes.CreateNode(fixture.ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	if err := fixture.nodes.AddNodeReference(fixture.ctx, target.ID, downstream.ID); err != nil {
		test.Fatal(err)
	}
	saveTextDraft(test, fixture, target.ID, provider.ID)
	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusSucceeded
	})
	detail, err := fixture.nodes.GetNode(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if detail.TextBody != "第一段，第二段" || detail.CurrentAssetID != finished.OutputAssetID {
		test.Fatalf("text target = %#v", detail)
	}
	if countRows(test, fixture, "generation_versions") != 0 ||
		countRows(test, fixture, "asset_metadata") != 0 {
		test.Fatal("text path created a version or metadata")
	}
	downstreamDetail, err := fixture.nodes.GetNode(fixture.ctx, downstream.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(downstreamDetail.NodeReferences) != 1 ||
		downstreamDetail.NodeReferences[0].CurrentAssetID != finished.OutputAssetID {
		test.Fatalf("downstream reference = %#v", downstreamDetail.NodeReferences)
	}
}

func TestTextStreamFailurePreservesOldBody(test *testing.T) {
	driver := &textDriver{
		chunks: []string{"不应提交"},
		err:    &generation.TaskError{Code: "stream", Message: "流中断"},
	}
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterTextDriver(generation.ProtocolOpenAIChat, driver)
	})
	provider := createTextProvider(test, fixture, "文本失败账号")
	target, err := fixture.nodes.CreateNode(fixture.ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	updated, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, target.ID, "旧正文")
	if err != nil {
		test.Fatal(err)
	}
	oldAssetID := updated.CurrentAssetID
	saveTextDraft(test, fixture, target.ID, provider.ID)
	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	failed := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusFailed
	})
	if failed.ErrorMessage != "流中断" {
		test.Fatalf("failed task = %#v", failed)
	}
	detail, err := fixture.nodes.GetNode(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if detail.TextBody != "旧正文" || detail.CurrentAssetID != oldAssetID {
		test.Fatalf("failed text update = %#v", detail)
	}
}

func TestTextBodyWriteStaysLockedWhileStreamIsActive(test *testing.T) {
	driver := &textDriver{
		chunks: []string{"进行中"}, gate: make(chan struct{}),
		ready: make(chan struct{}, 1),
	}
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterTextDriver(generation.ProtocolOpenAIChat, driver)
	})
	releaseStream := gateReleaser(test, driver.gate)
	provider := createTextProvider(test, fixture, "文本锁账号")
	target, err := fixture.nodes.CreateNode(fixture.ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, target.ID, "旧正文"); err != nil {
		test.Fatal(err)
	}
	saveTextDraft(test, fixture, target.ID, provider.ID)
	task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	select {
	case <-driver.ready:
	case <-waitDeadline(test):
		test.Fatal("text stream did not start")
	}
	if _, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, target.ID, "进行中修改"); !errors.Is(err, generation.ErrNodeLocked) {
		test.Fatalf("text body write during stream = %v", err)
	}
	if _, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID); err != nil {
		test.Fatal(err)
	}
	releaseStream()
	waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusAbandoned
	})
	if _, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, target.ID, "放弃后修改"); err != nil {
		test.Fatalf("abandon did not release text body: %v", err)
	}
}

func TestTextStreamCopiesSharedBodyAndAbandonRejectsLateChunks(test *testing.T) {
	test.Run("copy on write", func(test *testing.T) {
		driver := &textDriver{chunks: []string{"新正文"}}
		fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
			return catalog.RegisterTextDriver(generation.ProtocolOpenAIChat, driver)
		})
		provider := createTextProvider(test, fixture, "文本共享账号")
		target, err := fixture.nodes.CreateNode(fixture.ctx, "project", "text")
		if err != nil {
			test.Fatal(err)
		}
		updated, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, target.ID, "旧共享正文")
		if err != nil {
			test.Fatal(err)
		}
		oldAssetID := updated.CurrentAssetID
		holder, err := fixture.nodes.CreateNode(fixture.ctx, "project", "text")
		if err != nil {
			test.Fatal(err)
		}
		if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{
			{SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
			) VALUES('hold-text',?,?,'text','queued','provider','text','script',1,1)`,
				Args: []any{"project", holder.ID}},
			{SQL: `INSERT INTO generation_task_inputs(
				task_id,slot_index,role,kind,name,input_asset_id,input_blob_id
			) VALUES('hold-text',0,'reference','text','旧正文',?,NULL)`, Args: []any{oldAssetID}},
		}); err != nil {
			test.Fatal(err)
		}
		saveTextDraft(test, fixture, target.ID, provider.ID)
		task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
		if err != nil {
			test.Fatal(err)
		}
		finished := waitForTask(test, fixture.catalog, task.ID, func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusSucceeded
		})
		detail, err := fixture.nodes.GetNode(fixture.ctx, target.ID)
		if err != nil {
			test.Fatal(err)
		}
		if detail.TextBody != "新正文" || detail.CurrentAssetID == oldAssetID ||
			detail.CurrentAssetID != finished.OutputAssetID {
			test.Fatalf("copy-on-write target = %#v", detail)
		}
		oldBody, err := fixture.assets.GetAsset(fixture.ctx, oldAssetID)
		if err != nil {
			test.Fatal(err)
		}
		if oldBody.TextBody != "旧共享正文" {
			test.Fatalf("shared old body = %#v", oldBody)
		}
	})

	test.Run("abandon before late completion", func(test *testing.T) {
		driver := &textDriver{
			chunks: []string{"迟到正文"}, gate: make(chan struct{}),
			ignoreCancel: true, ready: make(chan struct{}, 1),
		}
		fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
			return catalog.RegisterTextDriver(generation.ProtocolOpenAIChat, driver)
		})
		releaseLateStream := gateReleaser(test, driver.gate)
		provider := createTextProvider(test, fixture, "文本放弃账号")
		target, err := fixture.nodes.CreateNode(fixture.ctx, "project", "text")
		if err != nil {
			test.Fatal(err)
		}
		updated, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, target.ID, "保留正文")
		if err != nil {
			test.Fatal(err)
		}
		oldAssetID := updated.CurrentAssetID
		saveTextDraft(test, fixture, target.ID, provider.ID)
		task, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
		if err != nil {
			test.Fatal(err)
		}
		select {
		case <-driver.ready:
		case <-waitDeadline(test):
			test.Fatal("timed out waiting for text stream")
		}
		if _, err := fixture.catalog.AbandonTask(fixture.ctx, task.ID); err != nil {
			test.Fatal(err)
		}
		releaseLateStream()
		deadline := time.Now().Add(3 * time.Second)
		for {
			current, err := fixture.catalog.GetTask(fixture.ctx, task.ID)
			if err != nil {
				test.Fatal(err)
			}
			if current.Status == generation.TaskStatusAbandoned && driver.streamCount.Load() == 1 {
				break
			}
			if time.Now().After(deadline) {
				test.Fatalf("abandoned text task = %#v", current)
			}
			time.Sleep(5 * time.Millisecond)
		}
		detail, err := fixture.nodes.GetNode(fixture.ctx, target.ID)
		if err != nil {
			test.Fatal(err)
		}
		if detail.TextBody != "保留正文" || detail.CurrentAssetID != oldAssetID ||
			countRows(test, fixture, "generation_versions") != 0 {
			test.Fatalf("late text delivery = %#v", detail)
		}
	})
}

func createTextProvider(test *testing.T, fixture *taskEngineFixture, name string) generation.ProviderSummary {
	test.Helper()
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: name, Track: generation.TrackText, PresetID: "minimax", SiteID: "cn",
		Protocol: generation.ProtocolOpenAIChat,
	})
	if err != nil {
		test.Fatal(err)
	}
	return provider
}

func saveTextDraft(test *testing.T, fixture *taskEngineFixture, nodeID, providerID string) {
	test.Helper()
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, providerID, "MiniMax-M3.1-Flash", generation.NodeKindText)
	if err != nil {
		test.Fatal(err)
	}
	draft := node.NodeDraft{
		ProviderID: providerID, ModelID: "MiniMax-M3.1-Flash", InputMode: "script",
		Prompt: "生成旁白", Params: generation.DefaultParams(model, "script"),
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, nodeID, draft); err != nil {
		test.Fatal(err)
	}
}
