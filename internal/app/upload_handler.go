package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"strconv"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/undo"
)

const (
	maxImageInpaintUploadBytes int64 = 132 << 20
	maxInpaintFormFieldBytes   int64 = 64 << 10
	maxImageAngleRequestBytes        = 64 << 10
)

func newMediaUploadHandler(
	assets *asset.Service, nodes *node.Service, projects *project.Service,
	undoService *undo.Service, catalog *generation.Service,
) http.Handler {
	assetUpload := asset.MediaUploadHandler(assets)
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		query := request.URL.Query()
		switch request.URL.Path {
		case "/upload":
			assetUpload.ServeHTTP(response, request)
		case "/upload/pending":
			assetID := query.Get("asset_id")
			if assetID == "" {
				writeUploadError(response, platform.NewAppError("asset_id_required", nil))
				return
			}
			value, err := assets.CompletePendingUpload(
				request.Context(), assetID, query.Get("name"), request.Header.Get("Content-Type"), request.Body)
			if err != nil {
				writeUploadError(response, err)
				return
			}
			writeUploadJSON(response, value)
		case "/upload/canvas-node":
			projectID := query.Get("project_id")
			if projectID == "" {
				writeUploadError(response, platform.NewAppError("project_id_required", nil))
				return
			}
			positionX, err := parseUploadCoordinate(query.Get("x"))
			if err != nil {
				writeUploadError(response, err)
				return
			}
			positionY, err := parseUploadCoordinate(query.Get("y"))
			if err != nil {
				writeUploadError(response, err)
				return
			}
			var value project.CanvasNode
			if undoService != nil {
				value, err = undoService.CreateCanvasNodeFromMediaReader(
					request.Context(), projectID, query.Get("name"),
					request.Header.Get("Content-Type"), request.Body, positionX, positionY)
			} else {
				value, err = projects.CreateCanvasNodeFromMediaReader(
					request.Context(), projectID, query.Get("name"),
					request.Header.Get("Content-Type"), request.Body, positionX, positionY)
			}
			if err != nil {
				writeUploadError(response, err)
				return
			}
			writeUploadJSON(response, value)
		case "/upload/derived-image-node":
			operation := query.Get("operation")
			if operation != node.DerivationOpImageCrop && operation != node.DerivationOpImageAnnotate &&
				operation != node.DerivationOpImageInpaint {
				writeUploadError(response, platform.NewAppError("unsupported_derivation_operation", nil))
				return
			}
			projectID := query.Get("project_id")
			if projectID == "" {
				writeUploadError(response, platform.NewAppError("project_id_required", nil))
				return
			}
			sourceNodeID := query.Get("source_node_id")
			if sourceNodeID == "" {
				writeUploadError(response, platform.NewAppError("source_node_id_required", nil))
				return
			}
			sourceAssetID := query.Get("source_asset_id")
			if sourceAssetID == "" {
				writeUploadError(response, platform.NewAppError("asset_id_required", nil))
				return
			}
			positionX, err := parseUploadCoordinate(query.Get("x"))
			if err != nil {
				writeUploadError(response, err)
				return
			}
			positionY, err := parseUploadCoordinate(query.Get("y"))
			if err != nil {
				writeUploadError(response, err)
				return
			}
			var value project.CreateDerivedImageNodeResult
			if undoService != nil {
				value, err = undoService.CreateDerivedImageNodeFromReader(
					request.Context(), projectID, sourceNodeID, sourceAssetID,
					operation, query.Get("params"),
					query.Get("name"), request.Header.Get("Content-Type"), request.Body,
					positionX, positionY)
			} else {
				value, err = projects.CreateDerivedImageNodeFromReader(
					request.Context(), projectID, sourceNodeID, sourceAssetID,
					operation, query.Get("params"),
					query.Get("name"), request.Header.Get("Content-Type"), request.Body,
					positionX, positionY)
			}
			if err != nil {
				writeUploadError(response, err)
				return
			}
			writeUploadJSON(response, value)
		case "/upload/image-angle-node":
			value, err := handleImageAngleNodeUpload(
				response, request, nodes, projects, undoService, catalog,
			)
			if err != nil {
				writeUploadError(response, err)
				return
			}
			writeUploadJSON(response, value)
		case "/upload/image-inpaint-generate":
			serveImageInpaintGenerate(response, request, nodes, catalog)
		case "/upload/node-fill-empty":
			nodeID := query.Get("node_id")
			if nodeID == "" {
				writeUploadError(response, platform.NewAppError("node_id_required", nil))
				return
			}
			var (
				value node.Node
				err   error
			)
			if undoService != nil {
				value, err = undoService.FillEmptyNodeFromMediaReader(
					request.Context(), nodeID, query.Get("name"), request.Header.Get("Content-Type"), request.Body)
			} else {
				value, err = nodes.FillEmptyNodeFromMediaReader(
					request.Context(), nodeID, query.Get("name"), request.Header.Get("Content-Type"), request.Body)
			}
			if err != nil {
				writeUploadError(response, err)
				return
			}
			writeUploadJSON(response, value)
		case "/upload/node-replace":
			nodeID := query.Get("node_id")
			if nodeID == "" {
				writeUploadError(response, platform.NewAppError("node_id_required", nil))
				return
			}
			var (
				value node.ImportNodeMediaResult
				err   error
			)
			if undoService != nil {
				value, err = undoService.SetNodeMediaFromReader(
					request.Context(), nodeID, query.Get("name"), request.Header.Get("Content-Type"), request.Body)
			} else {
				value, err = nodes.SetNodeMediaFromReader(
					request.Context(), nodeID, query.Get("name"), request.Header.Get("Content-Type"), request.Body)
			}
			if err != nil {
				writeUploadError(response, err)
				return
			}
			writeUploadJSON(response, value)
		default:
			http.NotFound(response, request)
		}
	})
}

func serveImageInpaintGenerate(
	response http.ResponseWriter,
	request *http.Request,
	nodes *node.Service,
	catalog *generation.Service,
) {
	// 用 MultipartReader 流式读取到内存，避免 ParseMultipartForm 超过内存阈值时落盘产生 /tmp/multipart-* 临时文件
	request.Body = http.MaxBytesReader(response, request.Body, maxImageInpaintUploadBytes)
	fields, files, err := parseImageInpaintMultipart(request)
	if err != nil {
		writeUploadError(response, err)
		return
	}
	projectID := fields["project_id"]
	if projectID == "" {
		writeUploadError(response, platform.NewAppError("project_id_required", nil))
		return
	}
	sourceNodeID := fields["source_node_id"]
	if sourceNodeID == "" {
		writeUploadError(response, platform.NewAppError("source_node_id_required", nil))
		return
	}
	sourceAssetID := fields["source_asset_id"]
	if sourceAssetID == "" {
		writeUploadError(response, platform.NewAppError("asset_id_required", nil))
		return
	}
	providerID := fields["provider_id"]
	if providerID == "" {
		writeUploadError(response, platform.NewAppError("provider_not_found", nil))
		return
	}
	modelID := fields["model_id"]
	if modelID == "" {
		writeUploadError(response, platform.NewAppError("model_not_found", nil))
		return
	}
	if catalog == nil {
		writeUploadError(response, platform.NewAppError("generation_service_unavailable", nil))
		return
	}
	original, hasOriginal := files["original"]
	guide, hasGuide := files["guide"]
	if !hasOriginal || !hasGuide {
		writeUploadError(response, platform.NewAppError("input_empty", nil))
		return
	}
	if _, err := nodes.VerifyDerivedImageSource(request.Context(), projectID, sourceNodeID, sourceAssetID); err != nil {
		writeUploadError(response, err)
		return
	}
	output, err := catalog.ExecuteImageInpaint(request.Context(), generation.ImageInpaintRequest{
		ProviderID: providerID,
		ModelID:    modelID,
		Prompt:     fields["prompt"],
		Resolution: fields["resolution"],
		Original:   original,
		Guide:      guide,
	})
	if err != nil {
		writeUploadError(response, err)
		return
	}
	response.Header().Set("Content-Type", output.MIMEType)
	response.Header().Set("Content-Length", strconv.Itoa(len(output.Data)))
	response.WriteHeader(http.StatusOK)
	_, _ = response.Write(output.Data)
}

func parseImageInpaintMultipart(request *http.Request) (map[string]string, map[string]generation.ImageInpaintInputImage, error) {
	reader, err := request.MultipartReader()
	if err != nil {
		return nil, nil, uploadMultipartError(request, err)
	}
	fields := make(map[string]string, 7)
	files := make(map[string]generation.ImageInpaintInputImage, 2)
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, nil, uploadMultipartError(request, err)
		}
		name := part.FormName()
		switch name {
		case "original", "guide":
			data, readErr := io.ReadAll(io.LimitReader(part, generation.ImageInpaintMaxImageBytes+1))
			_ = part.Close()
			if readErr != nil {
				return nil, nil, uploadMultipartError(request, readErr)
			}
			if int64(len(data)) > generation.ImageInpaintMaxImageBytes {
				return nil, nil, platform.NewAppError("input_too_large", map[string]string{
					"maxMiB": strconv.FormatInt(generation.ImageInpaintMaxImageBytes/(1<<20), 10),
				})
			}
			files[name] = generation.ImageInpaintInputImage{Name: part.FileName(), Data: data}
		case "project_id", "source_node_id", "source_asset_id", "provider_id", "model_id", "prompt", "resolution":
			data, readErr := io.ReadAll(io.LimitReader(part, maxInpaintFormFieldBytes+1))
			_ = part.Close()
			if readErr != nil {
				return nil, nil, uploadMultipartError(request, readErr)
			}
			if int64(len(data)) > maxInpaintFormFieldBytes {
				if name == "prompt" {
					return nil, nil, platform.NewAppError("inpaint_prompt_too_long", map[string]string{
						"max": strconv.Itoa(generation.ImageInpaintMaxPromptRunes),
					})
				}
				return nil, nil, platform.NewAppError("invalid_derivation_params", nil)
			}
			fields[name] = string(data)
		default:
			_, copyErr := io.Copy(io.Discard, part)
			_ = part.Close()
			if copyErr != nil {
				return nil, nil, uploadMultipartError(request, copyErr)
			}
		}
	}
	return fields, files, nil
}

func uploadMultipartError(request *http.Request, err error) error {
	if ctxErr := request.Context().Err(); ctxErr != nil {
		if errors.Is(ctxErr, context.DeadlineExceeded) {
			return platform.WrapAppError("request_timeout", nil, ctxErr)
		}
		return platform.WrapAppError("canceled", nil, ctxErr)
	}
	var maxBytesErr *http.MaxBytesError
	if errors.As(err, &maxBytesErr) {
		return platform.NewAppError("input_too_large", map[string]string{
			"maxMiB": strconv.FormatInt(maxImageInpaintUploadBytes/(1<<20), 10),
		})
	}
	return platform.NewAppError("invalid_media", nil)
}

func parseUploadCoordinate(raw string) (float64, error) {
	value, err := strconv.ParseFloat(raw, 64)
	if err != nil || math.IsNaN(value) || math.IsInf(value, 0) {
		return 0, platform.NewAppError("invalid_canvas_position", nil)
	}
	return value, nil
}

type imageAngleNodeRequest struct {
	ProjectID     string   `json:"project_id"`
	SourceNodeID  string   `json:"source_node_id"`
	SourceAssetID string   `json:"source_asset_id"`
	ProviderID    string   `json:"provider_id"`
	ModelID       string   `json:"model_id"`
	Azimuth       *int     `json:"azimuth"`
	Elevation     *int     `json:"elevation"`
	Distance      *string  `json:"distance"`
	ExtraPrompt   *string  `json:"extra_prompt"`
	X             *float64 `json:"x"`
	Y             *float64 `json:"y"`
}

func decodeImageAngleNodeRequest(response http.ResponseWriter, request *http.Request) (imageAngleNodeRequest, error) {
	decoder := json.NewDecoder(http.MaxBytesReader(response, request.Body, maxImageAngleRequestBytes))
	decoder.DisallowUnknownFields()
	var payload *imageAngleNodeRequest
	if err := decoder.Decode(&payload); err != nil || payload == nil {
		return imageAngleNodeRequest{}, platform.NewAppError("invalid_request_body", nil)
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		return imageAngleNodeRequest{}, platform.NewAppError("invalid_request_body", nil)
	}
	return *payload, nil
}

func normalizeImageAngleRequestError(request *http.Request, err error) error {
	if err == nil {
		return nil
	}
	if ctxErr := request.Context().Err(); ctxErr != nil {
		if errors.Is(ctxErr, context.DeadlineExceeded) {
			return platform.NewAppError("request_timeout", nil)
		}
		return platform.NewAppError("canceled", nil)
	}
	return err
}

func handleImageAngleNodeUpload(
	response http.ResponseWriter, request *http.Request,
	nodes *node.Service, projects *project.Service, undoService *undo.Service, catalog *generation.Service,
) (project.CreateDerivedImageNodeResult, error) {
	payload, err := decodeImageAngleNodeRequest(response, request)
	if err != nil {
		return project.CreateDerivedImageNodeResult{}, err
	}
	projectID := strings.TrimSpace(payload.ProjectID)
	if projectID == "" {
		return project.CreateDerivedImageNodeResult{}, platform.NewAppError("project_id_required", nil)
	}
	sourceNodeID := strings.TrimSpace(payload.SourceNodeID)
	if sourceNodeID == "" {
		return project.CreateDerivedImageNodeResult{}, platform.NewAppError("source_node_id_required", nil)
	}
	sourceAssetID := strings.TrimSpace(payload.SourceAssetID)
	if sourceAssetID == "" {
		return project.CreateDerivedImageNodeResult{}, platform.NewAppError("asset_id_required", nil)
	}
	providerID := strings.TrimSpace(payload.ProviderID)
	if providerID == "" {
		return project.CreateDerivedImageNodeResult{}, platform.NewAppError("provider_id_required", nil)
	}
	modelID := strings.TrimSpace(payload.ModelID)
	if modelID == "" {
		return project.CreateDerivedImageNodeResult{}, platform.NewAppError("model_id_required", nil)
	}
	if payload.Azimuth == nil || payload.Elevation == nil || payload.Distance == nil {
		return project.CreateDerivedImageNodeResult{}, platform.NewAppError("invalid_derivation_params", nil)
	}
	if payload.X == nil || payload.Y == nil ||
		math.IsNaN(*payload.X) || math.IsInf(*payload.X, 0) ||
		math.IsNaN(*payload.Y) || math.IsInf(*payload.Y, 0) {
		return project.CreateDerivedImageNodeResult{}, platform.NewAppError("invalid_canvas_position", nil)
	}
	extraPrompt := ""
	if payload.ExtraPrompt != nil {
		extraPrompt = *payload.ExtraPrompt
	}
	if err := generation.ValidateImageAngleParams(*payload.Azimuth, *payload.Elevation, *payload.Distance, extraPrompt); err != nil {
		return project.CreateDerivedImageNodeResult{}, err
	}
	ctx := request.Context()
	exists, err := projects.ProjectExists(ctx, projectID)
	if err != nil {
		return project.CreateDerivedImageNodeResult{}, normalizeImageAngleRequestError(request, err)
	}
	if !exists {
		return project.CreateDerivedImageNodeResult{}, project.ErrProjectNotFound
	}
	verified, err := nodes.VerifyDerivedImageSource(ctx, projectID, sourceNodeID, sourceAssetID)
	if err != nil {
		return project.CreateDerivedImageNodeResult{}, normalizeImageAngleRequestError(request, err)
	}
	sourceAsset := verified.SourceAsset
	if catalog == nil {
		return project.CreateDerivedImageNodeResult{}, platform.NewAppError("generation_service_unavailable", nil)
	}
	result, err := catalog.ExecuteImageAngle(ctx, generation.ImageAngleRequest{
		ProviderID:      providerID,
		ModelID:         modelID,
		SourceBlobID:    sourceAsset.BlobID,
		SourceAssetName: sourceAsset.Name,
		SourceWidth:     sourceAsset.Width,
		SourceHeight:    sourceAsset.Height,
		Azimuth:         *payload.Azimuth,
		Elevation:       *payload.Elevation,
		Distance:        *payload.Distance,
		ExtraPrompt:     extraPrompt,
	})
	if err != nil {
		return project.CreateDerivedImageNodeResult{}, normalizeImageAngleRequestError(request, err)
	}
	paramsJSON, err := json.Marshal(node.ImageAngleParams{
		Azimuth:          *payload.Azimuth,
		Elevation:        *payload.Elevation,
		Distance:         *payload.Distance,
		ExtraPrompt:      generation.NormalizeImageAngleExtraPrompt(extraPrompt),
		ProviderID:       result.ProviderID,
		ProviderName:     result.ProviderName,
		ModelID:          result.ModelID,
		ModelDisplayName: result.ModelDisplayName,
		Resolution:       result.Resolution,
		SourceWidth:      sourceAsset.Width,
		SourceHeight:     sourceAsset.Height,
	})
	if err != nil {
		return project.CreateDerivedImageNodeResult{}, err
	}
	body := bytes.NewReader(result.ImageBytes)
	var created project.CreateDerivedImageNodeResult
	if undoService != nil {
		created, err = undoService.CreateDerivedImageNodeFromReader(
			ctx, projectID, sourceNodeID, sourceAssetID,
			node.DerivationOpImageAngle, string(paramsJSON), sourceAsset.Name, "",
			body, *payload.X, *payload.Y,
		)
	} else {
		created, err = projects.CreateDerivedImageNodeFromReader(
			ctx, projectID, sourceNodeID, sourceAssetID,
			node.DerivationOpImageAngle, string(paramsJSON), sourceAsset.Name, "",
			body, *payload.X, *payload.Y,
		)
	}
	if err != nil {
		return project.CreateDerivedImageNodeResult{}, normalizeImageAngleRequestError(request, err)
	}
	return created, nil
}

func writeUploadError(response http.ResponseWriter, err error) {
	status := http.StatusBadRequest
	if errors.Is(err, asset.ErrUploadInProgress) {
		status = http.StatusConflict
	}
	http.Error(response, platform.EncodeAppError(err), status)
}

func writeUploadJSON(response http.ResponseWriter, value any) {
	response.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(response).Encode(value)
}
