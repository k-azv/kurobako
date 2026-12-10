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

type Service struct {
	changes *platform.Changes
	store   *platform.Store
	assets  *asset.Service
	catalog *generation.Service

	savedPrompts SavedPromptReader
	libraryItems LibraryItemReader
	libraryText  LibraryTextItemReader
}

func New(store *platform.Store, assetRecord *asset.Service, changes *platform.Changes, catalog *generation.Service) *Service {
	return &Service{changes: changes, store: store, assets: assetRecord, catalog: catalog}
}

func (service *Service) withWritableNode(ctx context.Context, id string, fn func(context.Context, Node) error) error {
	return service.store.WithWrite(ctx, func(ctx context.Context) error {
		record, err := service.GetNode(ctx, id)
		if err != nil {
			return err
		}
		if err := generation.EnsureNodeWritable(ctx, service.store, id); err != nil {
			return err
		}
		return fn(ctx, record)
	})
}

func (service *Service) AttachSavedPrompts(reader SavedPromptReader) {
	service.savedPrompts = reader
}

func (service *Service) AttachLibraryItems(reader LibraryItemReader) {
	service.libraryItems = reader
}

func (service *Service) AttachLibraryTextItems(reader LibraryTextItemReader) {
	service.libraryText = reader
}

func Migrations() []platform.Migration {
	return []platform.Migration{
		{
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
		},
		{
			Version: 7,
			Statements: []sqlite.Statement{
				{SQL: `ALTER TABLE nodes ADD COLUMN name TEXT NOT NULL DEFAULT ''`},
				{SQL: `ALTER TABLE nodes ADD COLUMN name_is_auto INTEGER NOT NULL DEFAULT 1
					CHECK(name_is_auto IN (0, 1))`},
			},
		},
	}
}

func NewNode(projectID, kind string) Node {
	return Node{
		ID: rand.Text(), ProjectID: projectID, Type: kind,
		DraftAssets: []DraftAsset{}, NextVersionNumber: 1,
	}
}

// 调用方须在同一写作用域内提前分配 created.Name
func (service *Service) CreateNodeStatements(created Node) ([]sqlite.Statement, error) {
	if _, ok := rules[created.Type]; !ok {
		return nil, fmt.Errorf("node: invalid type")
	}
	statements := []sqlite.Statement{insertNodeStatement(created)}
	if created.Draft == nil {
		return statements, nil
	}
	config := configFromDraft(*created.Draft)
	config.References = ensureReferenceSlotIDs(config.References)
	configStatements, err := nodeConfigStatements(created.ID, config, max(1, created.Draft.Revision))
	if err != nil {
		return nil, err
	}
	return append(statements, configStatements...), nil
}

func (service *Service) CreateNode(ctx context.Context, projectID, kind string) (Node, error) {
	var created Node
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		var statements []sqlite.Statement
		var operationErr error
		created, statements, operationErr = service.PrepareNewNodeStatements(ctx, projectID, kind)
		if operationErr != nil {
			return operationErr
		}
		_, operationErr = service.store.Transaction(ctx, statements)
		return operationErr
	})
	if err == nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: created.ID, Kind: "created"})
	}
	return created, err
}

func (service *Service) ListProjectNodeSummaries(ctx context.Context, projectID string) ([]Node, error) {
	var summaries []Node
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		var readErr error
		summaries, readErr = service.listProjectNodeSummaries(ctx, projectID)
		return readErr
	})
	if err != nil {
		return nil, err
	}
	return summaries, nil
}

func (service *Service) listProjectNodeSummaries(ctx context.Context, projectID string) ([]Node, error) {
	rows, err := service.store.Query(ctx, `SELECT
		id,project_id,type,name,name_is_auto,type_locked,COALESCE(current_asset_id,''),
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
			Name:              row[3].(string),
			NameIsAuto:        row[4].(int64) != 0,
			TypeLocked:        row[5].(int64) != 0,
			CurrentAssetID:    row[6].(string),
			SelectedVersionID: row[7].(string),
			NextVersionNumber: int(row[8].(int64)),
		})
	}
	indices := make(map[string]int, len(summaries))
	targetIDs := make([]string, 0, len(summaries))
	for index, summary := range summaries {
		indices[summary.ID] = index
		targetIDs = append(targetIDs, summary.ID)
	}
	versionCounts, err := generation.CountProjectNodeVersions(ctx, service.store, projectID)
	if err != nil {
		return nil, err
	}
	for index := range summaries {
		summaries[index].VersionCount = versionCounts[summaries[index].ID]
	}
	err = platform.EachIDBatch(targetIDs, func(batch []string) error {
		args := make([]any, len(batch))
		for index, targetID := range batch {
			args[index] = targetID
		}
		rows, err := service.store.Query(ctx, `SELECT node_id,slot,asset_id
			FROM node_drafts WHERE node_id IN (`+platform.SQLPlaceholders(len(batch))+`)
			ORDER BY node_id,slot`, args...)
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			if len(row) != 3 {
				return fmt.Errorf("node: expected 3 draft asset columns")
			}
			nodeID, nodeOK := row[0].(string)
			slot, slotOK := row[1].(string)
			assetID, assetOK := row[2].(string)
			if !nodeOK || !slotOK || !assetOK {
				return fmt.Errorf("node: stored draft asset has unexpected column types")
			}
			index, ok := indices[nodeID]
			if !ok {
				continue
			}
			summaries[index].DraftAssets = append(summaries[index].DraftAssets, DraftAsset{
				Slot: slot, AssetID: assetID,
			})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	for index := range summaries {
		summaries[index].NodeReferences = []NodeReference{}
	}
	links, err := service.queryNodeReferences(ctx, targetIDs)
	if err != nil {
		return nil, err
	}
	sourceIDs := make([]string, 0, len(links))
	for _, link := range links {
		sourceIDs = append(sourceIDs, link.sourceNodeID)
	}
	sources, err := service.nodeReferenceSources(ctx, sourceIDs)
	if err != nil {
		return nil, err
	}
	for _, link := range links {
		source, ok := sources[link.sourceNodeID]
		if !ok {
			continue
		}
		index, ok := indices[link.targetNodeID]
		if !ok {
			continue
		}
		summaries[index].NodeReferences = append(summaries[index].NodeReferences, NodeReference{
			SourceNodeID:   link.sourceNodeID,
			SourceType:     source.sourceType,
			CurrentAssetID: source.currentAssetID,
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
	var record Node
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		var readErr error
		record, readErr = service.getNode(ctx, id)
		return readErr
	})
	if err != nil {
		return Node{}, err
	}
	return record, nil
}

func (service *Service) getNode(ctx context.Context, id string) (Node, error) {
	rows, operationErr := service.store.Query(ctx, `SELECT
		id,project_id,type,name,name_is_auto,type_locked,COALESCE(current_asset_id,''),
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
		Type: value[2].(string), Name: value[3].(string),
		NameIsAuto: value[4].(int64) != 0, TypeLocked: value[5].(int64) != 0,
		CurrentAssetID: value[6].(string), SelectedVersionID: value[7].(string),
		NextVersionNumber: int(value[8].(int64)),
	}
	nodeRecord.VersionCount, operationErr = generation.CountNodeVersions(ctx, service.store, id)
	if operationErr != nil {
		return Node{}, operationErr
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
func snapshotFromNode(record Node) NodeContentSnapshot {
	return NodeContentSnapshot{
		ProjectID:         record.ProjectID,
		NodeID:            record.ID,
		NodeType:          record.Type,
		AssetID:           record.CurrentAssetID,
		SelectedVersionID: record.SelectedVersionID,
		TypeLocked:        record.TypeLocked,
		Name:              record.Name,
		NameIsAuto:        record.NameIsAuto,
		TextBody:          record.TextBody,
	}
}

func (service *Service) HasGenerationOutcomes(ctx context.Context, nodeID string) (bool, error) {
	return generation.HasNodeGenerationOutcomes(ctx, service.store, nodeID)
}

func (service *Service) SetNodeContent(ctx context.Context, id, aid string) (Node, error) {
	updated, _, err := service.SetNodeContentCaptured(ctx, id, aid)
	return updated, err
}

func (service *Service) SetNodeContentCaptured(ctx context.Context, id, aid string) (nodeRecord Node, before NodeContentSnapshot, err error) {
	defer func() {
		if err == nil {
			service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
		}
	}()
	err = service.withWritableNode(ctx, id, func(ctx context.Context, current Node) error {
		before = snapshotFromNode(current)
		nodeRecord = current
		assetRecord, operationErr := service.assets.GetAsset(ctx, aid)
		if operationErr != nil {
			return operationErr
		}
		if !assetReady(assetRecord) || rules[nodeRecord.Type].ContentKind != assetRecord.Kind || nodeRecord.ProjectID != assetRecord.ProjectID {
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
func (service *Service) ChangeNodeType(ctx context.Context, id, kind string) (Node, error) {
	updated, _, _, err := service.ChangeNodeTypeCaptured(ctx, id, kind)
	return updated, err
}

func (service *Service) ChangeNodeTypeCaptured(ctx context.Context, id, kind string) (nodeRecord Node, before NodeContentSnapshot, transition *NodeConfigTransition, err error) {
	defer func() {
		if err == nil {
			service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
		}
	}()
	err = service.withWritableNode(ctx, id, func(ctx context.Context, current Node) error {
		before = snapshotFromNode(current)
		nodeRecord = current
		var operationErr error
		if nodeRecord.TypeLocked {
			return fmt.Errorf("node: type locked")
		}
		if _, ok := rules[kind]; !ok {
			return fmt.Errorf("node: invalid type")
		}
		if nodeRecord.Type == kind {
			return nil
		}
		beforeConfig, currentRevision, exists, cfgErr := service.loadNodeConfig(ctx, id)
		if cfgErr != nil {
			return cfgErr
		}
		if !exists {
			beforeConfig = configFromDraft(service.defaultDraft(ctx, nodeRecord.Type))
			currentRevision = 0
		}
		beforeSnapshot := draftSnapshotForUndo(beforeConfig, current.NodeReferences, currentRevision)
		defaults := service.defaultDraft(ctx, kind)
		afterConfig := configFromDraft(defaults)
		// 保留画布连线时同步持久化对应槽位身份，避免读取视图每次组装临时槽位导致 id 漂移
		afterConfig.References = mergeLinkedReferencesIntoConfig(afterConfig.References, current.NodeReferences)
		configStatements, encodeErr := nodeConfigStatements(id, afterConfig, currentRevision+1)
		if encodeErr != nil {
			return encodeErr
		}
		statements := []sqlite.Statement{
			{SQL: "UPDATE nodes SET type=? WHERE id=?", Args: []any{kind, id}},
		}
		if nodeRecord.NameIsAuto && nodeRecord.CurrentAssetID == "" {
			name, nameErr := service.allocateAutomaticNodeName(ctx, nodeRecord.ProjectID, kind, "", id)
			if nameErr != nil {
				return nameErr
			}
			statements[0] = sqlite.Statement{
				SQL:  "UPDATE nodes SET type=?,name=?,name_is_auto=1 WHERE id=?",
				Args: []any{kind, name, id},
			}
		}
		if _, operationErr = service.store.Transaction(ctx, append(statements, configStatements...)); operationErr != nil {
			return operationErr
		}
		transition = &NodeConfigTransition{
			ProjectID: current.ProjectID,
			NodeType:  current.Type,
			Before:    beforeSnapshot,
			After:     draftSnapshotForUndo(afterConfig, current.NodeReferences, currentRevision+1),
		}
		nodeRecord, operationErr = service.GetNode(ctx, id)
		return operationErr
	})
	return
}

func (service *Service) UpdateTextNodeBody(ctx context.Context, id, body string) (Node, error) {
	updated, _, err := service.UpdateTextNodeBodyCaptured(ctx, id, body)
	return updated, err
}

func (service *Service) UpdateTextNodeBodyCaptured(ctx context.Context, id, body string) (nodeRecord Node, before NodeContentSnapshot, err error) {
	var assetID string
	var changes []platform.Change
	err = service.withWritableNode(ctx, id, func(ctx context.Context, current Node) error {
		before = snapshotFromNode(current)
		nodeRecord = current
		var operationErr error
		if nodeRecord.Type != "text" {
			return fmt.Errorf("node: expected text")
		}
		var statements []sqlite.Statement
		assetID, statements, changes, operationErr = service.prepareTextBodyPlan(
			ctx, nodeRecord.ProjectID, id, nodeRecord.CurrentAssetID, body)
		if operationErr != nil {
			return operationErr
		}
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		nodeRecord.CurrentAssetID = assetID
		nodeRecord.SelectedVersionID = ""
		nodeRecord.TypeLocked = true
		nodeRecord.TextBody = body
		return nil
	})
	if err == nil {
		for _, change := range changes {
			service.changes.Publish(change)
		}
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
	affected := []string{}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		plan, operationErr := service.DeleteSelectionStatements(ctx, []string{id}, nil)
		if operationErr != nil {
			return operationErr
		}
		affected = plan.AffectedNodeIDs
		_, operationErr = service.store.Transaction(ctx, plan.Statements)
		return operationErr
	})
	if err != nil {
		return err
	}
	service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "deleted"})
	for _, targetID := range affected {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: targetID, Kind: "updated"})
	}
	return nil
}

func (service *Service) DeleteProjectStatements(projectID string) []sqlite.Statement {
	return []sqlite.Statement{{SQL: "DELETE FROM nodes WHERE project_id=?", Args: []any{projectID}}}
}
