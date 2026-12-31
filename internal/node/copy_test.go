package node_test

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func insertCopiedNodes(
	t *testing.T,
	store *platform.Store,
	nodes *node.Service,
	projectID string,
	inputs []node.CopyNodeInput,
	copySuffix string,
) node.PreparedCopiedNodes {
	t.Helper()
	var prepared node.PreparedCopiedNodes
	err := store.WithWrite(context.Background(), func(ctx context.Context) error {
		var opErr error
		prepared, opErr = nodes.PrepareCopiedNodesStatements(ctx, projectID, inputs, copySuffix)
		if opErr != nil {
			return opErr
		}
		if len(prepared.Nodes) == 0 {
			return nil
		}
		_, opErr = store.Transaction(ctx, prepared.Statements)
		return opErr
	})
	if err != nil {
		t.Fatalf("PrepareCopiedNodesStatements: %v", err)
	}
	return prepared
}

func mustMarshalRawConfig(t *testing.T, cfg any) string {
	t.Helper()
	encoded, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func TestPrepareCopiedNodesFourKindsEmptyAndNonEmpty(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	projectID := "copy-four-kinds"

	imgAsset := importTestImage(t, assets, projectID, "hero.png", 12, 8)
	vidAsset := importTestVideoMP4(t, assets, projectID, "shot.mp4")
	audAsset := importTestAudioWAV(t, assets, projectID, "voice.wav")
	txtAsset, err := assets.CreateText(ctx, projectID, "第一场台词")
	if err != nil {
		t.Fatal(err)
	}

	beforeAssets, err := assets.ListProjectAssets(ctx, projectID)
	if err != nil {
		t.Fatal(err)
	}
	beforeBlobs := testkit.RowCount(t, store, "SELECT COUNT(*) FROM blobs")

	inputs := []node.CopyNodeInput{
		{SourceNodeID: "src-img", Type: "image", Name: "主图", CurrentAssetID: imgAsset.ID},
		{SourceNodeID: "src-vid", Type: "video", Name: "镜头", CurrentAssetID: vidAsset.ID},
		{SourceNodeID: "src-aud", Type: "audio", Name: "配音", CurrentAssetID: audAsset.ID},
		{SourceNodeID: "src-txt", Type: "text", Name: "剧本", CurrentAssetID: txtAsset.ID, TextBody: "第一场台词"},
		{SourceNodeID: "src-empty-img", Type: "image", Name: "空图"},
		{SourceNodeID: "src-empty-txt", Type: "text", Name: "空剧本"},
		{SourceNodeID: "src-dup-1", Type: "image", Name: "重复"},
		{SourceNodeID: "src-dup-2", Type: "image", Name: "重复"},
		{SourceNodeID: "src-blank", Type: "audio", Name: "   "},
	}

	first := insertCopiedNodes(t, store, nodes, projectID, inputs, "副本")
	if len(first.Nodes) != len(inputs) {
		t.Fatalf("copied count = %d, want %d", len(first.Nodes), len(inputs))
	}
	if first.SkippedNodeCount != 0 || first.SkippedAssetCount != 0 || first.SkippedReferenceCount != 0 {
		t.Fatalf("unexpected skips: %+v", first)
	}
	if len(first.CreatedAssetIDs) != 1 {
		t.Fatalf("created assets = %v, want 1 exclusive text asset", first.CreatedAssetIDs)
	}

	afterAssets, err := assets.ListProjectAssets(ctx, projectID)
	if err != nil {
		t.Fatal(err)
	}
	if len(afterAssets) != len(beforeAssets) {
		t.Fatalf("project media assets changed: %d -> %d", len(beforeAssets), len(afterAssets))
	}
	if gotBlobs := testkit.RowCount(t, store, "SELECT COUNT(*) FROM blobs"); gotBlobs != beforeBlobs {
		t.Fatalf("blob count changed: %d -> %d", beforeBlobs, gotBlobs)
	}

	bySource := map[string]node.Node{}
	for _, entry := range first.Nodes {
		loaded, err := nodes.GetNode(ctx, entry.Node.ID)
		if err != nil {
			t.Fatal(err)
		}
		if loaded.SelectedVersionID != "" || loaded.NextVersionNumber != 1 || loaded.VersionCount != 0 || !loaded.NameIsAuto {
			t.Fatalf("copied node %s bad baseline: %+v", entry.SourceNodeID, loaded)
		}
		bySource[entry.SourceNodeID] = loaded
	}

	if got := bySource["src-img"]; got.CurrentAssetID != imgAsset.ID || !got.TypeLocked || got.Name != "主图 副本" {
		t.Fatalf("img copy = %+v", got)
	}
	if got := bySource["src-vid"]; got.CurrentAssetID != vidAsset.ID || !got.TypeLocked || got.Name != "镜头 副本" {
		t.Fatalf("vid copy = %+v", got)
	}
	if got := bySource["src-aud"]; got.CurrentAssetID != audAsset.ID || !got.TypeLocked || got.Name != "配音 副本" {
		t.Fatalf("aud copy = %+v", got)
	}
	txtCopy := bySource["src-txt"]
	if txtCopy.CurrentAssetID == "" || txtCopy.CurrentAssetID == txtAsset.ID || !txtCopy.TypeLocked ||
		txtCopy.TextBody != "第一场台词" || txtCopy.Name != "剧本 副本" || first.CreatedAssetIDs[0] != txtCopy.CurrentAssetID {
		t.Fatalf("txt copy = %+v, created=%v", txtCopy, first.CreatedAssetIDs)
	}
	if _, err := nodes.UpdateTextNodeBody(ctx, txtCopy.ID, "修改后副本台词"); err != nil {
		t.Fatal(err)
	}
	origTxtAsset, err := assets.GetAsset(ctx, txtAsset.ID)
	if err != nil || origTxtAsset.TextBody != "第一场台词" {
		t.Fatalf("source text mutated: %+v, err=%v", origTxtAsset, err)
	}

	if got := bySource["src-empty-img"]; got.CurrentAssetID != "" || got.TypeLocked || got.Name != "空图 副本" {
		t.Fatalf("empty img copy = %+v", got)
	}
	if got := bySource["src-empty-txt"]; got.CurrentAssetID != "" || got.TypeLocked || got.Name != "空剧本 副本" {
		t.Fatalf("empty txt copy = %+v", got)
	}
	if bySource["src-dup-1"].Name != "重复 副本" || bySource["src-dup-2"].Name != "重复 副本 2" {
		t.Fatalf("batch duplicate names = %q, %q", bySource["src-dup-1"].Name, bySource["src-dup-2"].Name)
	}
	if bySource["src-blank"].Name != "Audio 副本" {
		t.Fatalf("blank source name = %q, want %q", bySource["src-blank"].Name, "Audio 副本")
	}

	second := insertCopiedNodes(t, store, nodes, projectID, []node.CopyNodeInput{
		{SourceNodeID: "src-img", Type: "image", Name: "主图", CurrentAssetID: imgAsset.ID},
	}, "")
	if got := second.Nodes[0].Node.Name; got != "主图 Copy" {
		t.Fatalf("empty suffix paste name = %q, want localized %q", got, "主图 Copy")
	}
	third := insertCopiedNodes(t, store, nodes, projectID, []node.CopyNodeInput{
		{SourceNodeID: "src-img", Type: "image", Name: "主图", CurrentAssetID: imgAsset.ID},
	}, "副本")
	if got := third.Nodes[0].Node.Name; got != "主图 副本 2" {
		t.Fatalf("repeated paste name = %q, want %q", got, "主图 副本 2")
	}

	if _, err := assets.DeleteProjectAsset(ctx, imgAsset.ID, nil, false); err == nil {
		t.Fatal("shared media asset should be protected from deletion")
	}
	testkit.AssertForeignKeys(t, store)
}

func TestPrepareCopiedNodesReferencesPromptRebindingAndSkipDegradation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	projectID := "copy-refs"

	extLive, err := nodes.CreateNodeForTest(ctx, projectID, "image")
	if err != nil {
		t.Fatal(err)
	}
	indepAsset := importTestImage(t, assets, projectID, "indep.png", 6, 6)
	heroAsset := importTestImage(t, assets, projectID, "hero.png", 8, 8)

	rawTargetCfg := mustMarshalRawConfig(t, map[string]any{
		"provider_id": "p1",
		"model_id":    "m1",
		"input_mode":  "reference",
		"prompt": []generation.PromptToken{
			{Type: generation.PromptTokenTypeText, Text: "Use "},
			{Type: generation.PromptTokenTypeRef, SlotID: "old-internal", FallbackLabel: "Internal"},
			{Type: generation.PromptTokenTypeText, Text: " + "},
			{Type: generation.PromptTokenTypeRef, SlotID: "old-ext-live", FallbackLabel: "ExtLive"},
			{Type: generation.PromptTokenTypeText, Text: " + "},
			{Type: generation.PromptTokenTypeRef, SlotID: "old-ext-dead", FallbackLabel: "ExtDead"},
			{Type: generation.PromptTokenTypeText, Text: " + "},
			{Type: generation.PromptTokenTypeRef, SlotID: "old-indep-live", FallbackLabel: "IndepLive"},
			{Type: generation.PromptTokenTypeText, Text: " + "},
			{Type: generation.PromptTokenTypeRef, SlotID: "old-indep-dead", FallbackLabel: "IndepDead"},
			{Type: generation.PromptTokenTypeText, Text: " + "},
			{Type: generation.PromptTokenTypeRef, SlotID: "old-skipped-src", FallbackLabel: "SkippedSrc"},
		},
		"params": map[string]string{"seed": "7"},
		"references": []node.ReferenceSlot{
			{ID: "old-internal", Kind: "node_reference", SourceNodeID: "src-a", Role: "first_frame"},
			{ID: "old-ext-live", Kind: "node_reference", SourceNodeID: extLive.ID, Role: "reference"},
			{ID: "old-ext-dead", Kind: "node_reference", SourceNodeID: "ext-deleted", Role: "reference"},
			{ID: "old-indep-live", Kind: "independent_asset", AssetID: indepAsset.ID, Role: "last_frame"},
			{ID: "old-indep-dead", Kind: "independent_asset", AssetID: "asset-deleted", Role: "reference"},
			{ID: "old-skipped-src", Kind: "node_reference", SourceNodeID: "src-missing-media", Role: "reference"},
		},
	})

	prepared := insertCopiedNodes(t, store, nodes, projectID, []node.CopyNodeInput{
		{SourceNodeID: "src-a", Type: "image", Name: "源A", CurrentAssetID: heroAsset.ID},
		{SourceNodeID: "src-missing-media", Type: "image", Name: "缺图", CurrentAssetID: "missing-primary-asset"},
		{
			SourceNodeID:      "src-b",
			Type:              "video",
			Name:              "镜头B",
			HasConfig:         true,
			RawConfig:         rawTargetCfg,
			IncomingSourceIDs: []string{"src-a", extLive.ID, "ext-deleted", "src-missing-media"},
		},
		{
			SourceNodeID:      "src-no-cfg",
			Type:              "video",
			Name:              "无配置下游",
			IncomingSourceIDs: []string{"src-a", extLive.ID, "src-missing-media"},
		},
	}, "Copy")

	if len(prepared.Nodes) != 3 {
		t.Fatalf("surviving nodes = %d, want 3 (missing-primary skipped)", len(prepared.Nodes))
	}
	if prepared.SkippedNodeCount != 1 || prepared.SkippedAssetCount != 2 || prepared.SkippedReferenceCount != 3 {
		t.Fatalf("skip counts = (%d nodes, %d assets, %d refs), want (1, 2, 3)",
			prepared.SkippedNodeCount, prepared.SkippedAssetCount, prepared.SkippedReferenceCount)
	}
	newA := prepared.Nodes[0].Node.ID
	newB := prepared.Nodes[1].Node.ID
	newNoCfg := prepared.Nodes[2].Node.ID

	loadedB, err := nodes.GetNode(ctx, newB)
	if err != nil {
		t.Fatal(err)
	}
	if loadedB.Config == nil || loadedB.Config.Revision != 1 || loadedB.Config.Params["seed"] != "7" {
		t.Fatalf("target config = %+v", loadedB.Config)
	}
	refs := loadedB.Config.References
	if len(refs) != 3 {
		t.Fatalf("remapped refs = %+v, want 3 (internal, ext-live, indep-live)", refs)
	}
	if refs[0].Kind != "node_reference" || refs[0].SourceNodeID != newA || refs[0].Role != "first_frame" || refs[0].ID == "old-internal" {
		t.Fatalf("internal slot = %+v", refs[0])
	}
	if refs[1].Kind != "node_reference" || refs[1].SourceNodeID != extLive.ID || refs[1].Role != "reference" || refs[1].ID == "old-ext-live" {
		t.Fatalf("ext live slot = %+v", refs[1])
	}
	if refs[2].Kind != "independent_asset" || refs[2].AssetID != indepAsset.ID || refs[2].Role != "last_frame" || refs[2].ID == "old-indep-live" {
		t.Fatalf("indep live slot = %+v", refs[2])
	}
	if testkit.RowCount(t, store, "SELECT COUNT(*) FROM node_config_assets WHERE node_id=? AND asset_id=?", newB, indepAsset.ID) != 1 {
		t.Fatal("node_config_assets index missing for copied independent asset")
	}

	validIDs := map[string]bool{refs[0].ID: true, refs[1].ID: true, refs[2].ID: true}
	var refTokens []generation.PromptToken
	for _, tok := range loadedB.Config.Prompt {
		if tok.Type == generation.PromptTokenTypeRef {
			refTokens = append(refTokens, tok)
		}
	}
	if len(refTokens) != 6 {
		t.Fatalf("prompt ref tokens = %+v, want 6", refTokens)
	}
	if refTokens[0].SlotID != refs[0].ID || refTokens[1].SlotID != refs[1].ID || refTokens[3].SlotID != refs[2].ID {
		t.Fatalf("live prompt ref bindings wrong: %+v vs refs %+v", refTokens, refs)
	}
	for _, tc := range []struct {
		idx   int
		oldID string
		label string
	}{
		{2, "old-ext-dead", "ExtDead"},
		{4, "old-indep-dead", "IndepDead"},
		{5, "old-skipped-src", "SkippedSrc"},
	} {
		tok := refTokens[tc.idx]
		if tok.SlotID == "" || tok.SlotID == tc.oldID || validIDs[tok.SlotID] || tok.FallbackLabel != tc.label {
			t.Fatalf("dangling ref token %d = %+v, want fresh orphan slot with label %q", tc.idx, tok, tc.label)
		}
	}
	if len(loadedB.NodeReferences) != 2 {
		t.Fatalf("node_references rows = %+v, want 2", loadedB.NodeReferences)
	}

	loadedNoCfg, err := nodes.GetNode(ctx, newNoCfg)
	if err != nil {
		t.Fatal(err)
	}
	if loadedNoCfg.Config != nil || len(loadedNoCfg.NodeReferences) != 2 {
		t.Fatalf("no-config copy = %+v, want nil config and 2 live incoming edges", loadedNoCfg)
	}
	testkit.AssertForeignKeys(t, store)
}

func TestRestoreNodesRequirePrimaryAssetSkipsMissingPerNode(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	projectID := "restore-require-primary"

	liveAsset := importTestImage(t, assets, projectID, "live.png", 4, 4)
	deadAsset := importTestImage(t, assets, projectID, "dead.png", 4, 4)
	res, err := assets.DeleteProjectAsset(ctx, deadAsset.ID, nil, false)
	if err != nil || !res.Deleted {
		t.Fatalf("delete deadAsset = %+v, err=%v", res, err)
	}

	snapshots := []node.DeletedNodeSnapshot{
		{Node: node.Node{ID: "n-live", ProjectID: projectID, Type: "image", Name: "活", NameIsAuto: true, TypeLocked: true, CurrentAssetID: liveAsset.ID, NextVersionNumber: 1}},
		{Node: node.Node{
			ID: "n-dead", ProjectID: projectID, Type: "image", Name: "死", NameIsAuto: true, TypeLocked: true, CurrentAssetID: deadAsset.ID, NextVersionNumber: 1,
			Config: &node.NodeConfig{References: []node.ReferenceSlot{{ID: "s-dead-indep", Kind: "independent_asset", AssetID: deadAsset.ID, Role: "reference"}}},
		}},
	}
	refs := []node.DeletedReferenceSnapshot{
		{SourceNodeID: "n-dead", TargetNodeID: "n-live", Role: "reference", SlotIndex: 0, SlotID: "slot-dead"},
	}

	var result node.RestoreNodesResult
	err = store.WithWrite(ctx, func(ctx context.Context) error {
		stmts, r, opErr := nodes.RestoreNodesStatements(ctx, projectID, snapshots, refs, node.RestoreNodesOptions{RequirePrimaryAsset: true})
		result = r
		if opErr != nil {
			return opErr
		}
		_, opErr = store.Transaction(ctx, stmts)
		return opErr
	})
	if err != nil {
		t.Fatalf("partial RequirePrimaryAsset restore failed: %v", err)
	}
	if len(result.RestoredNodeIDs) != 1 || result.RestoredNodeIDs[0] != "n-live" ||
		result.SkippedNodeCount != 1 || result.SkippedAssetCount != 0 || result.SkippedReferenceCount != 1 {
		t.Fatalf("partial restore result = %+v", result)
	}
	if testkit.RowCount(t, store, "SELECT COUNT(*) FROM nodes WHERE id='n-dead'") != 0 {
		t.Fatal("dead node should not be restored")
	}

	// 存活节点自身丢失的独立参考素材仍计入 SkippedAssetCount，已跳过节点的主素材与独立参考不计入
	err = store.WithWrite(ctx, func(ctx context.Context) error {
		_, r, opErr := nodes.RestoreNodesStatements(ctx, projectID, []node.DeletedNodeSnapshot{
			{Node: node.Node{
				ID: "n-live-2", ProjectID: projectID, Type: "image", Name: "活2", NameIsAuto: true, TypeLocked: true, CurrentAssetID: liveAsset.ID, NextVersionNumber: 1,
				Config: &node.NodeConfig{References: []node.ReferenceSlot{{ID: "s-live-indep", Kind: "independent_asset", AssetID: deadAsset.ID, Role: "reference"}}},
			}},
			{Node: node.Node{
				ID: "n-dead-2", ProjectID: projectID, Type: "image", Name: "死3", NameIsAuto: true, TypeLocked: true, CurrentAssetID: deadAsset.ID, NextVersionNumber: 1,
				Config: &node.NodeConfig{References: []node.ReferenceSlot{{ID: "s-dead-indep-2", Kind: "independent_asset", AssetID: deadAsset.ID, Role: "reference"}}},
			}},
		}, nil, node.RestoreNodesOptions{RequirePrimaryAsset: true})
		result = r
		return opErr
	})
	if err != nil {
		t.Fatalf("surviving missing secondary restore failed: %v", err)
	}
	if len(result.RestoredNodeIDs) != 1 || result.RestoredNodeIDs[0] != "n-live-2" ||
		result.SkippedNodeCount != 1 || result.SkippedAssetCount != 1 {
		t.Fatalf("surviving missing secondary result = %+v", result)
	}

	err = store.WithWrite(ctx, func(ctx context.Context) error {
		_, _, opErr := nodes.RestoreNodesStatements(ctx, projectID, []node.DeletedNodeSnapshot{
			{Node: node.Node{ID: "n-only-dead", ProjectID: projectID, Type: "image", Name: "死2", NameIsAuto: true, TypeLocked: true, CurrentAssetID: deadAsset.ID, NextVersionNumber: 1}},
		}, nil, node.RestoreNodesOptions{RequirePrimaryAsset: true})
		return opErr
	})
	if !errors.Is(err, node.ErrRestoreMediaDeleted) {
		t.Fatalf("all-dead RequirePrimaryAsset restore err = %v, want ErrRestoreMediaDeleted", err)
	}
	if _, ok := platform.AsAppError(err); !ok {
		t.Fatalf("expected AppError, got %T", err)
	}
	var _ asset.Asset = liveAsset
}

func TestPrepareCopiedNodesDeduplicatesTrailingCopySuffix(t *testing.T) {
	t.Parallel()
	store, _, _, nodes, _ := newTestNodeStore(t)
	projectID := "copy-suffix-dedup"

	insert := func(name, suffix string) string {
		t.Helper()
		prepared := insertCopiedNodes(t, store, nodes, projectID, []node.CopyNodeInput{
			{SourceNodeID: "src-" + name, Type: "image", Name: name},
		}, suffix)
		return prepared.Nodes[0].Node.Name
	}

	// 中文已带后缀的节点连续复刻应递增编号而非叠套「副本 副本」
	zhBase := insert("镜头 01", "副本")
	zhSecond := insert(zhBase, "副本")
	zhThird := insert(zhSecond, "副本")
	if zhBase != "镜头 01 副本" || zhSecond != "镜头 01 副本 2" || zhThird != "镜头 01 副本 3" {
		t.Fatalf("zh cascading names = (%q, %q, %q)", zhBase, zhSecond, zhThird)
	}

	// 英文已带后缀的节点连续复刻应递增编号而非叠套 "Copy Copy"
	enBase := insert("Shot 1", "Copy")
	enSecond := insert(enBase, "Copy")
	enThird := insert(enSecond, "Copy")
	if enBase != "Shot 1 Copy" || enSecond != "Shot 1 Copy 2" || enThird != "Shot 1 Copy 3" {
		t.Fatalf("en cascading names = (%q, %q, %q)", enBase, enSecond, enThird)
	}

	// 节点本身就是纯后缀名时不剥空主干
	if got := insert("副本", "副本"); got != "副本 副本" {
		t.Fatalf("bare zh suffix name = %q, want %q", got, "副本 副本")
	}
	if got := insert("Copy", "Copy"); got != "Copy Copy" {
		t.Fatalf("bare en suffix name = %q, want %q", got, "Copy Copy")
	}
	// 非正整数尾号（如 0）不按副本编号剥离
	if got := insert("镜头 01 副本 0", "副本"); got != "镜头 01 副本 0 副本" {
		t.Fatalf("zero suffix name = %q, want %q", got, "镜头 01 副本 0 副本")
	}
}
