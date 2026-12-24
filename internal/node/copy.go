package node

import (
	"context"
	"strings"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/locales"
)

type CopyNodeInput struct {
	SourceNodeID      string
	Type              string
	Name              string
	CurrentAssetID    string
	TextBody          string
	HasConfig         bool
	RawConfig         string
	IncomingSourceIDs []string
}

type PreparedCopiedNode struct {
	SourceNodeID string
	Node         Node
}

type PreparedCopiedNodes struct {
	Nodes                 []PreparedCopiedNode
	Statements            []sqlite.Statement
	CreatedAssetIDs       []string
	SkippedNodeCount      int
	SkippedAssetCount     int
	SkippedReferenceCount int
}

// PrepareCopiedNodesStatements 须在调用方 Store.WithWrite 内执行；
// 单批次分配副本名称、校验主素材与跨界引用存活状态、重建节点引用槽位并重绑定提示词引用，
// 不提交事务也不发布变更事件
func (service *Service) PrepareCopiedNodesStatements(
	ctx context.Context,
	projectID string,
	inputs []CopyNodeInput,
	copySuffix string,
) (PreparedCopiedNodes, error) {
	result := PreparedCopiedNodes{
		Nodes:           []PreparedCopiedNode{},
		Statements:      []sqlite.Statement{},
		CreatedAssetIDs: []string{},
	}
	if len(inputs) == 0 {
		return result, nil
	}

	deduped := make([]CopyNodeInput, 0, len(inputs))
	selectedSet := make(map[string]bool, len(inputs))
	decodedConfigs := make(map[string]storedNodeConfig, len(inputs))
	assetIDs := make([]string, 0, len(inputs))
	designSheetSlots := []ReferenceSlot{}
	for _, input := range inputs {
		if input.SourceNodeID == "" || selectedSet[input.SourceNodeID] {
			continue
		}
		rule, ok := rules[input.Type]
		if !ok {
			return result, platform.NewAppError("invalid_node_type", nil)
		}
		selectedSet[input.SourceNodeID] = true
		deduped = append(deduped, input)
		if rule.ContentKind != "text" && input.CurrentAssetID != "" {
			assetIDs = append(assetIDs, input.CurrentAssetID)
		}
		if input.HasConfig {
			cfg, err := decodeNodeConfig(input.RawConfig)
			if err != nil {
				return result, err
			}
			decodedConfigs[input.SourceNodeID] = cfg
			for _, slot := range cfg.References {
				if slot.Kind == "independent_asset" && slot.AssetID != "" {
					assetIDs = append(assetIDs, slot.AssetID)
				} else if slot.Kind == "design_sheet" && slot.DesignSheetID != "" {
					designSheetSlots = append(designSheetSlots, slot)
				}
			}
		}
	}
	if len(deduped) == 0 {
		return result, nil
	}

	assetSummaries := map[string]asset.AssetSummary{}
	if len(assetIDs) > 0 {
		var err error
		assetSummaries, err = service.assets.GetAssetSummaries(ctx, assetIDs)
		if err != nil {
			return result, err
		}
	}
	designSheets, err := service.loadDesignSheetsForSlots(ctx, projectID, designSheetSlots)
	if err != nil {
		return result, err
	}

	surviving := make([]CopyNodeInput, 0, len(deduped))
	for _, input := range deduped {
		rule := rules[input.Type]
		if rule.ContentKind != "text" && input.CurrentAssetID != "" {
			summary, ok := assetSummaries[input.CurrentAssetID]
			if !ok || summary.ProjectID != projectID || summary.Kind != rule.ContentKind {
				result.SkippedNodeCount++
				result.SkippedAssetCount++
				continue
			}
		}
		surviving = append(surviving, input)
	}
	if len(surviving) == 0 {
		return result, nil
	}

	externalSourceIDs := []string{}
	for _, input := range surviving {
		for _, sourceID := range input.IncomingSourceIDs {
			if sourceID != "" && !selectedSet[sourceID] {
				externalSourceIDs = append(externalSourceIDs, sourceID)
			}
		}
	}
	externalSources, err := service.nodeReferenceSources(ctx, externalSourceIDs)
	if err != nil {
		return result, err
	}

	usedNames, err := service.loadUsedNodeNames(ctx, projectID, "")
	if err != nil {
		return result, err
	}
	suffix := strings.TrimSpace(copySuffix)
	if suffix == "" {
		suffix = locales.CanvasNodeCopySuffix()
	}

	newIDByOld := make(map[string]string, len(surviving))
	typeByNewID := make(map[string]string, len(surviving))
	assetByNewID := make(map[string]string, len(surviving))
	createdNodes := make([]Node, len(surviving))
	textAssetStatements := []sqlite.Statement{}
	nodeStatements := make([]sqlite.Statement, 0, len(surviving))

	for index, input := range surviving {
		baseName := strings.TrimSpace(input.Name)
		if baseName == "" {
			baseName = nodeKindNamePrefix(input.Type)
		}
		preferred := baseName
		if suffix != "" {
			preferred = stripCopySuffix(baseName, suffix) + " " + suffix
		}
		allocatedName := allocateAutomaticNodeNameFromUsed(usedNames, input.Type, preferred)
		usedNames[allocatedName] = true

		created := NewNode(projectID, input.Type)
		created.Name = allocatedName
		created.NameIsAuto = true
		created.NodeReferences = []NodeReference{}
		if input.CurrentAssetID != "" {
			if input.Type == "text" {
				textAsset, stmts, err := service.assets.CreateTextStatements(ctx, projectID, input.TextBody)
				if err != nil {
					return result, err
				}
				textAssetStatements = append(textAssetStatements, stmts...)
				result.CreatedAssetIDs = append(result.CreatedAssetIDs, textAsset.ID)
				created.CurrentAssetID = textAsset.ID
				created.TextBody = input.TextBody
			} else {
				created.CurrentAssetID = input.CurrentAssetID
			}
			created.TypeLocked = true
		}

		newIDByOld[input.SourceNodeID] = created.ID
		typeByNewID[created.ID] = created.Type
		assetByNewID[created.ID] = created.CurrentAssetID
		createdNodes[index] = created
		nodeStatements = append(nodeStatements, insertNodeStatement(created))
	}

	edgeStatements := []sqlite.Statement{}
	configStatements := []sqlite.Statement{}

	for index, input := range surviving {
		targetID := createdNodes[index].ID
		incomingOrder := uniqueStrings(input.IncomingSourceIDs)
		incomingSet := make(map[string]bool, len(incomingOrder))
		for _, sourceID := range incomingOrder {
			incomingSet[sourceID] = true
		}

		seenEdgeSources := map[string]bool{}
		skippedEdgeSources := map[string]bool{}
		usedSlotIDs := map[string]bool{}
		mintSlotID := func(avoid string) string {
			for {
				candidate := newReferenceSlotID()
				if candidate != avoid && !usedSlotIDs[candidate] {
					usedSlotIDs[candidate] = true
					return candidate
				}
			}
		}

		resolveEdgeSource := func(oldSourceID string) (newSourceID, sourceType, sourceAssetID string, ok bool) {
			if selectedSet[oldSourceID] {
				mappedID, alive := newIDByOld[oldSourceID]
				if !alive || mappedID == targetID {
					return "", "", "", false
				}
				return mappedID, typeByNewID[mappedID], assetByNewID[mappedID], true
			}
			external, alive := externalSources[oldSourceID]
			if !alive || external.projectID != projectID || oldSourceID == targetID {
				return "", "", "", false
			}
			return oldSourceID, external.sourceType, external.currentAssetID, true
		}

		recordEdge := func(oldSourceID, newSourceID, sourceType, sourceAssetID string) {
			seenEdgeSources[oldSourceID] = true
			edgeStatements = append(edgeStatements, sqlite.Statement{
				SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
				Args: []any{newSourceID, targetID},
			})
			createdNodes[index].NodeReferences = append(createdNodes[index].NodeReferences, NodeReference{
				SourceNodeID:   newSourceID,
				SourceType:     sourceType,
				CurrentAssetID: sourceAssetID,
			})
		}

		markSkippedEdge := func(oldSourceID string) {
			if skippedEdgeSources[oldSourceID] {
				return
			}
			skippedEdgeSources[oldSourceID] = true
			result.SkippedReferenceCount++
		}

		if input.HasConfig {
			cfg := decodedConfigs[input.SourceNodeID]
			newSlots := make([]ReferenceSlot, 0, len(cfg.References))
			oldSlotToNew := make(map[string]string, len(cfg.References))
			for _, slot := range cfg.References {
				role := slot.Role
				if role == "" {
					role = "reference"
				}
				switch slot.Kind {
				case "node_reference":
					if !incomingSet[slot.SourceNodeID] || seenEdgeSources[slot.SourceNodeID] {
						continue
					}
					newSourceID, sourceType, sourceAssetID, ok := resolveEdgeSource(slot.SourceNodeID)
					if !ok {
						markSkippedEdge(slot.SourceNodeID)
						continue
					}
					freshSlotID := mintSlotID(slot.ID)
					newSlots = append(newSlots, ReferenceSlot{
						ID: freshSlotID, Kind: "node_reference", SourceNodeID: newSourceID, Role: role,
					})
					if slot.ID != "" {
						oldSlotToNew[slot.ID] = freshSlotID
					}
					recordEdge(slot.SourceNodeID, newSourceID, sourceType, sourceAssetID)
				case "independent_asset":
					summary, ok := assetSummaries[slot.AssetID]
					if !ok || summary.ProjectID != projectID || summary.Kind == "text" {
						result.SkippedAssetCount++
						continue
					}
					freshSlotID := mintSlotID(slot.ID)
					newSlots = append(newSlots, ReferenceSlot{
						ID: freshSlotID, Kind: "independent_asset", AssetID: slot.AssetID, Role: role,
					})
					if slot.ID != "" {
						oldSlotToNew[slot.ID] = freshSlotID
					}
				case "design_sheet":
					if _, alive := designSheets[slot.DesignSheetID]; !alive || slot.DesignSheetID == "" {
						result.SkippedAssetCount++
						continue
					}
					freshSlotID := mintSlotID(slot.ID)
					newSlots = append(newSlots, ReferenceSlot{
						ID: freshSlotID, Kind: "design_sheet", DesignSheetID: slot.DesignSheetID, Role: "reference",
					})
					if slot.ID != "" {
						oldSlotToNew[slot.ID] = freshSlotID
					}
				}
			}
			for _, oldSourceID := range incomingOrder {
				if seenEdgeSources[oldSourceID] || skippedEdgeSources[oldSourceID] {
					continue
				}
				newSourceID, sourceType, sourceAssetID, ok := resolveEdgeSource(oldSourceID)
				if !ok {
					markSkippedEdge(oldSourceID)
					continue
				}
				freshSlotID := mintSlotID("")
				newSlots = append(newSlots, ReferenceSlot{
					ID: freshSlotID, Kind: "node_reference", SourceNodeID: newSourceID, Role: "reference",
				})
				recordEdge(oldSourceID, newSourceID, sourceType, sourceAssetID)
			}

			// 失效或已跳过的提示词引用分配不在新槽位表中的孤立 SlotID 并保留 FallbackLabel（ADR 0009）
			orphanSlotIDs := map[string]string{}
			for tokIdx := range cfg.Prompt {
				tok := &cfg.Prompt[tokIdx]
				if tok.Type != generation.PromptTokenTypeRef || tok.SlotID == "" {
					continue
				}
				if mapped, ok := oldSlotToNew[tok.SlotID]; ok {
					tok.SlotID = mapped
					continue
				}
				orphan, exists := orphanSlotIDs[tok.SlotID]
				if !exists {
					orphan = mintSlotID(tok.SlotID)
					orphanSlotIDs[tok.SlotID] = orphan
				}
				tok.SlotID = orphan
			}

			cfg.CandidateCount = normalizeCandidateCount(input.Type, cfg.CandidateCount)
			cfg.References = newSlots
			cfg.Params = cloneStringMap(cfg.Params)
			cfg.Prompt = generation.NormalizePromptTokens(cfg.Prompt)
			stmts, err := nodeConfigStatements(targetID, cfg, 1)
			if err != nil {
				return result, err
			}
			configStatements = append(configStatements, stmts...)
			view := nodeConfigFromStored(cfg)
			view.Revision = 1
			view.ExpectedRevision = 1
			createdNodes[index].Config = &view
		} else {
			for _, oldSourceID := range incomingOrder {
				if seenEdgeSources[oldSourceID] || skippedEdgeSources[oldSourceID] {
					continue
				}
				newSourceID, sourceType, sourceAssetID, ok := resolveEdgeSource(oldSourceID)
				if !ok {
					markSkippedEdge(oldSourceID)
					continue
				}
				recordEdge(oldSourceID, newSourceID, sourceType, sourceAssetID)
			}
		}
	}

	nodePointers := make([]*Node, len(createdNodes))
	for index := range createdNodes {
		nodePointers[index] = &createdNodes[index]
	}
	if err := service.attachMediaPreviews(ctx, nodePointers); err != nil {
		return result, err
	}

	result.Statements = make([]sqlite.Statement, 0, len(textAssetStatements)+len(nodeStatements)+len(edgeStatements)+len(configStatements))
	result.Statements = append(result.Statements, textAssetStatements...)
	result.Statements = append(result.Statements, nodeStatements...)
	result.Statements = append(result.Statements, edgeStatements...)
	result.Statements = append(result.Statements, configStatements...)
	result.Nodes = make([]PreparedCopiedNode, len(surviving))
	for index, input := range surviving {
		result.Nodes[index] = PreparedCopiedNode{
			SourceNodeID: input.SourceNodeID,
			Node:         createdNodes[index],
		}
	}
	return result, nil
}

func stripCopySuffix(baseName, suffix string) string {
	if suffix == "" {
		return baseName
	}
	tail := " " + suffix
	if stem, ok := strings.CutSuffix(baseName, tail); ok {
		if trimmed := strings.TrimSpace(stem); trimmed != "" {
			return trimmed
		}
		return baseName
	}
	idx := strings.LastIndexByte(baseName, ' ')
	if idx <= 0 || !isPositiveASCIIInteger(baseName[idx+1:]) {
		return baseName
	}
	if stem, ok := strings.CutSuffix(baseName[:idx], tail); ok {
		if trimmed := strings.TrimSpace(stem); trimmed != "" {
			return trimmed
		}
	}
	return baseName
}

func isPositiveASCIIInteger(s string) bool {
	if s == "" || s[0] < '1' || s[0] > '9' {
		return false
	}
	for i := 1; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}
