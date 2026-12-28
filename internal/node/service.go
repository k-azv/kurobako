package node

import (
	"context"
	"crypto/rand"
	"fmt"
	"slices"
	"time"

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
	designSheets DesignSheetReader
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

func (service *Service) AttachDesignSheets(reader DesignSheetReader) {
	service.designSheets = reader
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
				{SQL: `CREATE TABLE node_config_assets(
				node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
				slot TEXT NOT NULL,
				asset_id TEXT NOT NULL REFERENCES project_assets(id),
				PRIMARY KEY(node_id,slot)
			)`},
				{SQL: `CREATE INDEX node_config_assets_asset ON node_config_assets(asset_id)`},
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
		NextVersionNumber: 1,
	}
}

// 调用方须在同一写作用域内提前分配 created.Name
func (service *Service) CreateNodeStatements(created Node) ([]sqlite.Statement, error) {
	if _, ok := rules[created.Type]; !ok {
		return nil, platform.NewAppError("invalid_node_type", nil)
	}
	if created.SelectedVersionID != "" {
		return nil, fmt.Errorf("node: new node cannot have selected version")
	}
	statements := []sqlite.Statement{insertNodeStatement(created)}
	if created.Config == nil {
		return statements, nil
	}
	config := storedConfigFromNodeConfig(*created.Config)
	config.References = ensureReferenceSlotIDs(config.References)
	configStatements, err := nodeConfigStatements(created.ID, config, max(1, created.Config.Revision))
	if err != nil {
		return nil, err
	}
	return append(statements, configStatements...), nil
}

func insertNodeStatement(nodeRecord Node) sqlite.Statement {
	nextVersion := nodeRecord.NextVersionNumber
	if nextVersion < 1 {
		nextVersion = 1
	}
	return sqlite.Statement{
		SQL: `INSERT INTO nodes(
			id,project_id,type,name,name_is_auto,type_locked,
			current_asset_id,next_version_number
		) VALUES(?,?,?,?,?,?,NULLIF(?,''),?)`,
		Args: []any{
			nodeRecord.ID, nodeRecord.ProjectID, nodeRecord.Type, nodeRecord.Name,
			nodeRecord.NameIsAuto, nodeRecord.TypeLocked,
			nodeRecord.CurrentAssetID, nextVersion,
		},
	}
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
		statements = append(statements, platform.TouchProjectStatement(projectID, time.Now().UnixMilli()))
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
	summaries := make([]Node, 0, len(rows.Values))
	for _, row := range rows.Values {
		summaries = append(summaries, Node{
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
	if err := service.enrichNodeSummaries(ctx, projectID, summaries); err != nil {
		return nil, err
	}
	return summaries, nil
}

// EnrichNodeSummaries 为已由单快照读取的节点身份行补齐版本计数、预览、引用与媒体摘要
func (service *Service) EnrichNodeSummaries(ctx context.Context, projectID string, summaries []Node) ([]Node, error) {
	if len(summaries) == 0 {
		return []Node{}, nil
	}
	result := slices.Clone(summaries)
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		return service.enrichNodeSummaries(ctx, projectID, result)
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (service *Service) enrichNodeSummaries(ctx context.Context, projectID string, summaries []Node) error {
	indices := make(map[string]int, len(summaries))
	targetIDs := make([]string, 0, len(summaries))
	for index, summary := range summaries {
		indices[summary.ID] = index
		targetIDs = append(targetIDs, summary.ID)
	}
	versionCounts, err := generation.CountProjectNodeVersions(ctx, service.store, projectID)
	if err != nil {
		return err
	}
	var previewNodeIDs []string
	for index := range summaries {
		summaries[index].VersionCount = versionCounts[summaries[index].ID]
		if shouldAttachVersionPreviews(summaries[index].Type, summaries[index].VersionCount) {
			previewNodeIDs = append(previewNodeIDs, summaries[index].ID)
		}
	}
	var recentVersions map[string][]generation.VersionRow
	if len(previewNodeIDs) > 0 {
		recentVersions, err = generation.ListProjectRecentVersionRows(ctx, service.store, projectID, previewNodeIDs, maxNodeVersionPreviews)
		if err != nil {
			return err
		}
	}
	for index := range summaries {
		summaries[index].NodeReferences = []NodeReference{}
	}
	links, err := service.queryNodeReferences(ctx, targetIDs)
	if err != nil {
		return err
	}
	sourceIDs := make([]string, 0, len(links))
	for _, link := range links {
		sourceIDs = append(sourceIDs, link.sourceNodeID)
	}
	sources, err := service.nodeReferenceSources(ctx, sourceIDs)
	if err != nil {
		return err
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
	return service.attachMediaPreviewsWithVersions(ctx, nodePointers, recentVersions)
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

func (service *Service) NodeProjectID(ctx context.Context, nodeID string) (string, error) {
	var projectID string
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		rows, operationErr := service.store.Query(ctx, "SELECT project_id FROM nodes WHERE id=?", nodeID)
		if operationErr != nil {
			return operationErr
		}
		if len(rows.Values) == 0 {
			return platform.NewAppError("node_not_found", nil)
		}
		value, ok := rows.Values[0][0].(string)
		if !ok {
			return fmt.Errorf("node: stored node project has unexpected type")
		}
		projectID = value
		return nil
	})
	if err != nil {
		return "", err
	}
	return projectID, nil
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
		return Node{}, platform.NewAppError("node_not_found", nil)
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
	var recentVersions map[string][]generation.VersionRow
	if shouldAttachVersionPreviews(nodeRecord.Type, nodeRecord.VersionCount) {
		versionRows, versionErr := generation.ListNodeRecentVersionRows(ctx, service.store, id, maxNodeVersionPreviews)
		if versionErr != nil {
			return Node{}, versionErr
		}
		recentVersions = map[string][]generation.VersionRow{id: versionRows}
	}
	if nodeRecord.CurrentAssetID != "" && nodeRecord.Type == "text" {
		assetRecord, operationErr := service.assets.GetAsset(ctx, nodeRecord.CurrentAssetID)
		if operationErr != nil {
			return Node{}, operationErr
		}
		nodeRecord.TextBody = assetRecord.TextBody
	}

	config, revision, exists, configErr := service.loadNodeConfig(ctx, id)
	if configErr != nil {
		return Node{}, configErr
	}
	if exists {
		view := nodeConfigFromStored(config)
		view.Revision = revision
		view.ExpectedRevision = revision
		nodeRecord.Config = &view
	}
	nodeRecord.NodeReferences, operationErr = service.listNodeReferences(ctx, id)
	if operationErr != nil {
		return Node{}, operationErr
	}
	if operationErr = service.attachMediaPreviewsWithVersions(ctx, []*Node{&nodeRecord}, recentVersions); operationErr != nil {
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
			return platform.NewAppError("node_content_incompatible", nil)
		}
		_, operationErr = service.store.Transaction(ctx, []sqlite.Statement{
			{SQL: "UPDATE nodes SET current_asset_id=?,selected_version_id=NULL,type_locked=1 WHERE id=?", Args: []any{aid, id}},
			platform.TouchProjectStatement(nodeRecord.ProjectID, time.Now().UnixMilli()),
		})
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

const maxNodeVersionPreviews = 3

func shouldAttachVersionPreviews(nodeType string, versionCount int) bool {
	return (nodeType == "image" || nodeType == "video") && versionCount >= 2
}

func (service *Service) attachMediaPreviews(ctx context.Context, nodes []*Node) error {
	return service.attachMediaPreviewsWithVersions(ctx, nodes, nil)
}

func (service *Service) attachMediaPreviewsWithVersions(ctx context.Context, nodes []*Node, recentVersions map[string][]generation.VersionRow) error {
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
		if shouldAttachVersionPreviews(nodeRecord.Type, nodeRecord.VersionCount) {
			for _, version := range recentVersions[nodeRecord.ID] {
				collect(version.OutputAssetID)
			}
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
		if !shouldAttachVersionPreviews(nodeRecord.Type, nodeRecord.VersionCount) {
			continue
		}
		rows := recentVersions[nodeRecord.ID]
		if len(rows) == 0 {
			continue
		}
		items := make([]NodeVersionPreview, 0, len(rows))
		for _, version := range rows {
			item := NodeVersionPreview{
				ID:            version.ID,
				VersionNumber: version.VersionNumber,
			}
			if preview, ok := previews[version.OutputAssetID]; ok {
				item.Media = &preview
			}
			items = append(items, item)
		}
		nodeRecord.VersionPreviews = items
	}
	return nil
}
func (service *Service) ChangeNodeType(ctx context.Context, id, kind string) (Node, error) {
	updated, _, _, err := service.ChangeNodeTypeCaptured(ctx, id, kind)
	return updated, err
}

func (service *Service) ChangeNodeTypeCaptured(ctx context.Context, id, kind string) (nodeRecord Node, before NodeContentSnapshot, transition *NodeConfigTransition, err error) {
	committed := false
	var reclaimedAssetIDs []string
	err = service.withWritableNode(ctx, id, func(ctx context.Context, current Node) error {
		before = snapshotFromNode(current)
		nodeRecord = current
		var operationErr error
		if nodeRecord.TypeLocked {
			return platform.NewAppError("node_type_locked", nil)
		}
		if _, ok := rules[kind]; !ok {
			return platform.NewAppError("invalid_node_type", nil)
		}
		if nodeRecord.Type == kind {
			return nil
		}
		beforeConfig, currentRevision, exists, cfgErr := service.loadNodeConfig(ctx, id)
		if cfgErr != nil {
			return cfgErr
		}
		if !exists {
			beforeConfig = storedConfigFromNodeConfig(service.defaultNodeConfig(ctx, nodeRecord.Type))
			currentRevision = 0
		}
		beforeSnapshot := configSnapshotForUndo(beforeConfig, current.NodeReferences, currentRevision)
		defaults := service.defaultNodeConfig(ctx, kind)
		afterConfig := storedConfigFromNodeConfig(defaults)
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
		statements = append(statements, configStatements...)
		statements = append(statements, platform.TouchProjectStatement(current.ProjectID, time.Now().UnixMilli()))
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		committed = true
		transition = &NodeConfigTransition{
			ProjectID: current.ProjectID,
			NodeType:  current.Type,
			Before:    beforeSnapshot,
			After:     configSnapshotForUndo(afterConfig, current.NodeReferences, currentRevision+1),
		}
		nodeRecord, operationErr = service.GetNode(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		reclaimedAssetIDs, operationErr = service.ReclaimUnreferencedInternalAssets(ctx, removedIndependentAssetIDs(beforeConfig.References, afterConfig.References))
		return operationErr
	})
	if committed {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "updated"})
		publishDeletedAssets(service.changes, reclaimedAssetIDs)
	}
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
			return platform.NewAppError("text_node_required", nil)
		}
		var statements []sqlite.Statement
		assetID, statements, changes, operationErr = service.prepareTextBodyPlan(
			ctx, nodeRecord.ProjectID, id, nodeRecord.CurrentAssetID, body)
		if operationErr != nil {
			return operationErr
		}
		statements = append(statements, platform.TouchProjectStatement(nodeRecord.ProjectID, time.Now().UnixMilli()))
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
	rows, operationErr := service.store.Query(ctx, "SELECT id,'current_asset_id' FROM nodes WHERE current_asset_id=? UNION ALL SELECT node_id,'config:'||slot FROM node_config_assets WHERE asset_id=?", id, id)
	if operationErr != nil {
		return nil, operationErr
	}
	out := []asset.AssetUsage{}
	for _, value := range rows.Values {
		nodeID := value[0].(string)
		location := value[1].(string)
		kind := "node_config"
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
	var reclaimedAssetIDs []string
	committed := false
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		plan, operationErr := service.DeleteSelectionStatements(ctx, []string{id}, nil)
		if operationErr != nil {
			return operationErr
		}
		affected = plan.AffectedNodeIDs
		statements := plan.Statements
		if len(statements) > 0 && len(plan.DeletedNodes) > 0 {
			statements = append(statements, platform.TouchProjectStatement(plan.DeletedNodes[0].Node.ProjectID, time.Now().UnixMilli()))
		}
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		committed = true
		reclaimedAssetIDs, operationErr = service.ReclaimUnreferencedInternalAssets(ctx, plan.RemovedAssetIDs)
		return operationErr
	})
	if committed {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "deleted"})
		for _, targetID := range affected {
			service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: targetID, Kind: "updated"})
		}
		publishDeletedAssets(service.changes, reclaimedAssetIDs)
	}
	return err
}

// ReclaimUnreferencedInternalAssets 须在调用方 Store.WithWrite 内、引用移除事务提交后执行
func (service *Service) ReclaimUnreferencedInternalAssets(ctx context.Context, candidateAssetIDs []string) ([]string, error) {
	if len(candidateAssetIDs) == 0 || service.assets == nil {
		return nil, nil
	}
	return service.assets.ReclaimUnreferencedInternalAssets(ctx, candidateAssetIDs)
}

func removedIndependentAssetIDs(before, after []ReferenceSlot) []string {
	if len(before) == 0 {
		return nil
	}
	retained := make(map[string]struct{}, len(after))
	for _, slot := range after {
		if slot.Kind == "independent_asset" && slot.AssetID != "" {
			retained[slot.AssetID] = struct{}{}
		}
	}
	var removed []string
	for _, slot := range before {
		if slot.Kind != "independent_asset" || slot.AssetID == "" {
			continue
		}
		if _, keep := retained[slot.AssetID]; !keep {
			removed = append(removed, slot.AssetID)
		}
	}
	return removed
}

func publishDeletedAssets(changes *platform.Changes, assetIDs []string) {
	if changes == nil || len(assetIDs) == 0 {
		return
	}
	batch := make([]platform.Change, 0, len(assetIDs))
	for _, assetID := range assetIDs {
		batch = append(batch, platform.Change{Resource: platform.AssetResource, ID: assetID, Kind: "deleted"})
	}
	changes.PublishBatch(batch...)
}

func (service *Service) DeleteProjectStatements(projectID string) []sqlite.Statement {
	return []sqlite.Statement{{SQL: "DELETE FROM nodes WHERE project_id=?", Args: []any{projectID}}}
}
