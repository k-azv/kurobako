package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/app"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
	"github.com/k-azv/kurobako/internal/generation/provider/minimax"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
	"github.com/k-azv/kurobako/locales"
)

const desktopChildEnv = "KUROBAKO_ASSEMBLY_CHILD"

func must[T any](v T, err error) func(*testing.T) T {
	return func(t *testing.T) T {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
}

func mustOK(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

var desktopEngineClockOrigin = time.Now()

func withFastDesktopEngine(opts *app.Options) {
	opts.Engine.GlobalSlotLimit, opts.Engine.PerProviderSlotLimit = 4, 4
	opts.Engine.Now = func() time.Time {
		return desktopEngineClockOrigin.Add(time.Since(desktopEngineClockOrigin) * 20)
	}
	opts.Engine.After = func(duration time.Duration) <-chan time.Time {
		if duration > 0 {
			duration /= 20
		}
		if duration < time.Millisecond {
			duration = time.Millisecond
		}
		return time.After(duration)
	}
}

func openDesktopServices(t *testing.T, opts ...func(*app.Options)) *app.Services {
	t.Helper()
	dataDir := t.TempDir()
	return openDesktopServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), opts...)
}

func openDesktopServicesAt(t *testing.T, dataDir, dbPath string, opts ...func(*app.Options)) *app.Services {
	t.Helper()
	cfg := app.Options{DataDir: dataDir, DBPath: dbPath}
	for _, opt := range opts {
		if opt != nil {
			opt(&cfg)
		}
	}
	if cfg.RegisterRegistry == nil {
		cfg.RegisterRegistry = func(reg *generation.Registry) error {
			if _, err := llm.Register(reg, llm.Options{DataDir: cfg.DataDir}); err != nil {
				return err
			}
			return minimax.Register(reg, minimax.Options{DataDir: cfg.DataDir})
		}
	}
	services := must(app.Assemble(context.Background(), cfg))(t)
	t.Cleanup(func() { _ = services.Close() })
	return services
}

// runDesktopChild 在独立子进程中隔离会修改 mygo.App 全局钩子的桌面退出测试
func runDesktopChild(t *testing.T, name string) bool {
	t.Helper()
	if os.Getenv(desktopChildEnv) == "1" {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, os.Args[0], "-test.run=^"+name+"$")
	command.Env = append(os.Environ(), desktopChildEnv+"=1")
	output, err := command.CombinedOutput()
	if ctx.Err() != nil {
		t.Fatalf("%s child hung: %v\n%s", name, ctx.Err(), output)
	}
	if err != nil {
		t.Fatalf("%s child: %v\n%s", name, err, output)
	}
	return true
}

func createDesktopMediaProvider(t *testing.T, services *app.Services, name, baseURL string) generation.ProviderSummary {
	t.Helper()
	models := []generation.ProviderModelInput{
		{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
		{ModelID: "image-01", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
	}
	return must(services.Catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: name, PresetID: "minimax", BaseURL: baseURL, APIKey: "desktop-media-key", Models: models,
	}))(t)
}

func saveDesktopConfig(t *testing.T, services *app.Services, nodeID, providerID, modelID, kind, mode, prompt string, refs []node.ReferenceSlot) {
	t.Helper()
	ctx := context.Background()
	model := services.Catalog.ResolveModelForNode(ctx, providerID, modelID, kind)
	current := must(services.Nodes.GetNodeConfig(ctx, nodeID))(t)
	current.ProviderID, current.ModelID, current.InputMode = providerID, modelID, mode
	current.Prompt = generation.PromptTokensFromText(prompt)
	current.Params = generation.DefaultParamValues(model.Capabilities, mode)
	if refs != nil {
		current.References = refs
	}
	must(services.Nodes.SaveNodeConfig(ctx, nodeID, current))(t)
}

func waitDesktopTask(t *testing.T, catalog *generation.Service, taskID string, pred func(generation.TaskSummary) bool) generation.TaskSummary {
	t.Helper()
	var last generation.TaskSummary
	testkit.Eventually(t, 5*time.Second, fmt.Sprintf("task %s", taskID), func() bool {
		last = must(catalog.GetTask(context.Background(), taskID))(t)
		return pred(last)
	})
	return last
}

var (
	desktopMP4Once sync.Once
	desktopMP4Data []byte
	desktopMP4Err  error
)

func cachedDesktopMP4(t *testing.T) []byte {
	t.Helper()
	desktopMP4Once.Do(func() {
		dir, err := os.MkdirTemp("", "kurobako-desktop-mp4-*")
		if err != nil {
			desktopMP4Err = err
			return
		}
		defer os.RemoveAll(dir)
		path := filepath.Join(dir, "sample.mp4")
		if out, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=16x16:rate=10", "-t", "0.2", "-c:v", "mpeg4", path).CombinedOutput(); err != nil {
			desktopMP4Err = fmt.Errorf("ffmpeg: %v %s", err, out)
			return
		}
		desktopMP4Data, desktopMP4Err = os.ReadFile(path)
	})
	if desktopMP4Err != nil {
		t.Fatalf("cached desktop mp4: %v", desktopMP4Err)
	}
	return desktopMP4Data
}

func TestQuitConfirmationStatesActiveCountAndConsequence(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		locale, title, message string
		buttons                []string
		count                  int
	}{
		{
			locale: "zh-Hans", title: "确认退出 Kurobako", count: 3,
			message: "当前仍有 3 个进行中的任务，退出后将中断本地未发出的排队任务以及排队或运行中的本地媒体处理任务，已发往远端的任务会在下次启动时继续接回",
			buttons: []string{"取消", "确认退出"},
		},
		{
			locale: "en", title: "Quit Kurobako?", count: 1,
			message: "There is 1 task still in progress. Quitting will interrupt unsent locally queued tasks and any queued or running local media jobs, while tasks already sent remotely will resume on the next launch.",
			buttons: []string{"Cancel", "Quit"},
		},
		{
			locale: "en", title: "Quit Kurobako?", count: 3,
			message: "There are 3 tasks still in progress. Quitting will interrupt unsent locally queued tasks and any queued or running local media jobs, while tasks already sent remotely will resume on the next launch.",
			buttons: []string{"Cancel", "Quit"},
		},
	} {
		spec := quitConfirmation(locales.In(tc.locale), tc.count)
		if spec.Title != tc.title || spec.Message != tc.message || !slices.Equal(spec.Buttons, tc.buttons) {
			t.Fatalf("quitConfirmation(%q, %d) = (%q, %q, %q), want (%q, %q, %q)", tc.locale, tc.count, spec.Title, spec.Message, spec.Buttons, tc.title, tc.message, tc.buttons)
		}
	}
}

func TestAssemblyShutdownCancelsBlockedWorkerAndKeepsIntermediateState(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestAssemblyShutdownCancelsBlockedWorkerAndKeepsIntermediateState") {
		return
	}
	entered, canceled := make(chan struct{}, 1), make(chan struct{})
	emergency := make(chan struct{})
	var enterOnce, cancelOnce, emergentOnce sync.Once
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/image_generation" {
			http.NotFound(w, r)
			return
		}
		_, _ = io.Copy(io.Discard, r.Body)
		enterOnce.Do(func() {
			select {
			case entered <- struct{}{}:
			default:
			}
		})
		select {
		case <-r.Context().Done():
		case <-emergency:
		}
		cancelOnce.Do(func() { close(canceled) })
	}))
	t.Cleanup(func() {
		emergentOnce.Do(func() { close(emergency) })
		srv.Close()
	})
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	s := openDesktopServicesAt(t, dataDir, dbPath, withFastDesktopEngine)
	prov := createDesktopMediaProvider(t, s, "关闭账号", srv.URL)
	ctx := context.Background()
	proj := must(s.Projects.CreateProject(ctx, "关闭项目"))(t)
	nodeView := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	inputPath := filepath.Join(t.TempDir(), "shutdown-in.png")
	mustOK(t, os.WriteFile(inputPath, testkit.PNGShade(6, 4, 10), 0o600))
	input := must(s.Assets.ImportImageFile(ctx, proj.ID, inputPath))(t)
	saveDesktopConfig(t, s, nodeView.Node.ID, prov.ID, "image-01", generation.NodeKindImage, "reference", "关闭等待",
		[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "reference"}})
	shell := &desktop{}
	shell.configure(s, nil)
	task, err := s.Nodes.SubmitNodeTask(ctx, nodeView.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("worker did not reach blocked submit")
	}
	shutCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if err := shell.shutdown(shutCtx); err != nil {
		t.Fatal(err)
	}
	select {
	case <-canceled:
	case <-time.After(2 * time.Second):
		t.Fatal("worker did not observe shutdown cancellation")
	}

	reopened := testkit.OpenStoreAt(t, dbPath)
	rows, err := reopened.Query(ctx, "SELECT status,submit_evidence,remote_task_id FROM generation_tasks WHERE id=?", task.ID)
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0] != "submitting" ||
		rows.Values[0][1] != string(generation.SubmitEvidenceAmbiguous) || rows.Values[0][2] != "" {
		t.Fatalf("persisted intermediate task = %#v, %v", rows.Values, err)
	}
	if testkit.RowCount(t, reopened, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID) != 1 ||
		testkit.RowCount(t, reopened, "SELECT COUNT(*) FROM generation_versions WHERE task_id=?", task.ID) != 0 {
		t.Fatal("unexpected frozen inputs or versions after shutdown")
	}
	if _, err := reopened.Query(ctx, "SELECT 1"); err != nil {
		t.Fatal(err)
	}
	testkit.AssertForeignKeys(t, reopened)
}

func TestQuitCancelDoesNotPauseScheduler(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestQuitCancelDoesNotPauseScheduler") {
		return
	}
	ctx := context.Background()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	s := openDesktopServices(t, withFastDesktopEngine)
	shell := &desktop{}
	shell.configure(s, nil)
	t.Cleanup(func() { _ = shell.shutdown(context.Background()) })

	proj := must(s.Projects.CreateProject(ctx, "退出取消"))(t)
	prov := createDesktopMediaProvider(t, s, "退出取消账号", fake.URL())
	first := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	saveDesktopConfig(t, s, first.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "取消确认期间的任务", nil)
	t1 := must(s.Nodes.SubmitNodeTask(ctx, first.Node.ID))(t)
	waitDesktopTask(t, s.Catalog, t1.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})

	confirmedCount := -1
	shell.confirmQuit = func(active int) (bool, error) {
		confirmedCount = active
		return false, nil
	}
	if quitting, err := shell.attemptQuit(ctx, false); quitting || err != nil || confirmedCount != 1 || shell.quitPending || shell.allowQuit {
		t.Fatalf("canceled quit = (%v, %v), count=%d pending=%v allow=%v", quitting, err, confirmedCount, shell.quitPending, shell.allowQuit)
	}
	second := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "video", 240, 0))(t)
	saveDesktopConfig(t, s, second.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "取消确认后仍需派发", nil)
	t2 := must(s.Nodes.SubmitNodeTask(ctx, second.Node.ID))(t)
	waitDesktopTask(t, s.Catalog, t2.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})
}

func TestQuitConfirmationDelayDoesNotConsumeFinalizeBudget(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestQuitConfirmationDelayDoesNotConsumeFinalizeBudget") {
		return
	}
	ctx := context.Background()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	s := openDesktopServices(t, withFastDesktopEngine)
	shell := &desktop{}
	shell.configure(s, nil)
	const budget = 250 * time.Millisecond
	shell.quitFinalizeTimeout = budget
	proj := must(s.Projects.CreateProject(ctx, "确认耗时"))(t)
	prov := createDesktopMediaProvider(t, s, "确认耗时账号", fake.URL())
	cn := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	saveDesktopConfig(t, s, cn.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "确认耗时任务", nil)
	task := must(s.Nodes.SubmitNodeTask(ctx, cn.Node.ID))(t)
	waitDesktopTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})

	var (
		saveCtxErr   error
		saveDeadline time.Duration
	)
	shell.coordinator = platform.NewQuitCoordinator(s.Store, s.Changes, func(saveCtx context.Context) error {
		saveCtxErr = saveCtx.Err()
		if deadline, ok := saveCtx.Deadline(); ok {
			saveDeadline = time.Until(deadline)
		}
		return errors.New("probe save failed")
	}, s.Catalog, s.Media)
	shell.confirmQuit = func(int) (bool, error) {
		timer := time.NewTimer(budget + 150*time.Millisecond)
		defer timer.Stop()
		<-timer.C
		return true, nil
	}
	quitting, err := shell.attemptQuit(ctx, false)
	if quitting || !errors.Is(err, platform.ErrQuitSaveFailed) {
		t.Fatalf("probe quit = (%v, %v)", quitting, err)
	}
	if saveCtxErr != nil || saveDeadline < budget/2 {
		t.Fatalf("save context err=%v remaining=%v, want remaining > %v", saveCtxErr, saveDeadline, budget/2)
	}
	if shell.quitPending || shell.allowQuit {
		t.Fatalf("quit state after failed save = pending=%v allow=%v", shell.quitPending, shell.allowQuit)
	}
}

func TestQuitDoesNotConfirmForOnlyUncertainTasks(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestQuitDoesNotConfirmForOnlyUncertainTasks") {
		return
	}
	ctx := context.Background()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetFault("/v2/video_generation", testkit.MiniMaxFault{
		Status: http.StatusServiceUnavailable, Body: `{"error":{"message":"unavailable"}}`,
	})
	s := openDesktopServices(t, withFastDesktopEngine)
	shell := &desktop{}
	shell.configure(s, nil)
	proj := must(s.Projects.CreateProject(ctx, "待确认退出"))(t)
	prov := createDesktopMediaProvider(t, s, "待确认账号", fake.URL())
	cn := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	saveDesktopConfig(t, s, cn.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "待确认任务", nil)
	task := must(s.Nodes.SubmitNodeTask(ctx, cn.Node.ID))(t)
	uncertain := waitDesktopTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusUncertain
	})
	if uncertain.RemoteTaskID != "" {
		t.Fatalf("uncertain task has remote id %q", uncertain.RemoteTaskID)
	}
	if count, err := s.Catalog.ActiveLocalTaskCount(ctx); err != nil || count != 0 {
		t.Fatalf("ActiveLocalTaskCount = %d, %v", count, err)
	}
	confirmCalls := 0
	shell.confirmQuit = func(int) (bool, error) {
		confirmCalls++
		return false, nil
	}
	if quitting, err := shell.attemptQuit(ctx, false); err != nil || !quitting || confirmCalls != 0 || shell.quitPending || !shell.allowQuit {
		t.Fatalf("uncertain-only quit = (%v, %v), confirms=%d", quitting, err, confirmCalls)
	}
}

func TestQuitSaveFailureResumesSchedulerAndRestartRecoversRemoteTask(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestQuitSaveFailureResumesSchedulerAndRestartRecoversRemoteTask") {
		return
	}
	ctx := context.Background()
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	fake.SetMediaBytes(nil, nil, cachedDesktopMP4(t))
	s := openDesktopServicesAt(t, dataDir, dbPath, withFastDesktopEngine)
	shell := &desktop{}
	shell.configure(s, nil)

	proj := must(s.Projects.CreateProject(ctx, "保存失败恢复"))(t)
	prov := createDesktopMediaProvider(t, s, "保存失败账号", fake.URL())
	first := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	saveDesktopConfig(t, s, first.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "退出恢复任务", nil)
	t1 := must(s.Nodes.SubmitNodeTask(ctx, first.Node.ID))(t)
	waitDesktopTask(t, s.Catalog, t1.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})

	confirmCalls := 0
	pausedDuringSave := false
	shell.confirmQuit = func(int) (bool, error) {
		confirmCalls++
		return true, nil
	}
	shell.coordinator = platform.NewQuitCoordinator(s.Store, s.Changes, func(saveCtx context.Context) error {
		_, _, submitErr := s.Catalog.SubmitTask(saveCtx, generation.TaskSubmission{
			ProjectID: proj.ID, NodeID: first.Node.ID, NodeKind: generation.NodeKindVideo,
			ProviderID: prov.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video",
		})
		pausedDuringSave = errors.Is(submitErr, generation.ErrTaskEnginePaused)
		return errors.New("flush pending failed")
	}, s.Catalog, s.Media)
	if quitting, err := shell.attemptQuit(ctx, false); quitting || !errors.Is(err, platform.ErrQuitSaveFailed) ||
		!pausedDuringSave || confirmCalls != 1 || shell.quitPending || shell.allowQuit {
		t.Fatalf("save failure quit = (%v, %v) paused=%v confirms=%d", quitting, err, pausedDuringSave, confirmCalls)
	}
	if _, err := s.Projects.CreateProject(ctx, "恢复后写入"); err != nil {
		t.Fatalf("database not writable after save failure: %v", err)
	}
	second := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "video", 240, 0))(t)
	saveDesktopConfig(t, s, second.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "恢复后继续派发", nil)
	t2 := must(s.Nodes.SubmitNodeTask(ctx, second.Node.ID))(t)
	waitDesktopTask(t, s.Catalog, t2.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})

	submitsBeforeRestart := fake.Count("/v2/video_generation")
	mustOK(t, s.Close())
	fake.CompleteQueued()
	restarted := openDesktopServicesAt(t, dataDir, dbPath, withFastDesktopEngine)
	r1 := waitDesktopTask(t, restarted.Catalog, t1.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded
	})
	r2 := waitDesktopTask(t, restarted.Catalog, t2.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded
	})
	if r1.OutputAssetID == "" || r2.OutputAssetID == "" ||
		r1.RemoteTaskID == "" || r2.RemoteTaskID == "" ||
		fake.Count("/v2/video_generation") != submitsBeforeRestart ||
		fake.Count("/v2/query/video_generation/") == 0 {
		t.Fatalf("recovered tasks = %#v / %#v submits=%d queries=%d",
			r1, r2, fake.Count("/v2/video_generation"), fake.Count("/v2/query/video_generation/"))
	}
	if detail := must(restarted.Nodes.GetNode(ctx, first.Node.ID))(t); detail.CurrentAssetID != r1.OutputAssetID {
		t.Fatalf("recovered node = %#v", detail)
	}
	saveDesktopConfig(t, restarted, first.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "恢复后已解锁", nil)
}

func TestGenerationAPIOpenProviderConfigFileUsesWhitelistAndInjectedOpener(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	valid := []byte("{\n  \"schema_version\": 1,\n  \"providers\": []\n}\n")
	mustOK(t, os.WriteFile(filepath.Join(dataDir, "providers.json"), valid, 0o600))
	mustOK(t, os.WriteFile(filepath.Join(dataDir, "providers.json.bak"), valid, 0o600))
	services := openDesktopServicesAt(t, dataDir, filepath.Join(dataDir, "config-open.db"))
	opened := []string{}
	api := generationAPI{service: services.Catalog, openConfigPath: func(path string) error {
		opened = append(opened, path)
		return nil
	}}
	mustOK(t, api.OpenProviderConfigFile(ctx, generation.ProviderConfigFileTarget{Kind: "primary"}))
	mustOK(t, api.OpenProviderConfigFile(ctx, generation.ProviderConfigFileTarget{Kind: "backup"}))
	if len(opened) != 2 || opened[0] != filepath.Join(dataDir, "providers.json") ||
		opened[1] != filepath.Join(dataDir, "providers.json.bak") {
		t.Fatalf("opened paths = %v", opened)
	}
	for _, target := range []generation.ProviderConfigFileTarget{
		{Kind: "corrupt", FileID: "not-registered"},
		{Kind: "custom", FileID: opened[0]},
	} {
		err := api.OpenProviderConfigFile(ctx, target)
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != "provider_config_file_forbidden" {
			t.Fatalf("forbidden %#v err = %v", target, err)
		}
	}
	if len(opened) != 2 {
		t.Fatalf("forbidden target reached opener: %v", opened)
	}
	apiWithoutOpener := generationAPI{service: services.Catalog}
	if err := apiWithoutOpener.OpenProviderConfigFile(ctx, generation.ProviderConfigFileTarget{Kind: "primary"}); err == nil {
		t.Fatal("missing opener should fail")
	}
}

// serial: 修改进程级 MYGO_LOCALE，验证绑定按当前界面语言读取副本后缀
func TestProjectsAPIDuplicateProjectUsesActiveLocaleSuffix(t *testing.T) {
	ctx := context.Background()
	s := openDesktopServices(t)
	api := projectsAPI{service: s.Projects}
	for _, tc := range []struct {
		locale string
		want   string
	}{
		{locale: "en", want: "镜 Copy"},
		{locale: "zh-Hans", want: "镜 副本"},
	} {
		t.Run(tc.locale, func(t *testing.T) {
			t.Setenv("MYGO_LOCALE", tc.locale)
			src := must(s.Projects.CreateProject(ctx, "镜"))(t)
			clone := must(api.DuplicateProject(ctx, src.ID))(t)
			if clone.Name != tc.want || clone.ID == src.ID || clone.PinnedAt != nil {
				t.Fatalf("DuplicateProject binding clone = %+v, want name %q unpinned with new id", clone, tc.want)
			}
		})
	}
}

type failingDesktopBlobHolderChecker struct {
	mu  sync.Mutex
	err error
}

func (c *failingDesktopBlobHolderChecker) BlobHolders(context.Context, string) ([]asset.BlobHolder, error) {
	c.mu.Lock()
	err := c.err
	c.mu.Unlock()
	return nil, err
}

func (c *failingDesktopBlobHolderChecker) clear() {
	c.mu.Lock()
	c.err = nil
	c.mu.Unlock()
}

func TestBindingsDeleteProjectClearsUndoRoutesFirstFillAndEncodesWireErrors(t *testing.T) {
	t.Parallel()
	services := openDesktopServices(t)
	ctx := context.Background()
	projAPI := projectsAPI{service: services.Projects, undo: services.Undo}
	nodeAPI := nodesAPI{service: services.Nodes, undo: services.Undo}

	// 1. 空节点首填经绑定路由进入撤销栈，压入 node_content 并可撤销恢复为空节点
	proj := must(projAPI.CreateProject(ctx, "统一首填与删项清栈"))(t)
	emptyNode := must(projAPI.CreateCanvasNode(ctx, proj.ID, "image", 10, 20))(t)
	imgAsset := must(services.Assets.ImportImageFile(ctx, proj.ID, testkit.WritePNG(t, "", "first.png", 4, 4)))(t)
	must(nodeAPI.FillEmptyNodeFromAsset(ctx, emptyNode.Node.ID, imgAsset.ID))(t)
	st := must(services.Undo.State(ctx, proj.ID))(t)
	if st.Depth != 2 || st.NextKind != undo.KindNodeContent {
		t.Fatalf("FillEmptyNodeFromAsset state = %#v", st)
	}
	undoRes := must(services.Undo.Undo(ctx, proj.ID))(t)
	if !undoRes.Applied || undoRes.Kind != undo.KindNodeContent ||
		undoRes.State.Depth != 1 || undoRes.State.NextKind != undo.KindCreateNode {
		t.Fatalf("undo FillEmptyNodeFromAsset = %#v", undoRes)
	}
	restored := must(nodeAPI.GetNode(ctx, emptyNode.Node.ID))(t)
	if restored.CurrentAssetID != "" || restored.TypeLocked || restored.Name != emptyNode.Node.Name {
		t.Fatalf("restored empty node = %#v", restored)
	}

	// 2. DeleteProject 数据库事务提交后即便 Blob 回收失败，也必须清空项目撤销栈并注销活跃 pending
	pending := must(services.Assets.BeginPendingUpload(ctx, proj.ID, "image", "orphan.png"))(t)
	sentinel := errors.New("reclaim failed sentinel")
	checker := &failingDesktopBlobHolderChecker{err: sentinel}
	services.Assets.RegisterBlobHolderChecker(checker)
	delErr := projAPI.DeleteProject(ctx, proj.ID)
	if !errors.Is(delErr, sentinel) || !errors.Is(delErr, project.ErrProjectReclaimFailed) {
		t.Fatalf("DeleteProject err = %v, want wrapped sentinel + ErrProjectReclaimFailed", delErr)
	}
	if afterClear := must(services.Undo.State(ctx, proj.ID))(t); afterClear.CanUndo || afterClear.Depth != 0 {
		t.Fatalf("undo stack leaked after committed DeleteProject: %#v", afterClear)
	}
	checker.clear()
	mustOK(t, services.Assets.CleanupIncompleteArchives(ctx))
	if _, err := services.Assets.GetAsset(ctx, pending.ID); !errors.Is(err, asset.ErrAssetNotFound) {
		t.Fatalf("pending upload survived DeleteProject: err=%v", err)
	}

	// 3. 活跃任务阻断 DeleteProject/DeleteCanvasNodes 返回结构化错误且不清空撤销栈；解锁后经绑定删除并由 undoAPI 撤销恢复
	activeProj := must(projAPI.CreateProject(ctx, "绑定守卫与转发"))(t)
	pinned := must(projAPI.SetProjectPinned(ctx, activeProj.ID, true))(t)
	if pinned.PinnedAt == nil {
		t.Fatalf("SetProjectPinned = %#v", pinned)
	}
	if listed := must(projAPI.ListProjects(ctx))(t); len(listed) != 1 || listed[0].ID != activeProj.ID {
		t.Fatalf("ListProjects = %#v", listed)
	}
	genAPI := generationAPI{service: services.Catalog}
	undoBinding := undoAPI{service: services.Undo}
	lockedNode := must(projAPI.CreateCanvasNode(ctx, activeProj.ID, "image", 0, 0))(t)
	if _, err := services.Store.Transaction(ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at) VALUES('bind-active-task',?,?,'image','queued','p','m','reference','','{}',1,1)`,
		Args: []any{activeProj.ID, lockedNode.Node.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	if task := must(genAPI.GetTask(ctx, "bind-active-task"))(t); task.ID != "bind-active-task" || task.Status != generation.TaskStatusQueued {
		t.Fatalf("generationAPI.GetTask = %#v", task)
	}
	if snap := must(genAPI.GetProjectTasksSnapshot(ctx, activeProj.ID, 10))(t); len(snap.ListTasks) != 1 || snap.ListTasks[0].ID != "bind-active-task" {
		t.Fatalf("generationAPI.GetProjectTasksSnapshot = %#v", snap)
	}
	if err := projAPI.DeleteProject(ctx, activeProj.ID); !errors.Is(err, project.ErrProjectHasActiveTasks) || !strings.HasPrefix(err.Error(), platform.AppErrorPrefix) {
		t.Fatalf("blocked DeleteProject = %v", err)
	}
	if st := must(undoBinding.State(ctx, activeProj.ID))(t); !st.CanUndo || st.Depth != 1 {
		t.Fatalf("blocked DeleteProject cleared undo stack: %#v", st)
	}
	if err := projAPI.DeleteCanvasNodes(ctx, activeProj.ID, []string{lockedNode.Node.ID}); !errors.Is(err, generation.ErrNodeLocked) || !strings.HasPrefix(err.Error(), platform.AppErrorPrefix) {
		t.Fatalf("blocked DeleteCanvasNodes = %v", err)
	}
	if _, err := services.Store.Transaction(ctx, []sqlite.Statement{{
		SQL: `UPDATE generation_tasks SET status='succeeded',updated_at=2 WHERE id='bind-active-task'`,
	}}); err != nil {
		t.Fatal(err)
	}
	mustOK(t, projAPI.DeleteCanvasNodes(ctx, activeProj.ID, []string{lockedNode.Node.ID}))
	if canvas := must(projAPI.GetCanvas(ctx, activeProj.ID))(t); len(canvas.Nodes) != 0 {
		t.Fatalf("canvas after DeleteCanvasNodes = %#v", canvas)
	}
	if undone := must(undoBinding.Undo(ctx, activeProj.ID))(t); !undone.Applied || undone.Kind != undo.KindDeleteSelection {
		t.Fatalf("undoAPI.Undo after DeleteCanvasNodes = %#v", undone)
	}
	if canvas := must(projAPI.GetCanvas(ctx, activeProj.ID))(t); len(canvas.Nodes) != 1 || canvas.Nodes[0].Node.ID != lockedNode.Node.ID {
		t.Fatalf("canvas after undoAPI.Undo = %#v", canvas)
	}

	// 4. Undo.Redo 与扩展 StackState 字段经绑定暴露：移动节点撤销后可重做，跳过与空栈结构化返回
	moveProj := must(projAPI.CreateProject(ctx, "重做绑定"))(t)
	moveNode := must(services.Projects.CreateCanvasNode(ctx, moveProj.ID, "image", 10, 20))(t)
	mustOK(t, projAPI.UpdateNodePositions(ctx, moveProj.ID, []project.Position{
		{ID: moveNode.Node.ID, X: 60, Y: 70, ZIndex: moveNode.ZIndex},
	}))
	if st := must(undoBinding.State(ctx, moveProj.ID))(t); !st.CanUndo || st.Depth != 1 || st.CanRedo || st.RedoDepth != 0 {
		t.Fatalf("move state = %#v", st)
	}
	undoneMove := must(undoBinding.Undo(ctx, moveProj.ID))(t)
	if !undoneMove.Applied || undoneMove.Kind != undo.KindMoveNodes ||
		!undoneMove.State.CanRedo || undoneMove.State.RedoDepth != 1 ||
		undoneMove.State.NextRedoKind != undo.KindMoveNodes {
		t.Fatalf("undoAPI.Undo move = %#v", undoneMove)
	}
	redoneMove := must(undoBinding.Redo(ctx, moveProj.ID))(t)
	if !redoneMove.Applied || redoneMove.Kind != undo.KindMoveNodes ||
		redoneMove.TargetNodeID != moveNode.Node.ID ||
		!redoneMove.State.CanUndo || redoneMove.State.CanRedo || redoneMove.State.RedoDepth != 0 {
		t.Fatalf("undoAPI.Redo move = %#v", redoneMove)
	}
	movedPositions := must(projAPI.GetCanvasPositions(ctx, moveProj.ID, []string{moveNode.Node.ID}))(t)
	if len(movedPositions) != 1 || movedPositions[0].X != 60 || movedPositions[0].Y != 70 {
		t.Fatalf("redone positions = %#v", movedPositions)
	}
	emptyRedo := must(undoBinding.Redo(ctx, moveProj.ID))(t)
	if emptyRedo.Applied || emptyRedo.State.CanRedo || emptyRedo.State.RedoDepth != 0 {
		t.Fatalf("empty undoAPI.Redo = %#v", emptyRedo)
	}
	// 删除项目同时清空双栈
	if _, err := undoBinding.Undo(ctx, moveProj.ID); err != nil {
		t.Fatal(err)
	}
	if st := must(undoBinding.State(ctx, moveProj.ID))(t); !st.CanRedo || st.RedoDepth != 1 {
		t.Fatalf("redo state before delete = %#v", st)
	}
	mustOK(t, projAPI.DeleteProject(ctx, moveProj.ID))
	if st := must(undoBinding.State(ctx, moveProj.ID))(t); st.CanUndo || st.CanRedo || st.Depth != 0 || st.RedoDepth != 0 {
		t.Fatalf("state after DeleteProject = %#v", st)
	}
	_, missingRedoErr := undoBinding.Redo(ctx, moveProj.ID)
	if missingRedoErr != nil {
		t.Fatalf("empty Redo error = %v", missingRedoErr)
	}
	// 结构化错误编码经绑定保持
	_, missingUndoErr := undoBinding.Undo(ctx, "")
	if missingUndoErr == nil || !strings.HasPrefix(missingUndoErr.Error(), platform.AppErrorPrefix) ||
		!strings.Contains(missingUndoErr.Error(), `"code":"project_id_required"`) {
		t.Fatalf("Undo empty project error = %v", missingUndoErr)
	}

	// 5. 绑定层错误统一编码为结构化 kurobako_err: 协议载荷
	_, missingErr := nodeAPI.GetNode(ctx, "missing-node")
	if missingErr == nil || !strings.HasPrefix(missingErr.Error(), platform.AppErrorPrefix) {
		t.Fatalf("binding error = %v", missingErr)
	}
	if appErr, ok := platform.AsAppError(missingErr); !ok || appErr.Code != "node_not_found" {
		t.Fatalf("binding app error = %v", missingErr)
	}
	if !strings.Contains(missingErr.Error(), `"code":"node_not_found"`) {
		t.Fatalf("binding encoded error = %q", missingErr.Error())
	}
}

func TestProjectsAPIBatchExportRegistersTrustedDirAndShutdownPathsCloseExports(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openDesktopServices(t)
	opened := []string{}
	files := &desktopFiles{openPath: func(dir string) error {
		opened = append(opened, dir)
		return nil
	}}
	api := projectsAPI{service: s.Projects, undo: s.Undo, files: files}

	proj := must(api.CreateProject(ctx, "绑定批量导出"))(t)
	img := must(s.Assets.ImportImageFile(ctx, proj.ID, testkit.WritePNG(t, "", "pic.png", 6, 6)))(t)
	cn := must(api.CreateCanvasNodeFromAsset(ctx, proj.ID, img.ID, 0, 0))(t)

	candidates := must(api.GetBatchExportCandidates(ctx, proj.ID))(t)
	if len(candidates.CanvasNodes) != 1 || candidates.CanvasNodes[0].NodeID != cn.Node.ID {
		t.Fatalf("candidates = %#v", candidates)
	}

	// 零成功项（全部失败）不得登记目录白名单
	failedDir := t.TempDir()
	failedRes := must(api.ExportProjectBatch(ctx, project.BatchExportRequest{
		ProjectID: proj.ID,
		JobID:     "job-bind-fail",
		Source:    project.BatchExportSourceCanvasNodes,
		TargetDir: failedDir,
		Items:     []project.BatchExportItemRequest{{ID: cn.Node.ID, ExpectedAssetID: "wrong-id"}},
	}))(t)
	if failedRes.ExportedCount != 0 || failedRes.FailedCount != 1 {
		t.Fatalf("failedRes = %#v", failedRes)
	}
	if err := files.OpenExportDirectory(ctx, failedDir); err == nil {
		t.Fatal("failed export unexpectedly whitelisted directory")
	}

	// 成功导出后应自动登记白名单并允许 OpenExportDirectory 打开
	okDir := t.TempDir()
	okRes := must(api.ExportProjectBatch(ctx, project.BatchExportRequest{
		ProjectID: proj.ID,
		JobID:     "job-bind-ok",
		Source:    project.BatchExportSourceCanvasNodes,
		TargetDir: okDir,
		Items:     []project.BatchExportItemRequest{{ID: cn.Node.ID, ExpectedAssetID: img.ID}},
	}))(t)
	if okRes.ExportedCount != 1 {
		t.Fatalf("okRes = %#v", okRes)
	}
	mustOK(t, files.OpenExportDirectory(ctx, okDir))
	wantEval, _ := filepath.EvalSymlinks(okDir)
	if len(opened) != 1 || opened[0] != wantEval {
		t.Fatalf("opened = %v, want [%q]", opened, wantEval)
	}

	// QuitCoordinator 须包含 BatchExportCloser：在真实写入第 2 个文件 .kurobako-export-*.tmp 期间关闭不死锁、保留第 1 个文件、零残片并拒绝新作业
	if api.CancelBatchExport(ctx, "job-bind-early") {
		t.Fatal("early cancel returned true")
	}
	shell := &desktop{services: s}
	shell.coordinator = platform.NewQuitCoordinator(
		s.Store, s.Changes, nil, s.Projects.BatchExportCloser(), s.Catalog, s.Media,
	)
	assertMidWriteBatchExportShutdown(t, s, proj.ID, "coordinator.Shutdown", func() error {
		return shell.coordinator.Shutdown(ctx)
	})
	afterQuitDir := t.TempDir()
	_, err := api.ExportProjectBatch(ctx, project.BatchExportRequest{
		ProjectID: proj.ID, JobID: "job-after-quit", Source: project.BatchExportSourceCanvasNodes,
		TargetDir: afterQuitDir, Items: []project.BatchExportItemRequest{{ID: cn.Node.ID, ExpectedAssetID: img.ID}},
	})
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "export_cancelled" {
		t.Fatalf("export after coordinator.Shutdown err = %v, want export_cancelled", err)
	}

	// forceShutdownResources 路径同样须在真实临时文件写入期间取消、等待清理完成且零残片
	s2 := openDesktopServices(t)
	proj2 := must(s2.Projects.CreateProject(ctx, "强制关闭批量导出"))(t)
	img2 := must(s2.Assets.ImportImageFile(ctx, proj2.ID, testkit.WritePNG(t, "", "pic2.png", 6, 6)))(t)
	cn2 := must(s2.Projects.CreateCanvasNodeFromAsset(ctx, proj2.ID, img2.ID, 0, 0))(t)
	shell2 := &desktop{services: s2}
	assertMidWriteBatchExportShutdown(t, s2, proj2.ID, "forceShutdownResources", func() error {
		shell2.forceShutdownResources()
		return nil
	})
	_, err = s2.Projects.ExportProjectBatch(ctx, project.BatchExportRequest{
		ProjectID: proj2.ID, JobID: "job-after-force", Source: project.BatchExportSourceCanvasNodes,
		TargetDir: t.TempDir(), Items: []project.BatchExportItemRequest{{ID: cn2.Node.ID, ExpectedAssetID: img2.ID}},
	}, nil)
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "export_cancelled" {
		t.Fatalf("export after forceShutdownResources err = %v, want export_cancelled", err)
	}
}

func assertMidWriteBatchExportShutdown(
	t *testing.T,
	services *app.Services,
	projectID, label string,
	shutdown func() error,
) {
	t.Helper()
	ctx := context.Background()
	firstBody := "desktop-first-export-" + label
	largeBody := strings.Repeat("desktop-mid-write-chunk-", 8000) // ~192 KiB > 64 KiB 分块大小
	firstHash := sha256.Sum256([]byte(firstBody))
	largeHash := sha256.Sum256([]byte(largeBody))
	firstNode := must(services.Projects.CreateCanvasNodeWithText(ctx, projectID, firstBody, 0, 80))(t)
	largeNode := must(services.Projects.CreateCanvasNodeWithText(ctx, projectID, largeBody, 120, 80))(t)
	must(services.Nodes.RenameNode(ctx, firstNode.Node.ID, "已完成"))(t)
	must(services.Nodes.RenameNode(ctx, largeNode.Node.ID, "大文件"))(t)

	outDir := t.TempDir()
	var firstCompleted atomic.Bool
	var readyOnce sync.Once
	tmpReady := make(chan struct{})
	release := make(chan struct{})
	services.Assets.SetBatchExportChunkHook(func(tmpPath string, written int64) {
		if !firstCompleted.Load() {
			return
		}
		if !strings.HasPrefix(filepath.Base(tmpPath), ".kurobako-export-") {
			return
		}
		info, statErr := os.Stat(tmpPath)
		if statErr != nil || info.Size() != written || written <= 0 || written >= int64(len(largeBody)) {
			t.Errorf("%s unexpected partial tmp state: path=%s written=%d err=%v info=%v", label, tmpPath, written, statErr, info)
		}
		readyOnce.Do(func() {
			close(tmpReady)
			<-release
		})
	})
	t.Cleanup(func() { services.Assets.SetBatchExportChunkHook(nil) })

	exportDone := make(chan project.BatchExportResult, 1)
	exportErrCh := make(chan error, 1)
	go func() {
		res, err := services.Projects.ExportProjectBatch(ctx, project.BatchExportRequest{
			ProjectID: projectID,
			JobID:     "job-mid-shutdown-" + label,
			Source:    project.BatchExportSourceCanvasNodes,
			TargetDir: outDir,
			Items: []project.BatchExportItemRequest{
				{ID: firstNode.Node.ID, DisplayName: "已完成", ExpectedAssetID: firstNode.Node.CurrentAssetID, ExpectedTextHash: hex.EncodeToString(firstHash[:])},
				{ID: largeNode.Node.ID, DisplayName: "大文件", ExpectedAssetID: largeNode.Node.CurrentAssetID, ExpectedTextHash: hex.EncodeToString(largeHash[:])},
			},
		}, func(p project.BatchExportProgress) {
			if p.Exported == 1 {
				firstCompleted.Store(true)
			}
		})
		exportDone <- res
		exportErrCh <- err
	}()
	select {
	case <-tmpReady:
	case <-time.After(5 * time.Second):
		t.Fatalf("%s timed out waiting for second file partial .tmp write", label)
	}

	shutdownDone := make(chan error, 1)
	go func() { shutdownDone <- shutdown() }()
	select {
	case err := <-shutdownDone:
		t.Fatalf("%s returned before in-flight batch export finished: %v", label, err)
	case <-time.After(30 * time.Millisecond):
	}
	close(release)
	select {
	case err := <-shutdownDone:
		if err != nil {
			t.Fatalf("%s err = %v", label, err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("%s deadlocked", label)
	}
	if err := <-exportErrCh; err != nil {
		t.Fatalf("%s export err = %v", label, err)
	}
	res := <-exportDone
	if res.ExportedCount != 1 || res.CancelledCount != 1 ||
		res.Items[0].Status != project.BatchExportItemExported ||
		res.Items[1].Status != project.BatchExportItemCancelled {
		t.Fatalf("%s result = %#v, want 1 exported / 1 cancelled", label, res)
	}
	entries := must(os.ReadDir(outDir))(t)
	if len(entries) != 1 || entries[0].Name() != "已完成.md" {
		t.Fatalf("%s outDir entries = %v, want [已完成.md] with zero .tmp residues", label, entries)
	}
	if got := must(os.ReadFile(filepath.Join(outDir, "已完成.md")))(t); string(got) != firstBody {
		t.Fatalf("%s first exported file mismatch: %q", label, got)
	}
}

// serial: 修改进程级 MYGO_LOCALE，验证复制粘贴/复刻 IPC 绑定与自定义剪贴板令牌及语言后缀联动
func TestProjectsAPICanvasClipboardIPCAndActiveLocale(t *testing.T) {
	ctx := context.Background()
	s := openDesktopServices(t)
	fake := &fakeClipboardBackend{}
	files := &desktopFiles{clipboard: fake}
	api := projectsAPI{service: s.Projects, undo: s.Undo, files: files}

	for _, tc := range []struct {
		locale string
		want   string
	}{
		{locale: "en", want: "Shot Copy"},
		{locale: "zh-Hans", want: "Shot 副本"},
	} {
		t.Run(tc.locale, func(t *testing.T) {
			t.Setenv("MYGO_LOCALE", tc.locale)
			proj := must(api.CreateProject(ctx, "剪贴板绑定-"+tc.locale))(t)
			src := must(api.CreateCanvasNode(ctx, proj.ID, "image", 10, 20))(t)
			must(s.Nodes.RenameNode(ctx, src.Node.ID, "Shot"))(t)

			copied := must(api.CopyCanvasSelection(ctx, proj.ID, []string{src.Node.ID}))(t)
			if tok, err := files.ReadCanvasClipboardToken(ctx); err != nil || tok != copied.Token {
				t.Fatalf("clipboard token = (%q, %v), want %q", tok, err, copied.Token)
			}

			pasted := must(api.PasteCanvasClipboard(ctx, proj.ID, copied.Token, project.CanvasPastePlacement{
				Mode: project.CanvasPastePlacementOffset, OffsetX: 36, OffsetY: 36,
			}))(t)
			if len(pasted.Nodes) != 1 || pasted.Nodes[0].Node.Name != tc.want {
				t.Fatalf("pasted = %+v, want name %q", pasted.Nodes, tc.want)
			}
			if st := must(s.Undo.State(ctx, proj.ID))(t); st.NextKind != undo.KindPasteNodes {
				t.Fatalf("undo state after paste binding = %+v", st)
			}

			duped := must(api.DuplicateCanvasSelection(ctx, proj.ID, []string{src.Node.ID}, 72, 72))(t)
			if len(duped.Nodes) != 1 || duped.Nodes[0].Node.Name != tc.want+" 2" {
				t.Fatalf("duped = %+v, want name %q", duped.Nodes, tc.want+" 2")
			}
			if tok, err := files.ReadCanvasClipboardToken(ctx); err != nil || tok != copied.Token {
				t.Fatalf("duplicate overwrote clipboard token = (%q, %v), want %q", tok, err, copied.Token)
			}

			api.ClearCanvasClipboard(ctx, proj.ID)
			_, err := api.PasteCanvasClipboard(ctx, proj.ID, copied.Token, project.CanvasPastePlacement{
				Mode: project.CanvasPastePlacementOffset,
			})
			if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "clipboard_empty_or_expired" {
				t.Fatalf("paste after clear err = %v, want clipboard_empty_or_expired", err)
			}
		})
	}
}

func TestCopyCanvasSelectionClearsBackendClipboardWhenNativeWriteFails(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openDesktopServices(t)
	fake := &fakeClipboardBackend{}
	api := projectsAPI{service: s.Projects, undo: s.Undo, files: &desktopFiles{clipboard: fake}}
	proj := must(api.CreateProject(ctx, "剪贴板写失败清理"))(t)
	src := must(api.CreateCanvasNode(ctx, proj.ID, "image", 10, 20))(t)
	prev := must(api.CopyCanvasSelection(ctx, proj.ID, []string{src.Node.ID}))(t)
	fake.writeErr = errors.New("clipboard busy")
	if _, err := api.CopyCanvasSelection(ctx, proj.ID, []string{src.Node.ID}); err == nil {
		t.Fatal("expected native clipboard write error")
	}
	_, err := api.PasteCanvasClipboard(ctx, proj.ID, prev.Token, project.CanvasPastePlacement{Mode: project.CanvasPastePlacementOffset})
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "clipboard_empty_or_expired" {
		t.Fatalf("paste after failed copy err = %v, want clipboard_empty_or_expired", err)
	}
}
