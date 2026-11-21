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
	"github.com/egoist/mygo/plugins/sqlite"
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
	if err := platform.ResetLegacyDatabase(context.Background(), dbPath); err != nil {
		_ = singleInstance.Close()
		log.Fatal(err)
	}
	store, err := platform.OpenStore(context.Background(), dbPath)
	if err != nil {
		_ = singleInstance.Close()
		log.Fatal(err)
	}
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	migrations = append(migrations, library.Migrations()...)
	migrations = append(migrations, project.CanvasMigrations()...)
	if err := store.Migrate(context.Background(), migrations...); err != nil {
		_ = store.Close()
		_ = singleInstance.Close()
		log.Fatal(err)
	}
	media, err := platform.NewMediaServer(filepath.Join(dataDir, "media"))
	if err != nil {
		_ = store.Close()
		_ = singleInstance.Close()
		log.Fatal(err)
	}

	changes := platform.NewChanges()
	assets := asset.New(store, changes, media)
	media.SetUploadHandler(asset.MediaUploadHandler(assets))
	catalog := generation.New(store, changes, dataDir)
	nodes := node.New(store, assets, changes, catalog)
	assets.RegisterUsageChecker(nodes)
	projects := project.New(store, changes)
	projects.AttachNodes(nodes)
	assets.RegisterProjectChecker(projects)
	libraries := library.New(store, assets, changes)
	nodes.AttachSavedPrompts(savedPromptAdapter{library: libraries})
	nodes.AttachLibraryItems(libraryItemAdapter{library: libraries})
	libraries.AttachNodeContent(nodes)
	assets.RegisterBlobHolderChecker(libraries)
	projects.RegisterTaskChecker(generation.NewProjectTaskChecker(store))
	projects.RegisterCleanupHook(generationCleanupHook{})
	projects.RegisterCleanupHook(libraryCleanupHook{library: libraries, assets: assets})
	projects.RegisterCleanupHook(assetCleanupHook{assets: assets})
	if err := assets.CleanupIncompleteArchives(context.Background()); err != nil {
		_ = media.Close()
		_ = store.Close()
		_ = singleInstance.Close()
		log.Fatal(err)
	}
	files := &desktopFiles{}
	bindServices(nodes, catalog, assets, files, projects, libraries)
	app.coordinator = platform.NewQuitCoordinator(store, changes, nil, media)
	app.files = files

	mygo.App.OnWindowAllClosed(func() {})
	mygo.App.OnBeforeQuit(app.beforeQuit)
	mygo.App.OnQuitCanceled(app.quitCanceled)
	mygo.App.OnWillQuit(func(*mygo.QuitEvent) {
		if app.tray != nil {
			app.tray.Destroy()
		}
	})
	mygo.App.OnQuit(func() {
		_ = app.shutdown(context.Background())
	})
	mygo.App.OnActivate(func(bool) { app.show() })
	mygo.App.WhenReady(app.ready)

	if err := mygo.App.Run(); err != nil {
		_ = app.shutdown(context.Background())
		log.Fatal(err)
	}
}

func bindServices(nodes *node.Service, catalog *generation.Service, assets *asset.Service, files *desktopFiles, projects *project.Service, libraries *library.Service) {
	mygo.BindAs("Nodes", nodeAPI{service: nodes})
	mygo.BindAs("Generation", catalog)
	mygo.BindAs("Assets", assetsAPI{service: assets})
	mygo.BindAs("MediaFiles", files)
	mygo.BindAs("Projects", projects)
	mygo.BindAs("Library", libraryAPI{service: libraries})
}

type assetsAPI struct {
	service *asset.Service
}

type nodeAPI struct {
	service *node.Service
}

// AddDraftLibraryReference authorizes a library media item for the node's
// project and appends it to the draft in one write scope.
func (api nodeAPI) AddDraftLibraryReference(ctx context.Context, nodeID string, expectedRevision int, itemID, role string) (node.NodeDraft, error) {
	return api.service.AddDraftLibraryReference(ctx, nodeID, expectedRevision, itemID, role)
}

// AddNodeReference inserts one canvas wire and records the matching reference
// slot on the target draft inside the same transaction.
func (api nodeAPI) AddNodeReference(ctx context.Context, sourceID, targetID string) error {
	return api.service.AddNodeReference(ctx, sourceID, targetID)
}

// ApplySavedPrompt restores a saved generation recipe while preserving every
// live canvas wire.
func (api nodeAPI) ApplySavedPrompt(ctx context.Context, nodeID string, expectedRevision int, savedPromptID string) (node.NodeDraft, error) {
	return api.service.ApplySavedPrompt(ctx, nodeID, expectedRevision, savedPromptID)
}

func (api nodeAPI) AssetUsages(ctx context.Context, id string) ([]asset.AssetUsage, error) {
	return api.service.AssetUsages(ctx, id)
}

func (api nodeAPI) ChangeNodeType(ctx context.Context, id, kind string) (node.Node, error) {
	return api.service.ChangeNodeType(ctx, id, kind)
}

func (api nodeAPI) CreateNode(ctx context.Context, projectID, kind string) (node.Node, error) {
	return api.service.CreateNode(ctx, projectID, kind)
}

// CreateNodeStatements builds a node insert for a caller-owned atomic batch
func (api nodeAPI) CreateNodeStatements(created node.Node) ([]sqlite.Statement, error) {
	return api.service.CreateNodeStatements(created)
}

func (api nodeAPI) DeleteNode(ctx context.Context, id string) error {
	return api.service.DeleteNode(ctx, id)
}

// DeleteNodesStatements deletes nodes and repairs surviving downstream node
// configurations that referenced them.
func (api nodeAPI) DeleteNodesStatements(ctx context.Context, ids []string) (node.NodeDeletionPlan, error) {
	return api.service.DeleteNodesStatements(ctx, ids)
}

func (api nodeAPI) DeleteProjectStatements(projectID string) []sqlite.Statement {
	return api.service.DeleteProjectStatements(projectID)
}

// FillEmptyNodeFromLibraryItem authorizes a library media item for the
// target node's project and sets it as the node content only when empty.
func (api nodeAPI) FillEmptyNodeFromLibraryItem(ctx context.Context, nodeID, itemID string) (node.Node, error) {
	return api.service.FillEmptyNodeFromLibraryItem(ctx, nodeID, itemID)
}

// FillEmptyTextNode creates text content only when the text node has no
// current asset.
func (api nodeAPI) FillEmptyTextNode(ctx context.Context, nodeID, body string) (node.Node, error) {
	return api.service.FillEmptyTextNode(ctx, nodeID, body)
}

func (api nodeAPI) GetNode(ctx context.Context, id string) (node.Node, error) {
	return api.service.GetNode(ctx, id)
}

func (api nodeAPI) GetNodeDraft(ctx context.Context, id string) (node.NodeDraft, error) {
	return api.service.GetNodeDraft(ctx, id)
}

// ListProjectNodeSummaries reads identity and references without asset bodies
func (api nodeAPI) ListProjectNodeSummaries(ctx context.Context, projectID string) ([]node.Node, error) {
	return api.service.ListProjectNodeSummaries(ctx, projectID)
}

// ProjectSummaries returns summaries for the requested projects. Missing projects map to zero values.
func (api nodeAPI) ProjectSummaries(ctx context.Context, projectIDs []string) (map[string]node.ProjectSummary, error) {
	return api.service.ProjectSummaries(ctx, projectIDs)
}

// ProjectSummariesWithNodeOrder returns summaries using the supplied node order
// for cover selection. Nodes absent from a project's order retain storage order.
func (api nodeAPI) ProjectSummariesWithNodeOrder(ctx context.Context, projectIDs []string, nodeOrder map[string][]string) (map[string]node.ProjectSummary, error) {
	return api.service.ProjectSummariesWithNodeOrder(ctx, projectIDs, nodeOrder)
}

// ProjectSummary returns the summary for one project.
func (api nodeAPI) ProjectSummary(ctx context.Context, projectID string) (node.ProjectSummary, error) {
	return api.service.ProjectSummary(ctx, projectID)
}

// RemoveNodeReference deletes one canvas wire and the matching target draft
// slot. Removing an absent wire is a successful no-op.
func (api nodeAPI) RemoveNodeReference(ctx context.Context, sourceID, targetID string) error {
	return api.service.RemoveNodeReference(ctx, sourceID, targetID)
}

func (api nodeAPI) RestoreNode(ctx context.Context, nodeRecord node.Node) error {
	return api.service.RestoreNode(ctx, nodeRecord)
}

// RestoreNode restores identity and content for a canvas deletion undo.
func (api nodeAPI) RestoreNodeStatements(nodeRecord node.Node) []sqlite.Statement {
	return api.service.RestoreNodeStatements(nodeRecord)
}

func (api nodeAPI) SaveNodeDraft(ctx context.Context, id string, draft node.NodeDraft) (node.NodeDraft, error) {
	return api.service.SaveNodeDraft(ctx, id, draft)
}

func (api nodeAPI) SetDraftAsset(ctx context.Context, id, slot, aid string) error {
	return api.service.SetDraftAsset(ctx, id, slot, aid)
}

func (api nodeAPI) SetNodeContent(ctx context.Context, id, aid string) (node.Node, error) {
	return api.service.SetNodeContent(ctx, id, aid)
}

func (api nodeAPI) UpdateTextNodeBody(ctx context.Context, id, body string) (node.Node, error) {
	return api.service.UpdateTextNodeBody(ctx, id, body)
}

type savedPromptAdapter struct {
	library *library.Service
}

func (adapter savedPromptAdapter) GetSavedPromptRecipe(ctx context.Context, id, targetProjectID string) (node.SavedPromptRecipe, error) {
	prompt, err := adapter.library.GetSavedPrompt(ctx, id)
	if err != nil {
		return node.SavedPromptRecipe{}, err
	}
	if prompt.Scope != library.ScopeGlobal &&
		(prompt.Scope != library.ScopeProject || prompt.ProjectID != targetProjectID) {
		return node.SavedPromptRecipe{}, library.ErrScopeMismatch
	}
	recipe := node.SavedPromptRecipe{
		ID: prompt.ID, Scope: prompt.Scope, ProjectID: prompt.ProjectID,
		NodeKind: prompt.NodeKind, ProviderID: prompt.ProviderID,
		ModelID: prompt.ModelID, InputMode: prompt.InputMode,
		Prompt: prompt.Prompt, ParamsJSON: prompt.ParamsJSON,
		Attachments: make([]node.SavedPromptAttachmentRecipe, 0, len(prompt.Attachments)),
	}
	for _, attachment := range prompt.Attachments {
		recipe.Attachments = append(recipe.Attachments, node.SavedPromptAttachmentRecipe{
			SlotIndex: attachment.SlotIndex, Role: attachment.Role,
			Kind: attachment.Kind, Name: attachment.Name, BlobID: attachment.BlobID,
		})
	}
	return recipe, nil
}

type libraryItemAdapter struct {
	library *library.Service
}

func (adapter libraryItemAdapter) GetLibraryMediaItem(ctx context.Context, id, targetProjectID string) (node.LibraryItemMedia, error) {
	item, err := adapter.library.GetAssetItem(ctx, id)
	if err != nil {
		return node.LibraryItemMedia{}, err
	}
	if item.Scope != library.ScopeGlobal &&
		(item.Scope != library.ScopeProject || item.ProjectID != targetProjectID) {
		return node.LibraryItemMedia{}, library.ErrScopeMismatch
	}
	if item.Kind == "text" || item.BlobID == "" {
		return node.LibraryItemMedia{}, errors.New("library: 非媒体条目不能复用")
	}
	return node.LibraryItemMedia{
		ID:        item.ID,
		Scope:     item.Scope,
		ProjectID: item.ProjectID,
		Kind:      item.Kind,
		Name:      item.Name,
		BlobID:    item.BlobID,
	}, nil
}

type libraryAPI struct {
	service *library.Service
}

func (api libraryAPI) ListLibrary(ctx context.Context, scope, projectID string) (library.LibrarySnapshot, error) {
	return api.service.ListLibrary(ctx, scope, projectID)
}

func (api libraryAPI) ListMediaItems(ctx context.Context, projectID string) ([]library.AssetItem, error) {
	return api.service.ListMediaItems(ctx, projectID)
}

func (api libraryAPI) SaveProjectAssetToLibrary(ctx context.Context, input library.SaveAssetToLibraryInput) (library.AssetItem, error) {
	return api.service.SaveProjectAssetToLibrary(ctx, input)
}

func (api libraryAPI) SaveTextToLibrary(ctx context.Context, input library.SaveTextToLibraryInput) (library.AssetItem, error) {
	return api.service.SaveTextToLibrary(ctx, input)
}

func (api libraryAPI) ImportMediaFile(ctx context.Context, input library.ImportLibraryMediaInput) (library.AssetItem, error) {
	return api.service.ImportMediaFile(ctx, input)
}

func (api libraryAPI) RenameAssetItem(ctx context.Context, id, name string) (library.AssetItem, error) {
	return api.service.RenameAssetItem(ctx, id, name)
}

func (api libraryAPI) MoveAssetItem(ctx context.Context, id, folderID string) (library.AssetItem, error) {
	return api.service.MoveAssetItem(ctx, id, folderID)
}

func (api libraryAPI) DeleteAssetItem(ctx context.Context, id string) error {
	return api.service.DeleteAssetItem(ctx, id)
}

func (api libraryAPI) CreateFolder(ctx context.Context, input library.CreateFolderInput) (library.Folder, error) {
	return api.service.CreateFolder(ctx, input)
}

func (api libraryAPI) RenameFolder(ctx context.Context, id, name string) (library.Folder, error) {
	return api.service.RenameFolder(ctx, id, name)
}

func (api libraryAPI) MoveFolder(ctx context.Context, id, parentID string) (library.Folder, error) {
	return api.service.MoveFolder(ctx, id, parentID)
}

func (api libraryAPI) DeleteFolder(ctx context.Context, id string) error {
	return api.service.DeleteFolder(ctx, id)
}

func (api libraryAPI) SavePromptFromAsset(ctx context.Context, input library.SavePromptFromAssetInput) (library.SavedPrompt, error) {
	return api.service.SavePromptFromAsset(ctx, input)
}

func (api libraryAPI) GetSavedPrompt(ctx context.Context, id string) (library.SavedPrompt, error) {
	return api.service.GetSavedPrompt(ctx, id)
}

func (api libraryAPI) RenameSavedPrompt(ctx context.Context, id, name string) (library.SavedPrompt, error) {
	return api.service.RenameSavedPrompt(ctx, id, name)
}

func (api libraryAPI) MoveSavedPrompt(ctx context.Context, id, folderID string) (library.SavedPrompt, error) {
	return api.service.MoveSavedPrompt(ctx, id, folderID)
}

func (api libraryAPI) DeleteSavedPrompt(ctx context.Context, id string) error {
	return api.service.DeleteSavedPrompt(ctx, id)
}

func (api assetsAPI) AssetUsages(ctx context.Context, id string) ([]asset.AssetUsage, error) {
	return api.service.AssetUsages(ctx, id)
}

func (api assetsAPI) DeleteAsset(ctx context.Context, id string) error {
	return api.service.DeleteAsset(ctx, id)
}

func (api assetsAPI) DeleteProjectAsset(ctx context.Context, id string, expectedAffectedOutputIDs []string, confirmDetach bool) (asset.DeleteAssetResult, error) {
	return api.service.DeleteProjectAsset(ctx, id, expectedAffectedOutputIDs, confirmDetach)
}

func (api assetsAPI) ExportAssetToFile(ctx context.Context, assetID, targetPath string) error {
	return api.service.ExportAssetToFile(ctx, assetID, targetPath)
}

func (api assetsAPI) ExportBlobToFile(ctx context.Context, blobID, targetPath string) error {
	return api.service.ExportBlobToFile(ctx, blobID, targetPath)
}

func (api assetsAPI) GetAsset(ctx context.Context, id string) (asset.Asset, error) {
	return api.service.GetAsset(ctx, id)
}

func (api assetsAPI) GetAssetMetadata(ctx context.Context, assetID string) (*asset.AssetMetadata, error) {
	return api.service.GetAssetMetadata(ctx, assetID)
}

func (api assetsAPI) GetMediaPreviews(ctx context.Context, assetIDs []string) (map[string]asset.MediaPreview, error) {
	return api.service.GetMediaPreviews(ctx, assetIDs)
}

func (api assetsAPI) ImageUploadURL(origin string) string {
	return api.service.ImageUploadURL(origin)
}

func (api assetsAPI) ImportImageFile(ctx context.Context, projectID, sourcePath string) (asset.Asset, error) {
	return api.service.ImportImageFile(ctx, projectID, sourcePath)
}

func (api assetsAPI) ImportMediaFile(ctx context.Context, projectID, sourcePath string) (asset.Asset, error) {
	return api.service.ImportMediaFile(ctx, projectID, sourcePath)
}

func (api assetsAPI) ListProjectAssets(ctx context.Context, projectID string) ([]asset.Asset, error) {
	return api.service.ListProjectAssets(ctx, projectID)
}

func (api assetsAPI) RegisterMediaOrigin(origin string) error {
	return api.service.RegisterMediaOrigin(origin)
}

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
	err := a.coordinator.Shutdown(ctx)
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
