package app

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strconv"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/undo"
)

func newMediaUploadHandler(
	assets *asset.Service, nodes *node.Service, projects *project.Service, undoService *undo.Service,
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
