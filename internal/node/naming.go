package node

import (
	"context"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/locales"
)

var generatedMediaName = regexp.MustCompile(`(?i)^media-\d+$`)

var archiveStemReplacer = strings.NewReplacer(
	"/", "-", `\`, "-", ":", "-", "*", "-", "?", "-", `"`, "-", "<", "-", ">", "-", "|", "-",
)

// 归档素材名主干须同时满足文件名合法性与可辨认性：非法字符与控制字符替换为 -，
// 去除首尾空白与点，全部被清洗时回退到节点类型默认前缀
func archiveAssetStem(name, kind string) string {
	name = strings.Map(func(value rune) rune {
		if unicode.IsControl(value) {
			return '-'
		}
		return value
	}, name)
	name = strings.TrimFunc(archiveStemReplacer.Replace(name), func(value rune) bool {
		return unicode.IsSpace(value) || value == '.'
	})
	if name == "" {
		return nodeKindNamePrefix(kind)
	}
	return name
}

func nodeKindNamePrefix(kind string) string {
	switch kind {
	case "text":
		return locales.NodeDefaultPrefixText()
	case "image":
		return locales.NodeDefaultPrefixImage()
	case "video":
		return locales.NodeDefaultPrefixVideo()
	case "audio":
		return locales.NodeDefaultPrefixAudio()
	default:
		return locales.NodeDefaultPrefixFallback()
	}
}

func (service *Service) loadUsedNodeNames(
	ctx context.Context,
	projectID, excludeNodeID string,
) (map[string]bool, error) {
	rows, err := service.store.Query(ctx,
		`SELECT name FROM nodes WHERE project_id=? AND id<>? AND name<>''`,
		projectID, excludeNodeID)
	if err != nil {
		return nil, err
	}
	used := make(map[string]bool, len(rows.Values))
	for _, row := range rows.Values {
		name, ok := row[0].(string)
		if !ok {
			return nil, fmt.Errorf("node: stored node name has unexpected type")
		}
		used[name] = true
	}
	return used, nil
}

func allocateAutomaticNodeNameFromUsed(used map[string]bool, kind, preferredName string) string {
	preferredName = strings.TrimSpace(preferredName)
	if preferredName == "" {
		prefix := nodeKindNamePrefix(kind)
		for sequence := 1; ; sequence++ {
			candidate := locales.NodeDefaultNumberedName(prefix, sequence)
			if !used[candidate] {
				return candidate
			}
		}
	}
	if !used[preferredName] {
		return preferredName
	}
	for sequence := 2; ; sequence++ {
		candidate := locales.NodeDefaultNumberedName(preferredName, sequence)
		if !used[candidate] {
			return candidate
		}
	}
}

func (service *Service) allocateAutomaticNodeName(
	ctx context.Context,
	projectID, kind, preferredName, excludeNodeID string,
) (string, error) {
	used, err := service.loadUsedNodeNames(ctx, projectID, excludeNodeID)
	if err != nil {
		return "", err
	}
	return allocateAutomaticNodeNameFromUsed(used, kind, preferredName), nil
}

func isMechanicalMediaStem(stem string) bool {
	return stem == "" || generatedMediaName.MatchString(stem) ||
		strings.HasPrefix(strings.ToLower(stem), "kurobako-clipboard-")
}

func assetNodeName(record asset.Asset) string {
	if record.HasMetadata {
		return ""
	}
	stem := nodeNameWithoutExtension(filepath.Base(record.Name))
	if isMechanicalMediaStem(stem) {
		return ""
	}
	return stem
}

func nodeNameWithoutExtension(name string) string {
	name = strings.TrimSpace(name)
	return strings.TrimSpace(strings.TrimSuffix(name, filepath.Ext(name)))
}

func (service *Service) PrepareNewNodeStatements(
	ctx context.Context,
	projectID, kind string,
) (Node, []sqlite.Statement, error) {
	if _, ok := rules[kind]; !ok {
		return Node{}, nil, platform.NewAppError("invalid_node_type", nil)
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

func (service *Service) PrepareNodeFromAssetStatements(
	ctx context.Context,
	projectID, assetID string,
) (Node, []sqlite.Statement, error) {
	assetRecord, err := service.assets.GetAsset(ctx, assetID)
	if err != nil {
		return Node{}, nil, err
	}
	if !assetReady(assetRecord) {
		return Node{}, nil, ErrAssetNotReady
	}
	if assetRecord.ProjectID != projectID || assetRecord.Kind == "text" {
		return Node{}, nil, platform.NewAppError("node_asset_kind_incompatible", nil)
	}
	rule, ok := rules[assetRecord.Kind]
	if !ok || rule.ContentKind != assetRecord.Kind {
		return Node{}, nil, platform.NewAppError("node_asset_kind_incompatible", nil)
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

func (service *Service) FillEmptyNodeFromAsset(
	ctx context.Context,
	nodeID, assetID string,
) (Node, error) {
	nodeRecord, _, err := service.FillEmptyNodeFromAssetCaptured(ctx, nodeID, assetID)
	return nodeRecord, err
}

func (service *Service) FillEmptyNodeFromAssetCaptured(
	ctx context.Context,
	nodeID, assetID string,
) (nodeRecord Node, before NodeContentSnapshot, err error) {
	err = service.withWritableNode(ctx, nodeID, func(ctx context.Context, current Node) error {
		before = snapshotFromNode(current)
		nodeRecord = current
		if nodeRecord.CurrentAssetID != "" {
			return ErrNodeNotEmpty
		}
		assetRecord, operationErr := service.assets.GetAsset(ctx, assetID)
		if operationErr != nil {
			return operationErr
		}
		if !assetReady(assetRecord) {
			return ErrAssetNotReady
		}
		rule, known := rules[nodeRecord.Type]
		if assetRecord.ProjectID != nodeRecord.ProjectID || assetRecord.Kind == "text" ||
			!known || rule.ContentKind != assetRecord.Kind {
			return platform.NewAppError("node_content_incompatible", nil)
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
		}, platform.TouchProjectStatement(nodeRecord.ProjectID, time.Now().UnixMilli())})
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
	if err != nil {
		return Node{}, NodeContentSnapshot{}, err
	}
	service.changes.Publish(platform.Change{
		Resource: platform.NodeResource, ID: nodeID, Kind: "updated",
	})
	return nodeRecord, before, nil
}

func (service *Service) RenameNode(ctx context.Context, nodeID, name string) (Node, error) {
	updated, _, err := service.RenameNodeCaptured(ctx, nodeID, name)
	return updated, err
}

func (service *Service) RenameNodeCaptured(ctx context.Context, nodeID, name string) (Node, NodeContentSnapshot, error) {
	var (
		updated Node
		before  NodeContentSnapshot
	)
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.getNode(ctx, nodeID)
		if err != nil {
			return err
		}
		before = snapshotFromNode(current)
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
		}, platform.TouchProjectStatement(current.ProjectID, time.Now().UnixMilli())}); err != nil {
			return err
		}
		current.Name = name
		current.NameIsAuto = nameIsAuto
		updated = current
		return nil
	})
	if err != nil {
		return Node{}, NodeContentSnapshot{}, err
	}
	service.changes.Publish(platform.Change{
		Resource: platform.NodeResource, ID: nodeID, Kind: "renamed",
	})
	return updated, before, nil
}
