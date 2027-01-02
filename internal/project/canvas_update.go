package project

import (
	"context"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

type UpdateCanvasNodeRequest struct {
	NodeID           string
	HasName          bool
	Name             string
	Type             string
	X                *float64
	Y                *float64
	Width            *float64
	Height           *float64
	HasText          bool
	Text             string
	FilePath         string
	AssetID          string
	SavedPromptID    string
	ProviderID       *string
	ModelID          *string
	InputMode        *string
	CandidateCount   *int
	HasPrompt        bool
	Prompt           string
	Params           map[string]string
	DeleteParamKeys  []string
	ExpectedRevision *int
}

// UpdateCanvasNode 严格按三阶段单事务原子提交节点属性、布局、内容与生成配置，任一校验失败全事务回滚且清理暂存文件
func (service *Service) UpdateCanvasNode(ctx context.Context, req UpdateCanvasNodeRequest) (CanvasNode, error) {
	nodeID := strings.TrimSpace(req.NodeID)
	prepared, err := service.nodes.PrepareNodeUpdate(ctx, nodeID, node.NodeUpdateRequest{
		HasName:          req.HasName,
		Name:             req.Name,
		Type:             req.Type,
		HasText:          req.HasText,
		Text:             req.Text,
		FilePath:         req.FilePath,
		AssetID:          req.AssetID,
		SavedPromptID:    req.SavedPromptID,
		ProviderID:       req.ProviderID,
		ModelID:          req.ModelID,
		InputMode:        req.InputMode,
		CandidateCount:   req.CandidateCount,
		HasPrompt:        req.HasPrompt,
		Prompt:           req.Prompt,
		Params:           req.Params,
		DeleteParamKeys:  req.DeleteParamKeys,
		ExpectedRevision: req.ExpectedRevision,
	})
	if err != nil {
		return CanvasNode{}, err
	}
	defer prepared.Release()

	hasLayoutUpdate := req.X != nil || req.Y != nil || req.Width != nil || req.Height != nil
	hasSizeUpdate := req.Width != nil || req.Height != nil

	var (
		updated CanvasNode
		changes []platform.Change
	)
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		plan, planErr := service.nodes.PlanNodeUpdate(ctx, prepared)
		if planErr != nil {
			return planErr
		}
		projectID := plan.Node.ProjectID
		rows, queryErr := service.store.Query(ctx,
			`SELECT x,y,width,height,z_index,COALESCE(group_id,'') FROM canvas_nodes
				WHERE project_id=? AND node_id=?`,
			projectID, nodeID,
		)
		if queryErr != nil {
			return queryErr
		}
		var (
			curX, curY, curW, curH float64
			zIndex                 int
			groupID                string
			onCanvas               = len(rows.Values) > 0
		)
		if onCanvas {
			row := rows.Values[0]
			curX = row[0].(float64)
			curY = row[1].(float64)
			curW = row[2].(float64)
			curH = row[3].(float64)
			zIndex, queryErr = canvasZIndex(row[4])
			if queryErr != nil {
				return queryErr
			}
			groupID, queryErr = rowString(row[5])
			if queryErr != nil {
				return queryErr
			}
		} else if hasLayoutUpdate {
			return platform.NewAppError("node_not_on_canvas", map[string]string{"node_id": nodeID})
		}

		statements := plan.Statements
		changes = plan.Changes
		nextX, nextY, nextW, nextH := curX, curY, curW, curH
		if hasLayoutUpdate {
			if req.X != nil {
				nextX = *req.X
			}
			if req.Y != nil {
				nextY = *req.Y
			}
			if req.Width != nil {
				nextW = *req.Width
			}
			if req.Height != nil {
				nextH = *req.Height
			}
			if !isFiniteFloat(nextX) || !isFiniteFloat(nextY) || !isFiniteFloat(nextW) || !isFiniteFloat(nextH) {
				return platform.NewAppError("invalid_canvas_layout", nil)
			}
			if hasSizeUpdate && !isValidCanvasLayoutForKind(plan.Node.Type, nextW, nextH) {
				return platform.NewAppError("invalid_canvas_layout", nil)
			}
			if nextX != curX || nextY != curY || nextW != curW || nextH != curH {
				statements = append(statements, sqlite.Statement{
					SQL:  "UPDATE canvas_nodes SET x=?,y=?,width=?,height=? WHERE project_id=? AND node_id=?",
					Args: []any{nextX, nextY, nextW, nextH, projectID, nodeID},
				})
				changes = append(changes, platform.Change{
					Resource: platform.CanvasLayoutResource,
					ID:       projectID,
					Kind:     "updated",
					Layout:   &platform.CanvasLayoutChange{NodeIDs: []string{nodeID}},
				})
			}
		}

		if len(statements) > 0 {
			statements = append(statements, platform.TouchProjectStatement(projectID, time.Now().UnixMilli()))
			if _, txErr := service.store.Transaction(ctx, statements); txErr != nil {
				return txErr
			}
			if plan.CommitMedia != nil {
				plan.CommitMedia()
			}
			reclaimed, reclaimErr := service.nodes.ReclaimUnreferencedInternalAssets(ctx, plan.ReclaimCandidates)
			if reclaimErr != nil {
				return reclaimErr
			}
			for _, assetID := range reclaimed {
				changes = append(changes, platform.Change{Resource: platform.AssetResource, ID: assetID, Kind: "deleted"})
			}
		}

		updated = CanvasNode{
			Node:    plan.Node,
			X:       nextX,
			Y:       nextY,
			Width:   nextW,
			Height:  nextH,
			ZIndex:  zIndex,
			GroupID: groupID,
		}
		return nil
	})
	if err != nil {
		return CanvasNode{}, err
	}
	if len(changes) > 0 && service.changes != nil {
		service.changes.PublishBatch(changes...)
	}
	return updated, nil
}
