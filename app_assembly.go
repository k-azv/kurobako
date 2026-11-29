package main

import (
	"context"
	"fmt"
	"path/filepath"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

type appServiceOptions struct {
	DataDir         string
	DBPath          string
	MediaRoot       string
	Engine          generation.TaskEngineOptions
	RegisterDrivers func(*generation.Service) error
}

type appServices struct {
	store     *platform.Store
	media     *platform.MediaServer
	changes   *platform.Changes
	assets    *asset.Service
	catalog   *generation.Service
	nodes     *node.Service
	projects  *project.Service
	libraries *library.Service
}

func appMigrations() []platform.Migration {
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

func registerProjectCleanup(projects *project.Service, store *platform.Store, libraries *library.Service, assets *asset.Service) {
	projects.RegisterTaskChecker(generation.NewProjectTaskChecker(store))
	projects.RegisterCleanupHook(project.ProjectCleanupFunc(func(_ context.Context, projectID string) (project.ProjectCleanup, error) {
		return project.ProjectCleanup{
			Statements: generation.DeleteProjectStatements(projectID),
		}, nil
	}))
	projects.RegisterCleanupHook(project.ProjectCleanupFunc(func(ctx context.Context, projectID string) (project.ProjectCleanup, error) {
		statements, blobIDs, err := libraries.DeleteProjectStatements(ctx, projectID)
		if err != nil {
			return project.ProjectCleanup{}, err
		}
		return project.ProjectCleanup{
			Statements: statements,
			PostCommit: func(ctx context.Context) error {
				return assets.ReclaimUnreferencedBlobs(ctx, blobIDs)
			},
		}, nil
	}))
	projects.RegisterCleanupHook(project.ProjectCleanupFunc(func(ctx context.Context, projectID string) (project.ProjectCleanup, error) {
		statements, postCommit, err := assets.DeleteProjectStatements(ctx, projectID)
		if err != nil {
			return project.ProjectCleanup{}, err
		}
		return project.ProjectCleanup{
			Statements: statements,
			PostCommit: postCommit,
		}, nil
	}))
}

func assembleAppServices(ctx context.Context, options appServiceOptions) (_ *appServices, err error) {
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
	if err := store.Migrate(ctx, appMigrations()...); err != nil {
		cleanup()
		return nil, err
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, media)
	catalog := generation.New(store, changes, options.DataDir)
	nodes := node.New(store, assets, changes, catalog)
	projects := project.New(store, changes)
	projects.AttachNodes(nodes)
	libraries := library.New(store, assets, changes)
	nodes.AttachSavedPrompts(savedPromptAdapter{library: libraries})
	nodes.AttachLibraryItems(libraryItemAdapter{library: libraries})
	libraries.AttachNodeContent(nodes)
	catalog.AttachAssets(assets)
	catalog.AttachOutcomeStatementBuilder(node.NewOutcomeStatementBuilder(nodes))
	assets.RegisterUsageChecker(nodes)
	assets.RegisterUsageChecker(catalog)
	assets.RegisterProjectChecker(projects)
	assets.RegisterBlobHolderChecker(libraries)
	registerProjectCleanup(projects, store, libraries, assets)
	if err := assets.CleanupIncompleteArchives(ctx); err != nil {
		cleanup()
		return nil, err
	}
	media.SetUploadHandler(asset.MediaUploadHandler(assets))
	if options.RegisterDrivers != nil {
		if err := options.RegisterDrivers(catalog); err != nil {
			cleanup()
			return nil, err
		}
	}
	if err := catalog.Start(ctx, options.Engine); err != nil {
		cleanup()
		return nil, err
	}
	return &appServices{
		store: store, media: media, changes: changes, assets: assets,
		catalog: catalog, nodes: nodes, projects: projects, libraries: libraries,
	}, nil
}
