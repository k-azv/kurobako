package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/i18n"
	"github.com/k-azv/kurobako/internal/app"
	"github.com/k-azv/kurobako/internal/control"
	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/locales"
	"github.com/k-azv/kurobako/resources"
	"github.com/rs/zerolog/log"
)

type desktop struct {
	window              *mygo.Window
	tray                *mygo.Tray
	coordinator         *platform.QuitCoordinator
	files               *desktopFiles
	singleInstance      *platform.SingleInstance
	services            *app.Services
	catalog             *generation.Service
	control             *control.Server
	activeWorkspace     func(context.Context) (*controlwire.ActiveWorkspace, error)
	confirmQuit         func(activeCount int) (bool, error)
	quitFinalizeTimeout time.Duration

	quitPending     bool
	allowQuit       bool
	pendingActivate atomic.Bool
}

func (a *desktop) configure(services *app.Services, openConfigPath func(string) error) {
	files := &desktopFiles{openPath: mygo.Shell.OpenPath}
	bindServices(services.Nodes, services.Catalog, services.Assets, files, services.Projects, services.Libraries, services.Undo, services, openConfigPath)
	a.services = services
	a.catalog = services.Catalog
	var batchExportCloser io.Closer
	if services.Projects != nil {
		batchExportCloser = services.Projects.BatchExportCloser()
	}
	a.coordinator = platform.NewQuitCoordinator(
		services.Store,
		services.Changes,
		a.flushFrontend,
		batchExportCloser,
		services.Catalog,
		services.Media,
	)
	a.coordinator.SetPreStop(a.stopControl)
	a.files = files
	mygo.App.OnWindowAllClosed(func() {})
	mygo.App.OnBeforeQuit(a.beforeQuit)
	mygo.App.OnWillQuit(func(*mygo.QuitEvent) {
		if a.tray != nil {
			a.tray.Destroy()
			a.tray = nil
		}
	})
	mygo.App.OnQuit(func() {
		_ = a.shutdown(context.Background())
	})
	mygo.App.OnActivate(func(bool) { a.show() })
	mygo.App.OnLocaleChanged(func(string) { a.refreshLocaleMenus() })
	mygo.App.WhenReady(a.ready)
}

func appMessages() locales.Messages {
	return locales.In(i18n.Locale())
}

func (a *desktop) applyMenu() {
	mygo.App.SetMenu(mygo.NewMenu(appMenuItems(appMessages(), a)))
}

func appMenuItems(msgs locales.Messages, a *desktop) []*mygo.MenuItem {
	items := []*mygo.MenuItem{
		{Role: mygo.RoleAppMenu},
		{Label: msgs.ShellMenuFile(), Submenu: []*mygo.MenuItem{
			{Label: msgs.ShellMenuShowWindow(), Click: func(*mygo.MenuItem, *mygo.Window) { a.show() }},
			mygo.Separator(),
			{Label: msgs.ShellQuitApp(), Accelerator: "CmdOrCtrl+" + "Q", Click: func(*mygo.MenuItem, *mygo.Window) {
				mygo.App.Quit()
			}},
		}},
	}
	// Linux GTK 的 RoleUndo 会在按键进入 WebView 前拦截 CmdOrCtrl+Z
	if runtime.GOOS != "linux" {
		items = append(items, &mygo.MenuItem{Role: mygo.RoleEditMenu})
	}
	items = append(items,
		&mygo.MenuItem{Role: mygo.RoleViewMenu},
		&mygo.MenuItem{Role: mygo.RoleWindowMenu},
	)
	return items
}

func trayMenuItems(msgs locales.Messages, a *desktop) []*mygo.MenuItem {
	return []*mygo.MenuItem{
		{Label: msgs.ShellTrayShowApp(), Click: func(*mygo.MenuItem, *mygo.Window) { a.show() }},
		mygo.Separator(),
		{Label: msgs.ShellQuitApp(), Click: func(*mygo.MenuItem, *mygo.Window) { mygo.App.Quit() }},
	}
}

func (a *desktop) refreshLocaleMenus() {
	a.applyMenu()
	if a.tray != nil {
		a.tray.SetMenu(mygo.NewMenu(trayMenuItems(appMessages(), a)))
	}
}

func (a *desktop) ready() {
	a.applyMenu()

	windowOptions := mygo.WindowOptions{
		Title:           "Kurobako",
		Width:           1280,
		Height:          860,
		MinWidth:        860,
		MinHeight:       560,
		BackgroundColor: "#08090C",
		StateKey:        "main",
		Hidden:          true,
		AutoHideMenuBar: true,
		URL:             "/",
	}
	if contentSize := os.Getenv("KUROBAKO_E2E_CONTENT_SIZE"); contentSize != "" {
		widthText, heightText, found := strings.Cut(contentSize, "x")
		width, widthErr := strconv.Atoi(widthText)
		height, heightErr := strconv.Atoi(heightText)
		if found && widthErr == nil && heightErr == nil && width > 0 && height > 0 {
			windowOptions.Width = width
			windowOptions.Height = height
			windowOptions.UseContentSize = true
		}
	}
	a.window = mygo.NewWindow(windowOptions)
	// TODO(mygo 1.0): MyGo 1.0 切换至 GTK 4 (GSK + 原生 GPU 帧回调 + wp_fractional_scale_v1) 后，删除 gtk3_window_linux.go、gtk3_window_other.go、gtk3_window_linux_test.go 及 desktop.go 中的 ConfigureGTK3Window 调用
	platform.ConfigureGTK3Window(a.window.NativeHandle())
	a.files.window = a.window
	a.window.OnReadyToShow(a.window.Show)
	a.window.Page().OnWillNavigate(func(event *mygo.NavigateEvent) {
		if isInternalAppURL(event.URL, a.window.Page().URL()) {
			return
		}
		event.PreventDefault()
	})
	if a.pendingActivate.Swap(false) {
		a.show()
	}
	a.window.OnClose(func(event *mygo.CloseEvent) {
		if !a.allowQuit {
			event.PreventDefault()
			a.window.Hide()
		}
	})

	tray, err := mygo.NewTray(mygo.TrayOptions{
		ID:      "main",
		Icon:    resources.AppIcon,
		ToolTip: "Kurobako",
		Menu:    mygo.NewMenu(trayMenuItems(appMessages(), a)),
	})
	if err != nil {
		log.Warn().Err(err).Msg("create tray")
		return
	}
	a.tray = tray
}

func (a *desktop) show() {
	if a.window == nil || a.window.IsDestroyed() {
		return
	}
	a.window.Show()
	a.window.Focus()
}

func (a *desktop) activate() {
	mygo.RunOnMain(func() {
		if a.window == nil || a.window.IsDestroyed() {
			a.pendingActivate.Store(true)
			return
		}
		a.show()
	})
}

func (a *desktop) startControl(dataDir, version string) error {
	srv, err := control.Start(control.Options{
		Services:        a.services,
		DataDir:         dataDir,
		Version:         version,
		ActiveWorkspace: a.queryActiveWorkspace,
	})
	if err != nil {
		return err
	}
	a.control = srv
	return nil
}

func (a *desktop) stopControl(ctx context.Context) error {
	if a.control == nil {
		return nil
	}
	return a.control.CloseForQuit(ctx)
}

func (a *desktop) queryActiveWorkspace(ctx context.Context) (*controlwire.ActiveWorkspace, error) {
	if a.activeWorkspace != nil {
		return a.activeWorkspace(ctx)
	}
	if a.window == nil || a.window.IsDestroyed() {
		return nil, nil
	}
	value, err := a.window.Page().EvalContext(ctx, "window.kurobakoGetActiveWorkspace?.() ?? null")
	if err != nil || value == nil {
		return nil, err
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	var ws controlwire.ActiveWorkspace
	if err := json.Unmarshal(raw, &ws); err != nil {
		return nil, err
	}
	if ws.ProjectID == "" {
		return nil, nil
	}
	if ws.SelectedNodeIDs == nil {
		ws.SelectedNodeIDs = []string{}
	}
	return &ws, nil
}

func (a *desktop) shutdown(ctx context.Context) error {
	var err error
	if a.coordinator != nil {
		err = a.coordinator.Shutdown(ctx)
		if errors.Is(err, platform.ErrQuitSaveFailed) {
			return err
		}
	}
	err = errors.Join(err, a.stopControl(ctx))
	if a.singleInstance != nil {
		err = errors.Join(err, a.singleInstance.Close())
	}
	return err
}

func (a *desktop) beforeQuit(event *mygo.QuitEvent) {
	if a.allowQuit {
		return
	}
	if event.SessionEnding {
		a.allowQuit = true
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := a.attemptQuit(ctx, true); err != nil {
			log.Error().Err(err).Msg("quit during session end")
		}
		return
	}
	if a.quitPending {
		event.PreventDefault()
		return
	}
	a.quitPending = true
	event.PreventDefault()
	go a.finishQuit()
}

func (a *desktop) finishQuit() {
	if _, err := a.attemptQuit(context.Background(), false); err != nil && !errors.Is(err, platform.ErrQuitSaveFailed) {
		log.Error().Err(err).Msg("quit")
	}
}

func (a *desktop) quitFinalizeBudget() time.Duration {
	if a.quitFinalizeTimeout > 0 {
		return a.quitFinalizeTimeout
	}
	return 12 * time.Second
}

func (a *desktop) attemptQuit(ctx context.Context, sessionEnding bool) (quitting bool, err error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if sessionEnding {
		return a.finishSessionEndQuit(ctx)
	}
	if a.catalog == nil {
		a.resetQuitState()
		return false, errors.New("quit: generation catalog is unavailable")
	}
	countCtx, cancelCount := context.WithTimeout(ctx, 3*time.Second)
	activeCount, err := a.catalog.ActiveLocalTaskCount(countCtx)
	cancelCount()
	if err != nil {
		a.resetQuitState()
		a.show()
		return false, err
	}
	if activeCount > 0 {
		confirmed, confirmErr := a.confirmQuitPrompt(activeCount)
		if confirmErr != nil {
			a.resetQuitState()
			return false, confirmErr
		}
		if !confirmed {
			a.resetQuitState()
			return false, nil
		}
	}
	finalizeCtx, cancelFinalize := context.WithTimeout(ctx, a.quitFinalizeBudget())
	defer cancelFinalize()
	const graceTimeout = 4 * time.Second
	graceCtx, cancelGrace := context.WithCancel(finalizeCtx)
	pauseErr := a.catalog.PauseForQuit(graceCtx, graceTimeout)
	cancelGrace()
	if pauseErr != nil {
		a.catalog.ResumeFromQuit()
		a.resetQuitState()
		a.show()
		return false, pauseErr
	}
	shutdownCtx, cancelShutdown := context.WithTimeout(finalizeCtx, 5*time.Second)
	shutdownErr := a.shutdown(shutdownCtx)
	cancelShutdown()
	if errors.Is(shutdownErr, platform.ErrQuitSaveFailed) {
		log.Error().Err(shutdownErr).Msg("flush pending before quit")
		a.catalog.ResumeFromQuit()
		a.resetQuitState()
		a.show()
		return false, shutdownErr
	}
	if shutdownErr != nil {
		// 写入已停止且资源已关闭，退出无法回滚；记录清理错误并继续完成退出
		log.Error().Err(shutdownErr).Msg("shutdown cleanup")
	}
	a.runOnMain(func() {
		a.quitPending = false
		a.allowQuit = true
		mygo.App.Quit()
	})
	return true, nil
}

func (a *desktop) finishSessionEndQuit(ctx context.Context) (bool, error) {
	_ = a.stopControl(ctx)
	const graceTimeout = 300 * time.Millisecond
	graceCtx, cancelGrace := context.WithCancel(ctx)
	if a.catalog != nil {
		_ = a.catalog.PauseForQuit(graceCtx, graceTimeout)
	}
	cancelGrace()
	shutdownCtx, cancelShutdown := context.WithTimeout(ctx, 5*time.Second)
	err := a.shutdown(shutdownCtx)
	cancelShutdown()
	if errors.Is(err, platform.ErrQuitSaveFailed) {
		log.Error().Err(err).Msg("save before session end")
		a.forceShutdownResources()
	}
	a.quitPending = false
	a.allowQuit = true
	return true, err
}

func (a *desktop) forceShutdownResources() {
	if a.services == nil {
		return
	}
	_ = a.stopControl(context.Background())
	a.services.Store.StopWrites()
	a.services.Changes.Close()
	if a.services.Projects != nil {
		if err := a.services.Projects.CloseBatchExports(); err != nil {
			log.Error().Err(err).Msg("close batch exports during session end")
		}
	}
	if err := a.services.Catalog.Close(); err != nil {
		log.Error().Err(err).Msg("close generation during session end")
	}
	if err := a.services.Media.Close(); err != nil {
		log.Error().Err(err).Msg("close media during session end")
	}
	if err := a.services.Store.Close(); err != nil {
		log.Error().Err(err).Msg("close database during session end")
	}
}

func (a *desktop) resetQuitState() {
	a.runOnMain(func() {
		a.quitPending = false
		a.allowQuit = false
	})
}

func (a *desktop) runOnMain(fn func()) {
	if mygo.App.IsReady() {
		mygo.RunOnMain(fn)
		return
	}
	fn()
}

func (a *desktop) confirmQuitPrompt(activeCount int) (bool, error) {
	if a.confirmQuit != nil {
		return a.confirmQuit(activeCount)
	}
	return a.defaultConfirmQuit(activeCount)
}

type quitConfirmationSpec struct {
	Title   string
	Message string
	Buttons []string
}

func quitConfirmation(msgs locales.Messages, activeCount int) quitConfirmationSpec {
	return quitConfirmationSpec{
		Title:   msgs.ShellQuitConfirmTitle(),
		Message: msgs.ShellQuitConfirmMessage(activeCount),
		Buttons: []string{msgs.ShellQuitConfirmCancel(), msgs.ShellQuitConfirmQuit()},
	}
}

func (a *desktop) defaultConfirmQuit(activeCount int) (bool, error) {
	spec := quitConfirmation(appMessages(), activeCount)
	if os.Getenv("MYGO_AUTOMATION") != "" && a.window != nil && !a.window.IsDestroyed() {
		if confirmed, ok := a.automationConfirmQuit(spec, activeCount); ok {
			return confirmed, nil
		}
	}
	var parent *mygo.Window
	if a.window != nil && !a.window.IsDestroyed() && a.window.IsVisible() {
		parent = a.window
	}
	result, err := mygo.Dialog.Message(mygo.MessageOptions{
		Parent:             parent,
		Type:               mygo.MessageQuestion,
		Title:              spec.Title,
		Message:            spec.Title,
		Detail:             spec.Message,
		Buttons:            spec.Buttons,
		DefaultButton:      0,
		CancelButton:       0,
		DestructiveButtons: []int{1},
	})
	if err != nil {
		return false, err
	}
	return result.Button == 1, nil
}

func (a *desktop) automationConfirmQuit(spec quitConfirmationSpec, activeCount int) (bool, bool) {
	payload, err := json.Marshal(map[string]any{
		"title": spec.Title, "message": spec.Message,
		"buttons": spec.Buttons, "count": activeCount,
	})
	if err != nil {
		return false, false
	}
	script := fmt.Sprintf(
		`(() => { const hook = window.__kurobakoE2EConfirmQuit; if (typeof hook !== "function") return null; return hook(%s); })()`,
		payload,
	)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	value, err := a.window.Page().EvalContext(ctx, script)
	if err != nil {
		return false, false
	}
	confirmed, ok := value.(bool)
	return confirmed, ok
}

func (a *desktop) flushFrontend(ctx context.Context) error {
	if a.window == nil || a.window.IsDestroyed() {
		return nil
	}
	_, err := a.window.Page().EvalContext(ctx, "window.kurobakoFlushPending?.()")
	return err
}

func isInternalAppURL(targetRaw, currentRaw string) bool {
	target, err := url.Parse(targetRaw)
	if err != nil || target.Scheme == "" {
		return false
	}
	if strings.EqualFold(target.Scheme, "mygo") &&
		strings.EqualFold(target.Hostname(), "localhost") {
		return true
	}
	current, err := url.Parse(currentRaw)
	if err != nil || current.Scheme == "" {
		return false
	}
	return strings.EqualFold(target.Scheme, current.Scheme) &&
		strings.EqualFold(target.Host, current.Host)
}
