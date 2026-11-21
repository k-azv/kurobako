package node

import (
	"context"
	"crypto/rand"
	"fmt"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

// OutcomeBuilder 为生成成果事务构建节点和版本相关 SQL
type OutcomeBuilder struct {
	service *Service
}

// NewOutcomeStatementBuilder constructs node and version statements for a
// generation outcome transaction.
func NewOutcomeStatementBuilder(service *Service) *OutcomeBuilder {
	return &OutcomeBuilder{service: service}
}

// BuildOutcomeStatements 实现 generation.OutcomeStatementBuilder
func (builder *OutcomeBuilder) BuildOutcomeStatements(ctx context.Context, outcome generation.Outcome) (generation.OutcomePlan, error) {
	service := builder.service
	rows, err := service.store.Query(ctx, `SELECT
		project_id,type,COALESCE(current_asset_id,''),next_version_number
		FROM nodes WHERE id=?`, outcome.NodeID)
	if err != nil {
		return generation.OutcomePlan{}, err
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 4 {
		return generation.OutcomePlan{}, fmt.Errorf("node: not found: %s", outcome.NodeID)
	}
	projectID, projectOK := rows.Values[0][0].(string)
	kind, kindOK := rows.Values[0][1].(string)
	currentAssetID, assetOK := rows.Values[0][2].(string)
	nextVersion, versionOK := rows.Values[0][3].(int64)
	if !projectOK || !kindOK || !assetOK || !versionOK {
		return generation.OutcomePlan{}, fmt.Errorf("node: stored outcome target has unexpected types")
	}
	if projectID != outcome.ProjectID || kind != outcome.Task.NodeKind {
		return generation.OutcomePlan{}, fmt.Errorf("node: outcome target changed")
	}
	if outcome.Media != nil && outcome.Text != nil {
		return generation.OutcomePlan{}, fmt.Errorf("node: media and text outcomes are mutually exclusive")
	}
	if outcome.Media != nil {
		if outcome.Media.Asset.ProjectID != projectID || outcome.Media.Asset.Kind != kind {
			return generation.OutcomePlan{}, fmt.Errorf("node: media outcome does not match target")
		}
		versionNumber := int(nextVersion)
		versionID := rand.Text()
		statements := generation.GenerationVersionStatements(
			versionID, outcome.Task.ID, projectID, outcome.NodeID,
			outcome.Media.Asset.ID, versionNumber, outcome.FinishedAt,
		)
		statements = append(statements, sqlite.Statement{
			SQL: `UPDATE nodes SET current_asset_id=?,selected_version_id=?,type_locked=1,
				next_version_number=? WHERE id=?`,
			Args: []any{outcome.Media.Asset.ID, versionID, versionNumber + 1, outcome.NodeID},
		})
		return generation.OutcomePlan{
			Statements:    statements,
			OutputAssetID: outcome.Media.Asset.ID,
			Changes: []platform.Change{
				{Resource: platform.NodeResource, ID: outcome.NodeID, Kind: "updated"},
				{Resource: platform.AssetResource, ID: outcome.Media.Asset.ID, Kind: "created"},
			},
		}, nil
	}
	if outcome.Text == nil {
		return generation.OutcomePlan{}, fmt.Errorf("node: outcome has no result")
	}
	if kind != "text" {
		return generation.OutcomePlan{}, fmt.Errorf("node: text outcome targets a non-text node")
	}
	var assetRecord = struct {
		id string
	}{}
	var assetStatements []sqlite.Statement
	assetChangeKind := "created"
	if currentAssetID == "" {
		created, statements, err := service.assets.CreateTextStatements(ctx, projectID, outcome.Text.Body)
		if err != nil {
			return generation.OutcomePlan{}, err
		}
		assetRecord.id = created.ID
		assetStatements = statements
	} else {
		updated, statements, err := service.assets.EditTextStatements(ctx, currentAssetID, outcome.NodeID, outcome.Text.Body)
		if err != nil {
			return generation.OutcomePlan{}, err
		}
		assetRecord.id = updated.ID
		assetStatements = statements
		if updated.ID == currentAssetID {
			assetChangeKind = "updated"
		}
	}
	assetStatements = append(assetStatements, sqlite.Statement{
		SQL: `UPDATE nodes SET current_asset_id=?,selected_version_id=NULL,type_locked=1
			WHERE id=?`,
		Args: []any{assetRecord.id, outcome.NodeID},
	})
	return generation.OutcomePlan{
		Statements:    assetStatements,
		OutputAssetID: assetRecord.id,
		Changes: []platform.Change{
			{Resource: platform.AssetResource, ID: assetRecord.id, Kind: assetChangeKind},
			{Resource: platform.NodeResource, ID: outcome.NodeID, Kind: "updated"},
		},
	}, nil
}
