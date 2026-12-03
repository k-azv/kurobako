package node

import (
	"context"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

var generatedMediaName = regexp.MustCompile(`(?i)^media-\d+$`)

func nodeKindNamePrefix(kind string) string {
	switch kind {
	case "text":
		return "文本"
	case "image":
		return "图片"
	case "video":
		return "视频"
	case "audio":
		return "音频"
	default:
		return "节点"
	}
}

func (service *Service) allocateAutomaticNodeName(
	ctx context.Context,
	projectID, kind, preferredName, excludeNodeID string,
) (string, error) {
	rows, err := service.store.Query(ctx,
		`SELECT name FROM nodes WHERE project_id=? AND id<>? AND name<>''`,
		projectID, excludeNodeID)
	if err != nil {
		return "", err
	}
	used := make(map[string]bool, len(rows.Values))
	for _, row := range rows.Values {
		name, ok := row[0].(string)
		if !ok {
			return "", fmt.Errorf("node: stored node name has unexpected type")
		}
		used[name] = true
	}
	preferredName = strings.TrimSpace(preferredName)
	if preferredName == "" {
		prefix := nodeKindNamePrefix(kind)
		for sequence := 1; ; sequence++ {
			candidate := fmt.Sprintf("%s %d", prefix, sequence)
			if !used[candidate] {
				return candidate, nil
			}
		}
	}
	if !used[preferredName] {
		return preferredName, nil
	}
	for sequence := 2; ; sequence++ {
		candidate := fmt.Sprintf("%s %d", preferredName, sequence)
		if !used[candidate] {
			return candidate, nil
		}
	}
}

func assetNodeName(record asset.Asset) string {
	if record.HasMetadata {
		return ""
	}
	stem := nodeNameWithoutExtension(filepath.Base(record.Name))
	if stem == "" || generatedMediaName.MatchString(stem) ||
		strings.HasPrefix(strings.ToLower(stem), "kurobako-clipboard-") {
		return ""
	}
	return stem
}

func nodeNameWithoutExtension(name string) string {
	name = strings.TrimSpace(name)
	return strings.TrimSpace(strings.TrimSuffix(name, filepath.Ext(name)))
}

// PrepareNewNodeStatements allocates a kind default inside the current write scope.
func (service *Service) PrepareNewNodeStatements(
	ctx context.Context,
	projectID, kind string,
) (Node, []sqlite.Statement, error) {
	if _, ok := rules[kind]; !ok {
		return Node{}, nil, fmt.Errorf("node: invalid type")
	}
	name, err := service.allocateAutomaticNodeName(ctx, projectID, kind, "", "")
	if err != nil {
		return Node{}, nil, err
	}
	created := NewNode(projectID, kind)
	created.Name = name
	created.NameIsAuto = true
	statements, err := service.CreateNodeStatements(created)
	if err != nil {
		return Node{}, nil, err
	}
	return created, statements, nil
}

// PrepareNodeFromAssetStatements builds a content-bearing node from an existing
// project asset. It must run inside a write scope.
func (service *Service) PrepareNodeFromAssetStatements(
	ctx context.Context,
	projectID, assetID string,
) (Node, []sqlite.Statement, error) {
	assetRecord, err := service.assets.GetAsset(ctx, assetID)
	if err != nil {
		return Node{}, nil, err
	}
	if assetRecord.ProjectID != projectID || assetRecord.Kind == "text" {
		return Node{}, nil, fmt.Errorf("node: 素材类型与节点不兼容")
	}
	rule, ok := rules[assetRecord.Kind]
	if !ok || rule.ContentKind != assetRecord.Kind {
		return Node{}, nil, fmt.Errorf("node: 素材类型与节点不兼容")
	}
	name, err := service.allocateAutomaticNodeName(
		ctx, projectID, assetRecord.Kind, assetNodeName(assetRecord), "")
	if err != nil {
		return Node{}, nil, err
	}
	created := NewNode(projectID, assetRecord.Kind)
	created.Name = name
	created.NameIsAuto = true
	created.CurrentAssetID = assetRecord.ID
	created.TypeLocked = true
	created.Media = service.assets.Preview(assetRecord)
	statements, err := service.CreateNodeStatements(created)
	if err != nil {
		return Node{}, nil, err
	}
	return created, statements, nil
}

// FillEmptyNodeFromAsset assigns content, layout-independent identity and the
// asset-derived automatic name only while the target is still empty.
func (service *Service) FillEmptyNodeFromAsset(
	ctx context.Context,
	nodeID, assetID string,
) (nodeRecord Node, err error) {
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		nodeRecord = current
		if nodeRecord.CurrentAssetID != "" {
			return ErrNodeNotEmpty
		}
		assetRecord, operationErr := service.assets.GetAsset(ctx, assetID)
		if operationErr != nil {
			return operationErr
		}
		rule, known := rules[nodeRecord.Type]
		if assetRecord.ProjectID != nodeRecord.ProjectID || assetRecord.Kind == "text" ||
			!known || rule.ContentKind != assetRecord.Kind {
			return fmt.Errorf("node: incompatible content")
		}
		name, nameIsAuto := nodeRecord.Name, nodeRecord.NameIsAuto
		if nameIsAuto {
			name, operationErr = service.allocateAutomaticNodeName(
				ctx, nodeRecord.ProjectID, nodeRecord.Type, assetNodeName(assetRecord), nodeID)
			if operationErr != nil {
				return operationErr
			}
		}
		_, operationErr = service.store.Transaction(ctx, []sqlite.Statement{{
			SQL: `UPDATE nodes SET current_asset_id=?,selected_version_id=NULL,
				type_locked=1,name=?,name_is_auto=? WHERE id=?`,
			Args: []any{assetID, name, nameIsAuto, nodeID},
		}})
		if operationErr != nil {
			return operationErr
		}
		nodeRecord.CurrentAssetID = assetID
		nodeRecord.SelectedVersionID = ""
		nodeRecord.TypeLocked = true
		nodeRecord.Name = name
		nodeRecord.NameIsAuto = nameIsAuto
		nodeRecord.TextBody = assetRecord.TextBody
		nodeRecord.Media = service.assets.Preview(assetRecord)
		return nil
	})
	if err == nil {
		service.changes.Publish(platform.Change{
			Resource: platform.NodeResource, ID: nodeID, Kind: "updated",
		})
	}
	return nodeRecord, err
}

// RenameNode is deliberately independent from generation task locks and draft revisions.
func (service *Service) RenameNode(ctx context.Context, nodeID, name string) (Node, error) {
	var updated Node
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.getNode(ctx, nodeID)
		if err != nil {
			return err
		}
		name = strings.TrimSpace(name)
		nameIsAuto := name == ""
		if nameIsAuto {
			name, err = service.allocateAutomaticNodeName(
				ctx, current.ProjectID, current.Type, "", nodeID)
			if err != nil {
				return err
			}
		}
		if _, err := service.store.Transaction(ctx, []sqlite.Statement{{
			SQL:  "UPDATE nodes SET name=?,name_is_auto=? WHERE id=?",
			Args: []any{name, nameIsAuto, nodeID},
		}}); err != nil {
			return err
		}
		current.Name = name
		current.NameIsAuto = nameIsAuto
		updated = current
		return nil
	})
	if err != nil {
		return Node{}, err
	}
	service.changes.Publish(platform.Change{
		Resource: platform.NodeResource, ID: nodeID, Kind: "renamed",
	})
	return updated, nil
}
