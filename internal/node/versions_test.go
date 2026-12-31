package node_test

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestNodeVersionsListSelectLocksAndErrors(t *testing.T) {
	t.Parallel()
	t.Run("list_orders_hydrates_and_counts", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, _ := newTestNodeStore(t)
		c, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		a1 := importTestImage(t, assets, "project", "first.png", 6, 4).ID
		a2 := importTestImage(t, assets, "project", "second.png", 6, 4).ID
		insertVersion(t, store, c.ID, "version-2", 2, a2, 200)
		insertVersion(t, store, c.ID, "version-1", 1, a1, 100)
		if _, err := store.Transaction(ctx, []sqlite.Statement{{SQL: "UPDATE nodes SET current_asset_id=?,selected_version_id=? WHERE id=?", Args: []any{a1, "version-1", c.ID}}}); err != nil {
			t.Fatal(err)
		}
		vers, err := nodes.ListNodeVersions(ctx, c.ID)
		if err != nil || len(vers) != 2 || vers[0].ID != "version-1" || !vers[0].Selected || vers[0].Media.MediaURL == "" ||
			vers[1].ID != "version-2" || vers[1].Selected || vers[1].Media.MediaURL == "" {
			t.Fatalf("versions = %#v, err=%v", vers, err)
		}
		d, _ := nodes.GetNode(ctx, c.ID)
		enriched, err := nodes.EnrichNodeSummaries(ctx, "project", []node.Node{{ID: c.ID, ProjectID: "project", Type: "image", CurrentAssetID: a1, SelectedVersionID: "version-1"}})
		if err != nil || d.VersionCount != 2 || len(enriched) != 1 || enriched[0].VersionCount != 2 {
			t.Fatalf("counts d=%#v enriched=%#v err=%v", d, enriched, err)
		}
	})

	t.Run("select_switches_without_mutating_config", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, _ := newTestNodeStore(t)
		c, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		a1 := importTestImage(t, assets, "project", "select-1.png", 6, 4).ID
		a2 := importTestImage(t, assets, "project", "select-2.png", 6, 4).ID
		insertVersion(t, store, c.ID, "version-1", 1, a1, 100)
		insertVersion(t, store, c.ID, "version-2", 2, a2, 200)
		if _, err := store.Transaction(ctx, []sqlite.Statement{{SQL: "UPDATE nodes SET next_version_number=7 WHERE id=?", Args: []any{c.ID}}}); err != nil {
			t.Fatal(err)
		}
		config, err := nodes.GetNodeConfig(ctx, c.ID)
		if err != nil {
			t.Fatal(err)
		}
		config.Prompt = promptTokens("保持这份草稿")
		if _, err := nodes.SaveNodeConfig(ctx, c.ID, config); err != nil {
			t.Fatal(err)
		}
		before, _ := nodes.GetNodeConfig(ctx, c.ID)
		for _, tc := range []struct{ vid, aid string }{{"version-1", a1}, {"version-2", a2}} {
			sel, err := nodes.SelectNodeVersion(ctx, c.ID, tc.vid)
			after, _ := nodes.GetNodeConfig(ctx, c.ID)
			if err != nil || sel.CurrentAssetID != tc.aid || sel.SelectedVersionID != tc.vid ||
				!sel.TypeLocked || sel.NextVersionNumber != 7 || !reflect.DeepEqual(after, before) {
				t.Fatalf("select %s = %#v, err=%v", tc.vid, sel, err)
			}
		}
	})

	t.Run("task_lock_and_foreign_version_and_missing_metadata", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, _ := newTestNodeStore(t)
		n1, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		n2, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		out := importTestImage(t, assets, "project", "locked.png", 6, 4).ID
		insertVersion(t, store, n1.ID, "version-1", 1, out, 100)
		insertVersion(t, store, n2.ID, "version-other", 1, out, 100)
		if _, err := store.Transaction(ctx, []sqlite.Statement{
			{SQL: "UPDATE nodes SET current_asset_id=?,selected_version_id=? WHERE id=?", Args: []any{out, "version-1", n1.ID}},
			{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('running-task','project',?,'image','running','provider','image-01','reference',1,1)`, Args: []any{n1.ID}},
		}); err != nil {
			t.Fatal(err)
		}
		if vers, err := nodes.ListNodeVersions(ctx, n1.ID); err != nil || len(vers) != 1 {
			t.Fatalf("locked listing = %#v, %v", vers, err)
		}
		if _, err := nodes.SelectNodeVersion(ctx, n1.ID, "version-1"); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("locked select = %v", err)
		}
		if _, err := nodes.DeleteGenerationVersion(ctx, n1.ID, "version-1"); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("locked delete = %v", err)
		}
		if _, err := nodes.ApplyVersionConfig(ctx, n1.ID, "version-1", 0, "[]", ""); !errors.Is(err, generation.ErrNodeLocked) {
			t.Fatalf("locked apply = %v", err)
		}

		if _, err := nodes.SelectNodeVersion(ctx, n2.ID, "version-1"); !errors.Is(err, node.ErrVersionNotFound) {
			t.Fatalf("foreign select = %v", err)
		}
		if _, err := nodes.DeleteGenerationVersion(ctx, n2.ID, "version-1"); !errors.Is(err, node.ErrVersionNotFound) {
			t.Fatalf("foreign delete = %v", err)
		}
		if _, err := nodes.ApplyVersionConfig(ctx, n2.ID, "version-1", 0, "[]", ""); !errors.Is(err, node.ErrVersionNotFound) {
			t.Fatalf("foreign apply = %v", err)
		}
		if _, err := nodes.ApplyVersionConfig(ctx, n2.ID, "version-other", 0, "[]", ""); err == nil {
			t.Fatal("version without metadata applied")
		}
		if got := testkit.RowCount(t, store, "SELECT COUNT(*) FROM node_config"); got != 0 {
			t.Fatalf("metadata failure wrote %d configs", got)
		}
	})
}

func TestDeleteGenerationVersionKeepsCounterAndOutputs(t *testing.T) {
	t.Parallel()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetMediaBytes(testkit.PNG(8, 5), nil, nil)
	f := newMiniMaxEnv(t, defaultEngineOptions())
	provider := createMiniMaxProvider(t, f, "版本删除账号", fake.URL(), "version-key")
	c, err := f.nodes.CreateNodeForTest(f.ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	model := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if _, err := f.nodes.SaveNodeConfig(f.ctx, c.ID, node.NodeConfig{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image", Prompt: promptTokens("版本历史"),
		Params: generation.DefaultParamValues(model.Capabilities, "text-to-image"),
	}); err != nil {
		t.Fatal(err)
	}
	s1, err := f.nodes.SubmitNodeTask(f.ctx, c.ID)
	if err != nil {
		t.Fatal(err)
	}
	d1 := waitForTask(t, f.catalog, s1.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
	s2, err := f.nodes.SubmitNodeTask(f.ctx, c.ID)
	if err != nil {
		t.Fatal(err)
	}
	d2 := waitForTask(t, f.catalog, s2.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })

	vers, err := f.nodes.ListNodeVersions(f.ctx, c.ID)
	if err != nil || len(vers) != 2 {
		t.Fatalf("versions = %#v err=%v", vers, err)
	}
	v1, v2 := vers[0], vers[1]
	if _, err := f.nodes.DeleteGenerationVersion(f.ctx, c.ID, v2.ID); !errors.Is(err, node.ErrCannotDeleteSelectedVersion) {
		t.Fatalf("delete selected = %v", err)
	}
	rem, err := f.nodes.DeleteGenerationVersion(f.ctx, c.ID, v1.ID)
	if err != nil || len(rem) != 1 || rem[0].ID != v2.ID || !rem[0].Selected {
		t.Fatalf("remaining = %#v, err=%v", rem, err)
	}
	detail, _ := f.nodes.GetNode(f.ctx, c.ID)
	if detail.NextVersionNumber != 3 || detail.SelectedVersionID != v2.ID || detail.CurrentAssetID != d2.OutputAssetID || detail.VersionCount != 1 {
		t.Fatalf("node after delete = %#v", detail)
	}
	if _, err := f.assets.GetAsset(f.ctx, d1.OutputAssetID); err != nil {
		t.Fatalf("deleted output asset gone: %v", err)
	}
	if meta, err := f.assets.GetAssetMetadata(f.ctx, d1.OutputAssetID); err != nil || meta == nil {
		t.Fatalf("deleted version metadata = %#v, %v", meta, err)
	}
	s3, err := f.nodes.SubmitNodeTask(f.ctx, c.ID)
	if err != nil {
		t.Fatal(err)
	}
	d3 := waitForTask(t, f.catalog, s3.ID, func(s generation.TaskSummary) bool { return s.Status == generation.TaskStatusSucceeded })
	vers, _ = f.nodes.ListNodeVersions(f.ctx, c.ID)
	if len(vers) != 2 || vers[0].VersionNumber != 2 || vers[1].VersionNumber != 3 || vers[1].OutputAssetID != d3.OutputAssetID || !vers[1].Selected {
		t.Fatalf("versions after V3 = %#v", vers)
	}
}

func TestApplyVersionConfigToConfigRules(t *testing.T) {
	t.Parallel()
	t.Run("preserves_wires_skips_historical_and_conflicts_stale", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, catalog := newTestNodeStore(t)
		providerState, _ := catalog.GetProvidersState(ctx)
		providers := providerState.Providers
		pid := providers[0].ID
		model := catalog.ResolveModelForNode(ctx, pid, "MiniMax-H3-Image", generation.NodeKindImage)
		target, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		txtSrc, err := nodes.CreateNodeForTest(ctx, "project", "text")
		if err != nil {
			t.Fatal(err)
		}
		imgSrc, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		wireTxtNode, err := nodes.UpdateTextNodeBody(ctx, txtSrc.ID, "当前文本连线")
		if err != nil {
			t.Fatal(err)
		}
		wireImg := importTestImage(t, assets, "project", "wire-image.png", 6, 4)
		if _, err := nodes.FillEmptyNodeFromAsset(ctx, imgSrc.ID, wireImg.ID); err != nil {
			t.Fatal(err)
		}
		if err := nodes.AddNodeReference(ctx, txtSrc.ID, target.ID); err != nil {
			t.Fatal(err)
		}
		if err := nodes.AddNodeReference(ctx, imgSrc.ID, target.ID); err != nil {
			t.Fatal(err)
		}
		config, err := nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		config.ProviderID, config.ModelID, config.InputMode = pid, "MiniMax-H3-Image", "reference"
		config.Prompt = promptTokens("当前草稿提示词")
		config.Params = generation.DefaultParamValues(model.Capabilities, "reference")
		config.References = []node.ReferenceSlot{
			{Kind: "node_reference", SourceNodeID: imgSrc.ID, Role: "reference"},
			{Kind: "node_reference", SourceNodeID: txtSrc.ID, Role: "reference"},
		}
		before, err := nodes.SaveNodeConfig(ctx, target.ID, config)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := store.Transaction(ctx, []sqlite.Statement{{
			SQL:  `INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,name,created_at) VALUES(?,?,?,?,?,?,?)`,
			Args: []any{"shared-blob-image", "project", wireImg.Kind, wireImg.BlobID, "", "shared-blob.png", 300},
		}}); err != nil {
			t.Fatal(err)
		}
		oldTxt, err := assets.CreateText(ctx, "project", "已断开的旧文本")
		if err != nil {
			t.Fatal(err)
		}
		output := importTestImage(t, assets, "project", "metadata-output.png", 6, 4)
		indep := importTestImage(t, assets, "project", "metadata-independent.png", 6, 4)
		paramsJSON, _ := json.Marshal(generation.DefaultParamValues(model.Capabilities, "reference"))
		if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
			AssetID: output.ID, ProjectID: "project", ProviderID: pid, ModelID: "MiniMax-H3-Image",
			InputMode: "reference", Prompt: asset.ArchivedPromptTokensFromText("历史提示词"), ParamsJSON: string(paramsJSON),
			Inputs: []asset.AssetMetadataInput{
				{SlotIndex: 0, Role: "reference", Kind: "text", InputAssetID: wireTxtNode.CurrentAssetID},
				{SlotIndex: 1, Role: "reference", Kind: "text", InputAssetID: oldTxt.ID, Name: "未连线文本.txt"},
				{SlotIndex: 2, Role: "reference", Kind: "text", InputAssetID: oldTxt.ID, Name: "已删除文本.txt", Removed: true},
				{SlotIndex: 3, Role: "reference", Kind: "image", InputAssetID: wireImg.ID, InputBlobID: wireImg.BlobID},
				{SlotIndex: 4, Role: "reference", Kind: "image", InputAssetID: "shared-blob-image", InputBlobID: wireImg.BlobID},
				{SlotIndex: 5, Role: "reference", Kind: "image", InputAssetID: "shared-blob-image", InputBlobID: wireImg.BlobID, Name: "已删除图片.png", Removed: true},
				{SlotIndex: 6, Role: "reference", Kind: "image", InputAssetID: indep.ID, InputBlobID: indep.BlobID},
			},
		}); err != nil {
			t.Fatal(err)
		}
		insertVersion(t, store, target.ID, "version-1", 1, output.ID, 400)

		applied, err := nodes.ApplyVersionConfig(ctx, target.ID, "version-1", int64(before.Revision), testWireSignature(before.References), "")
		if err != nil || applied.SkippedRemovedCount != 2 || applied.SkippedUnwiredTextCount != 1 ||
			!reflect.DeepEqual(applied.SkippedRemovedNames, []string{"已删除文本.txt", "已删除图片.png"}) ||
			!reflect.DeepEqual(applied.SkippedUnwiredTextNames, []string{"未连线文本.txt"}) ||
			applied.Config.Revision != before.Revision+1 || promptText(applied.Config.Prompt) != "历史提示词" ||
			len(applied.Config.References) != 4 ||
			applied.Config.References[0].SourceNodeID != imgSrc.ID ||
			applied.Config.References[1].SourceNodeID != txtSrc.ID ||
			applied.Config.References[2].AssetID != "shared-blob-image" ||
			applied.Config.References[3].AssetID != indep.ID {
			t.Fatalf("applied = %#v, err=%v", applied, err)
		}
		if d, _ := nodes.GetNode(ctx, target.ID); len(d.NodeReferences) != 2 || d.NextVersionNumber != 1 {
			t.Fatalf("node after apply = %#v", d)
		}
		if testkit.RowCount(t, store, "SELECT COUNT(*) FROM node_config_assets WHERE node_id=?", target.ID) != 2 {
			t.Fatal("config asset index after apply mismatch")
		}
		if _, err := nodes.ApplyVersionConfig(ctx, target.ID, "version-1", int64(before.Revision), testWireSignature(before.References), ""); !errors.Is(err, node.ErrConfigRevisionConflict) {
			t.Fatalf("stale apply = %v", err)
		}
	})

	t.Run("same_blob_roles_and_over_quota", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, catalog := newTestNodeStore(t)
		providerState, _ := catalog.GetProvidersState(ctx)
		providers := providerState.Providers
		pid := providers[0].ID

		mVideo := catalog.ResolveModelForNode(ctx, pid, "MiniMax-Hailuo-02", generation.NodeKindVideo)
		tv, err := nodes.CreateNodeForTest(ctx, "project", "video")
		if err != nil {
			t.Fatal(err)
		}
		inImg := importTestImage(t, assets, "project", "multi-role.png", 6, 4)
		outVid := importTestVideoMP4(t, assets, "project", "out.mp4")
		pjVid, _ := json.Marshal(generation.DefaultParamValues(mVideo.Capabilities, "first-last-frame"))
		if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
			AssetID: outVid.ID, ProjectID: "project", ProviderID: pid, ModelID: "MiniMax-Hailuo-02",
			InputMode: "first-last-frame", Prompt: asset.ArchivedPromptTokensFromText("首尾帧"), ParamsJSON: string(pjVid),
			Inputs: []asset.AssetMetadataInput{
				{SlotIndex: 0, Role: "first_frame", Kind: "image", InputAssetID: inImg.ID, InputBlobID: inImg.BlobID},
				{SlotIndex: 1, Role: "last_frame", Kind: "image", InputAssetID: inImg.ID, InputBlobID: inImg.BlobID},
			},
		}); err != nil {
			t.Fatal(err)
		}
		insertVersion(t, store, tv.ID, "v-same", 1, outVid.ID, 100)
		apSame, err := nodes.ApplyVersionConfig(ctx, tv.ID, "v-same", 0, "[]", "")
		if err != nil || len(apSame.Config.Evaluated.SubmitErrors) != 0 || len(apSame.Config.References) != 2 ||
			apSame.Config.References[0].Role != "first_frame" || apSame.Config.References[1].Role != "last_frame" {
			t.Fatalf("same-blob roles = %#v, err=%v", apSame, err)
		}

		mImg := catalog.ResolveModelForNode(ctx, pid, "image-01", generation.NodeKindImage)
		ti, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		i1 := importTestImage(t, assets, "project", "oq-1.png", 6, 4)
		i2 := importTestImage(t, assets, "project", "oq-2.png", 6, 4)
		oi := importTestImage(t, assets, "project", "oq-out.png", 6, 4)
		pjImg, _ := json.Marshal(generation.DefaultParamValues(mImg.Capabilities, "reference"))
		if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
			AssetID: oi.ID, ProjectID: "project", ProviderID: pid, ModelID: "image-01",
			InputMode: "reference", Prompt: asset.ArchivedPromptTokensFromText("超配额"), ParamsJSON: string(pjImg),
			Inputs: []asset.AssetMetadataInput{
				{SlotIndex: 0, Role: "reference", Kind: "image", InputAssetID: i1.ID, InputBlobID: i1.BlobID},
				{SlotIndex: 1, Role: "reference", Kind: "image", InputAssetID: i2.ID, InputBlobID: i2.BlobID},
			},
		}); err != nil {
			t.Fatal(err)
		}
		insertVersion(t, store, ti.ID, "v-oq", 1, oi.ID, 100)
		apOQ, err := nodes.ApplyVersionConfig(ctx, ti.ID, "v-oq", 0, "[]", "")
		if err != nil || len(apOQ.Config.Evaluated.SubmitErrors) == 0 || len(apOQ.Config.References) != 2 {
			t.Fatalf("over-quota config = %#v, err=%v", apOQ, err)
		}
		if _, err := nodes.SubmitNodeTask(ctx, ti.ID); err == nil || testkit.RowCount(t, store, "SELECT COUNT(*) FROM generation_tasks") != 0 {
			t.Fatalf("over-quota config submitted")
		}
	})
}

func TestDeleteAndRestoreSelectionStatements(t *testing.T) {
	t.Parallel()
	t.Run("captures_versions_repairs_downstream_and_deletes_edge", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, _ := newTestNodeStore(t)
		src, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		target, err := nodes.CreateNodeForTest(ctx, "project", "video")
		if err != nil {
			t.Fatal(err)
		}
		cur := importTestImage(t, assets, "project", "del-cur.png", 6, 4)
		ver := importTestImage(t, assets, "project", "del-ver.png", 6, 4)
		if _, err := nodes.FillEmptyNodeFromAsset(ctx, src.ID, cur.ID); err != nil {
			t.Fatal(err)
		}
		insertVersion(t, store, src.ID, "version-1", 1, ver.ID, 10)
		if err := nodes.AddNodeReference(ctx, src.ID, target.ID); err != nil {
			t.Fatal(err)
		}
		before, err := nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}

		plan, err := nodes.DeleteSelectionStatements(ctx, []string{src.ID}, nil)
		if err != nil || len(plan.DeletedNodes) != 1 || len(plan.DeletedNodes[0].Versions) != 1 ||
			len(plan.References) != 1 || len(plan.AffectedNodeIDs) != 1 || plan.AffectedNodeIDs[0] != target.ID {
			t.Fatalf("delete plan = %#v, err=%v", plan, err)
		}
		if _, err := store.Transaction(ctx, plan.Statements); err != nil {
			t.Fatal(err)
		}
		if after, err := nodes.GetNodeConfig(ctx, target.ID); err != nil || after.Revision != before.Revision+1 || len(after.References) != 0 ||
			testkit.RowCount(t, store, "SELECT COUNT(*) FROM generation_versions") != 0 {
			t.Fatalf("after delete config=%#v, err=%v", after, err)
		}

		// Standalone edge deletion
		s2, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		t2, err := nodes.CreateNodeForTest(ctx, "project", "video")
		if err != nil {
			t.Fatal(err)
		}
		if err := nodes.AddNodeReference(ctx, s2.ID, t2.ID); err != nil {
			t.Fatal(err)
		}
		b2, err := nodes.GetNodeConfig(ctx, t2.ID)
		if err != nil {
			t.Fatal(err)
		}
		edgePlan, err := nodes.DeleteSelectionStatements(ctx, nil, []node.DeletedReferenceSnapshot{{SourceNodeID: s2.ID, TargetNodeID: t2.ID}})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := store.Transaction(ctx, edgePlan.Statements); err != nil {
			t.Fatal(err)
		}
		if a2, _ := nodes.GetNodeConfig(ctx, t2.ID); len(edgePlan.DeletedNodes) != 0 || len(edgePlan.References) != 1 ||
			a2.Revision != b2.Revision+1 || len(a2.References) != 0 {
			t.Fatalf("edge delete config = %#v", a2)
		}
	})

	t.Run("restore_rejects_default_with_deleted_media", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, _ := newTestNodeStore(t)
		c, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		cur := importTestImage(t, assets, "project", "rej-cur.png", 6, 4).ID
		ind := importTestImage(t, assets, "project", "rej-ind.png", 6, 4).ID
		if _, err := nodes.FillEmptyNodeFromAsset(ctx, c.ID, cur); err != nil {
			t.Fatal(err)
		}
		if err := nodes.SetConfigAsset(ctx, c.ID, "reference", ind); err != nil {
			t.Fatal(err)
		}
		plan, err := nodes.DeleteSelectionStatements(ctx, []string{c.ID}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := store.Transaction(ctx, plan.Statements); err != nil {
			t.Fatal(err)
		}
		if _, err := assets.DeleteProjectAsset(ctx, cur, nil, false); err != nil {
			t.Fatal(err)
		}
		if _, err := assets.DeleteProjectAsset(ctx, ind, nil, false); err != nil {
			t.Fatal(err)
		}
		_, res, err := nodes.RestoreNodesStatements(ctx, "project", plan.DeletedNodes, nil, node.RestoreNodesOptions{})
		if !errors.Is(err, node.ErrRestoreMediaDeleted) || res.SkippedNodeCount != 1 || res.SkippedAssetCount != 2 || len(res.RestoredNodeIDs) != 0 {
			t.Fatalf("restore rejected = %#v, err=%v", res, err)
		}
	})

	t.Run("restore_custom_config_empty_node_and_surviving_versions", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, _ := newTestNodeStore(t)
		custom, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		cur := importTestImage(t, assets, "project", "c-cur.png", 6, 4).ID
		ind := importTestImage(t, assets, "project", "c-ind.png", 6, 4).ID
		if _, err := nodes.FillEmptyNodeFromAsset(ctx, custom.ID, cur); err != nil {
			t.Fatal(err)
		}
		if err := nodes.SetConfigAsset(ctx, custom.ID, "reference", ind); err != nil {
			t.Fatal(err)
		}
		d, err := nodes.GetNodeConfig(ctx, custom.ID)
		if err != nil {
			t.Fatal(err)
		}
		d.Prompt = promptTokens("保留自定义提示词")
		if _, err := nodes.SaveNodeConfig(ctx, custom.ID, d); err != nil {
			t.Fatal(err)
		}
		empty, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}

		plan, err := nodes.DeleteSelectionStatements(ctx, []string{custom.ID, empty.ID}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := store.Transaction(ctx, plan.Statements); err != nil {
			t.Fatal(err)
		}
		if _, err := assets.DeleteProjectAsset(ctx, cur, nil, false); err != nil {
			t.Fatal(err)
		}
		if _, err := assets.DeleteProjectAsset(ctx, ind, nil, false); err != nil {
			t.Fatal(err)
		}
		stmts, res, err := nodes.RestoreNodesStatements(ctx, "project", plan.DeletedNodes, nil, node.RestoreNodesOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := store.Transaction(ctx, stmts); err != nil {
			t.Fatal(err)
		}
		rest, err := nodes.GetNode(ctx, custom.ID)
		if err != nil || len(res.RestoredNodeIDs) != 2 || res.SkippedAssetCount != 2 ||
			rest.CurrentAssetID != "" || promptText(rest.Config.Prompt) != "保留自定义提示词" {
			t.Fatalf("restore custom res=%#v rest=%#v err=%v", res, rest, err)
		}
		if _, err := nodes.GetNode(ctx, empty.ID); err != nil {
			t.Fatalf("empty node missing: %v", err)
		}

		// Surviving versions and task_id preservation
		c2, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		first := importTestImage(t, assets, "project", "k-1.png", 6, 4).ID
		curr := importTestImage(t, assets, "project", "k-2.png", 6, 4).ID
		third := importTestImage(t, assets, "project", "k-3.png", 6, 4).ID
		occ := importTestImage(t, assets, "project", "k-occ.png", 6, 4).ID
		if _, err := store.Transaction(ctx, []sqlite.Statement{
			{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES
				('task-valid','project',?,'image','succeeded','provider','model','mode',1,1),
				('task-deleted','project',?,'image','succeeded','provider','model','mode',1,1),
				('task-occupied','project',?,'image','succeeded','provider','model','mode',1,1)`, Args: []any{c2.ID, c2.ID, c2.ID}},
			{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES
				('version-1','project',?,'task-valid',1,?,1),('version-2','project',?,'task-deleted',2,?,2),('version-3','project',?,'task-occupied',3,?,3)`,
				Args: []any{c2.ID, first, c2.ID, curr, c2.ID, third}},
			{SQL: `UPDATE nodes SET current_asset_id=?,selected_version_id='version-2',next_version_number=9 WHERE id=?`, Args: []any{curr, c2.ID}},
		}); err != nil {
			t.Fatal(err)
		}
		p2, err := nodes.DeleteSelectionStatements(ctx, []string{c2.ID}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := store.Transaction(ctx, p2.Statements); err != nil {
			t.Fatal(err)
		}
		if _, err := store.Transaction(ctx, []sqlite.Statement{
			{SQL: "DELETE FROM generation_tasks WHERE id='task-deleted'"},
			{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES('occupied-version','project',?,'task-occupied',99,?,99)`, Args: []any{c2.ID, occ}},
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := assets.DeleteProjectAsset(ctx, curr, nil, false); err != nil {
			t.Fatal(err)
		}
		s3, r3, err := nodes.RestoreNodesStatements(ctx, "project", p2.DeletedNodes, nil, node.RestoreNodesOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := store.Transaction(ctx, s3); err != nil {
			t.Fatal(err)
		}
		rest2, _ := nodes.GetNode(ctx, c2.ID)
		if err != nil || len(r3.RestoredNodeIDs) != 1 || r3.SkippedAssetCount != 1 || r3.SkippedVersionCount != 1 ||
			rest2.NextVersionNumber != 9 || rest2.VersionCount != 3 || rest2.SelectedVersionID != "" {
			t.Fatalf("restore versions = %#v rest=%#v err=%v", r3, rest2, err)
		}
		rows, _ := store.Query(ctx, `SELECT id,COALESCE(task_id,'') FROM generation_versions WHERE node_id=? AND id IN ('version-1','version-3') ORDER BY version_number`, c2.ID)
		if len(rows.Values) != 2 || rows.Values[0][1] != "task-valid" || rows.Values[1][1] != "" {
			t.Fatalf("restored task_ids = %#v", rows.Values)
		}
	})
}

func TestVersionSwitchWireSignatureAndSelectedVersionGuards(t *testing.T) {
	t.Parallel()
	t.Run("select_version_with_config_rejects_wire_signature_mismatch_atomically", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, catalog := newTestNodeStore(t)
		providerState, _ := catalog.GetProvidersState(ctx)
		providers := providerState.Providers
		pid := providers[0].ID
		model := catalog.ResolveModelForNode(ctx, pid, "image-01", generation.NodeKindImage)
		pj, _ := json.Marshal(generation.DefaultParamValues(model.Capabilities, "text"))

		target, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		src1, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		src2, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		img1 := importTestImage(t, assets, "project", "src1-a.png", 4, 4)
		if _, err := nodes.FillEmptyNodeFromAsset(ctx, src1.ID, img1.ID); err != nil {
			t.Fatal(err)
		}
		if err := nodes.AddNodeReference(ctx, src1.ID, target.ID); err != nil {
			t.Fatal(err)
		}
		if err := nodes.AddNodeReference(ctx, src2.ID, target.ID); err != nil {
			t.Fatal(err)
		}

		// 配置中逆序保存 src2 在前、src1 在后，校验签名与 NodeConfig.references 顺序一致
		config, err := nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		config.ProviderID, config.ModelID, config.InputMode = pid, "image-01", "reference"
		config.Prompt = promptTokens("当前提示词")
		config.References = []node.ReferenceSlot{
			{Kind: "node_reference", SourceNodeID: src2.ID, Role: "reference"},
			{Kind: "node_reference", SourceNodeID: src1.ID, Role: "reference"},
		}
		savedConfig, err := nodes.SaveNodeConfig(ctx, target.ID, config)
		if err != nil {
			t.Fatal(err)
		}

		v1Out := importTestImage(t, assets, "project", "v1-out.png", 4, 4)
		v2Out := importTestImage(t, assets, "project", "v2-out.png", 4, 4)
		if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
			AssetID: v1Out.ID, ProjectID: "project", ProviderID: pid, ModelID: "image-01",
			InputMode: "text", Prompt: asset.ArchivedPromptTokensFromText("版本一提示词"), ParamsJSON: string(pj), Inputs: []asset.AssetMetadataInput{},
		}); err != nil {
			t.Fatal(err)
		}
		if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
			AssetID: v2Out.ID, ProjectID: "project", ProviderID: pid, ModelID: "image-01",
			InputMode: "text", Prompt: asset.ArchivedPromptTokensFromText("版本二提示词"), ParamsJSON: string(pj), Inputs: []asset.AssetMetadataInput{},
		}); err != nil {
			t.Fatal(err)
		}
		insertVersion(t, store, target.ID, "ver-1", 1, v1Out.ID, 100)
		insertVersion(t, store, target.ID, "ver-2", 2, v2Out.ID, 200)
		if _, err := store.Transaction(ctx, []sqlite.Statement{{
			SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id='ver-2' WHERE id=?",
			Args: []any{v2Out.ID, target.ID},
		}}); err != nil {
			t.Fatal(err)
		}

		wireSig := func(d node.NodeConfig) string {
			return testWireSignature(d.References)
		}
		staleSig := wireSig(savedConfig)

		// 上游 src1 替换素材后，target 的 config.Revision 未变但有效连线签名已过期
		replaceTestNodeImage(t, nodes, src1.ID, "src1-b.png", 5, 5)
		if _, err := nodes.SelectNodeVersionWithConfig(ctx, target.ID, "ver-1", true, int64(savedConfig.Revision), staleSig); !errors.Is(err, node.ErrConfigRevisionConflict) {
			t.Fatalf("stale wire signature err = %v, want ErrConfigRevisionConflict", err)
		}
		// 原子性：版本指针、当前素材与草稿提示词均未被写入
		gotNode, _ := nodes.GetNode(ctx, target.ID)
		gotConfig, _ := nodes.GetNodeConfig(ctx, target.ID)
		if gotNode.SelectedVersionID != "ver-2" || gotNode.CurrentAssetID != v2Out.ID || promptText(gotConfig.Prompt) != "当前提示词" {
			t.Fatalf("atomic reject violated: node=%#v config=%#v", gotNode, gotConfig)
		}

		// applyConfig=false 时忽略连线签名，正常切换版本且不改草稿
		noCfg, err := nodes.SelectNodeVersionWithConfig(ctx, target.ID, "ver-1", false, int64(savedConfig.Revision), staleSig)
		if err != nil || noCfg.AppliedConfig || noCfg.Node.SelectedVersionID != "ver-1" {
			t.Fatalf("applyConfig=false with stale sig = %#v, err=%v", noCfg, err)
		}

		// 使用最新连线签名时成功切换版本并应用配置
		freshSig := wireSig(gotConfig)
		okRes, err := nodes.SelectNodeVersionWithConfig(ctx, target.ID, "ver-2", true, int64(gotConfig.Revision), freshSig)
		if err != nil || !okRes.AppliedConfig || okRes.Node.SelectedVersionID != "ver-2" {
			t.Fatalf("matching wire signature failed = %#v, err=%v", okRes, err)
		}

		// 无连线节点传入 "[]" 校验通过，传入非空连线签名则被原子拒绝
		noWireNode, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		nv1 := importTestImage(t, assets, "project", "nw-v1.png", 4, 4)
		if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
			AssetID: nv1.ID, ProjectID: "project", ProviderID: pid, ModelID: "image-01",
			InputMode: "text", Prompt: asset.ArchivedPromptTokensFromText("无连线版本"), ParamsJSON: string(pj), Inputs: []asset.AssetMetadataInput{},
		}); err != nil {
			t.Fatal(err)
		}
		insertVersion(t, store, noWireNode.ID, "nw-1", 1, nv1.ID, 100)
		if _, err := nodes.SelectNodeVersionWithConfig(ctx, noWireNode.ID, "nw-1", true, 0, `[{"source_node_id":"missing","asset_id":""}]`); !errors.Is(err, node.ErrConfigRevisionConflict) {
			t.Fatalf("non-empty wire sig on empty node err = %v, want ErrConfigRevisionConflict", err)
		}
		if res, err := nodes.SelectNodeVersionWithConfig(ctx, noWireNode.ID, "nw-1", true, 0, "[]"); err != nil || !res.AppliedConfig || promptText(res.ApplyResult.Config.Prompt) != "无连线版本" {
			t.Fatalf("empty wire sig [] failed = %#v, err=%v", res, err)
		}
	})

	t.Run("apply_version_config_checks_expected_selected_version_id", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, catalog := newTestNodeStore(t)
		providerState, _ := catalog.GetProvidersState(ctx)
		providers := providerState.Providers
		pid := providers[0].ID
		model := catalog.ResolveModelForNode(ctx, pid, "image-01", generation.NodeKindImage)
		pj, _ := json.Marshal(generation.DefaultParamValues(model.Capabilities, "text"))

		target, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		v1Out := importTestImage(t, assets, "project", "sel-v1.png", 4, 4)
		v2Out := importTestImage(t, assets, "project", "sel-v2.png", 4, 4)
		if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
			AssetID: v1Out.ID, ProjectID: "project", ProviderID: pid, ModelID: "image-01",
			InputMode: "text", Prompt: asset.ArchivedPromptTokensFromText("版本一配置"), ParamsJSON: string(pj), Inputs: []asset.AssetMetadataInput{},
		}); err != nil {
			t.Fatal(err)
		}
		insertVersion(t, store, target.ID, "ver-1", 1, v1Out.ID, 100)
		insertVersion(t, store, target.ID, "ver-2", 2, v2Out.ID, 200)
		if _, err := store.Transaction(ctx, []sqlite.Statement{{
			SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id='ver-2' WHERE id=?",
			Args: []any{v2Out.ID, target.ID},
		}}); err != nil {
			t.Fatal(err)
		}

		// 预期选用版本为 ver-1，但实际已被切到 ver-2 -> 拒绝且不改草稿
		if _, err := nodes.ApplyVersionConfig(ctx, target.ID, "ver-1", 0, "[]", "ver-1"); !errors.Is(err, node.ErrSelectedVersionChanged) {
			t.Fatalf("changed selected version err = %v, want ErrSelectedVersionChanged", err)
		}
		if d, _ := nodes.GetNodeConfig(ctx, target.ID); d.Revision != 0 || promptText(d.Prompt) != "" {
			t.Fatalf("ApplyVersionConfig mutated config after ErrSelectedVersionChanged: %#v", d)
		}

		// 匹配当前选用版本 ver-2 -> 正常写入
		applied, err := nodes.ApplyVersionConfig(ctx, target.ID, "ver-1", 0, "[]", "ver-2")
		if err != nil || promptText(applied.Config.Prompt) != "版本一配置" || applied.Config.Revision != 1 {
			t.Fatalf("matching expected selected version failed = %#v, err=%v", applied, err)
		}
	})

	t.Run("apply_version_config_matches_exact_asset_id_before_blob_id", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		store, assets, _, nodes, catalog := newTestNodeStore(t)
		providerState, _ := catalog.GetProvidersState(ctx)
		providers := providerState.Providers
		pid := providers[0].ID
		mVid := catalog.ResolveModelForNode(ctx, pid, "video-01", generation.NodeKindVideo)
		pjVid, _ := json.Marshal(generation.DefaultParamValues(mVid.Capabilities, "omni-reference"))

		// 两个独立资产共享同一个 BlobID（如版本回放或跨节点复用同一 Blob）
		assetA := importTestImage(t, assets, "project", "shared-a.png", 6, 4)
		if _, err := store.Transaction(ctx, []sqlite.Statement{{
			SQL:  "INSERT INTO project_assets(id,project_id,kind,blob_id,text_body,name,created_at) VALUES(?,?,?,?,'',?,?)",
			Args: []any{"shared-blob-asset-b", "project", "image", assetA.BlobID, "shared-b.png", 200},
		}}); err != nil {
			t.Fatal(err)
		}
		assetB, err := assets.GetAsset(ctx, "shared-blob-asset-b")
		if err != nil {
			t.Fatal(err)
		}
		if assetA.ID == assetB.ID || assetA.BlobID == "" || assetA.BlobID != assetB.BlobID {
			t.Fatalf("expected distinct assets sharing blob: A=%#v B=%#v", assetA, assetB)
		}
		outVid := importTestVideoMP4(t, assets, "project", "shared-blob-out.mp4")

		wireSrc, err := nodes.CreateNodeForTest(ctx, "project", "image")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := nodes.FillEmptyNodeFromAsset(ctx, wireSrc.ID, assetB.ID); err != nil {
			t.Fatal(err)
		}
		target, err := nodes.CreateNodeForTest(ctx, "project", "video")
		if err != nil {
			t.Fatal(err)
		}
		if err := nodes.AddNodeReference(ctx, wireSrc.ID, target.ID); err != nil {
			t.Fatal(err)
		}
		beforeConfig, err := nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		if len(beforeConfig.References) != 1 {
			t.Fatalf("expected 1 wire reference, got %#v", beforeConfig.References)
		}
		wireSlotID := beforeConfig.References[0].ID

		slot0, slot1 := 0, 1
		if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
			AssetID: outVid.ID, ProjectID: "project", ProviderID: pid, ModelID: "video-01",
			InputMode: "omni-reference",
			Prompt: []asset.ArchivedPromptToken{
				{Type: asset.ArchivedPromptTokenTypeRef, SlotIndex: &slot0, FallbackLabel: "shared-a"},
				{Type: asset.ArchivedPromptTokenTypeText, Text: " -> "},
				{Type: asset.ArchivedPromptTokenTypeRef, SlotIndex: &slot1, FallbackLabel: "shared-b"},
			},
			ParamsJSON: string(pjVid),
			Inputs: []asset.AssetMetadataInput{
				{SlotIndex: 0, Role: "reference", Kind: "image", InputAssetID: assetA.ID, InputBlobID: assetA.BlobID, Name: assetA.Name},
				{SlotIndex: 1, Role: "reference", Kind: "image", InputAssetID: assetB.ID, InputBlobID: assetB.BlobID, Name: assetB.Name},
			},
		}); err != nil {
			t.Fatal(err)
		}
		insertVersion(t, store, target.ID, "ver-shared-blob", 1, outVid.ID, 100)

		applied, err := nodes.ApplyVersionConfig(ctx, target.ID, "ver-shared-blob", int64(beforeConfig.Revision), testWireSignature(beforeConfig.References), "")
		if err != nil {
			t.Fatal(err)
		}
		if len(applied.Config.References) != 2 {
			t.Fatalf("expected 2 references (1 matched wire + 1 independent), got %#v", applied.Config.References)
		}
		// 精确 asset_id 匹配（slot 1 = assetB）必须命中 wireSlotID，不得被排在前面的同 Blob assetA 抢占
		indepSlot := applied.Config.References[1]
		if indepSlot.Kind != "independent_asset" || indepSlot.AssetID != assetA.ID {
			t.Fatalf("independent slot = %#v, want assetA (%s)", indepSlot, assetA.ID)
		}
		if len(applied.Config.Prompt) != 3 {
			t.Fatalf("prompt = %#v", applied.Config.Prompt)
		}
		if applied.Config.Prompt[0].SlotID != indepSlot.ID {
			t.Fatalf("prompt[0] (assetA) SlotID = %q, want independent slot %q (wire was stolen!)", applied.Config.Prompt[0].SlotID, indepSlot.ID)
		}
		if applied.Config.Prompt[2].SlotID != wireSlotID {
			t.Fatalf("prompt[2] (assetB) SlotID = %q, want wire slot %q", applied.Config.Prompt[2].SlotID, wireSlotID)
		}
	})
}
