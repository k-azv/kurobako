package main

import (
	"context"
	_ "embed"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo"
	_ "github.com/egoist/mygo/plugins/automation"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

//go:embed resources/icon.png
var appIcon []byte

type desktop struct {
	window      *mygo.Window
	tray        *mygo.Tray
	coordinator *platform.QuitCoordinator
	files       *desktopFiles

	quitPending bool
	allowQuit   bool
}

func main() {
	if err := platform.ConfigureFileDialogs(); err != nil {
		log.Fatal(err)
	}
	platform.ConfigureWebKitGPU()
	mygo.App.SetName("Kurobako")
	mygo.App.SetVersion("0.1.0")

	if os.Getenv("MYGO_GENERATE") != "" {
		bindServices(&node.Service{}, generation.New(), &asset.Service{}, &desktopFiles{}, &project.Service{})
		if err := mygo.App.Run(); err != nil {
			log.Fatal(err)
		}
		return
	}

	dataDir, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		log.Fatal(err)
	}
	store, err := platform.OpenStore(context.Background(), filepath.Join(dataDir, "kurobako.db"))
	if err != nil {
		log.Fatal(err)
	}
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	migrations = append(migrations, project.CanvasMigrations()...)
	if err := store.Migrate(context.Background(), migrations...); err != nil {
		_ = store.Close()
		log.Fatal(err)
	}
	media, err := platform.NewMediaServer(filepath.Join(dataDir, "media"))
	if err != nil {
		_ = store.Close()
		log.Fatal(err)
	}

	changes := platform.NewChanges()
	assets := asset.New(store, changes, media)
	if err := assets.CleanupIncompleteArchives(context.Background()); err != nil {
		_ = media.Close()
		_ = store.Close()
		log.Fatal(err)
	}
	media.SetUploadHandler(asset.MediaUploadHandler(assets))
	catalog := generation.New()
	nodes := node.New(store, assets, changes, catalog)
	assets.RegisterUsageChecker(nodes)
	projects := project.New(store, changes)
	projects.AttachNodes(nodes)
	files := &desktopFiles{}
	bindServices(nodes, catalog, assets, files, projects)
	app := &desktop{
		coordinator: platform.NewQuitCoordinator(store, changes, nil, media),
		files:       files,
	}

	mygo.App.OnWindowAllClosed(func() {})
	mygo.App.OnBeforeQuit(app.beforeQuit)
	mygo.App.OnQuitCanceled(app.quitCanceled)
	mygo.App.OnWillQuit(func(*mygo.QuitEvent) {
		if app.tray != nil {
			app.tray.Destroy()
		}
	})
	mygo.App.OnQuit(func() {
		_ = app.coordinator.Shutdown(context.Background())
	})
	mygo.App.OnActivate(func(bool) { app.show() })
	mygo.App.WhenReady(app.ready)

	if err := mygo.App.Run(); err != nil {
		_ = app.coordinator.Shutdown(context.Background())
		log.Fatal(err)
	}
}

func bindServices(nodes *node.Service, catalog *generation.Catalog, assets *asset.Service, files *desktopFiles, projects *project.Service) {
	mygo.BindAs("Nodes", nodes)
	mygo.BindAs("Generation", catalog)
	mygo.BindAs("Assets", assets)
	mygo.BindAs("MediaFiles", files)
	mygo.BindAs("Projects", projects)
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
		if err := a.coordinator.Shutdown(shutdownCtx); err != nil {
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

func (files *desktopFiles) ChooseImage(ctx context.Context) (string, error) {
	return files.chooseMedia(ctx, "image")
}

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
