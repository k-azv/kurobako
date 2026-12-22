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
	RegisterRegistry func(*generation.Registry) error
	OpenConfigPath   func(string) error
	ConfigureService func(*generation.Service) error
}

type Services struct {
	Store          *platform.Store
	Media          *platform.MediaServer
	Changes        *platform.Changes
	Assets         *asset.Service
	Catalog        *generation.Service
	Nodes          *node.Service
	Projects       *project.Service
	Libraries      *library.Service
	Undo           *undo.Service
	OpenConfigPath func(string) error

	closeOnce sync.Once
	closeErr  error
}

// Close 幂等关闭任务引擎、事件总线、数据库与媒体服务
func (s *Services) Close() error {
	if s == nil {
		return nil
	}
	s.closeOnce.Do(func() {
		var catalogErr, storeErr, mediaErr error
		if s.Catalog != nil {
			catalogErr = s.Catalog.Close()
		}
		if s.Changes != nil {
			s.Changes.Close()
		}
		if s.Store != nil {
			storeErr = s.Store.Close()
		}
		if s.Media != nil {
			mediaErr = s.Media.Close()
		}
		s.closeErr = errors.Join(catalogErr, storeErr, mediaErr)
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
	// 项目删除事务已提交，先注销该项目全部活跃 pending 上传占位，防止内存残留及回收阶段误跳过 Blob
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
	nodeStatements, nodeIDMap, err := duplication.nodes.PrepareProjectClone(ctx, srcProjectID, dstProjectID, nodeOrder, assetIDMap)
	if err != nil {
		return project.ClonePlan{}, err
	}
	libraryStatements, err := duplication.libraries.CloneProjectStatements(ctx, srcProjectID, dstProjectID, now)
	if err != nil {
		return project.ClonePlan{}, err
	}
	statements := make([]sqlite.Statement, 0, len(assetStatements)+len(nodeStatements)+len(libraryStatements))
	statements = append(statements, assetStatements...)
	statements = append(statements, nodeStatements...)
	statements = append(statements, libraryStatements...)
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
	if options.ConfigureService != nil {
		if err := options.ConfigureService(catalog); err != nil {
			cleanup()
			return nil, err
		}
	}
	nodes := node.New(store, assets, changes, catalog)
	if err := nodes.ReconcileConfigAssetIndex(ctx); err != nil {
		cleanup()
		return nil, err
	}
	libraries := library.New(store, assets, changes)
	projects := project.New(store, changes, project.Dependencies{
		Nodes:       nodes,
		Deletion:    projectDeletion{store: store, libraries: libraries, assets: assets},
		Duplication: projectDuplication{nodes: nodes, assets: assets, libraries: libraries},
	})
	nodes.AttachSavedPrompts(savedPromptAdapter{library: libraries})
	nodes.AttachLibraryItems(libraryItemAdapter{library: libraries})
	nodes.AttachLibraryTextItems(libraryItemAdapter{library: libraries})
	libraries.AttachNodeContent(nodes)
	catalog.AttachAssets(assets)
	catalog.AttachOutcomeStatementBuilder(node.NewOutcomeStatementBuilder(nodes))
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
	media.SetUploadHandler(newMediaUploadHandler(assets, nodes, projects, undoService))
	if err := catalog.Start(ctx, options.Engine); err != nil {
		cleanup()
		return nil, err
	}
	return &Services{
		Store: store, Media: media, Changes: changes, Assets: assets,
		Catalog: catalog, Nodes: nodes, Projects: projects, Libraries: libraries,
		Undo: undoService, OpenConfigPath: options.OpenConfigPath,
	}, nil
}
