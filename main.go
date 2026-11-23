package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"
	_ "github.com/egoist/mygo/plugins/automation"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

//go:embed resources/icon.png
var appIcon []byte

type desktop struct {
	window              *mygo.Window
	tray                *mygo.Tray
	coordinator         *platform.QuitCoordinator
	files               *desktopFiles
	singleInstance      *platform.SingleInstance
	services            *appServices
	catalog             *generation.Service
	confirmQuit         func(activeCount int) (bool, error)
	quitFinalizeTimeout time.Duration

	quitPending     bool
	allowQuit       bool
	pendingActivate atomic.Bool
}

func main() {
	if os.Getenv("KUROBAKO_LOOPBACK_ONLY") == "1" {
		platform.InstallLoopbackGuard()
	}
	if err := platform.ConfigureFileDialogs(); err != nil {
		log.Fatal(err)
	}
	platform.ConfigureWebKitGPU()
	mygo.App.SetName("Kurobako")
	mygo.App.SetVersion("0.1.0")

	if os.Getenv("MYGO_GENERATE") != "" {
		bindServices(&node.Service{}, generation.New(nil, nil, ""), &asset.Service{}, &desktopFiles{}, &project.Service{}, &library.Service{})
		if err := mygo.App.Run(); err != nil {
			log.Fatal(err)
		}
		return
	}

	dataDir, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		log.Fatal(err)
	}
	app := &desktop{}
	singleInstance, acquired, err := platform.AcquireSingleInstance(dataDir, app.activate)
	if err != nil {
		log.Fatal(err)
	}
	if !acquired {
		return
	}
	app.singleInstance = singleInstance
	dbPath := filepath.Join(dataDir, "kurobako.db")
	if err := platform.RebuildDatabaseOnSchemaMismatch(context.Background(), dbPath, appMigrations()); err != nil {
		_ = singleInstance.Close()
		log.Fatal(err)
	}
	serviceOptions := appServiceOptions{
		DataDir: dataDir,
		DBPath:  dbPath,
		RegisterDrivers: func(catalog *generation.Service) error {
			if err := generation.RegisterTextDrivers(catalog); err != nil {
				return err
			}
			return generation.RegisterMiniMaxMediaDrivers(catalog)
		},
	}
	if os.Getenv(e2eDriverEnv) == "loopback" {
		serviceOptions.RegisterDrivers = registerE2ELoopbackDrivers
	}
	services, err := assembleAppServices(context.Background(), serviceOptions)
	if err != nil {
		_ = singleInstance.Close()
		log.Fatal(err)
	}
	app.configure(services)

	if err := mygo.App.Run(); err != nil {
		_ = app.shutdown(context.Background())
		log.Fatal(err)
	}
}

func bindServices(nodes *node.Service, catalog *generation.Service, assets *asset.Service, files *desktopFiles, projects *project.Service, libraries *library.Service) {
	mygo.BindAs("Nodes", nodesAPI{service: nodes})
	mygo.BindAs("Generation", generationAPI{service: catalog})
	mygo.BindAs("Assets", assetsAPI{service: assets})
	mygo.BindAs("MediaFiles", files)
	mygo.BindAs("Projects", projectsAPI{service: projects})
	mygo.BindAs("Library", libraryAPI{service: libraries})
}

func (a *desktop) configure(services *appServices) {
	files := &desktopFiles{}
	bindServices(services.nodes, services.catalog, services.assets, files, services.projects, services.libraries)
	a.services = services
	a.catalog = services.catalog
	a.coordinator = platform.NewQuitCoordinator(
		services.store,
		services.changes,
		a.flushFrontend,
		services.catalog,
		services.media,
	)
	a.files = files
	mygo.App.OnWindowAllClosed(func() {})
	mygo.App.OnBeforeQuit(a.beforeQuit)
	mygo.App.OnWillQuit(func(*mygo.QuitEvent) {
		if a.tray != nil {
			a.tray.Destroy()
		}
	})
	mygo.App.OnQuit(func() {
		_ = a.shutdown(context.Background())
	})
	mygo.App.OnActivate(func(bool) { a.show() })
	mygo.App.WhenReady(a.ready)
}

type assetsAPI struct {
	service *asset.Service
}

// AssetUsages 报告单个项目素材的全部一级与二级占用
func (api assetsAPI) AssetUsages(ctx context.Context, id string) ([]asset.AssetUsage, error) {
	return api.service.AssetUsages(ctx, id)
}

// DeleteAsset 删除无占用素材，存在一级占用时拒绝
func (api assetsAPI) DeleteAsset(ctx context.Context, id string) error {
	return api.service.DeleteAsset(ctx, id)
}

// DeleteProjectAsset 拒绝一级占用，二级 metadata 引用需确认并复核影响范围
func (api assetsAPI) DeleteProjectAsset(ctx context.Context, id string, expectedAffectedOutputIDs []string, confirmDetach bool) (asset.DeleteAssetResult, error) {
	return api.service.DeleteProjectAsset(ctx, id, expectedAffectedOutputIDs, confirmDetach)
}

// ExportAssetToFile 通过临时文件 Sync 与原子换名导出一个受管素材
func (api assetsAPI) ExportAssetToFile(ctx context.Context, assetID, targetPath string) error {
	return api.service.ExportAssetToFile(ctx, assetID, targetPath)
}

// ExportBlobToFile 通过底层 Blob 的受管路径导出受管媒体文件
func (api assetsAPI) ExportBlobToFile(ctx context.Context, blobID, targetPath string) error {
	return api.service.ExportBlobToFile(ctx, blobID, targetPath)
}

// GetAsset 读取单个项目素材及当前 media URL
func (api assetsAPI) GetAsset(ctx context.Context, id string) (asset.Asset, error) {
	return api.service.GetAsset(ctx, id)
}

// GetAssetMetadata 读取单个素材的单跳生成 metadata
func (api assetsAPI) GetAssetMetadata(ctx context.Context, assetID string) (*asset.AssetMetadata, error) {
	return api.service.GetAssetMetadata(ctx, assetID)
}

// GetMediaPreviews 批量读取媒体素材的轻量预览
func (api assetsAPI) GetMediaPreviews(ctx context.Context, assetIDs []string) (map[string]asset.MediaPreview, error) {
	return api.service.GetMediaPreviews(ctx, assetIDs)
}

// ImageUploadURL 返回指定 origin 可用的回环上传地址
func (api assetsAPI) ImageUploadURL(origin string) string {
	return api.service.ImageUploadURL(origin)
}

// ImportImageFile 归档单个图片文件，拒绝非图片或无效媒体
func (api assetsAPI) ImportImageFile(ctx context.Context, projectID, sourcePath string) (asset.Asset, error) {
	return api.service.ImportImageFile(ctx, projectID, sourcePath)
}

// ImportMediaFile 在媒体探测通过后归档图片、视频或音频文件
func (api assetsAPI) ImportMediaFile(ctx context.Context, projectID, sourcePath string) (asset.Asset, error) {
	return api.service.ImportMediaFile(ctx, projectID, sourcePath)
}

// ListProjectAssets 读取项目媒体素材，不返回文本正文
func (api assetsAPI) ListProjectAssets(ctx context.Context, projectID string) ([]asset.Asset, error) {
	return api.service.ListProjectAssets(ctx, projectID)
}

// RegisterMediaOrigin 授权一个前端 origin 跨源读取受管媒体
func (api assetsAPI) RegisterMediaOrigin(origin string) error {
	return api.service.RegisterMediaOrigin(origin)
}

// RecordAssetMetadata 在占用与归属校验后为既存素材写入单跳生成 metadata
func (api assetsAPI) RecordAssetMetadata(ctx context.Context, metadata asset.AssetMetadata) error {
	return api.service.RecordAssetMetadata(ctx, metadata)
}

func (a *desktop) ready() {
	items := []*mygo.MenuItem{
		{Role: mygo.RoleAppMenu},
		{Label: "文件", Submenu: []*mygo.MenuItem{
			{Label: "显示窗口", Click: func(*mygo.MenuItem, *mygo.Window) { a.show() }},
			mygo.Separator(),
			{Label: "退出 Kurobako", Accelerator: "CmdOrCtrl+" + "Q", Click: func(*mygo.MenuItem, *mygo.Window) {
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
	mygo.App.SetMenu(mygo.NewMenu(items))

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
		Icon:    appIcon,
		ToolTip: "Kurobako",
		Menu: mygo.NewMenu([]*mygo.MenuItem{
			{Label: "显示 Kurobako", Click: func(*mygo.MenuItem, *mygo.Window) { a.show() }},
			mygo.Separator(),
			{Label: "退出 Kurobako", Click: func(*mygo.MenuItem, *mygo.Window) { mygo.App.Quit() }},
		}),
	})
	if err != nil {
		log.Print("tray: ", err)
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

func (a *desktop) shutdown(ctx context.Context) error {
	var err error
	if a.coordinator != nil {
		err = a.coordinator.Shutdown(ctx)
		if errors.Is(err, platform.ErrQuitSaveFailed) {
			return err
		}
	}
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
			log.Printf("quit during session end: %v", err)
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
		log.Printf("quit: %v", err)
	}
}

func (a *desktop) quitFinalizeBudget() time.Duration {
	if a.quitFinalizeTimeout > 0 {
		return a.quitFinalizeTimeout
	}
	return 10 * time.Second
}

// attemptQuit runs the quit sequence. A non-session quit asks for confirmation
// before pausing the task engine so a canceled confirmation never blocks work.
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
	const graceTimeout = 1500 * time.Millisecond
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
		log.Printf("flush pending before quit: %v", shutdownErr)
		a.catalog.ResumeFromQuit()
		a.resetQuitState()
		a.show()
		return false, shutdownErr
	}
	if shutdownErr != nil {
		// Writes are already stopped and resources are closed, so the quit
		// cannot be rolled back. Report the cleanup error and complete it.
		log.Printf("shutdown cleanup: %v", shutdownErr)
	}
	a.runOnMain(func() {
		a.quitPending = false
		a.allowQuit = true
		mygo.App.Quit()
	})
	return true, nil
}

func (a *desktop) finishSessionEndQuit(ctx context.Context) (bool, error) {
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
		log.Printf("save before session end: %v", err)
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
	a.services.store.StopWrites()
	a.services.changes.Close()
	if err := a.services.catalog.Close(); err != nil {
		log.Printf("close generation during session end: %v", err)
	}
	if err := a.services.media.Close(); err != nil {
		log.Printf("close media during session end: %v", err)
	}
	if err := a.services.store.Close(); err != nil {
		log.Printf("close database during session end: %v", err)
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

func quitConfirmationText(activeCount int) (title string, message string) {
	return "确认退出 Kurobako", fmt.Sprintf(
		"当前仍有 %d 个进行中的任务，退出后将中断本地未发出的排队任务，已发往远端的任务会在下次启动时继续接回",
		activeCount,
	)
}

func (a *desktop) defaultConfirmQuit(activeCount int) (bool, error) {
	title, message := quitConfirmationText(activeCount)
	if os.Getenv("MYGO_AUTOMATION") != "" && a.window != nil && !a.window.IsDestroyed() {
		if confirmed, ok := a.automationConfirmQuit(title, message, activeCount); ok {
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
		Title:              title,
		Message:            title,
		Detail:             message,
		Buttons:            []string{"取消", "确认退出"},
		DefaultButton:      0,
		CancelButton:       0,
		DestructiveButtons: []int{1},
	})
	if err != nil {
		return false, err
	}
	return result.Button == 1, nil
}

func (a *desktop) automationConfirmQuit(title, message string, activeCount int) (bool, bool) {
	payload, err := json.Marshal(map[string]any{
		"title": title, "message": message,
		"buttons": []string{"取消", "确认退出"}, "count": activeCount,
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

type desktopFiles struct {
	window *mygo.Window
}

// ReadClipboardMedia 返回剪贴板中可导入的本地媒体路径，无媒体时返回空列表
func (files *desktopFiles) ReadClipboardMedia(ctx context.Context) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	paths, err := mygo.Clipboard.ReadFiles()
	if err == nil && len(paths) > 0 {
		media := make([]string, 0, len(paths))
		for _, path := range paths {
			info, statErr := os.Stat(path)
			if statErr == nil && info.Mode().IsRegular() && isClipboardMediaPath(path) {
				media = append(media, path)
			}
		}
		return media, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	image := mygo.Clipboard.ReadImage()
	if len(image) == 0 {
		return []string{}, nil
	}
	file, err := os.CreateTemp("", "kurobako-clipboard-*.png")
	if err != nil {
		return nil, err
	}
	path := file.Name()
	if _, err := file.Write(image); err != nil {
		_ = file.Close()
		_ = os.Remove(path)
		return nil, err
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(path)
		return nil, err
	}
	return []string{path}, nil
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

func isClipboardMediaPath(path string) bool {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".avif", ".bmp", ".flac", ".gif", ".jpeg", ".jpg", ".m4a",
		".mkv", ".mov", ".mp3", ".mp4", ".ogg", ".opus", ".png",
		".wav", ".webm", ".webp":
		return true
	default:
		return false
	}
}

// ChooseImage 打开图片选择对话框并返回用户选择的路径
func (files *desktopFiles) ChooseImage(ctx context.Context) (string, error) {
	return files.chooseMedia(ctx, "image")
}

// ChooseMedia 打开媒体选择对话框并返回用户选择的路径
func (files *desktopFiles) ChooseMedia(ctx context.Context) (string, error) {
	return files.chooseMedia(ctx, "")
}

func (files *desktopFiles) chooseMedia(ctx context.Context, kind string) (string, error) {
	options := mygo.OpenDialogOptions{Parent: files.window, Title: "选择媒体"}
	if kind == "image" {
		options.Title, options.Filters = "选择图片", imageDialogFilters()
	}
	paths, err := mygo.Dialog.Open(options)
	if err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if len(paths) == 0 {
		return "", nil
	}
	return paths[0], nil
}

// ChooseExportPath 打开保存对话框并返回目标路径
func (files *desktopFiles) ChooseExportPath(ctx context.Context, suggestedName string) (string, error) {
	suggestedName = filepath.Base(strings.TrimSpace(suggestedName))
	if suggestedName == "" || suggestedName == "." {
		suggestedName = "image.png"
	}
	path, err := mygo.Dialog.Save(mygo.SaveDialogOptions{
		Parent:      files.window,
		Title:       "另存媒体",
		DefaultPath: suggestedName,
	})
	if err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return path, nil
}

func imageDialogFilters() []mygo.FileFilter {
	return []mygo.FileFilter{{
		Name:       "图片",
		Extensions: []string{"png", "jpg", "jpeg", "gif"},
		MIMETypes:  []string{"image/*"},
	}}
}

type generationCleanupHook struct{}

func (generationCleanupHook) DeleteProjectStatements(_ context.Context, projectID string) (project.ProjectCleanup, error) {
	return project.ProjectCleanup{
		Statements: generation.DeleteProjectStatements(projectID),
	}, nil
}

type libraryCleanupHook struct {
	library *library.Service
	assets  *asset.Service
}

func (hook libraryCleanupHook) DeleteProjectStatements(ctx context.Context, projectID string) (project.ProjectCleanup, error) {
	statements, blobIDs, err := hook.library.DeleteProjectStatements(ctx, projectID)
	if err != nil {
		return project.ProjectCleanup{}, err
	}
	return project.ProjectCleanup{
		Statements: statements,
		PostCommit: func(ctx context.Context) error {
			return hook.assets.ReclaimUnreferencedBlobs(ctx, blobIDs)
		},
	}, nil
}

type assetCleanupHook struct {
	assets *asset.Service
}

func (hook assetCleanupHook) DeleteProjectStatements(ctx context.Context, projectID string) (project.ProjectCleanup, error) {
	statements, postCommit, err := hook.assets.DeleteProjectStatements(ctx, projectID)
	if err != nil {
		return project.ProjectCleanup{}, err
	}
	return project.ProjectCleanup{
		Statements: statements,
		PostCommit: postCommit,
	}, nil
}
