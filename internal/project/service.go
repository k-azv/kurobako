package project

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

var (
	// ErrProjectNotFound is returned when no project has the requested ID.
	ErrProjectNotFound = errors.New("project: not found")
	// ErrInvalidName is returned for a project name that is empty after
	// trimming whitespace.
	ErrInvalidName = errors.New("project: name is required")
	// ErrInvalidViewport is returned for non-finite coordinates or a
	// non-positive zoom.
	ErrInvalidViewport = errors.New("project: invalid viewport")
)

// Viewport is the canvas camera position and zoom.
type Viewport struct {
	X    float64 `json:"x"`
	Y    float64 `json:"y"`
	Zoom float64 `json:"zoom"`
}

// Project is a locally persisted canvas project.
type Project struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	Viewport       Viewport `json:"viewport"`
	NodeCount      int      `json:"node_count"`
	AssetCount     int      `json:"asset_count"`
	CoverMediaURL  string   `json:"cover_media_url"`
	CoverMediaKind string   `json:"cover_media_kind,omitempty"`
}

type Dependencies struct {
	Nodes    *node.Service
	Deletion Deletion
}

// Service owns project records and their canvas viewport state.
type Service struct {
	nodes    *node.Service
	deletion Deletion
	store    *platform.Store
	changes  *platform.Changes
	tracer   *platform.Tracer
}

func New(store *platform.Store, changes *platform.Changes, deps Dependencies) *Service {
	return &Service{
		nodes: deps.Nodes, deletion: deps.Deletion,
		store: store, changes: changes, tracer: platform.NewTracer("project"),
	}
}

func Migrations() []platform.Migration {
	return []platform.Migration{{
		Version: 1,
		Statements: []sqlite.Statement{
			{SQL: `CREATE TABLE projects (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				viewport_x REAL NOT NULL,
				viewport_y REAL NOT NULL,
				viewport_zoom REAL NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			)`},
			{SQL: "CREATE INDEX projects_updated_at ON projects(updated_at DESC)"},
		},
	}}
}

// CreateProject initializes a project with default viewport {X: 0, Y: 0, Zoom: 1}.
func (service *Service) CreateProject(ctx context.Context, name string) (created Project, err error) {
	ctx, finish := service.tracer.Start(ctx, "create-project")
	defer func() { finish(err) }()

	name = strings.TrimSpace(name)
	if name == "" {
		return Project{}, ErrInvalidName
	}
	id, err := newID()
	if err != nil {
		return Project{}, err
	}
	now := time.Now().UnixMilli()
	_, err = service.store.Transaction(ctx, []sqlite.Statement{{
		SQL:  "INSERT INTO projects(id, name, viewport_x, viewport_y, viewport_zoom, created_at, updated_at) VALUES (?, ?, 0, 0, 1, ?, ?)",
		Args: []any{id, name, now, now},
	}})
	if err != nil {
		return Project{}, err
	}
	created, err = service.GetProject(ctx, id)
	if err != nil {
		return Project{}, err
	}
	service.changes.Publish(platform.Change{
		Resource: platform.ProjectResource,
		ID:       id,
		Kind:     "created",
	})
	return created, nil
}

func (service *Service) RenameProject(ctx context.Context, id, name string) (renamed Project, err error) {
	ctx, finish := service.tracer.Start(ctx, "rename-project")
	defer func() { finish(err) }()

	name = strings.TrimSpace(name)
	if name == "" {
		return Project{}, ErrInvalidName
	}
	now := time.Now().UnixMilli()
	if err := service.update(ctx, id, "UPDATE projects SET name = ?, updated_at = ? WHERE id = ?", name, now, id); err != nil {
		return Project{}, err
	}
	renamed, err = service.GetProject(ctx, id)
	if err != nil {
		return Project{}, err
	}
	service.changes.Publish(platform.Change{
		Resource: platform.ProjectResource,
		ID:       id,
		Kind:     "renamed",
	})
	return renamed, nil
}

// ListProjects orders results by updated_at descending, then id ascending.
func (service *Service) ListProjects(ctx context.Context) (projects []Project, err error) {
	ctx, finish := service.tracer.Start(ctx, "list-projects")
	defer func() { finish(err) }()

	rows, err := service.store.Query(ctx, "SELECT id, name, viewport_x, viewport_y, viewport_zoom FROM projects ORDER BY updated_at DESC, id")
	if err != nil {
		return nil, err
	}
	projects = make([]Project, 0, len(rows.Values))
	for _, row := range rows.Values {
		project, err := projectFromRow(row)
		if err != nil {
			return nil, err
		}
		projects = append(projects, project)
	}
	if len(projects) > 0 {
		projectIDs := make([]string, len(projects))
		for index := range projects {
			projectIDs[index] = projects[index].ID
		}
		summaries, err := service.projectSummaries(ctx, projectIDs)
		if err != nil {
			return nil, err
		}
		for index := range projects {
			applyProjectSummary(&projects[index], summaries[projects[index].ID])
		}
	}
	return projects, nil
}

func (service *Service) ProjectExists(ctx context.Context, id string) (bool, error) {
	rows, err := service.store.Query(ctx, "SELECT 1 FROM projects WHERE id=?", id)
	if err != nil {
		return false, err
	}
	return len(rows.Values) > 0, nil
}

// GetProject returns the project with node and asset summaries.
func (service *Service) GetProject(ctx context.Context, id string) (project Project, err error) {
	ctx, finish := service.tracer.Start(ctx, "get-project")
	defer func() { finish(err) }()

	project, err = service.getProjectRow(ctx, id)
	if err != nil {
		return Project{}, err
	}
	summaries, err := service.projectSummaries(ctx, []string{id})
	if err != nil {
		return Project{}, err
	}
	applyProjectSummary(&project, summaries[id])
	return project, nil
}

// getProjectRow reads only the stored project columns. Summary fields stay
// zero; callers that only need existence, name or viewport use it to avoid
// the node and asset scans behind GetProject.
func (service *Service) getProjectRow(ctx context.Context, id string) (Project, error) {
	rows, err := service.store.Query(ctx, "SELECT id, name, viewport_x, viewport_y, viewport_zoom FROM projects WHERE id = ?", id)
	if err != nil {
		return Project{}, err
	}
	if len(rows.Values) == 0 {
		return Project{}, fmt.Errorf("%w: %s", ErrProjectNotFound, id)
	}
	return projectFromRow(rows.Values[0])
}

func (service *Service) projectSummaries(ctx context.Context, projectIDs []string) (map[string]node.ProjectSummary, error) {
	if service.nodes == nil || len(projectIDs) == 0 {
		return map[string]node.ProjectSummary{}, nil
	}
	order, err := service.projectNodeOrder(ctx, projectIDs)
	if err != nil {
		return nil, err
	}
	return service.nodes.ProjectSummariesWithNodeOrder(ctx, projectIDs, order)
}

func applyProjectSummary(project *Project, summary node.ProjectSummary) {
	project.NodeCount = summary.NodeCount
	project.AssetCount = summary.AssetCount
	project.CoverMediaURL = summary.CoverMediaURL
	project.CoverMediaKind = summary.CoverMediaKind
}

// UpdateViewport stores the viewport and returns the project row without node
// and asset summaries.
func (service *Service) UpdateViewport(ctx context.Context, id string, viewport Viewport) (updated Project, err error) {
	ctx, finish := service.tracer.Start(ctx, "update-viewport")
	defer func() { finish(err) }()

	if err := validateViewport(viewport); err != nil {
		return Project{}, err
	}
	now := time.Now().UnixMilli()
	if err := service.update(ctx,
		id,
		"UPDATE projects SET viewport_x = ?, viewport_y = ?, viewport_zoom = ?, updated_at = ? WHERE id = ?",
		viewport.X, viewport.Y, viewport.Zoom, now, id,
	); err != nil {
		return Project{}, err
	}
	updated, err = service.getProjectRow(ctx, id)
	if err != nil {
		return Project{}, err
	}
	service.changes.Publish(platform.Change{
		Resource: platform.ProjectResource,
		ID:       id,
		Kind:     "viewport-updated",
	})
	return updated, nil
}

func (service *Service) update(ctx context.Context, id, sql string, args ...any) error {
	results, err := service.store.Transaction(ctx, []sqlite.Statement{{SQL: sql, Args: args}})
	if err != nil {
		return err
	}
	if len(results) == 1 && results[0].Changes == 0 {
		return fmt.Errorf("%w: %s", ErrProjectNotFound, id)
	}
	return nil
}

func projectFromRow(row []any) (Project, error) {
	if len(row) != 5 {
		return Project{}, fmt.Errorf("project: expected 5 columns, got %d", len(row))
	}
	id, idOK := row[0].(string)
	name, nameOK := row[1].(string)
	positionX, xOK := row[2].(float64)
	positionY, yOK := row[3].(float64)
	zoom, zoomOK := row[4].(float64)
	if !idOK || !nameOK || !xOK || !yOK || !zoomOK {
		return Project{}, errors.New("project: stored project has unexpected column types")
	}
	return Project{
		ID:       id,
		Name:     name,
		Viewport: Viewport{X: positionX, Y: positionY, Zoom: zoom},
	}, nil
}

func validateViewport(viewport Viewport) error {
	if math.IsNaN(viewport.X) || math.IsInf(viewport.X, 0) ||
		math.IsNaN(viewport.Y) || math.IsInf(viewport.Y, 0) ||
		math.IsNaN(viewport.Zoom) || math.IsInf(viewport.Zoom, 0) ||
		viewport.Zoom <= 0 {
		return ErrInvalidViewport
	}
	return nil
}

func newID() (string, error) {
	var bytes [16]byte
	if _, err := rand.Read(bytes[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(bytes[:]), nil
}
