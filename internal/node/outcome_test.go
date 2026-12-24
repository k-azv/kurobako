package node_test

import (
	"context"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestTextOutcomeStatementsCreateUpdateAndCopyOnWrite(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	assets.RegisterUsageChecker(nodes)
	target, _ := nodes.CreateNode(ctx, "project", "text")
	builder := node.NewOutcomeStatementBuilder(nodes)
	archive := func(body string) generation.TextOutcomePlan {
		t.Helper()
		var plan generation.TextOutcomePlan
		if err := store.WithWrite(ctx, func(txCtx context.Context) error {
			var err error
			if plan, err = builder.BuildTextOutcomeStatements(txCtx, generation.TextOutcome{
				ProjectID: "project", NodeID: target.ID, Body: body,
			}); err != nil {
				return err
			}
			_, err = store.Transaction(txCtx, plan.Statements)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		return plan
	}
	nodeCh := platform.Change{Resource: platform.NodeResource, ID: target.ID, Kind: "updated"}

	created := archive("第一版正文")
	if created.OutputAssetID == "" || len(created.Changes) != 2 ||
		created.Changes[0] != (platform.Change{Resource: platform.AssetResource, ID: created.OutputAssetID, Kind: "created"}) ||
		created.Changes[1] != nodeCh {
		t.Fatalf("created = %#v", created)
	}
	cur, _ := nodes.GetNode(ctx, target.ID)
	if cur.CurrentAssetID != created.OutputAssetID || cur.TextBody != "第一版正文" ||
		!cur.TypeLocked || cur.SelectedVersionID != "" || cur.NextVersionNumber != 1 {
		t.Fatalf("node after create = %#v", cur)
	}

	updated := archive("修订正文")
	if updated.OutputAssetID != created.OutputAssetID || len(updated.Changes) != 2 ||
		updated.Changes[0] != (platform.Change{Resource: platform.AssetResource, ID: created.OutputAssetID, Kind: "updated"}) ||
		updated.Changes[1] != nodeCh {
		t.Fatalf("updated = %#v", updated)
	}
	if a, _ := assets.GetAsset(ctx, created.OutputAssetID); a.TextBody != "修订正文" {
		t.Fatalf("updated asset = %#v", a)
	}

	holder, _ := nodes.CreateNode(ctx, "project", "text")
	if _, err := nodes.SetNodeContent(ctx, holder.ID, created.OutputAssetID); err != nil {
		t.Fatal(err)
	}
	separated := archive("分离正文")
	if separated.OutputAssetID == created.OutputAssetID || len(separated.Changes) != 2 ||
		separated.Changes[0] != (platform.Change{Resource: platform.AssetResource, ID: separated.OutputAssetID, Kind: "created"}) ||
		separated.Changes[1] != nodeCh {
		t.Fatalf("separated = %#v", separated)
	}
	preserved, _ := assets.GetAsset(ctx, created.OutputAssetID)
	holderNode, _ := nodes.GetNode(ctx, holder.ID)
	cur, _ = nodes.GetNode(ctx, target.ID)
	if preserved.TextBody != "修订正文" || holderNode.CurrentAssetID != created.OutputAssetID ||
		holderNode.TextBody != "修订正文" || cur.CurrentAssetID != separated.OutputAssetID || cur.TextBody != "分离正文" ||
		testkit.RowCount(t, store, "SELECT COUNT(*) FROM generation_versions") != 0 ||
		testkit.RowCount(t, store, "SELECT COUNT(*) FROM asset_metadata") != 0 {
		t.Fatalf("cow state cur=%#v preserved=%#v holder=%#v", cur, preserved, holderNode)
	}
}

func TestOutcomeStatementsRejectAndAdvanceVersion(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	target, _ := nodes.CreateNode(ctx, "project", "image")
	output := importTestImage(t, assets, "project", "outcome.png", 3, 2)
	builder := node.NewOutcomeStatementBuilder(nodes)

	if err := store.WithWrite(ctx, func(txCtx context.Context) error {
		_, err := builder.BuildTextOutcomeStatements(txCtx, generation.TextOutcome{
			ProjectID: "project", NodeID: target.ID, Body: "正文",
		})
		return err
	}); err == nil || err.Error() != "node: outcome target changed" {
		t.Fatalf("non-text target error = %v", err)
	}

	if _, err := store.Transaction(ctx, []sqlite.Statement{{SQL: "UPDATE nodes SET next_version_number=4 WHERE id=?", Args: []any{target.ID}}}); err != nil {
		t.Fatal(err)
	}
	valid := func() generation.MediaOutcome {
		return generation.MediaOutcome{
			ProjectID: "project", NodeID: target.ID, NodeKind: "image",
			VersionID: "preallocated-version", OutputAssetID: output.ID,
			OutputProjectID: "project", OutputKind: "image", AdoptAsCurrent: true,
		}
	}
	var plan generation.MediaOutcomePlan
	if err := store.WithWrite(ctx, func(txCtx context.Context) error {
		var err error
		if plan, err = builder.BuildMediaOutcomeStatements(txCtx, valid()); err != nil {
			return err
		}
		stmts := append([]sqlite.Statement{{
			SQL:  `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES(?,?,?,NULL,?,?,1)`,
			Args: []any{valid().VersionID, "project", target.ID, plan.VersionNumber, output.ID},
		}}, plan.Statements...)
		_, err = store.Transaction(txCtx, stmts)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	cur, _ := nodes.GetNode(ctx, target.ID)
	if plan.VersionNumber != 4 || len(plan.Changes) != 1 ||
		plan.Changes[0] != (platform.Change{Resource: platform.NodeResource, ID: target.ID, Kind: "updated"}) ||
		cur.CurrentAssetID != output.ID || cur.SelectedVersionID != "preallocated-version" ||
		!cur.TypeLocked || cur.NextVersionNumber != 5 {
		t.Fatalf("media outcome plan=%#v cur=%#v", plan, cur)
	}

	for _, tc := range []struct {
		name    string
		mutate  func(*generation.MediaOutcome)
		message string
	}{
		{"missing_target", func(o *generation.MediaOutcome) { o.NodeID = "missing-node" }, "node_not_found"},
		{"project_mismatch", func(o *generation.MediaOutcome) { o.ProjectID = "other-project" }, "node: outcome target changed"},
		{"node_kind_mismatch", func(o *generation.MediaOutcome) { o.NodeKind = "video" }, "node: outcome target changed"},
		{"missing_version_id", func(o *generation.MediaOutcome) { o.VersionID = "" }, "node: media outcome does not match target"},
		{"missing_output_asset", func(o *generation.MediaOutcome) { o.OutputAssetID = "" }, "node: media outcome does not match target"},
		{"output_project_mismatch", func(o *generation.MediaOutcome) { o.OutputProjectID = "other-project" }, "node: media outcome does not match target"},
		{"output_kind_mismatch", func(o *generation.MediaOutcome) { o.OutputKind = "video" }, "node: media outcome does not match target"},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			o := valid()
			tc.mutate(&o)
			err := store.WithWrite(ctx, func(txCtx context.Context) error {
				_, buildErr := builder.BuildMediaOutcomeStatements(txCtx, o)
				return buildErr
			})
			if tc.name == "missing_target" {
				if appErr := appErrorCode(t, err); appErr.Code != "node_not_found" {
					t.Fatalf("missing target error code = %q", appErr.Code)
				}
				return
			}
			if err == nil || err.Error() != tc.message {
				t.Fatalf("error = %v, want %q", err, tc.message)
			}
		})
	}
}
