package node

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"path/filepath"
	"slices"
	"strings"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/locales"
)

const DerivationOpImageCrop = "image_crop"

var validImageCropAspectRatios = map[string]bool{
	"free":     true,
	"original": true,
	"1:1":      true,
	"16:9":     true,
	"9:16":     true,
	"4:3":      true,
	"3:4":      true,
	"3:2":      true,
	"2:3":      true,
	"21:9":     true,
}

type ImageCropParams struct {
	X            int    `json:"x"`
	Y            int    `json:"y"`
	Width        int    `json:"width"`
	Height       int    `json:"height"`
	SourceWidth  int    `json:"source_width"`
	SourceHeight int    `json:"source_height"`
	AspectRatio  string `json:"aspect_ratio"`
}

type PreparedDerivedImageNode struct {
	Node         Node
	SourceNodeID string
	Statements   []sqlite.Statement
}

func ValidateDerivedImageOperation(operation, paramsJSON string) error {
	_, _, err := parseDerivedImageParams(operation, paramsJSON)
	return err
}

func parseDerivedImageParams(operation, paramsJSON string) (ImageCropParams, string, error) {
	if operation != DerivationOpImageCrop {
		return ImageCropParams{}, "", platform.NewAppError("unsupported_derivation_operation", nil)
	}
	var object map[string]json.RawMessage
	if !json.Valid([]byte(paramsJSON)) || json.Unmarshal([]byte(paramsJSON), &object) != nil || object == nil {
		return ImageCropParams{}, "", platform.NewAppError("invalid_params_json", nil)
	}
	var raw struct {
		X            *int    `json:"x"`
		Y            *int    `json:"y"`
		Width        *int    `json:"width"`
		Height       *int    `json:"height"`
		SourceWidth  *int    `json:"source_width"`
		SourceHeight *int    `json:"source_height"`
		AspectRatio  *string `json:"aspect_ratio"`
	}
	decoder := json.NewDecoder(strings.NewReader(paramsJSON))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&raw); err != nil {
		return ImageCropParams{}, "", platform.NewAppError("invalid_derivation_params", nil)
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		return ImageCropParams{}, "", platform.NewAppError("invalid_params_json", nil)
	}
	if raw.X == nil || raw.Y == nil || raw.Width == nil || raw.Height == nil ||
		raw.SourceWidth == nil || raw.SourceHeight == nil || raw.AspectRatio == nil {
		return ImageCropParams{}, "", platform.NewAppError("invalid_derivation_params", nil)
	}
	params := ImageCropParams{
		X:            *raw.X,
		Y:            *raw.Y,
		Width:        *raw.Width,
		Height:       *raw.Height,
		SourceWidth:  *raw.SourceWidth,
		SourceHeight: *raw.SourceHeight,
		AspectRatio:  *raw.AspectRatio,
	}
	if params.X < 0 || params.Y < 0 || params.Width < 1 || params.Height < 1 ||
		params.SourceWidth < 1 || params.SourceHeight < 1 ||
		params.X > params.SourceWidth || params.Width > params.SourceWidth-params.X ||
		params.Y > params.SourceHeight || params.Height > params.SourceHeight-params.Y ||
		!validImageCropAspectRatios[params.AspectRatio] {
		return ImageCropParams{}, "", platform.NewAppError("invalid_derivation_params", nil)
	}
	canonical, err := json.Marshal(params)
	if err != nil {
		return ImageCropParams{}, "", fmt.Errorf("node: encode crop params: %w", err)
	}
	return params, string(canonical), nil
}

func validateImageCropOutputMIME(sourceMIME, outputMIME string) error {
	switch sourceMIME {
	case "image/jpeg":
		if outputMIME != "image/jpeg" {
			return platform.NewAppError("derivation_output_format_mismatch", nil)
		}
	case "image/png", "image/gif":
		if outputMIME != "image/png" {
			return platform.NewAppError("derivation_output_format_mismatch", nil)
		}
	default:
		return platform.NewAppError("unsupported_image_format", nil)
	}
	return nil
}

// PrepareDerivedImageNodeStatements 须在调用方 Store.WithWrite 内执行；
// 只读源节点与源素材（不检任务锁且不要求源素材仍为 current_asset_id），返回满足外键顺序的建节点、衍生来源与引用边语句
func (service *Service) PrepareDerivedImageNodeStatements(
	ctx context.Context,
	projectID, sourceNodeID, sourceAssetID string,
	media *PreparedNodeMedia,
	operation, paramsJSON string,
) (PreparedDerivedImageNode, error) {
	if media == nil || media.prepared == nil {
		return PreparedDerivedImageNode{}, platform.NewAppError("node_asset_kind_incompatible", nil)
	}
	if media.prepared.Asset.ProjectID != projectID || media.prepared.Asset.Kind != "image" {
		return PreparedDerivedImageNode{}, platform.NewAppError("node_asset_kind_incompatible", nil)
	}
	cropParams, canonicalParams, err := parseDerivedImageParams(operation, paramsJSON)
	if err != nil {
		return PreparedDerivedImageNode{}, err
	}
	rows, err := service.store.Query(ctx,
		`SELECT project_id,type,name,COALESCE(current_asset_id,'') FROM nodes WHERE id=?`, sourceNodeID)
	if err != nil {
		return PreparedDerivedImageNode{}, err
	}
	if len(rows.Values) == 0 {
		return PreparedDerivedImageNode{}, platform.NewAppError("source_node_not_found", nil)
	}
	row := rows.Values[0]
	nodeProjectID, projectOK := row[0].(string)
	nodeType, typeOK := row[1].(string)
	sourceName, nameOK := row[2].(string)
	sourceCurrentAssetID, assetOK := row[3].(string)
	if !projectOK || !typeOK || !nameOK || !assetOK {
		return PreparedDerivedImageNode{}, fmt.Errorf("node: stored source node has unexpected column types")
	}
	if nodeProjectID != projectID {
		return PreparedDerivedImageNode{}, platform.NewAppError("node_wrong_project", nil)
	}
	if nodeType != "image" {
		return PreparedDerivedImageNode{}, platform.NewAppError("source_node_kind_mismatch", nil)
	}
	sourceAsset, err := service.assets.GetAsset(ctx, sourceAssetID)
	if err != nil {
		return PreparedDerivedImageNode{}, err
	}
	if !assetReady(sourceAsset) {
		return PreparedDerivedImageNode{}, ErrAssetNotReady
	}
	if sourceAsset.ProjectID != projectID || sourceAsset.Kind != "image" {
		return PreparedDerivedImageNode{}, platform.NewAppError("node_asset_kind_incompatible", nil)
	}
	if err := validateImageCropOutputMIME(sourceAsset.MIMEType, media.prepared.Asset.MIMEType); err != nil {
		return PreparedDerivedImageNode{}, err
	}
	if cropParams.SourceWidth != sourceAsset.Width || cropParams.SourceHeight != sourceAsset.Height ||
		cropParams.Width != media.prepared.Asset.Width || cropParams.Height != media.prepared.Asset.Height {
		return PreparedDerivedImageNode{}, platform.NewAppError("invalid_derivation_params", nil)
	}

	archiveName := archiveAssetStem(sourceName, "image") + "-crop" + filepath.Ext(media.prepared.Blob.RelativePath)
	media.prepared.SetAssetName(archiveName)
	assetRecord := media.prepared.Asset
	assetRecord.HasDerivation = true
	assetRecord.HasMetadata = false

	derivationStatements, err := service.assets.PreparedAssetDerivationStatements(ctx, assetRecord, asset.AssetDerivation{
		AssetID:    assetRecord.ID,
		ProjectID:  projectID,
		Operation:  operation,
		ParamsJSON: canonicalParams,
		Inputs: []asset.AssetDerivationInput{{
			SlotIndex:    0,
			Role:         "source",
			Kind:         "image",
			Name:         sourceAsset.Name,
			InputAssetID: sourceAsset.ID,
			InputBlobID:  sourceAsset.BlobID,
		}},
	})
	if err != nil {
		return PreparedDerivedImageNode{}, err
	}

	baseName := strings.TrimSpace(sourceName)
	if baseName == "" {
		baseName = nodeKindNamePrefix("image")
	}
	name, err := service.allocateAutomaticNodeName(ctx, projectID, "image", locales.NodeCropName(baseName), "")
	if err != nil {
		return PreparedDerivedImageNode{}, err
	}

	created := NewNode(projectID, "image")
	created.Name = name
	created.NameIsAuto = true
	created.CurrentAssetID = assetRecord.ID
	created.TypeLocked = true
	created.Media = service.assets.Preview(assetRecord)
	created.NodeReferences = []NodeReference{{
		SourceNodeID:   sourceNodeID,
		SourceType:     "image",
		CurrentAssetID: sourceCurrentAssetID,
	}}
	configView := service.buildInitialConfigWithReferences(ctx, "image", []string{sourceNodeID}, []string{"image"})
	created.Config = &configView

	nodeStatements, err := service.CreateNodeStatements(created)
	if err != nil {
		return PreparedDerivedImageNode{}, err
	}
	statements := make([]sqlite.Statement, 0, len(media.prepared.Statements)+len(derivationStatements)+len(nodeStatements)+1)
	statements = append(statements, slices.Clone(media.prepared.Statements)...)
	statements = append(statements, derivationStatements...)
	statements = append(statements, nodeStatements...)
	statements = append(statements, sqlite.Statement{
		SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
		Args: []any{sourceNodeID, created.ID},
	})
	return PreparedDerivedImageNode{
		Node:         created,
		SourceNodeID: sourceNodeID,
		Statements:   statements,
	}, nil
}
