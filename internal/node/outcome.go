package node

import (
	"context"
	"fmt"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

// OutcomeBuilder 为生成成果事务构建节点相关 SQL
type OutcomeBuilder struct {
	service *Service
}

// NewOutcomeStatementBuilder constructs the node-side statement builder used
// by generation's archive transaction. The builder only builds node-domain
// statements: it does not write generation versions and does not report media
// asset creation, which generation publishes on its own.
func NewOutcomeStatementBuilder(service *Service) *OutcomeBuilder {
	return &OutcomeBuilder{service: service}
}

type outcomeTarget struct {
	projectID         string
	kind              string
	currentAssetID    string
	nextVersionNumber int
}

// loadOutcomeTarget reads the target inside the caller's write scope and
// rejects a missing row, a mismatched project, or a mismatched node kind.
func (builder *OutcomeBuilder) loadOutcomeTarget(ctx context.Context, projectID, nodeID, expectedKind string) (outcomeTarget, error) {
	rows, err := builder.service.store.Query(ctx, `SELECT
		project_id,type,COALESCE(current_asset_id,''),next_version_number
		FROM nodes WHERE id=?`, nodeID)
	if err != nil {
		return outcomeTarget{}, err
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 4 {
		return outcomeTarget{}, fmt.Errorf("node: not found: %s", nodeID)
	}
	storedProjectID, projectOK := rows.Values[0][0].(string)
	kind, kindOK := rows.Values[0][1].(string)
	currentAssetID, assetOK := rows.Values[0][2].(string)
	nextVersion, versionOK := rows.Values[0][3].(int64)
	if !projectOK || !kindOK || !assetOK || !versionOK {
		return outcomeTarget{}, fmt.Errorf("node: stored outcome target has unexpected types")
	}
	if storedProjectID != projectID || kind != expectedKind {
		return outcomeTarget{}, fmt.Errorf("node: outcome target changed")
	}
	return outcomeTarget{
		projectID: storedProjectID, kind: kind, currentAssetID: currentAssetID,
		nextVersionNumber: int(nextVersion),
	}, nil
}

// BuildMediaOutcomeStatements 实现 generation.OutcomeStatementBuilder
func (builder *OutcomeBuilder) BuildMediaOutcomeStatements(ctx context.Context, outcome generation.MediaOutcome) (generation.MediaOutcomePlan, error) {
	target, err := builder.loadOutcomeTarget(ctx, outcome.ProjectID, outcome.NodeID, outcome.NodeKind)
	if err != nil {
		return generation.MediaOutcomePlan{}, err
	}
	if outcome.VersionID == "" || outcome.OutputAssetID == "" ||
		outcome.OutputProjectID != outcome.ProjectID || outcome.OutputKind != outcome.NodeKind {
		return generation.MediaOutcomePlan{}, fmt.Errorf("node: media outcome does not match target")
	}
	versionNumber := target.nextVersionNumber
	statements := []sqlite.Statement{{
		SQL: `UPDATE nodes SET current_asset_id=?,selected_version_id=?,type_locked=1,
			next_version_number=? WHERE id=?`,
		Args: []any{
			outcome.OutputAssetID, outcome.VersionID, versionNumber + 1, outcome.NodeID,
		},
	}}
	return generation.MediaOutcomePlan{
		Statements:    statements,
		VersionNumber: versionNumber,
		Changes: []platform.Change{
			{Resource: platform.NodeResource, ID: outcome.NodeID, Kind: "updated"},
		},
	}, nil
}

// BuildTextOutcomeStatements 实现 generation.OutcomeStatementBuilder
func (builder *OutcomeBuilder) BuildTextOutcomeStatements(ctx context.Context, outcome generation.TextOutcome) (generation.TextOutcomePlan, error) {
	target, err := builder.loadOutcomeTarget(ctx, outcome.ProjectID, outcome.NodeID, "text")
	if err != nil {
		return generation.TextOutcomePlan{}, err
	}
	assetID, statements, changes, err := builder.service.prepareTextBodyPlan(
		ctx, target.projectID, outcome.NodeID, target.currentAssetID, outcome.Body)
	if err != nil {
		return generation.TextOutcomePlan{}, err
	}
	return generation.TextOutcomePlan{
		Statements:    statements,
		OutputAssetID: assetID,
		Changes:       changes,
	}, nil
}
