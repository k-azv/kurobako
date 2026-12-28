package node

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

type OutcomeBuilder struct {
	service *Service
}

func NewOutcomeStatementBuilder(service *Service) *OutcomeBuilder {
	return &OutcomeBuilder{service: service}
}

type outcomeTarget struct {
	projectID         string
	kind              string
	name              string
	currentAssetID    string
	nextVersionNumber int
	selectedVersionID string
	typeLocked        bool
	currentTextBody   string
}

var errOutcomeTargetMismatch = errors.New("node: outcome target changed")

// VerifyRetryTargetNode 在调用方已持有的写事务内复核目标节点仍存在、归属同一项目且类型匹配
func (builder *OutcomeBuilder) VerifyRetryTargetNode(ctx context.Context, projectID, nodeID, expectedKind string) error {
	_, err := builder.loadOutcomeTarget(ctx, projectID, nodeID, expectedKind)
	if errors.Is(err, errOutcomeTargetMismatch) {
		return platform.NewAppError("retry_node_kind_mismatch", nil)
	}
	return err
}

// LiveNodeIDsSubquery returns a single-column SQL subquery of live canvas node IDs in a project
// so the task snapshot CTE reads nodes and tasks in one atomic WAL snapshot.
func (*OutcomeBuilder) LiveNodeIDsSubquery() string {
	return `SELECT id FROM nodes WHERE project_id = ?`
}

func (builder *OutcomeBuilder) loadOutcomeTarget(ctx context.Context, projectID, nodeID, expectedKind string) (outcomeTarget, error) {
	rows, err := builder.service.store.Query(ctx, `SELECT
		n.project_id,n.type,n.name,COALESCE(n.current_asset_id,''),n.next_version_number,
		COALESCE(n.selected_version_id,''),n.type_locked,COALESCE(a.text_body,'')
		FROM nodes n LEFT JOIN project_assets a ON a.id=n.current_asset_id
		WHERE n.id=?`, nodeID)
	if err != nil {
		return outcomeTarget{}, err
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 8 {
		return outcomeTarget{}, platform.NewAppError("node_not_found", nil)
	}
	storedProjectID, projectOK := rows.Values[0][0].(string)
	kind, kindOK := rows.Values[0][1].(string)
	name, nameOK := rows.Values[0][2].(string)
	currentAssetID, assetOK := rows.Values[0][3].(string)
	nextVersion, versionOK := rows.Values[0][4].(int64)
	selectedVersionID, selectedOK := rows.Values[0][5].(string)
	typeLockedValue, lockedOK := rows.Values[0][6].(int64)
	currentTextBody, textOK := rows.Values[0][7].(string)
	if !projectOK || !kindOK || !nameOK || !assetOK || !versionOK || !selectedOK || !lockedOK || !textOK {
		return outcomeTarget{}, fmt.Errorf("node: stored outcome target has unexpected types")
	}
	if storedProjectID != projectID || kind != expectedKind {
		return outcomeTarget{}, errOutcomeTargetMismatch
	}
	return outcomeTarget{
		projectID: storedProjectID, kind: kind, name: name, currentAssetID: currentAssetID,
		nextVersionNumber: int(nextVersion), selectedVersionID: selectedVersionID,
		typeLocked: typeLockedValue != 0, currentTextBody: currentTextBody,
	}, nil
}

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
	var statement sqlite.Statement
	if outcome.AdoptAsCurrent {
		statement = sqlite.Statement{
			SQL: `UPDATE nodes SET current_asset_id=?,selected_version_id=?,type_locked=1,
				next_version_number=? WHERE id=?`,
			Args: []any{
				outcome.OutputAssetID, outcome.VersionID, versionNumber + 1, outcome.NodeID,
			},
		}
	} else {
		statement = sqlite.Statement{
			SQL:  `UPDATE nodes SET type_locked=1,next_version_number=? WHERE id=?`,
			Args: []any{versionNumber + 1, outcome.NodeID},
		}
	}
	statements := []sqlite.Statement{statement, platform.TouchProjectStatement(target.projectID, time.Now().UnixMilli())}
	return generation.MediaOutcomePlan{
		Statements:      statements,
		ArchiveBaseName: archiveAssetStem(target.name, target.kind),
		VersionNumber:   versionNumber,
		Changes: []platform.Change{
			{Resource: platform.NodeResource, ID: outcome.NodeID, Kind: "updated"},
		},
	}, nil
}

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
	statements = append(statements, platform.TouchProjectStatement(target.projectID, time.Now().UnixMilli()))
	return generation.TextOutcomePlan{
		Statements:    statements,
		OutputAssetID: assetID,
		Changes:       changes,
		Overwrite: generation.TextOverwriteSnapshot{
			ProjectID:             target.projectID,
			NodeID:                outcome.NodeID,
			HadPrevNonEmptyBody:   strings.TrimSpace(target.currentTextBody) != "",
			PrevAssetID:           target.currentAssetID,
			PrevTextBody:          target.currentTextBody,
			PrevSelectedVersionID: target.selectedVersionID,
			PrevTypeLocked:        target.typeLocked,
			NextAssetID:           assetID,
			NextTextBody:          outcome.Body,
			NextSelectedVersionID: "",
			NextTypeLocked:        true,
		},
	}, nil
}
