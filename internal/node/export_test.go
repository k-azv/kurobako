package node

import (
	"context"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

// CreateNodeForTest 仅供 internal/node 包测试构造无画布布局的节点；生产代码与跨包测试须经 project.Service.CreateCanvasNode* 创建节点
func (service *Service) CreateNodeForTest(ctx context.Context, projectID, kind string) (Node, error) {
	var created Node
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		var statements []sqlite.Statement
		var operationErr error
		created, statements, operationErr = service.PrepareNewNodeStatements(ctx, projectID, kind)
		if operationErr != nil {
			return operationErr
		}
		statements = append(statements, platform.TouchProjectStatement(projectID, time.Now().UnixMilli()))
		_, operationErr = service.store.Transaction(ctx, statements)
		return operationErr
	})
	if err == nil {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: created.ID, Kind: "created"})
	}
	return created, err
}

// DeleteNodeForTest 仅供 internal/node 包测试按单节点删除并触发下游级联与内部素材回收；生产代码与跨包测试须经 project.Service.DeleteCanvasSelection 删除节点
func (service *Service) DeleteNodeForTest(ctx context.Context, id string) (err error) {
	affected := []string{}
	var reclaimedAssetIDs []string
	committed := false
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		plan, operationErr := service.DeleteSelectionStatements(ctx, []string{id}, nil)
		if operationErr != nil {
			return operationErr
		}
		affected = plan.AffectedNodeIDs
		statements := plan.Statements
		if len(statements) > 0 && len(plan.DeletedNodes) > 0 {
			statements = append(statements, platform.TouchProjectStatement(plan.DeletedNodes[0].Node.ProjectID, time.Now().UnixMilli()))
		}
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		committed = true
		reclaimedAssetIDs, operationErr = service.ReclaimUnreferencedInternalAssets(ctx, plan.RemovedAssetIDs)
		return operationErr
	})
	if committed {
		service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: id, Kind: "deleted"})
		for _, targetID := range affected {
			service.changes.Publish(platform.Change{Resource: platform.NodeResource, ID: targetID, Kind: "updated"})
		}
		publishDeletedAssets(service.changes, reclaimedAssetIDs)
	}
	return err
}
