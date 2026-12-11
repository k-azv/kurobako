package node_test

import (
	"context"
	"testing"

	"github.com/k-azv/kurobako/internal/node"
)

func TestNodeReferences(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(t)

	source, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		t.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	detail, err := nodes.GetNode(ctx, target.ID)
	if err != nil || len(detail.NodeReferences) != 1 || detail.NodeReferences[0].SourceNodeID != source.ID {
		t.Fatalf("detail=%#v err=%v", detail, err)
	}
	other, _ := nodes.CreateNode(ctx, "other-project", "image")
	for _, pair := range [][2]string{
		{source.ID, target.ID}, {source.ID, source.ID},
		{source.ID, other.ID}, {"missing", target.ID}, {source.ID, "missing"},
	} {
		if err := nodes.AddNodeReference(ctx, pair[0], pair[1]); err == nil {
			t.Fatalf("invalid reference %v accepted", pair)
		}
	}
	first, _ := assets.CreateText(ctx, "project", "first")
	if _, err := nodes.SetNodeContent(ctx, source.ID, first.ID); err != nil {
		t.Fatal(err)
	}
	second, _ := assets.CreateText(ctx, "project", "second")
	if _, err := nodes.SetNodeContent(ctx, source.ID, second.ID); err != nil {
		t.Fatal(err)
	}
	detail, err = nodes.GetNode(ctx, target.ID)
	if err != nil || len(detail.NodeReferences) != 1 || detail.NodeReferences[0].CurrentAssetID != second.ID {
		t.Fatalf("updated ref=%#v err=%v", detail, err)
	}
	if err := nodes.RemoveNodeReference(ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	detail, err = nodes.GetNode(ctx, target.ID)
	if err != nil || len(detail.NodeReferences) != 0 {
		t.Fatalf("removed ref=%#v err=%v", detail, err)
	}
}

func TestAddNodeReferenceSelectsCompatibleVideoRole(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, _, _, nodes, _ := newTestNodeStore(t)
	target, _ := nodes.CreateNode(ctx, "project", "video")
	config, _ := nodes.GetNodeConfig(ctx, target.ID)
	config.InputMode = "first-last-frame"
	if _, err := nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
		t.Fatal(err)
	}
	first, _ := nodes.CreateNode(ctx, "project", "image")
	second, _ := nodes.CreateNode(ctx, "project", "image")
	third, _ := nodes.CreateNode(ctx, "project", "image")

	assertRole := func(sourceID, want string) {
		t.Helper()
		cur, err := nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		for _, slot := range cur.References {
			if slot.SourceNodeID == sourceID {
				if slot.Role != want {
					t.Fatalf("source %s role=%q, want %q; refs=%#v", sourceID, slot.Role, want, cur.References)
				}
				return
			}
		}
		t.Fatalf("source %s missing from %#v", sourceID, cur.References)
	}

	_ = nodes.AddNodeReference(ctx, first.ID, target.ID)
	assertRole(first.ID, "first_frame")
	_ = nodes.AddNodeReference(ctx, second.ID, target.ID)
	assertRole(first.ID, "first_frame")
	assertRole(second.ID, "last_frame")
	_ = nodes.RemoveNodeReference(ctx, first.ID, target.ID)
	assertRole(second.ID, "first_frame")
	_ = nodes.AddNodeReference(ctx, first.ID, target.ID)
	assertRole(second.ID, "first_frame")
	assertRole(first.ID, "last_frame")
	_ = nodes.AddNodeReference(ctx, third.ID, target.ID)
	assertRole(second.ID, "first_frame")
	assertRole(first.ID, "last_frame")
	assertRole(third.ID, "reference")

	config, _ = nodes.GetNodeConfig(ctx, target.ID)
	for i := range config.References {
		config.References[i].Role = "last_frame"
	}
	saved, err := nodes.SaveNodeConfig(ctx, target.ID, config)
	if err != nil || saved.References[0].Role != "first_frame" ||
		saved.References[1].Role != "last_frame" || saved.References[2].Role != "reference" {
		t.Fatalf("saved roles = %#v, err=%v", saved.References, err)
	}
}

func TestConfigReferencesKeepDuplicateAssetsAndWireRolesStable(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(t)
	target, _ := nodes.CreateNode(ctx, "project", "video")
	config, _ := nodes.GetNodeConfig(ctx, target.ID)
	config.InputMode, config.Prompt = "first-last-frame", promptTokens("混排参考")
	if _, err := nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
		t.Fatal(err)
	}

	textSrc, _ := nodes.CreateNode(ctx, "project", "text")
	textSrc, _ = nodes.UpdateTextNodeBody(ctx, textSrc.ID, "旁白")
	imgSrc, _ := nodes.CreateNode(ctx, "project", "image")
	shared := importTestImage(t, assets, "project", "shared-reference.png", 9, 6)
	if _, err := nodes.SetNodeContent(ctx, imgSrc.ID, shared.ID); err != nil {
		t.Fatal(err)
	}
	_ = nodes.AddNodeReference(ctx, textSrc.ID, target.ID)
	_ = nodes.AddNodeReference(ctx, imgSrc.ID, target.ID)

	findWire := func(refs []node.ReferenceSlot, srcID string) node.ReferenceSlot {
		t.Helper()
		for _, r := range refs {
			if r.Kind == "node_reference" && r.SourceNodeID == srcID {
				return r
			}
		}
		t.Fatalf("wire %s missing in %#v", srcID, refs)
		return node.ReferenceSlot{}
	}
	type expect struct{ kind, srcID, assetID, role string }
	assertSlots := func(refs []node.ReferenceSlot, wants []expect) {
		t.Helper()
		if len(refs) != len(wants) {
			t.Fatalf("len=%d want %d: %#v", len(refs), len(wants), refs)
		}
		for i, w := range wants {
			g := refs[i]
			if g.Kind != w.kind || g.SourceNodeID != w.srcID || g.AssetID != w.assetID || g.Role != w.role {
				t.Fatalf("ref[%d] = %#v, want %#v", i, g, w)
			}
		}
	}

	config, _ = nodes.GetNodeConfig(ctx, target.ID)
	textWire := findWire(config.References, textSrc.ID)
	imgWire := findWire(config.References, imgSrc.ID)
	textWire.Role, imgWire.Role = "reference", "reference"
	config.References = []node.ReferenceSlot{
		{Kind: "independent_asset", AssetID: shared.ID, Role: "reference"},
		textWire,
		{Kind: "independent_asset", AssetID: shared.ID, Role: "first_frame"},
		imgWire,
	}
	saved, err := nodes.SaveNodeConfig(ctx, target.ID, config)
	if err != nil {
		t.Fatal(err)
	}
	assertSlots(saved.References, []expect{
		{"independent_asset", "", shared.ID, "first_frame"},
		{"node_reference", textSrc.ID, textSrc.CurrentAssetID, "reference"},
		{"independent_asset", "", shared.ID, "last_frame"},
		{"node_reference", imgSrc.ID, shared.ID, "reference"},
	})

	config, _ = nodes.GetNodeConfig(ctx, target.ID)
	config.References = []node.ReferenceSlot{config.References[3], config.References[1], config.References[2], config.References[0]}
	saved, _ = nodes.SaveNodeConfig(ctx, target.ID, config)
	assertSlots(saved.References, []expect{
		{"node_reference", imgSrc.ID, shared.ID, "first_frame"},
		{"node_reference", textSrc.ID, textSrc.CurrentAssetID, "reference"},
		{"independent_asset", "", shared.ID, "last_frame"},
		{"independent_asset", "", shared.ID, "reference"},
	})

	if err := nodes.RemoveNodeReference(ctx, imgSrc.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	remaining, _ := nodes.GetNodeConfig(ctx, target.ID)
	assertSlots(remaining.References, []expect{
		{"node_reference", textSrc.ID, textSrc.CurrentAssetID, "reference"},
		{"independent_asset", "", shared.ID, "first_frame"},
		{"independent_asset", "", shared.ID, "last_frame"},
	})
}
