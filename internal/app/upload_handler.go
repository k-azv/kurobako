package app

import (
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
	maxImageInpaintTaskUploadBytes int64 = 66 << 20
	maxInpaintFormFieldBytes       int64 = 64 << 10
)

func newMediaUploadHandler(
	assets *asset.Service, nodes *node.Service, projects *project.Service,
	undoService *undo.Service, catalog *generation.Service, services *Services,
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
			if operation != node.DerivationOpImageCrop && operation != node.DerivationOpImageAnnotate {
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
		case "/upload/image-inpaint-task":
			serveImageInpaintTask(response, request, services, catalog)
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

func serveImageInpaintTask(
	response http.ResponseWriter,
	request *http.Request,
	services *Services,
	catalog *generation.Service,
) {
	if services == nil || catalog == nil {
		writeUploadError(response, platform.NewAppError("generation_service_unavailable", nil))
		return
	}
	// Stream multipart directly into memory so oversized uploads never spill /tmp/multipart-* files.
	request.Body = http.MaxBytesReader(response, request.Body, maxImageInpaintTaskUploadBytes)
	fields, guideName, guideMIME, guideData, hasGuide, err := parseImageInpaintTaskMultipart(request)
	if err != nil {
		writeUploadError(response, err)
		return
	}
	if !hasGuide {
		writeUploadError(response, platform.NewAppError("input_empty", nil))
		return
	}
	var sourceBounds project.DerivedNodeBounds
	if rawBounds := strings.TrimSpace(fields["source_bounds"]); rawBounds != "" {
		if err := json.Unmarshal([]byte(rawBounds), &sourceBounds); err != nil {
			writeUploadError(response, platform.NewAppError("invalid_canvas_position", nil))
			return
		}
	}
	result, err := services.SubmitImageInpaintTask(request.Context(), SubmitImageInpaintTaskRequest{
		ProjectID:     fields["project_id"],
		SourceNodeID:  fields["source_node_id"],
		SourceAssetID: fields["source_asset_id"],
		ProviderID:    fields["provider_id"],
		ModelID:       fields["model_id"],
		Prompt:        fields["prompt"],
		GuideFileName: guideName,
		GuideMIME:     guideMIME,
		GuideData:     guideData,
		SourceBounds:  sourceBounds,
	})
	if err != nil {
		writeUploadError(response, err)
		return
	}
	writeUploadJSON(response, result)
}

func parseImageInpaintTaskMultipart(request *http.Request) (map[string]string, string, string, []byte, bool, error) {
	reader, err := request.MultipartReader()
	if err != nil {
		return nil, "", "", nil, false, uploadMultipartError(request, err)
	}
	fields := make(map[string]string, 6)
	var (
		guideName string
		guideMIME string
		guideData []byte
		hasGuide  bool
	)
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, "", "", nil, false, uploadMultipartError(request, err)
		}
		switch name := part.FormName(); name {
		case "guide":
			data, readErr := io.ReadAll(io.LimitReader(part, generation.ImageInpaintMaxImageBytes+1))
			_ = part.Close()
			if readErr != nil {
				return nil, "", "", nil, false, uploadMultipartError(request, readErr)
			}
			if int64(len(data)) > generation.ImageInpaintMaxImageBytes {
				return nil, "", "", nil, false, platform.NewAppError("input_too_large", map[string]string{
					"maxMiB": strconv.FormatInt(generation.ImageInpaintMaxImageBytes/(1<<20), 10),
				})
			}
			guideName = part.FileName()
			if ct := strings.TrimSpace(part.Header.Get("Content-Type")); ct != "" && !strings.EqualFold(ct, "application/octet-stream") {
				guideMIME = ct
			}
			guideData = data
			hasGuide = true
		case "project_id", "source_node_id", "source_asset_id", "provider_id", "model_id", "prompt", "source_bounds":
			data, readErr := io.ReadAll(io.LimitReader(part, maxInpaintFormFieldBytes+1))
			_ = part.Close()
			if readErr != nil {
				return nil, "", "", nil, false, uploadMultipartError(request, readErr)
			}
			if int64(len(data)) > maxInpaintFormFieldBytes {
				if name == "prompt" {
					return nil, "", "", nil, false, platform.NewAppError("inpaint_prompt_too_long", map[string]string{
						"max": strconv.Itoa(generation.ImageInpaintMaxPromptRunes),
					})
				}
				return nil, "", "", nil, false, platform.NewAppError("invalid_derivation_params", nil)
			}
			fields[name] = string(data)
		default:
			_, copyErr := io.Copy(io.Discard, part)
			_ = part.Close()
			if copyErr != nil {
				return nil, "", "", nil, false, uploadMultipartError(request, copyErr)
			}
		}
	}
	return fields, guideName, guideMIME, guideData, hasGuide, nil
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
			"maxMiB": strconv.FormatInt(generation.ImageInpaintMaxImageBytes/(1<<20), 10),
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
