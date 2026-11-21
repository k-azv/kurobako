package node_test

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

const submitCallbackChildEnv = "KUROBAKO_SUBMIT_CALLBACK_CHILD"

func TestSubmitCallbackRunsOutsideWriteScope(test *testing.T) {
	if os.Getenv(submitCallbackChildEnv) != "1" {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		command := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestSubmitCallbackRunsOutsideWriteScope$")
		command.Env = append(os.Environ(), submitCallbackChildEnv+"=1")
		output, err := command.CombinedOutput()
		if ctx.Err() != nil {
			test.Fatalf("submit callback child hung: %v\n%s", ctx.Err(), output)
		}
		if err != nil {
			test.Fatalf("submit callback child: %v\n%s", err, output)
		}
		return
	}
	driver := &asyncMediaDriver{status: generation.RemoteStatusQueued, output: testPNG(test, 3, 3)}
	fixture := newTaskEngineFixtureBase(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	project, err := fixture.projects.CreateProject(fixture.ctx, "提交回调项目")
	if err != nil {
		test.Fatal(err)
	}
	target, err := fixture.projects.CreateCanvasNode(fixture.ctx, project.ID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	imagePath := filepath.Join(test.TempDir(), "input.png")
	if err := os.WriteFile(imagePath, testPNG(test, 2, 2), 0o600); err != nil {
		test.Fatal(err)
	}
	input, err := fixture.assets.ImportImageFile(fixture.ctx, project.ID, imagePath)
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "提交回调账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, target.Node.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "reference",
		Prompt: "回调顺序", Params: generation.DefaultParams(model, "reference"),
		References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "reference"}},
	}); err != nil {
		test.Fatal(err)
	}

	events := make(chan platform.Change, 8)
	var callbackMu sync.Mutex
	var callbackErr error
	var reads atomic.Int64
	setCallbackError := func(err error) {
		callbackMu.Lock()
		if callbackErr == nil {
			callbackErr = err
		}
		callbackMu.Unlock()
	}
	unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
		if change.Resource == platform.TaskResource || change.Resource == platform.NodeResource {
			events <- change
		}
		if change.Resource != platform.TaskResource || change.Kind != "created" {
			return
		}
		current, err := fixture.catalog.GetTask(context.Background(), change.ID)
		if err != nil {
			setCallbackError(err)
			return
		}
		if current.Status != generation.TaskStatusLocalQueued {
			setCallbackError(errorString("task started before the commit callback returned"))
			return
		}
		rows, err := fixture.store.Query(context.Background(),
			"SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", change.ID)
		if err != nil {
			setCallbackError(err)
			return
		}
		if len(rows.Values) != 1 || rows.Values[0][0].(int64) != 1 {
			setCallbackError(errorString("frozen inputs are not readable in the created notification"))
			return
		}
		if _, err := fixture.projects.CreateProject(context.Background(), "通知内写入"); err != nil {
			setCallbackError(err)
			return
		}
		reads.Add(1)
	})
	defer unsubscribe()

	summary, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	deadline := time.NewTimer(3 * time.Second)
	defer deadline.Stop()
	recorded := make([]platform.Change, 0, 2)
	for len(recorded) < 2 {
		select {
		case change := <-events:
			recorded = append(recorded, change)
		case <-deadline.C:
			test.Fatalf("notifications = %#v", recorded)
		}
	}
	callbackMu.Lock()
	value := callbackErr
	callbackMu.Unlock()
	if value != nil {
		test.Fatalf("callback error: %v", value)
	}
	if reads.Load() != 1 || recorded[0].Resource != platform.TaskResource ||
		recorded[0].Kind != "created" || recorded[0].ID != summary.ID ||
		recorded[1].Resource != platform.NodeResource || recorded[1].ID != target.Node.ID {
		test.Fatalf("notification order = %#v, reads = %d", recorded, reads.Load())
	}
}

func TestSubmitFailureDoesNotNotifyOrDispatch(test *testing.T) {
	driver := &syncMediaDriver{
		release: make(chan struct{}), requestReady: make(chan struct{}, 1),
		output: testPNG(test, 3, 3),
	}
	fixture := newTaskEngineFixtureOptions(test, generation.TaskEngineOptions{
		MaxProviderTasks: 1, MaxGlobalTasks: 1, PollInterval: 10 * time.Millisecond,
		RequestTimeout: time.Second, CancelTimeout: time.Second, DownloadTimeout: time.Second,
	}, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "image-01", driver)
	})
	releaseSubmit := gateReleaser(test, driver.release)
	project, err := fixture.projects.CreateProject(fixture.ctx, "失败提交项目")
	if err != nil {
		test.Fatal(err)
	}
	target, err := fixture.projects.CreateCanvasNode(fixture.ctx, project.ID, "image", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "失败提交账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	sentinel, err := fixture.projects.CreateCanvasNode(fixture.ctx, project.ID, "image", 240, 0)
	if err != nil {
		test.Fatal(err)
	}
	saveDraft := func(nodeID, prompt string) {
		test.Helper()
		if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, nodeID, node.NodeDraft{
			ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image",
			Prompt: prompt, Params: generation.DefaultParams(model, "text-to-image"),
		}); err != nil {
			test.Fatal(err)
		}
	}
	saveDraft(target.Node.ID, "失败")
	saveDraft(sentinel.Node.ID, "哨兵")
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: fmt.Sprintf(`CREATE TRIGGER reject_task BEFORE INSERT ON generation_tasks
			WHEN NEW.node_id='%s'
			BEGIN SELECT RAISE(ABORT,'reject task'); END`, target.Node.ID),
	}}); err != nil {
		test.Fatal(err)
	}
	var eventsMu sync.Mutex
	events := []platform.Change{}
	unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
		if change.Resource != platform.TaskResource {
			return
		}
		eventsMu.Lock()
		events = append(events, change)
		eventsMu.Unlock()
	})
	defer unsubscribe()
	if _, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.Node.ID); err == nil {
		test.Fatal("submit succeeded despite the database trigger")
	}
	sentinelTask, err := fixture.nodes.SubmitNodeTask(fixture.ctx, sentinel.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	select {
	case <-driver.requestReady:
	case <-waitDeadline(test):
		test.Fatal("sentinel task did not reach the driver")
	}
	if driver.submitCount.Load() != 1 || driver.request.NodeID != sentinel.Node.ID ||
		driver.request.TaskID != sentinelTask.ID {
		test.Fatalf("driver request = %#v count=%d", driver.request, driver.submitCount.Load())
	}
	eventsMu.Lock()
	recorded := append([]platform.Change(nil), events...)
	eventsMu.Unlock()
	for _, event := range recorded {
		if event.ID != sentinelTask.ID {
			test.Fatalf("failed submit published a task event: %#v", recorded)
		}
	}
	rows, err := fixture.store.Query(fixture.ctx,
		"SELECT COUNT(*) FROM generation_tasks WHERE node_id=?", target.Node.ID)
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
		test.Fatalf("failed node task rows = %#v, %v", rows.Values, err)
	}
	releaseSubmit()
}

type errorString string

func (value errorString) Error() string { return string(value) }
