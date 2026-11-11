package main

import (
	"context"
	_ "embed"
	"log"
	"path/filepath"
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
	platform.ConfigureWebKitGPU()
	mygo.App.SetName("Kurobako")
	mygo.App.SetVersion("0.1.0")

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
	mygo.BindAs("Nodes", nodes)
	mygo.BindAs("Generation", catalog)
	mygo.BindAs("Assets", assets)
	mygo.BindAs("MediaFiles", files)
	app := &desktop{
		coordinator: platform.NewQuitCoordinator(store, changes, nil, media),
		files:       files,
	}

	mygo.BindAs("Projects", projects)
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

	a.window = mygo.NewWindow(mygo.WindowOptions{
		Title:           "Kurobako",
		Width:           1180,
		Height:          760,
		MinWidth:        860,
		MinHeight:       560,
		BackgroundColor: "light-dark(#f5f4f1, #121211)",
		StateKey:        "main",
		Hidden:          true,
		URL:             "/",
	})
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
		_ = a.coordinator.Shutdown(context.Background())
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
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	if a.window != nil && !a.window.IsDestroyed() {
		if _, err := a.window.Page().EvalContext(ctx, "window.kurobakoFlushPending?.()"); err != nil {
			mygo.RunOnMain(func() {
				a.quitPending = false
				a.allowQuit = false
			})
			return
		}
	}
	if err := a.coordinator.Shutdown(ctx); err != nil {
		mygo.RunOnMain(func() {
			a.quitPending = false
			a.allowQuit = false
		})
		return
	}
	mygo.RunOnMain(func() {
		a.quitPending = false
		a.allowQuit = true
		mygo.App.Quit()
	})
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
