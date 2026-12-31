package node_test

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestConfigDefaultsRevisionAndConfigPersistence(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, _, _, nodes, _ := newTestNodeStore(t)
	video, _ := nodes.CreateNodeForTest(ctx, "project", "video")
	config, _ := nodes.GetNodeConfig(ctx, video.ID)
	if config.Revision != 0 || config.ExpectedRevision != 0 ||
		config.ProviderName != "MiniMax 测试账号" || config.Evaluated.ModelStatus != node.ModelStatusAvailable ||
		config.ModelID != "MiniMax-H3" || config.InputMode != "omni-reference" ||
		config.Params["duration"] != "5" || config.Params["resolution"] != "768P" || config.Params["aspect_ratio"] != "16:9" ||
		config.References == nil || len(config.Evaluated.Warnings) != 0 {
		t.Fatalf("default config = %#v", config)
	}

	config.Prompt = promptTokens("第一版镜头")
	saved, _ := nodes.SaveNodeConfig(ctx, video.ID, config)
	if saved.Revision != 1 || saved.ExpectedRevision != 1 || promptText(saved.Prompt) != "第一版镜头" {
		t.Fatalf("saved = %#v", saved)
	}
	stale := config
	stale.Prompt, stale.ExpectedRevision = promptTokens("过期覆盖"), 0
	if _, err := nodes.SaveNodeConfig(ctx, video.ID, stale); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("stale save err = %v", err)
	}
	cur, _ := nodes.GetNodeConfig(ctx, video.ID)
	cur.Params["duration"] = "8"
	cur.Prompt = promptTokens("第二版镜头")
	saved, _ = nodes.SaveNodeConfig(ctx, video.ID, cur)
	reloaded, _ := nodes.GetNodeConfig(ctx, video.ID)
	if saved.Revision != 2 || reloaded.Revision != 2 || promptText(reloaded.Prompt) != "第二版镜头" ||
		reloaded.Params["duration"] != "8" {
		t.Fatalf("reloaded = %#v", reloaded)
	}
	rows, _ := store.Query(ctx, "SELECT config,revision FROM node_config WHERE node_id=?", video.ID)
	raw := rows.Values[0][0].(string)
	legacyStash := `"` + "param" + "_" + "stash" + `"`
	if strings.Contains(raw, legacyStash) {
		t.Fatalf("stored config contains forbidden legacy field %s: %s", legacyStash, raw)
	}
	for _, forbidden := range []string{`"revision"`, `"expected_revision"`, `"provider_name"`, `"errors"`, `"warnings"`, `"media"`} {
		if strings.Contains(raw, forbidden) {
			t.Fatalf("stored config contains view field %s: %s", forbidden, raw)
		}
	}
	for _, req := range []string{`"provider_id"`, `"model_id"`, `"input_mode"`, `"params"`} {
		if !strings.Contains(raw, req) {
			t.Fatalf("stored config missing %s: %s", req, raw)
		}
	}
	if rows.Values[0][1].(int64) != 2 {
		t.Fatalf("stored revision = %#v", rows.Values[0][1])
	}
}

func TestConfigEdgeProviderAndKindValidation(t *testing.T) {
	t.Parallel()
	t.Run("deleted_provider_and_wrong_kind", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		_, _, _, nodes, catalog := newTestNodeStore(t)

		video, _ := nodes.CreateNodeForTest(ctx, "project", "video")
		vd, _ := nodes.GetNodeConfig(ctx, video.ID)
		vd.ModelID = "MiniMax-H3-Image"
		if _, err := nodes.SaveNodeConfig(ctx, video.ID, vd); err == nil {
			t.Fatal("image model accepted on video node")
		}

		txt, _ := nodes.CreateNodeForTest(ctx, "project", "text")
		config, _ := nodes.GetNodeConfig(ctx, txt.ID)
		config.Prompt = promptTokens("保留提示词")
		saved, _ := nodes.SaveNodeConfig(ctx, txt.ID, config)
		_ = catalog.DeleteProvider(ctx, saved.ProviderID)

		unavail, _ := nodes.GetNodeConfig(ctx, txt.ID)
		if unavail.Evaluated.ModelStatus != node.ModelStatusUnavailable || unavail.ProviderID != saved.ProviderID ||
			unavail.ModelID != saved.ModelID || len(unavail.Evaluated.SubmitErrors) == 0 {
			t.Fatalf("deleted provider view = %#v", unavail)
		}
		unavail.Prompt = promptTokens("仍可保存")
		if kept, err := nodes.SaveNodeConfig(ctx, txt.ID, unavail); err != nil || kept.ProviderID != saved.ProviderID || kept.Revision != 2 {
			t.Fatalf("saved with deleted provider = %#v, %v", kept, err)
		}
	})

	t.Run("no_providers_readable_and_saveable", func(t *testing.T) {
		t.Parallel()
		ctx := context.Background()
		_, _, _, nodes, _ := newTestNodeStoreWithCatalog(t, generation.New(nil, nil, ""))
		img, _ := nodes.CreateNodeForTest(ctx, "project", "image")
		d, _ := nodes.GetNodeConfig(ctx, img.ID)
		if d.Revision != 0 || d.ProviderID != "" || d.Evaluated.ModelStatus != node.ModelStatusUnavailable || !hasConfigIssue(d.Evaluated.SubmitErrors, "provider_required") {
			t.Fatalf("unconfigured config = %#v", d)
		}
		d.Prompt = promptTokens("空供应商草稿")
		if s, err := nodes.SaveNodeConfig(ctx, img.ID, d); err != nil || s.Revision != 1 || promptText(s.Prompt) != "空供应商草稿" {
			t.Fatalf("save without provider = %#v, %v", s, err)
		}
	})
}

func TestReferenceAndTypeMutationsBumpRevisions(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, assets, changes, nodes, _ := newTestNodeStore(t)
	assets.RegisterUsageChecker(nodes)
	rec := testkit.NewChangeRecorder(t, changes)

	source, _ := nodes.CreateNodeForTest(ctx, "project", "text")
	target, _ := nodes.CreateNodeForTest(ctx, "project", "image")
	_ = nodes.AddNodeReference(ctx, source.ID, target.ID)
	d, _ := nodes.GetNodeConfig(ctx, target.ID)
	if d.Revision != 1 || len(d.References) != 1 || d.References[0].SourceNodeID != source.ID {
		t.Fatalf("after add ref = %#v", d)
	}
	if err := nodes.AddNodeReference(ctx, source.ID, target.ID); err == nil {
		t.Fatal("duplicate ref accepted")
	}
	_ = nodes.RemoveNodeReference(ctx, source.ID, target.ID)
	_ = nodes.RemoveNodeReference(ctx, source.ID, target.ID)
	if d, _ = nodes.GetNodeConfig(ctx, target.ID); d.Revision != 2 || len(d.References) != 0 {
		t.Fatalf("after remove ref = %#v", d)
	}
	_ = nodes.DeleteNodeForTest(ctx, source.ID)
	_ = nodes.AddNodeReference(ctx, target.ID, target.ID) // ignored self-ref

	// Verify DeleteNode downstream cascade + notification sequence
	rec.Reset()
	s2, _ := nodes.CreateNodeForTest(ctx, "project", "text")
	t2, _ := nodes.CreateNodeForTest(ctx, "project", "image")
	_ = nodes.AddNodeReference(ctx, s2.ID, t2.ID)
	_ = nodes.DeleteNodeForTest(ctx, s2.ID)
	d2, _ := nodes.GetNodeConfig(ctx, t2.ID)
	if d2.Revision != 2 || len(d2.References) != 0 {
		t.Fatalf("cascade config = %#v", d2)
	}
	type ev struct{ r, id, k string }
	var gotEv []ev
	for _, c := range rec.Snapshot() {
		gotEv = append(gotEv, ev{c.Resource, c.ID, c.Kind})
	}
	wantEv := []ev{
		{platform.NodeResource, s2.ID, "created"},
		{platform.NodeResource, t2.ID, "created"},
		{platform.NodeResource, t2.ID, "updated"},
		{platform.NodeResource, s2.ID, "deleted"},
		{platform.NodeResource, t2.ID, "updated"},
	}
	if !slices.Equal(gotEv, wantEv) {
		t.Fatalf("notifications = %#v, want %#v", gotEv, wantEv)
	}

	// ChangeNodeType resets config & bumps revision while keeping edges
	vTarget, _ := nodes.CreateNodeForTest(ctx, "project", "video")
	_ = nodes.AddNodeReference(ctx, t2.ID, vTarget.ID)
	vd, _ := nodes.GetNodeConfig(ctx, vTarget.ID)
	img := importTestImage(t, assets, "project", "config.png", 4, 3)
	vd.Prompt = promptTokens("旧视频草稿")
	vd.Params["duration"] = "10"
	vd.References = append(vd.References, node.ReferenceSlot{Kind: "independent_asset", AssetID: img.ID, Role: "reference"})
	if _, err := nodes.SaveNodeConfig(ctx, vTarget.ID, vd); err != nil {
		t.Fatal(err)
	}
	changed, _ := nodes.ChangeNodeType(ctx, vTarget.ID, "audio")
	reset, _ := nodes.GetNodeConfig(ctx, vTarget.ID)
	if changed.Type != "audio" || changed.Config.ModelID != "speech-2.8-turbo" ||
		reset.Revision != 3 || reset.InputMode != "tts" || promptText(reset.Prompt) != "" ||
		reset.Params["voice_id"] != "male-qn-qingse" || len(reset.References) != 1 || reset.References[0].SourceNodeID != t2.ID {
		t.Fatalf("type change reset = %#v", reset)
	}

	// SetConfigAsset bumps revision & protects referenced asset from deletion
	slotNode, _ := nodes.CreateNodeForTest(ctx, "project", "image")
	aA := importTestImage(t, assets, "project", "slot-a.png", 6, 2)
	aB := importTestImage(t, assets, "project", "slot-b.png", 6, 2)
	_ = nodes.SetConfigAsset(ctx, slotNode.ID, "reference", aA.ID)
	_ = nodes.SetConfigAsset(ctx, slotNode.ID, "reference", aB.ID)
	if del, _ := assets.DeleteProjectAsset(ctx, aA.ID, nil, false); del.Deleted || del.BlockedTier != asset.UsageTierBlocking {
		t.Fatalf("config asset deletion = %+v", del)
	}
	if err := nodes.SetConfigAsset(ctx, slotNode.ID, "reference", ""); err == nil {
		t.Fatal("empty slot asset accepted")
	}
	sd, _ := nodes.GetNodeConfig(ctx, slotNode.ID)
	if sd.Revision != 2 || len(sd.References) != 2 || sd.References[0].AssetID != aA.ID || sd.References[1].AssetID != aB.ID {
		t.Fatalf("slot config = %#v", sd)
	}
	sd.References = sd.References[1:]
	if _, err := nodes.SaveNodeConfig(ctx, slotNode.ID, sd); err != nil {
		t.Fatal(err)
	}
	rows, _ := store.Query(ctx, "SELECT config FROM node_config WHERE node_id=?", slotNode.ID)
	var cfg struct{ References []node.ReferenceSlot }
	_ = json.Unmarshal([]byte(rows.Values[0][0].(string)), &cfg)
	if len(cfg.References) != 1 || cfg.References[0].AssetID != aB.ID {
		t.Fatalf("persisted config refs = %#v", cfg.References)
	}
	if del, _ := assets.DeleteProjectAsset(ctx, aA.ID, nil, false); !del.Deleted {
		t.Fatalf("unreferenced asset deletion = %+v", del)
	}
}
