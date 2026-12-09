package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strconv"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/node"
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
				http.Error(response, "app: asset id is required", http.StatusBadRequest)
				return
			}
			value, err := assets.CompletePendingUpload(
				request.Context(), assetID, query.Get("name"), request.Header.Get("Content-Type"), request.Body)
			if err != nil {
				status := http.StatusBadRequest
				if errors.Is(err, asset.ErrUploadInProgress) {
					status = http.StatusConflict
				}
				http.Error(response, err.Error(), status)
				return
			}
			writeUploadJSON(response, value)
		case "/upload/canvas-node":
			projectID := query.Get("project_id")
			if projectID == "" {
				http.Error(response, "app: project id is required", http.StatusBadRequest)
				return
			}
			positionX, err := parseUploadCoordinate(query.Get("x"))
			if err != nil {
				http.Error(response, err.Error(), http.StatusBadRequest)
				return
			}
			positionY, err := parseUploadCoordinate(query.Get("y"))
			if err != nil {
				http.Error(response, err.Error(), http.StatusBadRequest)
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
				http.Error(response, err.Error(), http.StatusBadRequest)
				return
			}
			writeUploadJSON(response, value)
		case "/upload/node-fill-empty":
			nodeID := query.Get("node_id")
			if nodeID == "" {
				http.Error(response, "app: node id is required", http.StatusBadRequest)
				return
			}
			value, err := nodes.FillEmptyNodeFromMediaReader(
				request.Context(), nodeID, query.Get("name"), request.Header.Get("Content-Type"), request.Body)
			if err != nil {
				http.Error(response, err.Error(), http.StatusBadRequest)
				return
			}
			writeUploadJSON(response, value)
		case "/upload/node-replace":
			nodeID := query.Get("node_id")
			if nodeID == "" {
				http.Error(response, "app: node id is required", http.StatusBadRequest)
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
				http.Error(response, err.Error(), http.StatusBadRequest)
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
		return 0, fmt.Errorf("app: invalid canvas coordinate %q", raw)
	}
	return value, nil
}

func writeUploadJSON(response http.ResponseWriter, value any) {
	response.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(response).Encode(value)
}
