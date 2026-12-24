package node

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"path/filepath"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/locales"
)

const (
	DerivationOpImageCrop     = "image_crop"
	DerivationOpImageAnnotate = "image_annotate"
	DerivationOpImageInpaint  = "image_inpaint"
	DerivationOpImageAngle    = "image_angle"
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

type ImageAngleParams struct {
	Azimuth          int    `json:"azimuth"`
	Elevation        int    `json:"elevation"`
	Distance         string `json:"distance"`
	ExtraPrompt      string `json:"extra_prompt"`
	ProviderID       string `json:"provider_id"`
	ProviderName     string `json:"provider_name"`
	ModelID          string `json:"model_id"`
	ModelDisplayName string `json:"model_display_name"`
	Resolution       string `json:"resolution"`
	SourceWidth      int    `json:"source_width"`
	SourceHeight     int    `json:"source_height"`
}

type ImageInpaintMaskBounds struct {
	X      int `json:"x"`
	Y      int `json:"y"`
	Width  int `json:"width"`
	Height int `json:"height"`
}

type ImageInpaintParams struct {
	Prompt           string                 `json:"prompt"`
	ProviderID       string                 `json:"provider_id"`
	ProviderName     string                 `json:"provider_name"`
	ModelID          string                 `json:"model_id"`
	ModelDisplayName string                 `json:"model_display_name"`
	Resolution       string                 `json:"resolution"`
	SourceWidth      int                    `json:"source_width"`
	SourceHeight     int                    `json:"source_height"`
	MaskBounds       ImageInpaintMaskBounds `json:"mask_bounds"`
	MaskCoverage     float64                `json:"mask_coverage"`
}

type VerifiedDerivedImageSource struct {
	SourceName           string
	SourceCurrentAssetID string
	SourceAsset          asset.Asset
}

type parsedDerivedImage struct {
	sourceWidth                int
	sourceHeight               int
	expectedOutputWidth        int
	expectedOutputHeight       int
	allowAnyDecodedImageOutput bool
	canonicalParams            string
	archiveSuffix              string
	formatNodeName             func(string) string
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
	case DerivationOpImageAngle:
		return parseImageAngleParams(paramsJSON)
	case DerivationOpImageInpaint:
		return parseImageInpaintParams(paramsJSON)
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

func parseImageAngleParams(paramsJSON string) (parsedDerivedImage, error) {
	var raw struct {
		Azimuth          *int    `json:"azimuth"`
		Elevation        *int    `json:"elevation"`
		Distance         *string `json:"distance"`
		ExtraPrompt      *string `json:"extra_prompt"`
		ProviderID       *string `json:"provider_id"`
		ProviderName     *string `json:"provider_name"`
		ModelID          *string `json:"model_id"`
		ModelDisplayName *string `json:"model_display_name"`
		Resolution       *string `json:"resolution"`
		SourceWidth      *int    `json:"source_width"`
		SourceHeight     *int    `json:"source_height"`
	}
	if err := decodeStrictJSONObject(paramsJSON, &raw); err != nil {
		return parsedDerivedImage{}, err
	}
	if raw.Azimuth == nil || raw.Elevation == nil || raw.Distance == nil || raw.ExtraPrompt == nil ||
		raw.ProviderID == nil || raw.ProviderName == nil || raw.ModelID == nil ||
		raw.ModelDisplayName == nil || raw.Resolution == nil || raw.SourceWidth == nil || raw.SourceHeight == nil {
		return parsedDerivedImage{}, platform.NewAppError("invalid_derivation_params", nil)
	}
	if strings.TrimSpace(*raw.ProviderID) == "" || strings.TrimSpace(*raw.ProviderName) == "" ||
		strings.TrimSpace(*raw.ModelID) == "" || strings.TrimSpace(*raw.ModelDisplayName) == "" ||
		!generation.IsValidImageAngleResolution(*raw.Resolution) ||
		*raw.SourceWidth < 1 || *raw.SourceHeight < 1 {
		return parsedDerivedImage{}, platform.NewAppError("invalid_derivation_params", nil)
	}
	if err := generation.ValidateImageAngleParams(*raw.Azimuth, *raw.Elevation, *raw.Distance, *raw.ExtraPrompt); err != nil {
		return parsedDerivedImage{}, err
	}
	params := ImageAngleParams{
		Azimuth:          *raw.Azimuth,
		Elevation:        *raw.Elevation,
		Distance:         *raw.Distance,
		ExtraPrompt:      generation.NormalizeImageAngleExtraPrompt(*raw.ExtraPrompt),
		ProviderID:       *raw.ProviderID,
		ProviderName:     *raw.ProviderName,
		ModelID:          *raw.ModelID,
		ModelDisplayName: *raw.ModelDisplayName,
		Resolution:       *raw.Resolution,
		SourceWidth:      *raw.SourceWidth,
		SourceHeight:     *raw.SourceHeight,
	}
	canonical, err := json.Marshal(params)
	if err != nil {
		return parsedDerivedImage{}, fmt.Errorf("node: encode image angle params: %w", err)
	}
	return parsedDerivedImage{
		sourceWidth:                params.SourceWidth,
		sourceHeight:               params.SourceHeight,
		allowAnyDecodedImageOutput: true,
		canonicalParams:            string(canonical),
		archiveSuffix:              "-angle",
		formatNodeName:             locales.NodeAngleName,
	}, nil
}

func parseImageInpaintParams(paramsJSON string) (parsedDerivedImage, error) {
	var raw struct {
		Prompt           *string `json:"prompt"`
		ProviderID       *string `json:"provider_id"`
		ProviderName     *string `json:"provider_name"`
		ModelID          *string `json:"model_id"`
		ModelDisplayName *string `json:"model_display_name"`
		Resolution       *string `json:"resolution"`
		SourceWidth      *int    `json:"source_width"`
		SourceHeight     *int    `json:"source_height"`
		MaskBounds       *struct {
			X      *int `json:"x"`
			Y      *int `json:"y"`
			Width  *int `json:"width"`
			Height *int `json:"height"`
		} `json:"mask_bounds"`
		MaskCoverage *float64 `json:"mask_coverage"`
	}
	if err := decodeStrictJSONObject(paramsJSON, &raw); err != nil {
		return parsedDerivedImage{}, err
	}
	if raw.Prompt == nil || raw.ProviderID == nil || raw.ProviderName == nil ||
		raw.ModelID == nil || raw.ModelDisplayName == nil || raw.Resolution == nil ||
		raw.SourceWidth == nil || raw.SourceHeight == nil ||
		raw.MaskBounds == nil || raw.MaskCoverage == nil ||
		raw.MaskBounds.X == nil || raw.MaskBounds.Y == nil ||
		raw.MaskBounds.Width == nil || raw.MaskBounds.Height == nil {
		return parsedDerivedImage{}, platform.NewAppError("invalid_derivation_params", nil)
	}
	params := ImageInpaintParams{
		Prompt:           strings.TrimSpace(*raw.Prompt),
		ProviderID:       strings.TrimSpace(*raw.ProviderID),
		ProviderName:     strings.TrimSpace(*raw.ProviderName),
		ModelID:          strings.TrimSpace(*raw.ModelID),
		ModelDisplayName: strings.TrimSpace(*raw.ModelDisplayName),
		Resolution:       *raw.Resolution,
		SourceWidth:      *raw.SourceWidth,
		SourceHeight:     *raw.SourceHeight,
		MaskBounds: ImageInpaintMaskBounds{
			X:      *raw.MaskBounds.X,
			Y:      *raw.MaskBounds.Y,
			Width:  *raw.MaskBounds.Width,
			Height: *raw.MaskBounds.Height,
		},
		MaskCoverage: *raw.MaskCoverage,
	}
	if params.Prompt == "" || utf8.RuneCountInString(params.Prompt) > generation.ImageInpaintMaxPromptRunes ||
		params.ProviderID == "" || params.ProviderName == "" ||
		params.ModelID == "" || params.ModelDisplayName == "" ||
		!generation.IsValidImageInpaintResolution(params.Resolution) ||
		params.SourceWidth < 1 || params.SourceHeight < 1 ||
		params.MaskBounds.X < 0 || params.MaskBounds.Y < 0 ||
		params.MaskBounds.Width < 1 || params.MaskBounds.Height < 1 ||
		params.MaskBounds.X > params.SourceWidth || params.MaskBounds.Width > params.SourceWidth-params.MaskBounds.X ||
		params.MaskBounds.Y > params.SourceHeight || params.MaskBounds.Height > params.SourceHeight-params.MaskBounds.Y ||
		math.IsNaN(params.MaskCoverage) || math.IsInf(params.MaskCoverage, 0) ||
		params.MaskCoverage <= 0 || params.MaskCoverage > 1 {
		return parsedDerivedImage{}, platform.NewAppError("invalid_derivation_params", nil)
	}
	canonical, err := json.Marshal(params)
	if err != nil {
		return parsedDerivedImage{}, fmt.Errorf("node: encode inpaint params: %w", err)
	}
	return parsedDerivedImage{
		sourceWidth:          params.SourceWidth,
		sourceHeight:         params.SourceHeight,
		expectedOutputWidth:  params.SourceWidth,
		expectedOutputHeight: params.SourceHeight,
		canonicalParams:      string(canonical),
		archiveSuffix:        "-inpaint",
		formatNodeName:       locales.NodeInpaintName,
	}, nil
}

func validateDerivedImageOutputMIME(operation, sourceMIME, outputMIME string) error {
	switch sourceMIME {
	case "image/jpeg":
		wantMIME := "image/jpeg"
		if operation == DerivationOpImageInpaint {
			wantMIME = "image/png"
		}
		if outputMIME != wantMIME {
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

func (service *Service) jpegEXIFSwapsDimensions(ctx context.Context, sourceAsset asset.Asset) (bool, error) {
	if sourceAsset.MIMEType != "image/jpeg" || sourceAsset.BlobID == "" {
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

// 局部重绘对 EXIF Orientation 5..8 仅接受旋转后显示尺寸，拒绝未旋转编码尺寸
func (service *Service) sourceDimensionsMatchStrictEXIF(
	ctx context.Context,
	sourceAsset asset.Asset,
	sourceWidth, sourceHeight int,
) (bool, error) {
	swapped, err := service.jpegEXIFSwapsDimensions(ctx, sourceAsset)
	if err != nil {
		return false, err
	}
	if swapped {
		return sourceWidth == sourceAsset.Height && sourceHeight == sourceAsset.Width, nil
	}
	return sourceWidth == sourceAsset.Width && sourceHeight == sourceAsset.Height, nil
}

// VerifyDerivedImageSource 只读校验衍生图片操作所需的源节点与源素材归属及类型，豁免任务锁并兼容历史版本与并发覆盖
func (service *Service) VerifyDerivedImageSource(
	ctx context.Context,
	projectID, sourceNodeID, sourceAssetID string,
) (VerifiedDerivedImageSource, error) {
	rows, err := service.store.Query(ctx,
		`SELECT project_id,type,name,COALESCE(current_asset_id,'') FROM nodes WHERE id=?`, sourceNodeID)
	if err != nil {
		return VerifiedDerivedImageSource{}, err
	}
	if len(rows.Values) == 0 {
		return VerifiedDerivedImageSource{}, platform.NewAppError("source_node_not_found", nil)
	}
	row := rows.Values[0]
	nodeProjectID, projectOK := row[0].(string)
	nodeType, typeOK := row[1].(string)
	sourceName, nameOK := row[2].(string)
	sourceCurrentAssetID, assetOK := row[3].(string)
	if !projectOK || !typeOK || !nameOK || !assetOK {
		return VerifiedDerivedImageSource{}, fmt.Errorf("node: stored source node has unexpected column types")
	}
	if nodeProjectID != projectID {
		return VerifiedDerivedImageSource{}, platform.NewAppError("node_wrong_project", nil)
	}
	if nodeType != "image" {
		return VerifiedDerivedImageSource{}, platform.NewAppError("source_node_kind_mismatch", nil)
	}
	sourceAsset, err := service.assets.GetAsset(ctx, sourceAssetID)
	if err != nil {
		return VerifiedDerivedImageSource{}, err
	}
	if !assetReady(sourceAsset) {
		return VerifiedDerivedImageSource{}, ErrAssetNotReady
	}
	if sourceAsset.ProjectID != projectID || sourceAsset.Kind != "image" {
		return VerifiedDerivedImageSource{}, platform.NewAppError("node_asset_kind_incompatible", nil)
	}
	return VerifiedDerivedImageSource{
		SourceName:           sourceName,
		SourceCurrentAssetID: sourceCurrentAssetID,
		SourceAsset:          sourceAsset,
	}, nil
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
	verified, err := service.VerifyDerivedImageSource(ctx, projectID, sourceNodeID, sourceAssetID)
	if err != nil {
		return PreparedDerivedImageNode{}, err
	}
	sourceAsset := verified.SourceAsset
	if !parsed.allowAnyDecodedImageOutput {
		if err := validateDerivedImageOutputMIME(operation, sourceAsset.MIMEType, media.prepared.Asset.MIMEType); err != nil {
			return PreparedDerivedImageNode{}, err
		}
	}
	var sourceDimsOK bool
	switch operation {
	case DerivationOpImageCrop, DerivationOpImageAnnotate, DerivationOpImageAngle:
		sourceDimsOK, err = service.sourceDimensionsMatch(ctx, sourceAsset, parsed.sourceWidth, parsed.sourceHeight)
	case DerivationOpImageInpaint:
		sourceDimsOK, err = service.sourceDimensionsMatchStrictEXIF(ctx, sourceAsset, parsed.sourceWidth, parsed.sourceHeight)
	default:
		return PreparedDerivedImageNode{}, platform.NewAppError("unsupported_derivation_operation", nil)
	}
	if err != nil {
		return PreparedDerivedImageNode{}, err
	}
	if !sourceDimsOK ||
		(!parsed.allowAnyDecodedImageOutput &&
			(parsed.expectedOutputWidth != media.prepared.Asset.Width || parsed.expectedOutputHeight != media.prepared.Asset.Height)) {
		return PreparedDerivedImageNode{}, platform.NewAppError("invalid_derivation_params", nil)
	}

	archiveName := archiveAssetStem(verified.SourceName, "image") + parsed.archiveSuffix + filepath.Ext(media.prepared.Blob.RelativePath)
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

	baseName := strings.TrimSpace(verified.SourceName)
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
		CurrentAssetID: verified.SourceCurrentAssetID,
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
