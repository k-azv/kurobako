package node_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

type mediaOutcomeFixture struct {
	ctx      context.Context
	store    *platform.Store
	nodes    *node.Service
	target   node.Node
	outputID string
	builder  *node.OutcomeBuilder
}

func newMediaOutcomeFixture(test *testing.T) *mediaOutcomeFixture {
	test.Helper()
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(test)
	target, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	outputPath := filepath.Join(test.TempDir(), "outcome.png")
	if err := os.WriteFile(outputPath, testPNG(test, 3, 2), 0o600); err != nil {
		test.Fatal(err)
	}
	output, err := assets.ImportImageFile(ctx, "project", outputPath)
	if err != nil {
		test.Fatal(err)
	}
	return &mediaOutcomeFixture{
		ctx: ctx, store: store, nodes: nodes, target: target,
		outputID: output.ID, builder: node.NewOutcomeStatementBuilder(nodes),
	}
}

func (fixture *mediaOutcomeFixture) validOutcome() generation.MediaOutcome {
	return generation.MediaOutcome{
		ProjectID: "project", NodeID: fixture.target.ID, NodeKind: "image",
		VersionID: "preallocated-version", OutputAssetID: fixture.outputID,
		OutputProjectID: "project", OutputKind: "image",
	}
}

func (fixture *mediaOutcomeFixture) build(outcome generation.MediaOutcome) (generation.MediaOutcomePlan, error) {
	var plan generation.MediaOutcomePlan
	err := fixture.store.WithWrite(fixture.ctx, func(ctx context.Context) error {
		var buildErr error
		plan, buildErr = fixture.builder.BuildMediaOutcomeStatements(ctx, outcome)
		return buildErr
	})
	return plan, err
}

func TestTextOutcomeStatementsCreateUpdateAndCopyOnWrite(t *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	assets.RegisterUsageChecker(nodes)
	target, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		t.Fatal(err)
	}
	builder := node.NewOutcomeStatementBuilder(nodes)
	archive := func(body string) generation.TextOutcomePlan {
		t.Helper()
		var plan generation.TextOutcomePlan
		err := store.WithWrite(ctx, func(txCtx context.Context) error {
			var buildErr error
			plan, buildErr = builder.BuildTextOutcomeStatements(txCtx, generation.TextOutcome{
				ProjectID: "project", NodeID: target.ID, Body: body,
			})
			if buildErr != nil {
				return buildErr
			}
			_, err := store.Transaction(txCtx, plan.Statements)
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		return plan
	}
	nodeChange := platform.Change{
		Resource: platform.NodeResource, ID: target.ID, Kind: "updated",
	}

	created := archive("第一版正文")
	if created.OutputAssetID == "" {
		t.Fatal("empty node text outcome returned no asset")
	}
	wantCreated := platform.Change{
		Resource: platform.AssetResource, ID: created.OutputAssetID, Kind: "created",
	}
	if len(created.Changes) != 2 || created.Changes[0] != wantCreated ||
		created.Changes[1] != nodeChange {
		t.Fatalf("created changes = %#v", created.Changes)
	}
	current, err := nodes.GetNode(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.CurrentAssetID != created.OutputAssetID || current.TextBody != "第一版正文" ||
		!current.TypeLocked || current.SelectedVersionID != "" ||
		current.NextVersionNumber != 1 {
		t.Fatalf("node after created text outcome = %#v", current)
	}

	updated := archive("修订正文")
	if updated.OutputAssetID != created.OutputAssetID {
		t.Fatalf("exclusive update asset = %q, want %q",
			updated.OutputAssetID, created.OutputAssetID)
	}
	wantUpdated := platform.Change{
		Resource: platform.AssetResource, ID: created.OutputAssetID, Kind: "updated",
	}
	if len(updated.Changes) != 2 || updated.Changes[0] != wantUpdated ||
		updated.Changes[1] != nodeChange {
		t.Fatalf("updated changes = %#v", updated.Changes)
	}
	updatedAsset, err := assets.GetAsset(ctx, created.OutputAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if updatedAsset.TextBody != "修订正文" {
		t.Fatalf("exclusively edited asset = %#v", updatedAsset)
	}

	holder, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := nodes.SetNodeContent(ctx, holder.ID, created.OutputAssetID); err != nil {
		t.Fatal(err)
	}
	separated := archive("分离正文")
	if separated.OutputAssetID == created.OutputAssetID {
		t.Fatalf("shared body was edited in place: %#v", separated)
	}
	wantSeparated := platform.Change{
		Resource: platform.AssetResource, ID: separated.OutputAssetID, Kind: "created",
	}
	if len(separated.Changes) != 2 || separated.Changes[0] != wantSeparated ||
		separated.Changes[1] != nodeChange {
		t.Fatalf("copy-on-write changes = %#v", separated.Changes)
	}
	preservedAsset, err := assets.GetAsset(ctx, created.OutputAssetID)
	if err != nil {
		t.Fatal(err)
	}
	if preservedAsset.TextBody != "修订正文" {
		t.Fatalf("copy-on-write polluted the shared asset = %#v", preservedAsset)
	}
	holderNode, err := nodes.GetNode(ctx, holder.ID)
	if err != nil {
		t.Fatal(err)
	}
	if holderNode.CurrentAssetID != created.OutputAssetID ||
		holderNode.TextBody != "修订正文" {
		t.Fatalf("shared reference changed = %#v", holderNode)
	}
	current, err = nodes.GetNode(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.CurrentAssetID != separated.OutputAssetID || current.TextBody != "分离正文" {
		t.Fatalf("node after copy-on-write = %#v", current)
	}
	if countRowsInStore(t, store, "generation_versions") != 0 ||
		countRowsInStore(t, store, "asset_metadata") != 0 {
		t.Fatal("text outcome created a generation version or asset metadata")
	}
}

func TestTextOutcomeStatementsRejectNonTextTarget(t *testing.T) {
	ctx := context.Background()
	store, _, _, nodes, _ := newTestNodeStore(t)
	target, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	builder := node.NewOutcomeStatementBuilder(nodes)
	err = store.WithWrite(ctx, func(txCtx context.Context) error {
		_, buildErr := builder.BuildTextOutcomeStatements(txCtx, generation.TextOutcome{
			ProjectID: "project", NodeID: target.ID, Body: "正文",
		})
		return buildErr
	})
	if err == nil || err.Error() != "node: outcome target changed" {
		t.Fatalf("error = %v, want %q", err, "node: outcome target changed")
	}
}

func TestMediaOutcomeStatementsAdvanceVersionAndNodeContent(t *testing.T) {
	fixture := newMediaOutcomeFixture(t)
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: "UPDATE nodes SET next_version_number=4 WHERE id=?", Args: []any{fixture.target.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	outcome := fixture.validOutcome()
	var plan generation.MediaOutcomePlan
	err := fixture.store.WithWrite(fixture.ctx, func(ctx context.Context) error {
		var buildErr error
		plan, buildErr = fixture.builder.BuildMediaOutcomeStatements(ctx, outcome)
		if buildErr != nil {
			return buildErr
		}
		statements := []sqlite.Statement{{
			SQL: `INSERT INTO generation_versions(
				id,project_id,node_id,task_id,version_number,output_asset_id,created_at
			) VALUES(?,?,?,NULL,?,?,1)`,
			Args: []any{
				outcome.VersionID, outcome.ProjectID, outcome.NodeID,
				plan.VersionNumber, outcome.OutputAssetID,
			},
		}}
		statements = append(statements, plan.Statements...)
		_, err := fixture.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	if plan.VersionNumber != 4 {
		t.Fatalf("plan version number = %d, want 4", plan.VersionNumber)
	}
	wantChange := platform.Change{
		Resource: platform.NodeResource, ID: fixture.target.ID, Kind: "updated",
	}
	if len(plan.Changes) != 1 || plan.Changes[0] != wantChange {
		t.Fatalf("plan changes = %#v, want only %#v", plan.Changes, wantChange)
	}
	current, err := fixture.nodes.GetNode(fixture.ctx, fixture.target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.CurrentAssetID != fixture.outputID ||
		current.SelectedVersionID != outcome.VersionID ||
		!current.TypeLocked || current.NextVersionNumber != 5 {
		t.Fatalf("node after media outcome = %#v", current)
	}
}

func TestMediaOutcomeStatementsRejectInvalidTargetAndOutput(t *testing.T) {
	fixture := newMediaOutcomeFixture(t)
	if _, err := fixture.build(fixture.validOutcome()); err != nil {
		t.Fatalf("valid media outcome = %v", err)
	}
	cases := []struct {
		name    string
		mutate  func(*generation.MediaOutcome)
		message string
	}{
		{
			name:    "missing target",
			mutate:  func(outcome *generation.MediaOutcome) { outcome.NodeID = "missing-node" },
			message: "node: not found: missing-node",
		},
		{
			name:    "project mismatch",
			mutate:  func(outcome *generation.MediaOutcome) { outcome.ProjectID = "other-project" },
			message: "node: outcome target changed",
		},
		{
			name:    "node kind mismatch",
			mutate:  func(outcome *generation.MediaOutcome) { outcome.NodeKind = "video" },
			message: "node: outcome target changed",
		},
		{
			name:    "missing version id",
			mutate:  func(outcome *generation.MediaOutcome) { outcome.VersionID = "" },
			message: "node: media outcome does not match target",
		},
		{
			name:    "missing output asset",
			mutate:  func(outcome *generation.MediaOutcome) { outcome.OutputAssetID = "" },
			message: "node: media outcome does not match target",
		},
		{
			name:    "output project mismatch",
			mutate:  func(outcome *generation.MediaOutcome) { outcome.OutputProjectID = "other-project" },
			message: "node: media outcome does not match target",
		},
		{
			name:    "output kind mismatch",
			mutate:  func(outcome *generation.MediaOutcome) { outcome.OutputKind = "video" },
			message: "node: media outcome does not match target",
		},
	}
	for _, current := range cases {
		current := current
		t.Run(current.name, func(t *testing.T) {
			outcome := fixture.validOutcome()
			current.mutate(&outcome)
			_, err := fixture.build(outcome)
			if err == nil || err.Error() != current.message {
				t.Fatalf("error = %v, want %q", err, current.message)
			}
		})
	}
}
