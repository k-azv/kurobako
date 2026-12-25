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
	DerivationOpImageCrop         = "image_crop"
	DerivationOpImageAnnotate     = "image_annotate"
	DerivationOpImageInpaint      = "image_inpaint"
	DerivationOpImageAngle        = "image_angle"
	DerivationOpVideoExtractFrame = "video_extract_frame"
	DerivationOpVideoTrim         = "video_trim"
	DerivationOpAudioFade         = "audio_fade"
	DerivationOpVideoSpeed        = "video_speed"
	DerivationOpVideoMuxAudio     = "video_mux_audio"
	DerivationOpVideoOverlayText  = "video_overlay_text"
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

type VideoExtractFrameParams struct {
	Mode         string `json:"mode"`
	TimestampMS  int64  `json:"timestamp_ms"`
	DurationMS   int64  `json:"duration_ms"`
	SourceWidth  int    `json:"source_width"`
	SourceHeight int    `json:"source_height"`
	OutputWidth  int    `json:"output_width"`
	OutputHeight int    `json:"output_height"`
}

type VerifiedDerivedSource struct {
	SourceName           string
	SourceCurrentAssetID string
	SourceAsset          asset.Asset
}

type VerifiedDerivedImageSource = VerifiedDerivedSource
type VerifiedDerivedVideoSource = VerifiedDerivedSource
type VerifiedDerivedAudioSource = VerifiedDerivedSource

type PreparedVideoFrame struct {
	*PreparedNodeMedia
	Params VideoExtractFrameParams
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

type DerivedMediaNodeRequest struct {
	ProjectID      string
	SourceNodeID   string
	SourceNodeName string
	OutputKind     string
	Operation      string
	ParamsJSON     string
	Inputs         []asset.AssetDerivationInput
	ArchiveSuffix  string
	Prepared       *asset.PreparedMedia
}

type PreparedDerivedMediaNode struct {
	Node            Node
	SourceNodeID    string
	SourceConnected bool
	Statements      []sqlite.Statement
}

func ValidateDerivedImageOperation(operation, paramsJSON string) error {
	switch operation {
	case DerivationOpVideoExtractFrame:
		_, err := parseVideoExtractFrameParams(paramsJSON)
		return err
	case DerivationOpImageCrop, DerivationOpImageAnnotate, DerivationOpImageAngle, DerivationOpImageInpaint:
		_, err := parseDerivedImageParams(operation, paramsJSON)
		return err
	default:
		return platform.NewAppError("unsupported_derivation_operation", nil)
	}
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

func validVideoFrameMode(mode string) bool {
	switch asset.VideoFrameMode(mode) {
	case asset.VideoFrameModeFirst, asset.VideoFrameModeCurrent, asset.VideoFrameModeLast:
		return true
	default:
		return false
	}
}

func validateVideoExtractFrameParamsValues(params VideoExtractFrameParams) error {
	if !validVideoFrameMode(params.Mode) ||
		params.DurationMS < 1 ||
		params.TimestampMS < 0 || params.TimestampMS > params.DurationMS ||
		(asset.VideoFrameMode(params.Mode) == asset.VideoFrameModeFirst && params.TimestampMS != 0) ||
		params.SourceWidth < 1 || params.SourceHeight < 1 ||
		params.OutputWidth < 1 || params.OutputHeight < 1 {
		return platform.NewAppError("invalid_derivation_params", nil)
	}
	return nil
}

func validateVideoExtractFrameParams(
	params VideoExtractFrameParams,
	sourceAsset asset.Asset,
	outputAsset asset.Asset,
) error {
	if err := validateVideoExtractFrameParamsValues(params); err != nil {
		return err
	}
	if params.DurationMS != sourceAsset.DurationMS ||
		params.SourceWidth != sourceAsset.Width || params.SourceHeight != sourceAsset.Height ||
		params.OutputWidth != outputAsset.Width || params.OutputHeight != outputAsset.Height {
		return platform.NewAppError("invalid_derivation_params", nil)
	}
	return nil
}

func parseVideoExtractFrameParams(paramsJSON string) (VideoExtractFrameParams, error) {
	var raw struct {
		Mode         *string `json:"mode"`
		TimestampMS  *int64  `json:"timestamp_ms"`
		DurationMS   *int64  `json:"duration_ms"`
		SourceWidth  *int    `json:"source_width"`
		SourceHeight *int    `json:"source_height"`
		OutputWidth  *int    `json:"output_width"`
		OutputHeight *int    `json:"output_height"`
	}
	if err := decodeStrictJSONObject(paramsJSON, &raw); err != nil {
		return VideoExtractFrameParams{}, err
	}
	if raw.Mode == nil || raw.TimestampMS == nil || raw.DurationMS == nil ||
		raw.SourceWidth == nil || raw.SourceHeight == nil ||
		raw.OutputWidth == nil || raw.OutputHeight == nil {
		return VideoExtractFrameParams{}, platform.NewAppError("invalid_derivation_params", nil)
	}
	params := VideoExtractFrameParams{
		Mode:         *raw.Mode,
		TimestampMS:  *raw.TimestampMS,
		DurationMS:   *raw.DurationMS,
		SourceWidth:  *raw.SourceWidth,
		SourceHeight: *raw.SourceHeight,
		OutputWidth:  *raw.OutputWidth,
		OutputHeight: *raw.OutputHeight,
	}
	if err := validateVideoExtractFrameParamsValues(params); err != nil {
		return VideoExtractFrameParams{}, err
	}
	return params, nil
}

func formatVideoFrameArchiveTimestamp(timestampMS int64) string {
	return fmt.Sprintf("%02dm%02ds%03dms", timestampMS/60000, (timestampMS/1000)%60, timestampMS%1000)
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

type loadedDerivedSourceNode struct {
	projectID      string
	nodeType       string
	name           string
	currentAssetID string
}

func (service *Service) loadDerivedSourceNode(
	ctx context.Context,
	sourceNodeID string,
) (loadedDerivedSourceNode, bool, error) {
	rows, err := service.store.Query(ctx,
		`SELECT project_id,type,name,COALESCE(current_asset_id,'') FROM nodes WHERE id=?`, sourceNodeID)
	if err != nil {
		return loadedDerivedSourceNode{}, false, err
	}
	if len(rows.Values) == 0 {
		return loadedDerivedSourceNode{}, false, nil
	}
	row := rows.Values[0]
	nodeProjectID, projectOK := row[0].(string)
	actualNodeType, typeOK := row[1].(string)
	sourceName, nameOK := row[2].(string)
	sourceCurrentAssetID, assetOK := row[3].(string)
	if !projectOK || !typeOK || !nameOK || !assetOK {
		return loadedDerivedSourceNode{}, false, fmt.Errorf("node: stored source node has unexpected column types")
	}
	return loadedDerivedSourceNode{
		projectID:      nodeProjectID,
		nodeType:       actualNodeType,
		name:           sourceName,
		currentAssetID: sourceCurrentAssetID,
	}, true, nil
}

// 只读校验衍生操作的源节点与源素材归属及类型，豁免任务锁且不要求源素材仍为 current_asset_id
func (service *Service) verifyDerivedSource(
	ctx context.Context,
	projectID, sourceNodeID, sourceAssetID, nodeType, assetKind string,
) (VerifiedDerivedSource, error) {
	sourceNode, found, err := service.loadDerivedSourceNode(ctx, sourceNodeID)
	if err != nil {
		return VerifiedDerivedSource{}, err
	}
	if !found {
		return VerifiedDerivedSource{}, platform.NewAppError("source_node_not_found", nil)
	}
	if sourceNode.projectID != projectID {
		return VerifiedDerivedSource{}, platform.NewAppError("node_wrong_project", nil)
	}
	if sourceNode.nodeType != nodeType {
		return VerifiedDerivedSource{}, platform.NewAppError("source_node_kind_mismatch", nil)
	}
	sourceAsset, err := service.assets.GetAsset(ctx, sourceAssetID)
	if err != nil {
		return VerifiedDerivedSource{}, err
	}
	if !assetReady(sourceAsset) {
		return VerifiedDerivedSource{}, ErrAssetNotReady
	}
	if sourceAsset.ProjectID != projectID || sourceAsset.Kind != assetKind {
		return VerifiedDerivedSource{}, platform.NewAppError("node_asset_kind_incompatible", nil)
	}
	return VerifiedDerivedSource{
		SourceName:           sourceNode.name,
		SourceCurrentAssetID: sourceNode.currentAssetID,
		SourceAsset:          sourceAsset,
	}, nil
}

// VerifyDerivedImageSource 只读校验衍生图片操作所需的源节点与源素材归属及类型，豁免任务锁并兼容历史版本与并发覆盖
func (service *Service) VerifyDerivedImageSource(
	ctx context.Context,
	projectID, sourceNodeID, sourceAssetID string,
) (VerifiedDerivedImageSource, error) {
	return service.verifyDerivedSource(ctx, projectID, sourceNodeID, sourceAssetID, "image", "image")
}

// VerifyDerivedVideoSource 只读校验衍生视频操作所需的源节点与源素材归属及类型，豁免任务锁并兼容历史版本与并发覆盖
func (service *Service) VerifyDerivedVideoSource(
	ctx context.Context,
	projectID, sourceNodeID, sourceAssetID string,
) (VerifiedDerivedVideoSource, error) {
	return service.verifyDerivedSource(ctx, projectID, sourceNodeID, sourceAssetID, "video", "video")
}

// VerifyDerivedAudioSource 只读校验衍生音频操作所需的源节点与源素材归属及类型，豁免任务锁并兼容历史版本与并发覆盖
func (service *Service) VerifyDerivedAudioSource(
	ctx context.Context,
	projectID, sourceNodeID, sourceAssetID string,
) (VerifiedDerivedAudioSource, error) {
	return service.verifyDerivedSource(ctx, projectID, sourceNodeID, sourceAssetID, "audio", "audio")
}

// PrepareVideoFrameMedia 在写锁外校验源视频、同步抽取单帧并准备未提交 PNG 媒体与唯一 VideoExtractFrameParams
func (service *Service) PrepareVideoFrameMedia(
	ctx context.Context,
	projectID, sourceNodeID, sourceAssetID, mode string,
	timestampMS int64,
) (*PreparedVideoFrame, error) {
	if !validVideoFrameMode(mode) {
		return nil, platform.NewAppError("invalid_video_frame_mode", nil)
	}
	if timestampMS < 0 {
		return nil, platform.NewAppError("invalid_video_frame_timestamp", nil)
	}
	verified, err := service.VerifyDerivedVideoSource(ctx, projectID, sourceNodeID, sourceAssetID)
	if err != nil {
		return nil, err
	}
	sourceAsset := verified.SourceAsset
	preparedMedia, extracted, err := service.assets.PrepareVideoFrameMedia(
		ctx, projectID, sourceAsset.BlobID, asset.VideoFrameMode(mode), timestampMS, sourceAsset.DurationMS,
	)
	if err != nil {
		return nil, err
	}
	nodeMedia, err := admitPreparedNodeMedia(preparedMedia)
	if err != nil {
		return nil, err
	}
	prepared := &PreparedVideoFrame{PreparedNodeMedia: nodeMedia}
	if preparedMedia.Asset.MIMEType != "image/png" {
		prepared.Release()
		return nil, platform.NewAppError("derivation_output_format_mismatch", nil)
	}
	params := VideoExtractFrameParams{
		Mode:         mode,
		TimestampMS:  extracted.TimestampMS,
		DurationMS:   sourceAsset.DurationMS,
		SourceWidth:  sourceAsset.Width,
		SourceHeight: sourceAsset.Height,
		OutputWidth:  preparedMedia.Asset.Width,
		OutputHeight: preparedMedia.Asset.Height,
	}
	if err := validateVideoExtractFrameParams(params, sourceAsset, preparedMedia.Asset); err != nil {
		prepared.Release()
		return nil, err
	}
	prepared.Params = params
	return prepared, nil
}

type derivedImageNodeAssembly struct {
	projectID            string
	sourceNodeID         string
	sourceType           string
	sourceName           string
	sourceCurrentAssetID string
	sourceAsset          asset.Asset
	media                *PreparedNodeMedia
	archiveStemKind      string
	archiveSuffix        string
	operation            string
	paramsJSON           string
	formatNodeName       func(string) string
}

type derivedNodeAssembly struct {
	projectID            string
	outputKind           string
	sourceNodeID         string
	sourceConnected      bool
	sourceType           string
	sourceCurrentAssetID string
	baseName             string
	archiveStemKind      string
	archiveSuffix        string
	operation            string
	paramsJSON           string
	inputs               []asset.AssetDerivationInput
	preferredNodeName    string
	prepared             *asset.PreparedMedia
}

func (service *Service) assembleDerivedNodeStatements(
	ctx context.Context,
	input derivedNodeAssembly,
) (PreparedDerivedMediaNode, error) {
	archiveName := archiveAssetStem(input.baseName, input.archiveStemKind) +
		input.archiveSuffix + filepath.Ext(input.prepared.Blob.RelativePath)
	input.prepared.SetAssetName(archiveName)
	assetRecord := input.prepared.Asset
	assetRecord.HasDerivation = true
	assetRecord.HasMetadata = false

	derivationStatements, err := service.assets.PreparedAssetDerivationStatements(ctx, assetRecord, asset.AssetDerivation{
		AssetID:    assetRecord.ID,
		ProjectID:  input.projectID,
		Operation:  input.operation,
		ParamsJSON: input.paramsJSON,
		Inputs:     slices.Clone(input.inputs),
	})
	if err != nil {
		return PreparedDerivedMediaNode{}, err
	}

	name, err := service.allocateAutomaticNodeName(ctx, input.projectID, input.outputKind, input.preferredNodeName, "")
	if err != nil {
		return PreparedDerivedMediaNode{}, err
	}

	created := NewNode(input.projectID, input.outputKind)
	created.Name = name
	created.NameIsAuto = true
	created.CurrentAssetID = assetRecord.ID
	created.TypeLocked = true
	created.Media = service.assets.Preview(assetRecord)
	if input.sourceConnected {
		created.NodeReferences = []NodeReference{{
			SourceNodeID:   input.sourceNodeID,
			SourceType:     input.sourceType,
			CurrentAssetID: input.sourceCurrentAssetID,
		}}
		configView := service.buildInitialConfigWithReferences(ctx, input.outputKind, []string{input.sourceNodeID}, []string{input.sourceType})
		created.Config = &configView
	} else {
		configView := service.buildInitialConfigWithReferences(ctx, input.outputKind, nil, nil)
		created.Config = &configView
	}

	nodeStatements, err := service.CreateNodeStatements(created)
	if err != nil {
		return PreparedDerivedMediaNode{}, err
	}
	extra := 0
	if input.sourceConnected {
		extra = 1
	}
	statements := make([]sqlite.Statement, 0, len(input.prepared.Statements)+len(derivationStatements)+len(nodeStatements)+extra)
	statements = append(statements, slices.Clone(input.prepared.Statements)...)
	statements = append(statements, derivationStatements...)
	statements = append(statements, nodeStatements...)
	if input.sourceConnected {
		statements = append(statements, sqlite.Statement{
			SQL:  "INSERT INTO node_references(source_node_id,target_node_id) VALUES(?,?)",
			Args: []any{input.sourceNodeID, created.ID},
		})
	}
	return PreparedDerivedMediaNode{
		Node:            created,
		SourceNodeID:    input.sourceNodeID,
		SourceConnected: input.sourceConnected,
		Statements:      statements,
	}, nil
}

func resolveDerivedMediaNodeName(operation, baseName, paramsJSON string) string {
	switch operation {
	case DerivationOpVideoTrim:
		return locales.NodeVideoTrimName(baseName)
	case DerivationOpAudioFade:
		return locales.NodeAudioFadeName(baseName)
	case DerivationOpVideoSpeed:
		var payload struct {
			Mode string `json:"mode"`
		}
		_ = json.Unmarshal([]byte(paramsJSON), &payload)
		switch payload.Mode {
		case "reverse":
			return locales.NodeVideoReverseName(baseName)
		case "ping_pong":
			return locales.NodeVideoPingPongName(baseName)
		default:
			return locales.NodeVideoSpeedName(baseName)
		}
	case DerivationOpVideoMuxAudio:
		return locales.NodeVideoMuxAudioName(baseName)
	case DerivationOpVideoOverlayText:
		return locales.NodeVideoOverlayTextName(baseName)
	default:
		return ""
	}
}

// PrepareDerivedMediaNodeStatements 须在调用方 Store.WithWrite 内执行；
// 仅校验通用类型、就绪状态、JSON 与外键归属，不重复校验具体转码工具的业务参数；
// 豁免源节点任务锁且兼容历史版本源素材，源节点中途已删时保留全部衍生输入但不建立引用边
func (service *Service) PrepareDerivedMediaNodeStatements(
	ctx context.Context,
	req DerivedMediaNodeRequest,
) (PreparedDerivedMediaNode, error) {
	if req.ProjectID == "" {
		return PreparedDerivedMediaNode{}, platform.NewAppError("project_id_required", nil)
	}
	if req.Operation == "" {
		return PreparedDerivedMediaNode{}, platform.NewAppError("unsupported_derivation_operation", nil)
	}
	rule, known := rules[req.OutputKind]
	if req.Prepared == nil || req.OutputKind == "text" || !known || rule.ContentKind != req.OutputKind ||
		req.Prepared.Asset.ProjectID != req.ProjectID || req.Prepared.Asset.Kind != req.OutputKind {
		return PreparedDerivedMediaNode{}, platform.NewAppError("node_asset_kind_incompatible", nil)
	}
	if len(req.Inputs) == 0 {
		return PreparedDerivedMediaNode{}, platform.NewAppError("invalid_derivation_params", nil)
	}
	for _, input := range req.Inputs {
		if input.InputAssetID == "" {
			continue
		}
		inputAsset, err := service.assets.GetAsset(ctx, input.InputAssetID)
		if err != nil {
			return PreparedDerivedMediaNode{}, err
		}
		if !assetReady(inputAsset) {
			return PreparedDerivedMediaNode{}, ErrAssetNotReady
		}
	}

	var (
		sourceConnected      bool
		sourceType           string
		liveSourceName       string
		sourceCurrentAssetID string
	)
	if req.SourceNodeID != "" {
		sourceNode, found, err := service.loadDerivedSourceNode(ctx, req.SourceNodeID)
		if err != nil {
			return PreparedDerivedMediaNode{}, err
		}
		if found {
			if sourceNode.projectID != req.ProjectID {
				return PreparedDerivedMediaNode{}, platform.NewAppError("node_wrong_project", nil)
			}
			sourceConnected = true
			sourceType = sourceNode.nodeType
			liveSourceName = sourceNode.name
			sourceCurrentAssetID = sourceNode.currentAssetID
		}
	}

	stemKind := req.OutputKind
	if sourceConnected && sourceType != "" {
		stemKind = sourceType
	} else if req.Inputs[0].Kind != "" {
		stemKind = req.Inputs[0].Kind
	}
	baseName := strings.TrimSpace(liveSourceName)
	if baseName == "" {
		baseName = strings.TrimSpace(req.SourceNodeName)
	}
	if baseName == "" {
		baseName = nodeKindNamePrefix(stemKind)
	}

	return service.assembleDerivedNodeStatements(ctx, derivedNodeAssembly{
		projectID:            req.ProjectID,
		outputKind:           req.OutputKind,
		sourceNodeID:         req.SourceNodeID,
		sourceConnected:      sourceConnected,
		sourceType:           sourceType,
		sourceCurrentAssetID: sourceCurrentAssetID,
		baseName:             baseName,
		archiveStemKind:      stemKind,
		archiveSuffix:        req.ArchiveSuffix,
		operation:            req.Operation,
		paramsJSON:           req.ParamsJSON,
		inputs:               req.Inputs,
		preferredNodeName:    resolveDerivedMediaNodeName(req.Operation, baseName, req.ParamsJSON),
		prepared:             req.Prepared,
	})
}

func (service *Service) assembleDerivedImageNodeStatements(
	ctx context.Context,
	input derivedImageNodeAssembly,
) (PreparedDerivedImageNode, error) {
	if input.media == nil || input.media.prepared == nil {
		return PreparedDerivedImageNode{}, platform.NewAppError("node_asset_kind_incompatible", nil)
	}
	if input.media.prepared.Asset.ProjectID != input.projectID || input.media.prepared.Asset.Kind != "image" {
		return PreparedDerivedImageNode{}, platform.NewAppError("node_asset_kind_incompatible", nil)
	}
	baseName := strings.TrimSpace(input.sourceName)
	if baseName == "" {
		baseName = nodeKindNamePrefix(input.archiveStemKind)
	}
	assembled, err := service.assembleDerivedNodeStatements(ctx, derivedNodeAssembly{
		projectID:            input.projectID,
		outputKind:           "image",
		sourceNodeID:         input.sourceNodeID,
		sourceConnected:      true,
		sourceType:           input.sourceType,
		sourceCurrentAssetID: input.sourceCurrentAssetID,
		baseName:             baseName,
		archiveStemKind:      input.archiveStemKind,
		archiveSuffix:        input.archiveSuffix,
		operation:            input.operation,
		paramsJSON:           input.paramsJSON,
		inputs: []asset.AssetDerivationInput{{
			SlotIndex:    0,
			Role:         "source",
			Kind:         input.sourceType,
			Name:         input.sourceAsset.Name,
			InputAssetID: input.sourceAsset.ID,
			InputBlobID:  input.sourceAsset.BlobID,
		}},
		preferredNodeName: input.formatNodeName(baseName),
		prepared:          input.media.prepared,
	})
	if err != nil {
		return PreparedDerivedImageNode{}, err
	}
	return PreparedDerivedImageNode{
		Node:         assembled.Node,
		SourceNodeID: assembled.SourceNodeID,
		Statements:   assembled.Statements,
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
	return service.assembleDerivedImageNodeStatements(ctx, derivedImageNodeAssembly{
		projectID:            projectID,
		sourceNodeID:         sourceNodeID,
		sourceType:           "image",
		sourceName:           verified.SourceName,
		sourceCurrentAssetID: verified.SourceCurrentAssetID,
		sourceAsset:          sourceAsset,
		media:                media,
		archiveStemKind:      "image",
		archiveSuffix:        parsed.archiveSuffix,
		operation:            operation,
		paramsJSON:           parsed.canonicalParams,
		formatNodeName:       parsed.formatNodeName,
	})
}

// PrepareVideoFrameNodeStatements 须在调用方 Store.WithWrite 内执行；
// 只读源节点与源素材（不检任务锁且不要求源素材仍为 current_asset_id），返回满足外键顺序的建节点、衍生来源与引用边语句
func (service *Service) PrepareVideoFrameNodeStatements(
	ctx context.Context,
	projectID, sourceNodeID, sourceAssetID string,
	prepared *PreparedVideoFrame,
) (PreparedDerivedImageNode, error) {
	if prepared == nil || prepared.PreparedNodeMedia == nil || prepared.PreparedNodeMedia.prepared == nil {
		return PreparedDerivedImageNode{}, platform.NewAppError("node_asset_kind_incompatible", nil)
	}
	media := prepared.PreparedNodeMedia
	if media.prepared.Asset.ProjectID != projectID || media.prepared.Asset.Kind != "image" {
		return PreparedDerivedImageNode{}, platform.NewAppError("node_asset_kind_incompatible", nil)
	}
	verified, err := service.VerifyDerivedVideoSource(ctx, projectID, sourceNodeID, sourceAssetID)
	if err != nil {
		return PreparedDerivedImageNode{}, err
	}
	if media.prepared.Asset.MIMEType != "image/png" {
		return PreparedDerivedImageNode{}, platform.NewAppError("derivation_output_format_mismatch", nil)
	}
	if err := validateVideoExtractFrameParams(prepared.Params, verified.SourceAsset, media.prepared.Asset); err != nil {
		return PreparedDerivedImageNode{}, err
	}
	var (
		archiveSuffix  string
		formatNodeName func(string) string
	)
	switch asset.VideoFrameMode(prepared.Params.Mode) {
	case asset.VideoFrameModeFirst:
		archiveSuffix, formatNodeName = "-frame-first", locales.NodeFirstFrameName
	case asset.VideoFrameModeLast:
		archiveSuffix, formatNodeName = "-frame-last", locales.NodeLastFrameName
	case asset.VideoFrameModeCurrent:
		archiveSuffix = "-frame-" + formatVideoFrameArchiveTimestamp(prepared.Params.TimestampMS)
		formatNodeName = locales.NodeFrameName
	default:
		return PreparedDerivedImageNode{}, platform.NewAppError("invalid_derivation_params", nil)
	}
	paramsJSON, err := json.Marshal(prepared.Params)
	if err != nil {
		return PreparedDerivedImageNode{}, fmt.Errorf("node: encode video frame params: %w", err)
	}
	return service.assembleDerivedImageNodeStatements(ctx, derivedImageNodeAssembly{
		projectID:            projectID,
		sourceNodeID:         sourceNodeID,
		sourceType:           "video",
		sourceName:           verified.SourceName,
		sourceCurrentAssetID: verified.SourceCurrentAssetID,
		sourceAsset:          verified.SourceAsset,
		media:                media,
		archiveStemKind:      "video",
		archiveSuffix:        archiveSuffix,
		operation:            DerivationOpVideoExtractFrame,
		paramsJSON:           string(paramsJSON),
		formatNodeName:       formatNodeName,
	})
}
