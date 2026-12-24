package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"strconv"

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
					query.Get("operation"), query.Get("params"),
					query.Get("name"), request.Header.Get("Content-Type"), request.Body,
					positionX, positionY)
			} else {
				value, err = projects.CreateDerivedImageNodeFromReader(
					request.Context(), projectID, sourceNodeID, sourceAssetID,
					query.Get("operation"), query.Get("params"),
					query.Get("name"), request.Header.Get("Content-Type"), request.Body,
					positionX, positionY)
			}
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
