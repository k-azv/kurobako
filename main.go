package main

import (
	"context"
	_ "embed"
	"errors"
	"log"
	"os"
	"path/filepath"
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
	window         *mygo.Window
	tray           *mygo.Tray
	coordinator    *platform.QuitCoordinator
	files          *desktopFiles
	singleInstance *platform.SingleInstance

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
	services, err := assembleAppServices(context.Background(), appServiceOptions{
		DataDir: dataDir,
		DBPath:  dbPath,
		RegisterDrivers: func(catalog *generation.Service) error {
			if err := generation.RegisterTextDrivers(catalog); err != nil {
				return err
			}
			return generation.RegisterMiniMaxMediaDrivers(catalog)
		},
	})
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
	a.coordinator = platform.NewQuitCoordinator(
		services.store,
		services.changes,
		nil,
		services.catalog,
		services.media,
	)
	a.files = files
	mygo.App.OnWindowAllClosed(func() {})
	mygo.App.OnBeforeQuit(a.beforeQuit)
	mygo.App.OnQuitCanceled(a.quitCanceled)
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
	mygo.App.SetMenu(mygo.NewMenu([]*mygo.MenuItem{
		{Role: mygo.RoleAppMenu},
		{Label: "文件", Submenu: []*mygo.MenuItem{
			{Label: "显示窗口", Click: func(*mygo.MenuItem, *mygo.Window) { a.show() }},
			mygo.Separator(),
			{Label: "退出 Kurobako", Accelerator: "CmdOrCtrl+" + "Q", Click: func(*mygo.MenuItem, *mygo.Window) {
				mygo.App.Quit()
			}},
		}},
		{Role: mygo.RoleEditMenu},
		{Role: mygo.RoleViewMenu},
		{Role: mygo.RoleWindowMenu},
	}))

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
		flushCtx, cancelFlush := context.WithTimeout(context.Background(), time.Second)
		if err := a.flushFrontend(flushCtx); err != nil {
			log.Printf("flush pending before session end: %v", err)
		}
		cancelFlush()
		shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), time.Second)
		if err := a.shutdown(shutdownCtx); err != nil {
			log.Printf("shutdown after session end: %v", err)
		}
		cancelShutdown()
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
	flushCtx, cancelFlush := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancelFlush()

	if err := a.flushFrontend(flushCtx); err != nil {
		log.Printf("flush pending before quit: %v", err)
		mygo.RunOnMain(func() {
			a.quitPending = false
			a.allowQuit = false
			a.show()
		})
		return
	}
	cancelFlush()
	shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancelShutdown()
	// Cleanup errors cannot restore writes or closed resources; complete quit after reporting them.
	if err := a.coordinator.Shutdown(shutdownCtx); err != nil {
		log.Printf("shutdown cleanup: %v", err)
	}
	mygo.RunOnMain(func() {
		a.quitPending = false
		a.allowQuit = true
		mygo.App.Quit()
	})
}

func (a *desktop) flushFrontend(ctx context.Context) error {
	if a.window == nil || a.window.IsDestroyed() {
		return nil
	}
	_, err := a.window.Page().EvalContext(ctx, "window.kurobakoFlushPending?.()")
	return err
}

func (a *desktop) quitCanceled() {
	a.quitPending = false
	a.allowQuit = false
}

type desktopFiles struct {
	window *mygo.Window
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
