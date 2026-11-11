package asset

import (
	"context"
	"crypto/rand"
	"fmt"
	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
	"sync"
)

type Asset struct {
	ID        string `json:"id"`
	ProjectID string `json:"project_id"`
	Kind      string `json:"kind"`
	TextBody  string `json:"text_body"`
}
type AssetUsage struct {
	NodeID   string `json:"node_id"`
	Location string `json:"location"`
}
type UsageChecker interface {
	AssetUsages(context.Context, string) ([]AssetUsage, error)
}
type InUseError struct{ Usages []AssetUsage }

func (operationErr *InUseError) Error() string {
	return fmt.Sprintf("asset: in use: %+v", operationErr.Usages)
}

type Service struct {
	changes  *platform.Changes
	store    *platform.Store
	mu       sync.RWMutex
	checkers []UsageChecker
}

func New(store *platform.Store, changes *platform.Changes) *Service {
	return &Service{store: store, changes: changes}
}
func Migrations() []platform.Migration {
	return []platform.Migration{{Version: 2, Statements: []sqlite.Statement{{SQL: `CREATE TABLE assets(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('text','image','video','audio')), text_body TEXT NOT NULL DEFAULT '')`}}}}
}
func (service *Service) RegisterUsageChecker(coordinator UsageChecker) {
	service.mu.Lock()
	defer service.mu.Unlock()
	service.checkers = append(service.checkers, coordinator)
}
func (service *Service) AssetUsages(ctx context.Context, id string) ([]AssetUsage, error) {
	service.mu.RLock()
	defer service.mu.RUnlock()
	out := []AssetUsage{}
	for _, coordinator := range service.checkers {
		usages, operationErr := coordinator.AssetUsages(ctx, id)
		if operationErr != nil {
			return nil, operationErr
		}
		out = append(out, usages...)
	}
	return out, nil
}
func (service *Service) CreateText(ctx context.Context, projectID, body string) (Asset, error) {
	return service.CreateAsset(ctx, projectID, "text", body)
}
func (service *Service) CreateAsset(ctx context.Context, projectID, kind, body string) (Asset, error) {
	if kind != "text" && kind != "image" && kind != "video" && kind != "audio" {
		return Asset{}, fmt.Errorf("asset: invalid kind")
	}
	assetRecord := Asset{rand.Text(), projectID, kind, body}
	_, operationErr := service.store.Transaction(ctx, []sqlite.Statement{{SQL: "INSERT INTO assets VALUES(?,?,?,?)", Args: []any{assetRecord.ID, projectID, kind, body}}})
	if operationErr == nil {
		service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetRecord.ID, Kind: "created"})
	}
	return assetRecord, operationErr
}
func (service *Service) GetAsset(ctx context.Context, id string) (Asset, error) {
	rows, operationErr := service.store.Query(ctx, "SELECT id,project_id,kind,text_body FROM assets WHERE id=?", id)
	if operationErr != nil {
		return Asset{}, operationErr
	}
	if len(rows.Values) == 0 {
		return Asset{}, fmt.Errorf("asset: not found: %s", id)
	}
	return fromRow(rows.Values[0]), nil
}
func fromRow(rows []any) Asset {
	return Asset{rows[0].(string), rows[1].(string), rows[2].(string), rows[3].(string)}
}
func (service *Service) ListProjectAssets(ctx context.Context, projectID string) ([]Asset, error) {
	rows, operationErr := service.store.Query(ctx, "SELECT id,project_id,kind,text_body FROM assets WHERE project_id=? AND kind!='text' ORDER BY id", projectID)
	if operationErr != nil {
		return nil, operationErr
	}
	out := []Asset{}
	for _, value := range rows.Values {
		out = append(out, fromRow(value))
	}
	return out, nil
}

// EditText preserves shared bodies and returns the asset to associate with the editor.
func (service *Service) EditText(ctx context.Context, id, nodeID, body string) (assetRecord Asset, err error) {
	defer func() {
		if err == nil {
			service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: assetRecord.ID, Kind: "updated"})
		}
	}()
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		var operationErr error
		assetRecord, operationErr = service.GetAsset(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		if assetRecord.Kind != "text" {
			return fmt.Errorf("asset: expected text")
		}
		usages, operationErr := service.AssetUsages(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		if len(usages) != 1 || usages[0].NodeID != nodeID || usages[0].Location != "current_asset_id" {
			assetRecord, operationErr = service.CreateText(ctx, assetRecord.ProjectID, body)
			return operationErr
		}
		_, operationErr = service.store.Transaction(ctx, []sqlite.Statement{{SQL: "UPDATE assets SET text_body=? WHERE id=?", Args: []any{body, id}}})
		assetRecord.TextBody = body
		return operationErr
	})
	return
}
func (service *Service) DeleteAsset(ctx context.Context, id string) (err error) {
	defer func() {
		if err == nil {
			service.changes.Publish(platform.Change{Resource: platform.AssetResource, ID: id, Kind: "deleted"})
		}
	}()
	return service.store.WithWrite(ctx, func(ctx context.Context) error {
		usages, operationErr := service.AssetUsages(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		if len(usages) > 0 {
			return &InUseError{usages}
		}
		_, operationErr = service.store.Transaction(ctx, []sqlite.Statement{{SQL: "DELETE FROM assets WHERE id=?", Args: []any{id}}})
		return operationErr
	})
}
