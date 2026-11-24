package library

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	ScopeProject = "project"
	ScopeGlobal  = "global"
)

var (
	ErrFolderNotEmpty         = errors.New("library: folder is not empty")
	ErrFolderNotFound         = errors.New("library: folder not found")
	ErrFolderCycle            = errors.New("library: folder cycle")
	ErrItemNotFound           = errors.New("library: item not found")
	ErrPromptNotFound         = errors.New("library: saved prompt not found")
	ErrNoAssetMetadata        = errors.New("library: asset has no metadata")
	ErrAttachmentRemoved      = errors.New("library: attachment was removed")
	ErrScopeMismatch          = errors.New("library: scope mismatch")
	errAssetsUnavailable      = errors.New("library: asset service is unavailable")
	errNodeContentUnavailable = errors.New("library: node content verifier is unavailable")
)

type Folder struct {
	ID        string `json:"id"`
	Scope     string `json:"scope"`
	ProjectID string `json:"project_id,omitempty"`
	ParentID  string `json:"parent_id,omitempty"`
	Name      string `json:"name"`
	CreatedAt int64  `json:"created_at"`
	UpdatedAt int64  `json:"updated_at"`
}

type AssetItem struct {
	ID        string              `json:"id"`
	Scope     string              `json:"scope"`
	ProjectID string              `json:"project_id,omitempty"`
	FolderID  string              `json:"folder_id,omitempty"`
	Kind      string              `json:"kind"`
	Name      string              `json:"name"`
	BlobID    string              `json:"blob_id,omitempty"`
	TextBody  string              `json:"text_body,omitempty"`
	Media     *asset.MediaPreview `json:"media,omitempty"`
	CreatedAt int64               `json:"created_at"`
	UpdatedAt int64               `json:"updated_at"`
}

type SavedPromptAttachment struct {
	ID        string              `json:"id"`
	SlotIndex int                 `json:"slot_index"`
	Role      string              `json:"role"`
	Kind      string              `json:"kind"`
	Name      string              `json:"name"`
	BlobID    string              `json:"blob_id"`
	Media     *asset.MediaPreview `json:"media,omitempty"`
}

type SavedPrompt struct {
	ID          string                  `json:"id"`
	Scope       string                  `json:"scope"`
	ProjectID   string                  `json:"project_id,omitempty"`
	FolderID    string                  `json:"folder_id,omitempty"`
	Name        string                  `json:"name"`
	NodeKind    string                  `json:"node_kind"`
	ProviderID  string                  `json:"provider_id"`
	ModelID     string                  `json:"model_id"`
	InputMode   string                  `json:"input_mode"`
	Prompt      string                  `json:"prompt"`
	ParamsJSON  string                  `json:"params_json"`
	Attachments []SavedPromptAttachment `json:"attachments"`
	CreatedAt   int64                   `json:"created_at"`
	UpdatedAt   int64                   `json:"updated_at"`
}

type LibrarySnapshot struct {
	Folders    []Folder      `json:"folders"`
	AssetItems []AssetItem   `json:"asset_items"`
	Prompts    []SavedPrompt `json:"prompts"`
}

type CreateFolderInput struct {
	Scope     string `json:"scope"`
	ProjectID string `json:"project_id"`
	ParentID  string `json:"parent_id"`
	Name      string `json:"name"`
}

type SaveAssetToLibraryInput struct {
	Scope     string `json:"scope"`
	ProjectID string `json:"project_id"`
	FolderID  string `json:"folder_id"`
	AssetID   string `json:"asset_id"`
	Name      string `json:"name"`
}

type SaveTextToLibraryInput struct {
	Scope     string `json:"scope"`
	ProjectID string `json:"project_id"`
	FolderID  string `json:"folder_id"`
	Name      string `json:"name"`
	TextBody  string `json:"text_body"`
}

type ImportLibraryMediaInput struct {
	Scope      string `json:"scope"`
	ProjectID  string `json:"project_id"`
	FolderID   string `json:"folder_id"`
	Name       string `json:"name"`
	SourcePath string `json:"source_path"`
}

type NodeContentChecker interface {
	VerifyCurrentNodeContent(ctx context.Context, nodeID, assetID, nodeKind string) error
}

type SavePromptFromAssetInput struct {
	Scope               string `json:"scope"`
	ProjectID           string `json:"project_id"`
	FolderID            string `json:"folder_id"`
	SourceNodeID        string `json:"source_node_id"`
	SourceAssetID       string `json:"source_asset_id"`
	Name                string `json:"name"`
	NodeKind            string `json:"node_kind"`
	SelectedSlotIndices []int  `json:"selected_slot_indices"`
}

// Service owns project and global library records.
type Service struct {
	store       *platform.Store
	assets      *asset.Service
	changes     *platform.Changes
	nodeContent NodeContentChecker
}

func New(store *platform.Store, assets *asset.Service, changes *platform.Changes) *Service {
	return &Service{store: store, assets: assets, changes: changes}
}

func (service *Service) AttachNodeContent(checker NodeContentChecker) {
	service.nodeContent = checker
}

// Migrations creates the library tables.
func Migrations() []platform.Migration {
	return []platform.Migration{{
		Version: 5,
		Statements: []sqlite.Statement{
			{SQL: `CREATE TABLE library_folders(
				id TEXT PRIMARY KEY,
				scope TEXT NOT NULL CHECK(scope IN ('project','global')),
				project_id TEXT,
				parent_id TEXT REFERENCES library_folders(id),
				name TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				CHECK((scope='global' AND project_id IS NULL) OR (scope='project' AND project_id IS NOT NULL AND project_id<>''))
			)`},
			{SQL: `CREATE INDEX library_folders_scope_parent ON library_folders(scope,project_id,parent_id)`},
			{SQL: `CREATE TABLE library_asset_items(
				id TEXT PRIMARY KEY,
				scope TEXT NOT NULL CHECK(scope IN ('project','global')),
				project_id TEXT,
				folder_id TEXT REFERENCES library_folders(id),
				kind TEXT NOT NULL CHECK(kind IN ('text','image','video','audio')),
				name TEXT NOT NULL,
				blob_id TEXT REFERENCES blobs(id),
				text_body TEXT NOT NULL DEFAULT '',
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				CHECK((scope='global' AND project_id IS NULL) OR (scope='project' AND project_id IS NOT NULL AND project_id<>'')),
				CHECK((kind='text' AND blob_id IS NULL) OR (kind<>'text' AND blob_id IS NOT NULL))
			)`},
			{SQL: `CREATE INDEX library_asset_items_scope_folder ON library_asset_items(scope,project_id,folder_id)`},
			{SQL: `CREATE INDEX library_asset_items_blob ON library_asset_items(blob_id)`},
			{SQL: `CREATE TABLE saved_prompts(
				id TEXT PRIMARY KEY,
				scope TEXT NOT NULL CHECK(scope IN ('project','global')),
				project_id TEXT,
				folder_id TEXT REFERENCES library_folders(id),
				name TEXT NOT NULL,
				node_kind TEXT NOT NULL CHECK(node_kind IN ('text','image','video','audio')),
				provider_id TEXT NOT NULL DEFAULT '',
				model_id TEXT NOT NULL DEFAULT '',
				input_mode TEXT NOT NULL DEFAULT '',
				prompt TEXT NOT NULL DEFAULT '',
				params_json TEXT NOT NULL DEFAULT '{}',
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				CHECK((scope='global' AND project_id IS NULL) OR (scope='project' AND project_id IS NOT NULL AND project_id<>''))
			)`},
			{SQL: `CREATE INDEX saved_prompts_scope_folder ON saved_prompts(scope,project_id,folder_id)`},
			{SQL: `CREATE TABLE saved_prompt_attachments(
				id TEXT PRIMARY KEY,
				saved_prompt_id TEXT NOT NULL REFERENCES saved_prompts(id) ON DELETE CASCADE,
				slot_index INTEGER NOT NULL,
				role TEXT NOT NULL,
				kind TEXT NOT NULL CHECK(kind IN ('image','video','audio')),
				name TEXT NOT NULL DEFAULT '',
				blob_id TEXT NOT NULL REFERENCES blobs(id),
				UNIQUE(saved_prompt_id,slot_index)
			)`},
			{SQL: `CREATE INDEX saved_prompt_attachments_blob ON saved_prompt_attachments(blob_id)`},
		},
	}}
}

// BlobHolders reports library records that explicitly hold a blob.
func (service *Service) BlobHolders(ctx context.Context, blobID string) ([]asset.BlobHolder, error) {
	rows, err := service.store.Query(ctx, `SELECT
			'library_asset_item',id,CASE WHEN scope='project' THEN project_id ELSE '' END
		FROM library_asset_items WHERE blob_id=?
		UNION ALL
		SELECT 'saved_prompt_attachment',attachments.id,
			CASE WHEN prompts.scope='project' THEN prompts.project_id ELSE '' END
		FROM saved_prompt_attachments attachments
		JOIN saved_prompts prompts ON prompts.id=attachments.saved_prompt_id
		WHERE attachments.blob_id=?
		ORDER BY 1,2`, blobID, blobID)
	if err != nil {
		return nil, err
	}
	holders := make([]asset.BlobHolder, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 3 {
			return nil, fmt.Errorf("library: expected 3 blob holder columns")
		}
		scope, scopeOK := row[0].(string)
		holderID, holderOK := row[1].(string)
		projectID, projectOK := row[2].(string)
		if !scopeOK || !holderOK || !projectOK {
			return nil, fmt.Errorf("library: stored blob holder has unexpected types")
		}
		holders = append(holders, asset.BlobHolder{
			Scope: scope, HolderID: holderID, ProjectID: projectID,
		})
	}
	return holders, nil
}

// DeleteProjectStatements removes only project-scoped library records and
// returns the blob IDs those records held.
func (service *Service) DeleteProjectStatements(ctx context.Context, projectID string) ([]sqlite.Statement, []string, error) {
	rows, err := service.store.Query(ctx, `SELECT blob_id FROM library_asset_items
		WHERE scope='project' AND project_id=? AND blob_id IS NOT NULL
		UNION
		SELECT attachments.blob_id
		FROM saved_prompt_attachments attachments
		JOIN saved_prompts prompts ON prompts.id=attachments.saved_prompt_id
		WHERE prompts.scope='project' AND prompts.project_id=?`, projectID, projectID)
	if err != nil {
		return nil, nil, err
	}
	blobIDs := make([]string, 0, len(rows.Values))
	seen := make(map[string]bool, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 1 {
			return nil, nil, fmt.Errorf("library: expected one blob id column")
		}
		blobID, ok := row[0].(string)
		if !ok {
			return nil, nil, fmt.Errorf("library: stored blob id has type %T", row[0])
		}
		if !seen[blobID] {
			seen[blobID] = true
			blobIDs = append(blobIDs, blobID)
		}
	}
	statements := []sqlite.Statement{
		{SQL: "DELETE FROM saved_prompts WHERE scope='project' AND project_id=?", Args: []any{projectID}},
		{SQL: "DELETE FROM library_asset_items WHERE scope='project' AND project_id=?", Args: []any{projectID}},
		{SQL: "UPDATE library_folders SET parent_id=NULL WHERE scope='project' AND project_id=?", Args: []any{projectID}},
		{SQL: "DELETE FROM library_folders WHERE scope='project' AND project_id=?", Args: []any{projectID}},
	}
	return statements, blobIDs, nil
}

func (service *Service) requireAssets() error {
	if service.assets == nil {
		return errAssetsUnavailable
	}
	return nil
}

func (service *Service) publish(id, kind string) {
	if service.changes == nil {
		return
	}
	service.changes.Publish(platform.Change{
		Resource: platform.LibraryResource, ID: id, Kind: kind,
	})
}

func (service *Service) validateScope(ctx context.Context, scope, projectID string) error {
	switch scope {
	case ScopeProject:
		if projectID == "" {
			return fmt.Errorf("library: project id is required")
		}
		if err := service.requireAssets(); err != nil {
			return err
		}
		return service.assets.EnsureProjectExists(ctx, projectID)
	case ScopeGlobal:
		if projectID != "" {
			return fmt.Errorf("%w: global scope requires an empty project id", ErrScopeMismatch)
		}
		return nil
	default:
		return fmt.Errorf("library: invalid scope %q", scope)
	}
}

func authorizeScope(scope, itemProjectID, targetProjectID string) error {
	if scope == ScopeGlobal {
		return nil
	}
	if scope == ScopeProject && targetProjectID != "" && itemProjectID == targetProjectID {
		return nil
	}
	return ErrScopeMismatch
}

func cleanName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", fmt.Errorf("library: name is required")
	}
	return name, nil
}

func nullIfEmpty(value string) any {
	if value == "" {
		return nil
	}
	return value
}

const folderColumns = `id,scope,COALESCE(project_id,''),COALESCE(parent_id,''),name,created_at,updated_at`

func folderFromRow(row []any) (Folder, error) {
	if len(row) != 7 {
		return Folder{}, fmt.Errorf("library: expected 7 folder columns")
	}
	id, idOK := row[0].(string)
	scope, scopeOK := row[1].(string)
	projectID, projectOK := row[2].(string)
	parentID, parentOK := row[3].(string)
	name, nameOK := row[4].(string)
	createdAt, createdOK := row[5].(int64)
	updatedAt, updatedOK := row[6].(int64)
	if !idOK || !scopeOK || !projectOK || !parentOK || !nameOK || !createdOK || !updatedOK {
		return Folder{}, fmt.Errorf("library: stored folder has unexpected column types")
	}
	return Folder{
		ID: id, Scope: scope, ProjectID: projectID, ParentID: parentID,
		Name: name, CreatedAt: createdAt, UpdatedAt: updatedAt,
	}, nil
}

func (service *Service) folderByID(ctx context.Context, id string) (Folder, error) {
	rows, err := service.store.Query(ctx, `SELECT `+folderColumns+` FROM library_folders WHERE id=?`, id)
	if err != nil {
		return Folder{}, err
	}
	if len(rows.Values) == 0 {
		return Folder{}, fmt.Errorf("%w: %s", ErrFolderNotFound, id)
	}
	return folderFromRow(rows.Values[0])
}

func (service *Service) targetFolder(ctx context.Context, folderID, scope, projectID string) error {
	if folderID == "" {
		return nil
	}
	folder, err := service.folderByID(ctx, folderID)
	if err != nil {
		return err
	}
	if folder.Scope != scope || folder.ProjectID != projectID {
		return fmt.Errorf("%w: folder %s", ErrScopeMismatch, folderID)
	}
	return nil
}
