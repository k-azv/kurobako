package node

import (
	"context"
	"maps"
	"strings"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/locales"
)

const (
	ImageEditOpInpaint = "image_inpaint"
	ImageEditOpAngle   = "image_angle"
)

// ImageEditNodeRequest carries the pre-validated inputs needed to assemble a new right-side
// image node configured for standard generation (image_inpaint or image_angle).
type ImageEditNodeRequest struct {
	ProjectID      string
	Operation      string
	SourceNodeID   string
	SourceNodeName string
	SourceAsset    asset.Asset
	LinkSourceEdge bool
	GuideAsset     *asset.Asset
	ProviderID     string
	ProviderName   string
	ModelID        string
	Params         map[string]string
	CompiledPrompt string
}

type PreparedImageEditNode struct {
	Node         Node
	LinkedEdge   bool
	FrozenInputs []generation.FrozenInput
	Statements   []sqlite.Statement
}

// PrepareImageEditNodeStatements must run inside the caller's Store.WithWrite.
// It constructs node, node_config, node_config_assets, and optional node_references statements
// without modifying the source node or pushing onto project undo history.
func (service *Service) PrepareImageEditNodeStatements(
	ctx context.Context,
	req ImageEditNodeRequest,
) (PreparedImageEditNode, error) {
	var formatName func(string) string
	switch req.Operation {
	case ImageEditOpInpaint:
		formatName = locales.NodeInpaintName
		if req.GuideAsset == nil || req.GuideAsset.ID == "" || req.GuideAsset.BlobID == "" {
			return PreparedImageEditNode{}, platform.NewAppError("input_empty", nil)
		}
	case ImageEditOpAngle:
		formatName = locales.NodeAngleName
	default:
		return PreparedImageEditNode{}, platform.NewAppError("unsupported_derivation_operation", nil)
	}

	baseName := strings.TrimSpace(req.SourceNodeName)
	if baseName == "" {
		baseName = nodeKindNamePrefix("image")
	}
	name, err := service.allocateAutomaticNodeName(ctx, req.ProjectID, "image", formatName(baseName), "")
	if err != nil {
		return PreparedImageEditNode{}, err
	}

	created := NewNode(req.ProjectID, "image")
	created.Name = name
	created.NameIsAuto = true
	created.TypeLocked = false

	sourceInputName := strings.TrimSpace(req.SourceAsset.Name)
	if sourceInputName == "" {
		sourceInputName = baseName
	}

	refs := make([]ReferenceSlot, 0, 2)
	frozen := make([]generation.FrozenInput, 0, 2)
	if req.LinkSourceEdge {
		refs = append(refs, ReferenceSlot{
			ID:           newReferenceSlotID(),
			Kind:         "node_reference",
			SourceNodeID: req.SourceNodeID,
			Role:         "reference",
		})
		created.NodeReferences = []NodeReference{{
			SourceNodeID:   req.SourceNodeID,
			SourceType:     "image",
			CurrentAssetID: req.SourceAsset.ID,
		}}
		frozen = append(frozen, generation.FrozenInput{
			SlotIndex:    0,
			Role:         "reference",
			Kind:         "image",
			Name:         sourceInputName,
			AssetID:      req.SourceAsset.ID,
			BlobID:       req.SourceAsset.BlobID,
			SourceNodeID: req.SourceNodeID,
		})
	} else {
		refs = append(refs, ReferenceSlot{
			ID:      newReferenceSlotID(),
			Kind:    "independent_asset",
			AssetID: req.SourceAsset.ID,
			Role:    "reference",
		})
		created.NodeReferences = []NodeReference{}
		frozen = append(frozen, generation.FrozenInput{
			SlotIndex: 0,
			Role:      "reference",
			Kind:      "image",
			Name:      sourceInputName,
			AssetID:   req.SourceAsset.ID,
			BlobID:    req.SourceAsset.BlobID,
		})
	}

	if req.GuideAsset != nil {
		guideName := strings.TrimSpace(req.GuideAsset.Name)
		if guideName == "" {
			guideName = "inpaint-guide.png"
		}
		refs = append(refs, ReferenceSlot{
			ID:      newReferenceSlotID(),
			Kind:    "independent_asset",
			AssetID: req.GuideAsset.ID,
			Role:    "reference",
		})
		frozen = append(frozen, generation.FrozenInput{
			SlotIndex: 1,
			Role:      "reference",
			Kind:      "image",
			Name:      guideName,
			AssetID:   req.GuideAsset.ID,
			BlobID:    req.GuideAsset.BlobID,
		})
	}

	params := maps.Clone(req.Params)
	if params == nil {
		params = map[string]string{}
	}
	created.Config = &NodeConfig{
		ProviderID:       req.ProviderID,
		ProviderName:     req.ProviderName,
		ModelID:          req.ModelID,
		InputMode:        "reference",
		CandidateCount:   1,
		Prompt:           generation.PromptTokensFromText(req.CompiledPrompt),
		Params:           params,
		References:       refs,
		Revision:         1,
		ExpectedRevision: 1,
	}

	nodeStatements, err := service.CreateNodeStatements(created)
	if err != nil {
		return PreparedImageEditNode{}, err
	}
	extra := 0
	if req.LinkSourceEdge {
		extra = 1
	}
	statements := make([]sqlite.Statement, 0, len(nodeStatements)+extra)
	statements = append(statements, nodeStatements...)
	if req.LinkSourceEdge {
		statements = append(statements, sqlite.Statement{
			SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
			Args: []any{req.SourceNodeID, created.ID},
		})
	}
	return PreparedImageEditNode{
		Node:         created,
		LinkedEdge:   req.LinkSourceEdge,
		FrozenInputs: frozen,
		Statements:   statements,
	}, nil
}
