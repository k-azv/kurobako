package app

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"sync"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/undo"
	"github.com/rs/zerolog/log"
)

type Options struct {
	DataDir          string
	DBPath           string
	MediaRoot        string
	Engine           generation.EngineOptions
	LocalMedia       LocalMediaOptions
	RegisterRegistry func(*generation.Registry) error
}

type Services struct {
	Store     *platform.Store
	Media     *platform.MediaServer
	Changes   *platform.Changes
	Assets    *asset.Service
	Catalog   *generation.Service
	Nodes     *node.Service
	Projects  *project.Service
	Libraries *library.Service
	Undo      *undo.Service

	ffprobePath string

	closeOnce sync.Once
	closeErr  error
}

// 必须先停写并关闭任务引擎与承载上传路由的回环媒体服务，最后关闭 SQLite，避免在途任务或 HTTP 上传访问已关闭句柄
func (s *Services) Close() error {
	if s == nil {
		return nil
	}
	s.closeOnce.Do(func() {
		var exportErr, catalogErr, mediaErr, storeErr error
		if s.Store != nil {
			s.Store.StopWrites()
		}
		if s.Changes != nil {
			s.Changes.Close()
		}
		if s.Projects != nil {
			exportErr = s.Projects.CloseBatchExports()
		}
		if s.Catalog != nil {
			catalogErr = s.Catalog.Close()
		}
		if s.Media != nil {
			mediaErr = s.Media.Close()
		}
		if s.Store != nil {
			storeErr = s.Store.Close()
		}
		s.closeErr = errors.Join(exportErr, catalogErr, mediaErr, storeErr)
	})
	return s.closeErr
}

func Migrations() []platform.Migration {
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	migrations = append(migrations, library.Migrations()...)
	return append(migrations, project.CanvasMigrations()...)
}

type savedPromptAdapter struct {
	library *library.Service
}

func (adapter savedPromptAdapter) GetSavedPromptRecipe(ctx context.Context, id, targetProjectID string) (node.SavedPromptRecipe, error) {
	prompt, err := adapter.library.GetAuthorizedSavedPrompt(ctx, id, targetProjectID)
	if err != nil {
		return node.SavedPromptRecipe{}, err
	}
	recipe := node.SavedPromptRecipe{
		ID: prompt.ID, Name: prompt.Name, Scope: prompt.Scope, ProjectID: prompt.ProjectID,
		NodeKind: prompt.NodeKind, ProviderID: prompt.ProviderID,
		ModelID: prompt.ModelID, InputMode: prompt.InputMode,
		Prompt: prompt.Prompt, ParamsJSON: prompt.ParamsJSON,
		Attachments: make([]node.SavedPromptAttachmentRecipe, 0, len(prompt.Attachments)),
	}
	for _, attachment := range prompt.Attachments {
		recipe.Attachments = append(recipe.Attachments, node.SavedPromptAttachmentRecipe{
			ID: attachment.ID, SlotIndex: attachment.SlotIndex, Role: attachment.Role,
			Kind: attachment.Kind, Name: attachment.Name, BlobID: attachment.BlobID,
		})
	}
	return recipe, nil
}

type libraryItemAdapter struct {
	library *library.Service
}

func (adapter libraryItemAdapter) GetLibraryMediaItem(ctx context.Context, id, targetProjectID string) (node.LibraryItemMedia, error) {
	item, err := adapter.library.GetAuthorizedMediaItem(ctx, id, targetProjectID)
	if err != nil {
		return node.LibraryItemMedia{}, err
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

func (adapter libraryItemAdapter) GetLibraryTextItem(ctx context.Context, id, targetProjectID string) (node.LibraryTextItem, error) {
	item, err := adapter.library.GetAuthorizedTextItem(ctx, id, targetProjectID)
	if err != nil {
		return node.LibraryTextItem{}, err
	}
	return node.LibraryTextItem{
		ID:        item.ID,
		Scope:     item.Scope,
		ProjectID: item.ProjectID,
		Kind:      item.Kind,
		Name:      item.Name,
		TextBody:  item.TextBody,
	}, nil
}

type designSheetAdapter struct {
	library *library.Service
}

func (adapter designSheetAdapter) GetAuthorizedDesignSheet(ctx context.Context, id, targetProjectID string) (node.DesignSheetData, error) {
	sheet, err := adapter.library.GetAuthorizedDesignSheet(ctx, id, targetProjectID)
	if err != nil {
		return node.DesignSheetData{}, err
	}
	return toNodeDesignSheet(sheet), nil
}

func (adapter designSheetAdapter) GetAuthorizedDesignSheets(ctx context.Context, ids []string, targetProjectID string) (map[string]node.DesignSheetData, error) {
	sheets, err := adapter.library.GetAuthorizedDesignSheets(ctx, ids, targetProjectID)
	if err != nil {
		return nil, err
	}
	out := make(map[string]node.DesignSheetData, len(sheets))
	for id, sheet := range sheets {
		out[id] = toNodeDesignSheet(sheet)
	}
	return out, nil
}

func toNodeDesignSheet(sheet library.DesignSheet) node.DesignSheetData {
	items := make([]node.DesignSheetMediaItem, len(sheet.Items))
	for index, item := range sheet.Items {
		items[index] = node.DesignSheetMediaItem{
			ID: item.ID, ItemIndex: item.ItemIndex, Kind: item.Kind,
			Name: item.Name, BlobID: item.BlobID, Media: item.Media,
		}
	}
	return node.DesignSheetData{
		ID: sheet.ID, Scope: sheet.Scope, ProjectID: sheet.ProjectID,
		Name: sheet.Name, Description: sheet.Description, Items: items,
	}
}

type derivedOutputCommitterAdapter struct {
	projects *project.Service
}

func (adapter derivedOutputCommitterAdapter) BuildDerivedOutputStatements(
	ctx context.Context,
	req generation.DerivedOutputRequest,
) (generation.DerivedOutputPlan, error) {
	plan, err := adapter.projects.PrepareDerivedMediaNodeCommit(ctx, project.CommitDerivedMediaNodeRequest{
		Node: node.DerivedMediaNodeRequest{
			ProjectID:      req.ProjectID,
			SourceNodeID:   req.SourceNodeID,
			SourceNodeName: req.SourceNodeName,
			OutputKind:     req.OutputKind,
			Operation:      req.Operation,
			ParamsJSON:     req.ParamsJSON,
			Inputs:         req.Inputs,
			ArchiveSuffix:  req.ArchiveSuffix,
			Prepared:       req.PreparedMedia,
		},
		SourceBounds: project.DerivedNodeBounds{
			X:      req.SourceBounds.X,
			Y:      req.SourceBounds.Y,
			Width:  req.SourceBounds.Width,
			Height: req.SourceBounds.Height,
			Valid:  req.SourceBounds.Valid,
		},
	})
	if err != nil {
		return generation.DerivedOutputPlan{}, err
	}
	return generation.DerivedOutputPlan{
		Statements:    plan.Statements,
		OutputNodeID:  plan.OutputNodeID,
		OutputAssetID: plan.OutputAssetID,
		Changes:       plan.Changes,
	}, nil
}

type projectDeletion struct {
	store     *platform.Store
	libraries *library.Service
	assets    *asset.Service
}

func (deletion projectDeletion) HasNonTerminalTasks(ctx context.Context, projectID string) (bool, error) {
	return generation.HasNonTerminalProjectTasks(ctx, deletion.store, projectID)
}

func (deletion projectDeletion) PrepareCleanup(ctx context.Context, projectID string) (project.CleanupPlan, error) {
	libraryStatements, libraryBlobIDs, err := deletion.libraries.DeleteProjectStatements(ctx, projectID)
	if err != nil {
		return project.CleanupPlan{}, err
	}
	assetStatements, assetBlobIDs, err := deletion.assets.DeleteProjectStatements(ctx, projectID)
	if err != nil {
		return project.CleanupPlan{}, err
	}
	statements := generation.DeleteProjectStatements(projectID)
	statements = append(statements, libraryStatements...)
	statements = append(statements, assetStatements...)
	return project.CleanupPlan{
		Statements:          statements,
		LibraryBlobIDs:      libraryBlobIDs,
		ProjectAssetBlobIDs: assetBlobIDs,
	}, nil
}

func (deletion projectDeletion) ReclaimBlobs(ctx context.Context, projectID string, libraryBlobIDs, projectAssetBlobIDs []string) error {
	// 项目删除事务已提交，先注销该项目全部活跃 pending 上传占位，保证回收失败路径同样完成内存清理
	deletion.assets.UnregisterProjectPending(projectID)
	libraryErr := deletion.assets.ReclaimUnreferencedBlobs(ctx, libraryBlobIDs)
	assetErr := deletion.assets.ReclaimUnreferencedBlobs(ctx, projectAssetBlobIDs)
	return errors.Join(libraryErr, assetErr)
}

type projectDuplication struct {
	nodes     *node.Service
	assets    *asset.Service
	libraries *library.Service
}

func (duplication projectDuplication) PrepareClone(ctx context.Context, srcProjectID, dstProjectID string, nodeOrder []string, now int64) (project.ClonePlan, error) {
	assetStatements, assetIDMap, err := duplication.assets.CloneProjectStatements(ctx, srcProjectID, dstProjectID)
	if err != nil {
		return project.ClonePlan{}, err
	}
	libraryStatements, designSheetIDMap, err := duplication.libraries.CloneProjectStatements(ctx, srcProjectID, dstProjectID, now)
	if err != nil {
		return project.ClonePlan{}, err
	}
	nodeStatements, nodeIDMap, err := duplication.nodes.PrepareProjectClone(ctx, srcProjectID, dstProjectID, nodeOrder, assetIDMap, designSheetIDMap)
	if err != nil {
		return project.ClonePlan{}, err
	}
	statements := make([]sqlite.Statement, 0, len(assetStatements)+len(libraryStatements)+len(nodeStatements))
	statements = append(statements, assetStatements...)
	statements = append(statements, libraryStatements...)
	statements = append(statements, nodeStatements...)
	return project.ClonePlan{Statements: statements, NodeIDMap: nodeIDMap}, nil
}

func Assemble(ctx context.Context, options Options) (_ *Services, err error) {
	if options.DataDir == "" || options.DBPath == "" {
		return nil, fmt.Errorf("app: data directory and database path are required")
	}
	if options.MediaRoot == "" {
		options.MediaRoot = filepath.Join(options.DataDir, "media")
	}
	store, err := platform.OpenStore(ctx, options.DBPath)
	if err != nil {
		return nil, err
	}
	media, err := platform.NewMediaServer(options.MediaRoot)
	if err != nil {
		_ = store.Close()
		return nil, err
	}
	cleanup := func() {
		_ = media.Close()
		_ = store.Close()
	}
	if err := store.Migrate(ctx, Migrations()...); err != nil {
		cleanup()
		return nil, err
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, media)
	catalog := generation.New(store, changes, options.DataDir)
	if options.RegisterRegistry != nil {
		if err := options.RegisterRegistry(catalog.Registry()); err != nil {
			cleanup()
			return nil, err
		}
	}
	if err := catalog.Registry().Freeze(); err != nil {
		cleanup()
		return nil, err
	}
	if err := catalog.LoadProviders(); err != nil {
		cleanup()
		return nil, err
	}
	if err := catalog.SyncTextModelBaselines(); err != nil {
		log.Warn().Err(err).Msg("sync text model baselines")
	}
	nodes := node.New(store, assets, changes, catalog)
	if err := nodes.ReconcileConfigAssetIndex(ctx); err != nil {
		cleanup()
		return nil, err
	}
	libraries := library.New(store, assets, changes)
	deletion := &projectDeletion{store: store, libraries: libraries, assets: assets}
	projects := project.New(store, changes, project.Dependencies{
		Nodes:       nodes,
		Deletion:    deletion,
		Duplication: projectDuplication{nodes: nodes, assets: assets, libraries: libraries},
		BatchExport: assets,
	})
	nodes.AttachSavedPrompts(savedPromptAdapter{library: libraries})
	nodes.AttachLibraryItems(libraryItemAdapter{library: libraries})
	nodes.AttachLibraryTextItems(libraryItemAdapter{library: libraries})
	nodes.AttachDesignSheets(designSheetAdapter{library: libraries})
	libraries.AttachNodeContent(nodes)
	catalog.AttachAssets(assets)
	outcomeBuilder := node.NewOutcomeStatementBuilder(nodes)
	catalog.AttachOutcomeStatementBuilder(outcomeBuilder)
	catalog.AttachRetryNodeVerifier(outcomeBuilder)
	catalog.AttachLiveNodeLister(outcomeBuilder)
	catalog.AttachDerivedOutputCommitter(derivedOutputCommitterAdapter{projects: projects})
	if err := registerBuiltinLocalRunners(catalog, assets, options.LocalMedia); err != nil {
		cleanup()
		return nil, err
	}
	assets.RegisterUsageChecker(nodes)
	assets.RegisterUsageChecker(catalog)
	assets.RegisterProjectChecker(projects)
	assets.RegisterBlobHolderChecker(libraries)
	if err := assets.CleanupIncompleteArchives(ctx); err != nil {
		cleanup()
		return nil, err
	}
	undoService := undo.New(projects, nodes, assets, catalog, changes)
	catalog.AttachTextOverwriteCoordinator(undoService)
	services := &Services{
		Store: store, Media: media, Changes: changes, Assets: assets,
		Catalog: catalog, Nodes: nodes, Projects: projects, Libraries: libraries,
		Undo: undoService, ffprobePath: options.LocalMedia.FFprobePath,
	}
	media.SetUploadHandler(newMediaUploadHandler(assets, nodes, projects, undoService, catalog, services))
	engineOptions := options.Engine
	if engineOptions.LocalTempRoot == "" {
		engineOptions.LocalTempRoot = filepath.Join(options.DataDir, "tmp", "local-tasks")
	}
	if err := catalog.Start(ctx, engineOptions); err != nil {
		cleanup()
		return nil, err
	}
	return services, nil
}
