package node

import (
	"bytes"
	"context"
	"encoding/binary"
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

const (
	DerivationOpImageCrop     = "image_crop"
	DerivationOpImageAnnotate = "image_annotate"
)

var imageAnnotateToolOrder = []string{"brush", "arrow", "rect", "ellipse", "text"}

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

type ImageAnnotateParams struct {
	SourceWidth     int      `json:"source_width"`
	SourceHeight    int      `json:"source_height"`
	AnnotationCount int      `json:"annotation_count"`
	ToolsUsed       []string `json:"tools_used"`
}

type parsedDerivedImage struct {
	sourceWidth          int
	sourceHeight         int
	expectedOutputWidth  int
	expectedOutputHeight int
	canonicalParams      string
	archiveSuffix        string
	formatNodeName       func(string) string
}

type PreparedDerivedImageNode struct {
	Node         Node
	SourceNodeID string
	Statements   []sqlite.Statement
}

func ValidateDerivedImageOperation(operation, paramsJSON string) error {
	_, err := parseDerivedImageParams(operation, paramsJSON)
	return err
}

func decodeStrictJSONObject(paramsJSON string, dst any) error {
	var object map[string]json.RawMessage
	if !json.Valid([]byte(paramsJSON)) || json.Unmarshal([]byte(paramsJSON), &object) != nil || object == nil {
		return platform.NewAppError("invalid_params_json", nil)
	}
	decoder := json.NewDecoder(strings.NewReader(paramsJSON))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(dst); err != nil {
		return platform.NewAppError("invalid_derivation_params", nil)
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		return platform.NewAppError("invalid_params_json", nil)
	}
	return nil
}

func parseDerivedImageParams(operation, paramsJSON string) (parsedDerivedImage, error) {
	switch operation {
	case DerivationOpImageCrop:
		return parseImageCropParams(paramsJSON)
	case DerivationOpImageAnnotate:
		return parseImageAnnotateParams(paramsJSON)
	default:
		return parsedDerivedImage{}, platform.NewAppError("unsupported_derivation_operation", nil)
	}
}

func parseImageCropParams(paramsJSON string) (parsedDerivedImage, error) {
	var raw struct {
		X            *int    `json:"x"`
		Y            *int    `json:"y"`
		Width        *int    `json:"width"`
		Height       *int    `json:"height"`
		SourceWidth  *int    `json:"source_width"`
		SourceHeight *int    `json:"source_height"`
		AspectRatio  *string `json:"aspect_ratio"`
	}
	if err := decodeStrictJSONObject(paramsJSON, &raw); err != nil {
		return parsedDerivedImage{}, err
	}
	if raw.X == nil || raw.Y == nil || raw.Width == nil || raw.Height == nil ||
		raw.SourceWidth == nil || raw.SourceHeight == nil || raw.AspectRatio == nil {
		return parsedDerivedImage{}, platform.NewAppError("invalid_derivation_params", nil)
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
		return parsedDerivedImage{}, platform.NewAppError("invalid_derivation_params", nil)
	}
	canonical, err := json.Marshal(params)
	if err != nil {
		return parsedDerivedImage{}, fmt.Errorf("node: encode crop params: %w", err)
	}
	return parsedDerivedImage{
		sourceWidth:          params.SourceWidth,
		sourceHeight:         params.SourceHeight,
		expectedOutputWidth:  params.Width,
		expectedOutputHeight: params.Height,
		canonicalParams:      string(canonical),
		archiveSuffix:        "-crop",
		formatNodeName:       locales.NodeCropName,
	}, nil
}

func parseImageAnnotateParams(paramsJSON string) (parsedDerivedImage, error) {
	var raw struct {
		SourceWidth     *int      `json:"source_width"`
		SourceHeight    *int      `json:"source_height"`
		AnnotationCount *int      `json:"annotation_count"`
		ToolsUsed       *[]string `json:"tools_used"`
	}
	if err := decodeStrictJSONObject(paramsJSON, &raw); err != nil {
		return parsedDerivedImage{}, err
	}
	if raw.SourceWidth == nil || raw.SourceHeight == nil || raw.AnnotationCount == nil || raw.ToolsUsed == nil {
		return parsedDerivedImage{}, platform.NewAppError("invalid_derivation_params", nil)
	}
	params := ImageAnnotateParams{
		SourceWidth:     *raw.SourceWidth,
		SourceHeight:    *raw.SourceHeight,
		AnnotationCount: *raw.AnnotationCount,
	}
	rawTools := *raw.ToolsUsed
	if params.SourceWidth < 1 || params.SourceHeight < 1 || params.AnnotationCount < 1 ||
		len(rawTools) == 0 || len(rawTools) > params.AnnotationCount {
		return parsedDerivedImage{}, platform.NewAppError("invalid_derivation_params", nil)
	}
	seen := make([]bool, len(imageAnnotateToolOrder))
	for _, tool := range rawTools {
		idx := slices.Index(imageAnnotateToolOrder, tool)
		if idx < 0 || seen[idx] {
			return parsedDerivedImage{}, platform.NewAppError("invalid_derivation_params", nil)
		}
		seen[idx] = true
	}
	params.ToolsUsed = make([]string, 0, len(rawTools))
	for idx, tool := range imageAnnotateToolOrder {
		if seen[idx] {
			params.ToolsUsed = append(params.ToolsUsed, tool)
		}
	}
	canonical, err := json.Marshal(params)
	if err != nil {
		return parsedDerivedImage{}, fmt.Errorf("node: encode annotate params: %w", err)
	}
	return parsedDerivedImage{
		sourceWidth:          params.SourceWidth,
		sourceHeight:         params.SourceHeight,
		expectedOutputWidth:  params.SourceWidth,
		expectedOutputHeight: params.SourceHeight,
		canonicalParams:      string(canonical),
		archiveSuffix:        "-annotate",
		formatNodeName:       locales.NodeAnnotateName,
	}, nil
}

func validateDerivedImageOutputMIME(sourceMIME, outputMIME string) error {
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

const maxJPEGEXIFScanBytes = 1 << 20

var jpegEXIFHeader = []byte("Exif\x00\x00")

func readJPEGEXIFOrientation(r io.Reader) (int, bool) {
	limited := io.LimitReader(r, maxJPEGEXIFScanBytes)
	var soi [2]byte
	if _, err := io.ReadFull(limited, soi[:]); err != nil || soi[0] != 0xFF || soi[1] != 0xD8 {
		return 0, false
	}
	var one [1]byte
	var lenBuf [2]byte
	for {
		if _, err := io.ReadFull(limited, one[:]); err != nil || one[0] != 0xFF {
			return 0, false
		}
		for one[0] == 0xFF {
			if _, err := io.ReadFull(limited, one[:]); err != nil {
				return 0, false
			}
		}
		marker := one[0]
		if marker == 0x00 || marker == 0xD9 || marker == 0xDA {
			return 0, false
		}
		if marker == 0x01 || (marker >= 0xD0 && marker <= 0xD8) {
			continue
		}
		if _, err := io.ReadFull(limited, lenBuf[:]); err != nil {
			return 0, false
		}
		segLen := int(binary.BigEndian.Uint16(lenBuf[:]))
		if segLen < 2 {
			return 0, false
		}
		payloadLen := segLen - 2
		if marker != 0xE1 {
			if _, err := io.CopyN(io.Discard, limited, int64(payloadLen)); err != nil {
				return 0, false
			}
			continue
		}
		payload := make([]byte, payloadLen)
		if _, err := io.ReadFull(limited, payload); err != nil {
			return 0, false
		}
		if orientation, ok := parseEXIFOrientation(payload); ok {
			return orientation, true
		}
	}
}

func parseEXIFOrientation(payload []byte) (int, bool) {
	if !bytes.HasPrefix(payload, jpegEXIFHeader) {
		return 0, false
	}
	tiff := payload[len(jpegEXIFHeader):]
	if len(tiff) < 8 {
		return 0, false
	}
	var order binary.ByteOrder
	switch {
	case tiff[0] == 'I' && tiff[1] == 'I':
		order = binary.LittleEndian
	case tiff[0] == 'M' && tiff[1] == 'M':
		order = binary.BigEndian
	default:
		return 0, false
	}
	if order.Uint16(tiff[2:4]) != 0x002A {
		return 0, false
	}
	ifdOffset := uint64(order.Uint32(tiff[4:8]))
	if ifdOffset < 8 || ifdOffset+2 > uint64(len(tiff)) {
		return 0, false
	}
	count := int(order.Uint16(tiff[ifdOffset : ifdOffset+2]))
	for i := range count {
		entryOffset := ifdOffset + 2 + uint64(i)*12
		if entryOffset+12 > uint64(len(tiff)) {
			return 0, false
		}
		if order.Uint16(tiff[entryOffset:entryOffset+2]) != 0x0112 {
			continue
		}
		// TIFF SHORT(3) 且 count=1 时，2 字节方向值在大端与小端下均左对齐存放于 4 字节值域前两字节
		if order.Uint16(tiff[entryOffset+2:entryOffset+4]) != 3 ||
			order.Uint32(tiff[entryOffset+4:entryOffset+8]) != 1 {
			return 0, false
		}
		orientation := int(order.Uint16(tiff[entryOffset+8 : entryOffset+10]))
		if orientation < 1 || orientation > 8 {
			return 0, false
		}
		return orientation, true
	}
	return 0, false
}

// 浏览器默认按 EXIF Orientation 解码渲染竖拍 JPEG，而归档记录保存的是编码像素尺寸
func (service *Service) sourceDimensionsMatch(ctx context.Context, sourceAsset asset.Asset, sourceWidth, sourceHeight int) (bool, error) {
	if sourceWidth == sourceAsset.Width && sourceHeight == sourceAsset.Height {
		return true, nil
	}
	if sourceAsset.MIMEType != "image/jpeg" || sourceAsset.BlobID == "" ||
		sourceWidth != sourceAsset.Height || sourceHeight != sourceAsset.Width {
		return false, nil
	}
	reader, err := service.assets.OpenBlob(ctx, sourceAsset.BlobID)
	if err != nil {
		return false, err
	}
	defer reader.Close()
	orientation, ok := readJPEGEXIFOrientation(reader)
	return ok && orientation >= 5 && orientation <= 8, nil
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
	parsed, err := parseDerivedImageParams(operation, paramsJSON)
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
	if err := validateDerivedImageOutputMIME(sourceAsset.MIMEType, media.prepared.Asset.MIMEType); err != nil {
		return PreparedDerivedImageNode{}, err
	}
	sourceDimsOK, err := service.sourceDimensionsMatch(ctx, sourceAsset, parsed.sourceWidth, parsed.sourceHeight)
	if err != nil {
		return PreparedDerivedImageNode{}, err
	}
	if !sourceDimsOK || parsed.expectedOutputWidth != media.prepared.Asset.Width || parsed.expectedOutputHeight != media.prepared.Asset.Height {
		return PreparedDerivedImageNode{}, platform.NewAppError("invalid_derivation_params", nil)
	}

	archiveName := archiveAssetStem(sourceName, "image") + parsed.archiveSuffix + filepath.Ext(media.prepared.Blob.RelativePath)
	media.prepared.SetAssetName(archiveName)
	assetRecord := media.prepared.Asset
	assetRecord.HasDerivation = true
	assetRecord.HasMetadata = false

	derivationStatements, err := service.assets.PreparedAssetDerivationStatements(ctx, assetRecord, asset.AssetDerivation{
		AssetID:    assetRecord.ID,
		ProjectID:  projectID,
		Operation:  operation,
		ParamsJSON: parsed.canonicalParams,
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
	name, err := service.allocateAutomaticNodeName(ctx, projectID, "image", parsed.formatNodeName(baseName), "")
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
