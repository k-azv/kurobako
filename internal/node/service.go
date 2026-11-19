package node

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type Rule struct {
	ContentKind string
}

var rules = map[string]Rule{"text": {"text"}, "image": {"image"}, "video": {"video"}, "audio": {"audio"}}

type DraftAsset struct {
	Slot    string `json:"slot"`
	AssetID string `json:"asset_id"`
}

type NodeReference struct {
	SourceNodeID   string              `json:"source_node_id"`
	SourceType     string              `json:"source_type"`
	CurrentAssetID string              `json:"current_asset_id"`
	SourceMedia    *asset.MediaPreview `json:"media,omitempty"`
}

type Node struct {
	Draft             *NodeDraft          `json:"draft,omitempty"`
	NodeReferences    []NodeReference     `json:"node_references"`
	DraftAssets       []DraftAsset        `json:"draft_assets"`
	ID                string              `json:"id"`
	ProjectID         string              `json:"project_id"`
	Type              string              `json:"type"`
	TypeLocked        bool                `json:"type_locked"`
	CurrentAssetID    string              `json:"current_asset_id"`
	SelectedVersionID string              `json:"selected_version_id"`
	NextVersionNumber int                 `json:"next_version_number"`
	TextBody          string              `json:"text_body"`
	Media             *asset.MediaPreview `json:"media,omitempty"`
}
type Service struct {
	changes *platform.Changes
	store   *platform.Store
	assets  *asset.Service
	catalog *generation.Catalog
}

func New(store *platform.Store, assetRecord *asset.Service, changes *platform.Changes, catalog *generation.Catalog) *Service {
	return &Service{changes: changes, store: store, assets: assetRecord, catalog: catalog}
}
func Migrations() []platform.Migration {
	return []platform.Migration{{
		Version: 4,
		Statements: []sqlite.Statement{
			{SQL: `CREATE TABLE nodes(
				id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				type TEXT NOT NULL CHECK(type IN ('text','image','video','audio')),
				type_locked INTEGER NOT NULL DEFAULT 0 CHECK(type_locked IN (0,1)),
				current_asset_id TEXT REFERENCES project_assets(id),
				selected_version_id TEXT REFERENCES generation_versions(id) ON DELETE SET NULL,
				next_version_number INTEGER NOT NULL DEFAULT 1 CHECK(next_version_number >= 1),
				UNIQUE(project_id,id)
			)`},
			{SQL: `CREATE INDEX nodes_project ON nodes(project_id)`},
			{SQL: `CREATE TABLE node_config(
				node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
				config TEXT NOT NULL,
				revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1)
			)`},
			{SQL: `CREATE TABLE node_drafts(
				node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
				slot TEXT NOT NULL,
				asset_id TEXT NOT NULL REFERENCES project_assets(id),
				PRIMARY KEY(node_id,slot)
			)`},
			{SQL: `CREATE INDEX node_drafts_asset ON node_drafts(asset_id)`},
			{SQL: `CREATE TABLE node_references(
				source_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
				target_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
				PRIMARY KEY(source_node_id,target_node_id),
				CHECK(source_node_id<>target_node_id)
			)`},
			{SQL: `CREATE INDEX node_references_target ON node_references(target_node_id)`},
		},
	}}
}

func NewNode(projectID, kind string) Node {
	return Node{
		ID: rand.Text(), ProjectID: projectID, Type: kind,
		DraftAssets: []DraftAsset{}, NextVersionNumber: 1,
	}
}

// CreateNodeStatements builds a node insert for a caller-owned atomic batch
func (service *Service) CreateNodeStatements(created Node) ([]sqlite.Statement, error) {
	if _, ok := rules[created.Type]; !ok {
		return nil, fmt.Errorf("node: invalid type")
	}
	return service.RestoreNodeStatements(created), nil
}
func (service *Service) CreateNode(ctx context.Context, projectID, kind string) (Node, error) {
	created := NewNode(projectID, kind)
	statements, err := service.CreateNodeStatements(created)
	if err != nil {
		return Node{}, err
	}
	_, err = service.store.Transaction(ctx, statements)
	if err == nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: created.ID, Kind: "created"})
	}
	return created, err
}

// ListProjectNodeSummaries reads identity and references without asset bodies
func (service *Service) ListProjectNodeSummaries(ctx context.Context, projectID string) ([]Node, error) {
	rows, err := service.store.Query(ctx, `SELECT
		id,project_id,type,type_locked,COALESCE(current_asset_id,''),
		COALESCE(selected_version_id,''),next_version_number
		FROM nodes WHERE project_id=? ORDER BY rowid`, projectID)
	if err != nil {
		return nil, err
	}
	summaries := []Node{}
	for _, row := range rows.Values {
		summaries = append(summaries, Node{
			DraftAssets:       []DraftAsset{},
			ID:                row[0].(string),
			ProjectID:         row[1].(string),
			Type:              row[2].(string),
			TypeLocked:        row[3].(int64) != 0,
			CurrentAssetID:    row[4].(string),
			SelectedVersionID: row[5].(string),
			NextVersionNumber: int(row[6].(int64)),
		})
	}
	references, err := service.store.Query(ctx, "SELECT node_drafts.node_id,slot,asset_id FROM node_drafts JOIN nodes ON nodes.id=node_drafts.node_id WHERE nodes.project_id=? ORDER BY slot", projectID)
	if err != nil {
		return nil, err
	}
	indices := make(map[string]int, len(summaries))
	for index, summary := range summaries {
		indices[summary.ID] = index
	}
	for _, reference := range references.Values {
		index := indices[reference[0].(string)]
		summaries[index].DraftAssets = append(summaries[index].DraftAssets, DraftAsset{Slot: reference[1].(string), AssetID: reference[2].(string)})
	}
	for index := range summaries {
		summaries[index].NodeReferences = []NodeReference{}
	}
	linked, err := service.store.Query(ctx, "SELECT target_node_id,source_node_id,source.type,COALESCE(source.current_asset_id,'') FROM node_references JOIN nodes source ON source.id=source_node_id JOIN nodes target ON target.id=target_node_id WHERE target.project_id=? ORDER BY source_node_id", projectID)
	if err != nil {
		return nil, err
	}
	for _, row := range linked.Values {
		index := indices[row[0].(string)]
		summaries[index].NodeReferences = append(summaries[index].NodeReferences, NodeReference{
			SourceNodeID:   row[1].(string),
			SourceType:     row[2].(string),
			CurrentAssetID: row[3].(string),
		})
	}
	nodePointers := make([]*Node, len(summaries))
	for index := range summaries {
		nodePointers[index] = &summaries[index]
	}
	if err := service.attachMediaPreviews(ctx, nodePointers); err != nil {
		return nil, err
	}
	return summaries, nil
}
func (service *Service) GetNode(ctx context.Context, id string) (Node, error) {
	rows, operationErr := service.store.Query(ctx, `SELECT
		id,project_id,type,type_locked,COALESCE(current_asset_id,''),
		COALESCE(selected_version_id,''),next_version_number
		FROM nodes WHERE id=?`, id)
	if operationErr != nil {
		return Node{}, operationErr
	}
	if len(rows.Values) == 0 {
		return Node{}, fmt.Errorf("node: not found: %s", id)
	}
	value := rows.Values[0]
	nodeRecord := Node{
		ID: value[0].(string), ProjectID: value[1].(string),
		Type: value[2].(string), TypeLocked: value[3].(int64) != 0,
		CurrentAssetID: value[4].(string), SelectedVersionID: value[5].(string),
		NextVersionNumber: int(value[6].(int64)),
	}
	if nodeRecord.CurrentAssetID != "" && nodeRecord.Type == "text" {
		assetRecord, operationErr := service.assets.GetAsset(ctx, nodeRecord.CurrentAssetID)
		if operationErr != nil {
			return Node{}, operationErr
		}
		nodeRecord.TextBody = assetRecord.TextBody
	}

	drafts, operationErr := service.store.Query(ctx, "SELECT slot,asset_id FROM node_drafts WHERE node_id=? ORDER BY slot", id)
	if operationErr != nil {
		return Node{}, operationErr
	}
	nodeRecord.DraftAssets = []DraftAsset{}
	for _, value := range drafts.Values {
		nodeRecord.DraftAssets = append(nodeRecord.DraftAssets, DraftAsset{value[0].(string), value[1].(string)})
	}
	configs, configErr := service.store.Query(ctx, "SELECT config,revision FROM node_config WHERE node_id=?", id)
	if configErr != nil {
		return Node{}, configErr
	}
	if len(configs.Values) > 0 {
		if configErr = json.Unmarshal([]byte(configs.Values[0][0].(string)), &nodeRecord.Draft); configErr != nil {
			return Node{}, configErr
		}
		revision, ok := configs.Values[0][1].(int64)
		if !ok {
			return Node{}, fmt.Errorf("node: stored config revision has unexpected type")
		}
		nodeRecord.Draft.Revision = int(revision)
	}
	nodeRecord.NodeReferences, operationErr = service.listNodeReferences(ctx, id)
	if operationErr != nil {
		return Node{}, operationErr
	}
	if operationErr = service.attachMediaPreviews(ctx, []*Node{&nodeRecord}); operationErr != nil {
		return Node{}, operationErr
	}
	return nodeRecord, nil
}
func (service *Service) SetNodeContent(ctx context.Context, id, aid string) (nodeRecord Node, err error) {
	defer func() {
		if err == nil {
			service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
		}
	}()
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		var operationErr error
		nodeRecord, operationErr = service.GetNode(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		assetRecord, operationErr := service.assets.GetAsset(ctx, aid)
		if operationErr != nil {
			return operationErr
		}
		if rules[nodeRecord.Type].ContentKind != assetRecord.Kind || nodeRecord.ProjectID != assetRecord.ProjectID {
			return fmt.Errorf("node: incompatible content")
		}
		_, operationErr = service.store.Transaction(ctx, []sqlite.Statement{{SQL: "UPDATE nodes SET current_asset_id=?,selected_version_id=NULL,type_locked=1 WHERE id=?", Args: []any{aid, id}}})
		if operationErr == nil {
			nodeRecord.CurrentAssetID = aid
			nodeRecord.SelectedVersionID = ""
			nodeRecord.TypeLocked = true
			nodeRecord.TextBody = assetRecord.TextBody
			nodeRecord.Media = service.assets.Preview(assetRecord)
		}
		return operationErr
	})
	return
}

func (service *Service) attachMediaPreviews(ctx context.Context, nodes []*Node) error {
	assetIDs := []string{}
	seen := map[string]struct{}{}
	collect := func(assetID string) {
		if assetID == "" {
			return
		}
		if _, ok := seen[assetID]; ok {
			return
		}
		seen[assetID] = struct{}{}
		assetIDs = append(assetIDs, assetID)
	}
	for _, nodeRecord := range nodes {
		collect(nodeRecord.CurrentAssetID)
		for _, reference := range nodeRecord.NodeReferences {
			collect(reference.CurrentAssetID)
		}
	}
	if len(assetIDs) == 0 {
		return nil
	}
	previews, err := service.assets.GetMediaPreviews(ctx, assetIDs)
	if err != nil {
		return err
	}
	for _, nodeRecord := range nodes {
		if nodeRecord.Type != "text" {
			if preview, ok := previews[nodeRecord.CurrentAssetID]; ok {
				nodeRecord.Media = &preview
			}
		}
		for index := range nodeRecord.NodeReferences {
			reference := &nodeRecord.NodeReferences[index]
			if reference.SourceType == "text" {
				continue
			}
			if preview, ok := previews[reference.CurrentAssetID]; ok {
				reference.SourceMedia = &preview
			}
		}
	}
	return nil
}
func (service *Service) ChangeNodeType(ctx context.Context, id, kind string) (nodeRecord Node, err error) {
	defer func() {
		if err == nil {
			service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
		}
	}()
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		var operationErr error
		nodeRecord, operationErr = service.GetNode(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		if nodeRecord.TypeLocked {
			return fmt.Errorf("node: type locked")
		}
		if _, ok := rules[kind]; !ok {
			return fmt.Errorf("node: invalid type")
		}
		changed := nodeRecord.Type != kind
		statements := []sqlite.Statement{{SQL: "UPDATE nodes SET type=? WHERE id=?", Args: []any{kind, id}}}
		if changed {
			statements = append(statements,
				sqlite.Statement{SQL: "DELETE FROM node_config WHERE node_id=?", Args: []any{id}},
				sqlite.Statement{SQL: "DELETE FROM node_drafts WHERE node_id=?", Args: []any{id}},
			)
		}
		_, operationErr = service.store.Transaction(ctx, statements)
		if operationErr != nil {
			return operationErr
		}
		nodeRecord.Type = kind
		if changed {
			nodeRecord.Draft = nil
			nodeRecord.DraftAssets = []DraftAsset{}
		}
		return nil
	})
	return
}
func (service *Service) UpdateTextNodeBody(ctx context.Context, id, body string) (nodeRecord Node, err error) {
	var assetRecord asset.Asset
	var assetChangeKind string
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		var operationErr error
		nodeRecord, operationErr = service.GetNode(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		if nodeRecord.Type != "text" {
			return fmt.Errorf("node: expected text")
		}
		var statements []sqlite.Statement
		if nodeRecord.CurrentAssetID == "" {
			assetRecord, statements, operationErr = service.assets.CreateTextStatements(ctx, nodeRecord.ProjectID, body)
			assetChangeKind = "created"
		} else {
			originalID := nodeRecord.CurrentAssetID
			assetRecord, statements, operationErr = service.assets.EditTextStatements(ctx, originalID, id, body)
			assetChangeKind = "updated"
			if assetRecord.ID != originalID {
				assetChangeKind = "created"
			}
		}
		if operationErr != nil {
			return operationErr
		}
		statements = append(statements, sqlite.Statement{
			SQL:  `UPDATE nodes SET current_asset_id=?,selected_version_id=NULL,type_locked=1 WHERE id=?`,
			Args: []any{assetRecord.ID, id},
		})
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		nodeRecord.CurrentAssetID = assetRecord.ID
		nodeRecord.SelectedVersionID = ""
		nodeRecord.TypeLocked = true
		nodeRecord.TextBody = body
		return nil
	})
	if err == nil {
		service.changes.Publish(platform.Change{
			Resource: platform.AssetResource, ID: assetRecord.ID, Kind: assetChangeKind,
		})
		service.changes.Publish(platform.Change{
			Resource: platform.NodeResource, ID: id, Kind: "updated",
		})
	}
	return
}
func (service *Service) AssetUsages(ctx context.Context, id string) ([]asset.AssetUsage, error) {
	rows, operationErr := service.store.Query(ctx, "SELECT id,'current_asset_id' FROM nodes WHERE current_asset_id=? UNION ALL SELECT node_id,'draft:'||slot FROM node_drafts WHERE asset_id=?", id, id)
	if operationErr != nil {
		return nil, operationErr
	}
	out := []asset.AssetUsage{}
	for _, value := range rows.Values {
		nodeID := value[0].(string)
		location := value[1].(string)
		kind := "node_draft"
		if location == "current_asset_id" {
			kind = "node_content"
		}
		out = append(out, asset.AssetUsage{
			Tier:     asset.UsageTierBlocking,
			Kind:     kind,
			NodeID:   nodeID,
			Location: location,
		})
	}
	return out, nil
}
func (service *Service) DeleteNode(ctx context.Context, id string) (err error) {
	defer func() {
		if err == nil {
			service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "deleted"})
		}
	}()
	_, operationErr := service.store.Transaction(ctx, service.DeleteNodeStatements(id))
	return operationErr
}

// RestoreNode restores identity and content for a canvas deletion undo.
func (service *Service) RestoreNodeStatements(nodeRecord Node) []sqlite.Statement {
	nextVersion := nodeRecord.NextVersionNumber
	if nextVersion < 1 {
		nextVersion = 1
	}
	statements := []sqlite.Statement{{
		SQL: `INSERT INTO nodes(
			id,project_id,type,type_locked,current_asset_id,selected_version_id,next_version_number
		) VALUES(?,?,?,?,NULLIF(?,''),NULLIF(?,''),?)`,
		Args: []any{
			nodeRecord.ID, nodeRecord.ProjectID, nodeRecord.Type, nodeRecord.TypeLocked,
			nodeRecord.CurrentAssetID, nodeRecord.SelectedVersionID, nextVersion,
		},
	}}
	if nodeRecord.Draft != nil {
		encoded, _ := json.Marshal(nodeRecord.Draft)
		revision := nodeRecord.Draft.Revision
		if revision < 1 {
			revision = 1
		}
		statements = append(statements, sqlite.Statement{
			SQL:  "INSERT INTO node_config(node_id,config,revision) VALUES(?,?,?)",
			Args: []any{nodeRecord.ID, string(encoded), revision},
		})
	}
	for _, draft := range nodeRecord.DraftAssets {
		statements = append(statements, sqlite.Statement{
			SQL:  "INSERT INTO node_drafts(node_id,slot,asset_id) VALUES(?,?,?)",
			Args: []any{nodeRecord.ID, draft.Slot, draft.AssetID},
		})
	}
	return statements
}
func (service *Service) RestoreNode(ctx context.Context, nodeRecord Node) error {
	_, err := service.store.Transaction(ctx, service.RestoreNodeStatements(nodeRecord))
	if err == nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: nodeRecord.ID, Kind: "restored"})
	}
	return err
}
func (service *Service) DeleteNodeStatements(id string) []sqlite.Statement {
	return []sqlite.Statement{{SQL: "DELETE FROM nodes WHERE id=?", Args: []any{id}}}
}

func (service *Service) DeleteProjectStatements(projectID string) []sqlite.Statement {
	return []sqlite.Statement{{SQL: "DELETE FROM nodes WHERE project_id=?", Args: []any{projectID}}}
}

func (service *Service) SetDraftAsset(ctx context.Context, id, slot, aid string) (err error) {
	defer func() {
		if err == nil {
			service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
		}
	}()
	return service.store.WithWrite(ctx, func(ctx context.Context) error {
		nodeRecord, operationErr := service.GetNode(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		assetRecord, operationErr := service.assets.GetAsset(ctx, aid)
		if operationErr != nil {
			return operationErr
		}
		if assetRecord.ProjectID != nodeRecord.ProjectID {
			return fmt.Errorf("node: incompatible project")
		}
		_, operationErr = service.store.Transaction(ctx, []sqlite.Statement{{
			SQL: `INSERT INTO node_drafts(node_id,slot,asset_id) VALUES(?,?,?)
				ON CONFLICT(node_id,slot) DO UPDATE SET asset_id=excluded.asset_id`,
			Args: []any{id, slot, aid},
		}})
		return operationErr
	})
}
