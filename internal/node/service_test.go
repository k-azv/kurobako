package node_test

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestTextOwnership(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	assets.RegisterUsageChecker(nodes)

	val, err := nodes.CreateNodeForTest(ctx, "p", "text")
	if err != nil {
		t.Fatal(err)
	}
	val, err = nodes.UpdateTextNodeBody(ctx, val.ID, "初稿")
	if err != nil {
		t.Fatal(err)
	}
	id := val.CurrentAssetID
	val, err = nodes.UpdateTextNodeBody(ctx, val.ID, "修订")
	if err != nil || val.CurrentAssetID != id {
		t.Fatalf("in-place edit: val=%#v err=%v", val, err)
	}
	other, _ := nodes.CreateNodeForTest(ctx, "p", "text")
	attachTestNodeAsset(t, store, other.ID, id)
	val, err = nodes.UpdateTextNodeBody(ctx, val.ID, "分离")
	if err != nil || val.CurrentAssetID == id {
		t.Fatalf("copy-on-write: val=%#v err=%v", val, err)
	}
	old, _ := assets.GetAsset(ctx, id)
	otherNode, _ := nodes.GetNode(ctx, other.ID)
	if old.TextBody != "修订" || otherNode.CurrentAssetID != id || otherNode.TextBody != "修订" {
		t.Fatalf("old=%#v other=%#v", old, otherNode)
	}
	if _, err := nodes.ChangeNodeType(ctx, val.ID, "image"); err == nil {
		t.Fatal("locked type changed")
	}
	if err := assets.DeleteAsset(ctx, id); err == nil {
		t.Fatal("referenced asset deleted")
	}
}

func TestNodeKindsAndConfigUsage(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(t)
	assets.RegisterUsageChecker(nodes)

	textAsset, _ := assets.CreateText(ctx, "p", "")
	contents := map[string]asset.Asset{
		"text":  textAsset,
		"image": importTestImage(t, assets, "p", "node.png", 4, 3),
		"video": importTestVideoMP4(t, assets, "p", "node.mp4"),
		"audio": importTestAudioWAV(t, assets, "p", "node.wav"),
	}
	wrongKinds := map[string]string{"text": "image", "image": "text", "video": "audio", "audio": "video"}
	for _, kind := range []string{"text", "image", "video", "audio"} {
		v, err := nodes.CreateNodeForTest(ctx, "p", kind)
		if err != nil {
			t.Fatal(err)
		}
		v, err = nodes.ChangeNodeType(ctx, v.ID, kind)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := nodes.FillEmptyNodeFromAsset(ctx, v.ID, contents[wrongKinds[kind]].ID); err == nil {
			t.Fatalf("%s accepted %s asset", kind, wrongKinds[kind])
		}
		if kind == "text" {
			v, err = nodes.UpdateTextNodeBody(ctx, v.ID, "正文")
		} else {
			v, err = nodes.FillEmptyNodeFromAsset(ctx, v.ID, contents[kind].ID)
		}
		if err != nil || !v.TypeLocked {
			t.Fatalf("%s set content: v=%#v err=%v", kind, v, err)
		}
		if _, err := nodes.ChangeNodeType(ctx, v.ID, "text"); err == nil {
			t.Fatalf("%s changed locked type", kind)
		}
	}

	v, _ := nodes.CreateNodeForTest(ctx, "p", "text")
	v, _ = nodes.UpdateTextNodeBody(ctx, v.ID, "原文")
	other, _ := nodes.CreateNodeForTest(ctx, "p", "image")
	if err := nodes.SetConfigAsset(ctx, other.ID, "reference", v.CurrentAssetID); err != nil {
		t.Fatal(err)
	}
	old := v.CurrentAssetID
	v, _ = nodes.UpdateTextNodeBody(ctx, v.ID, "新文")
	if v.CurrentAssetID == old {
		t.Fatalf("config-referenced asset not split: %#v", v)
	}
	if err := assets.DeleteAsset(ctx, old); err == nil {
		t.Fatal("config reference ignored")
	}
	if err := nodes.DeleteNodeForTest(ctx, other.ID); err != nil {
		t.Fatal(err)
	}
	if err := assets.DeleteAsset(ctx, old); err != nil {
		t.Fatal(err)
	}
}

func TestChangeNodeTypeRejectsUnknownKind(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, _, _, nodes, _ := newTestNodeStore(t)
	v, _ := nodes.CreateNodeForTest(ctx, "project", "text")
	if _, err := nodes.ChangeNodeType(ctx, v.ID, "document"); err == nil {
		t.Fatal("unknown type accepted")
	}
	if cur, err := nodes.GetNode(ctx, v.ID); err != nil || cur.Type != "text" {
		t.Fatalf("type after rejection = %#v, err=%v", cur, err)
	}
}

func TestProjectSummariesUseCallerNodeOrderWithoutCanvasTable(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	store := testkit.OpenStore(t, migrations...)
	changes := testkit.NewChanges(t)
	assets := asset.New(store, changes, testkit.NewMediaServer(t))
	nodes := node.New(store, assets, changes, newTestGeneration(t))
	canvasTable, err := store.Query(ctx, "PRAGMA table_info(canvas_nodes)")
	if err != nil || len(canvasTable.Values) != 0 {
		t.Fatalf("canvas_nodes check: %#v, err=%v", canvasTable.Values, err)
	}
	imgPath := testkit.WritePNG(t, "", "cover.png", 640, 360)
	createImage := func(pid string) (string, asset.Asset) {
		t.Helper()
		created, _ := nodes.CreateNodeForTest(ctx, pid, "image")
		data, _ := os.ReadFile(imgPath)
		p := filepath.Join(t.TempDir(), "cover.png")
		_ = os.WriteFile(p, data, 0o600)
		imp, err := assets.ImportImageFile(ctx, pid, p)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := nodes.FillEmptyNodeFromAsset(ctx, created.ID, imp.ID); err != nil {
			t.Fatal(err)
		}
		return created.ID, imp
	}
	n1, a1 := createImage("project-a")
	n2, a2 := createImage("project-a")
	n3, a3 := createImage("project-b")
	n4, a4 := createImage("project-b")

	assertCover := func(s node.ProjectSummary, nodesN, assetsN int, url, thumb string) {
		t.Helper()
		if thumb == "" {
			t.Fatal("test image should expose a thumbnail URL")
		}
		if s.NodeCount != nodesN || s.AssetCount != assetsN || s.CoverMediaURL != url ||
			s.CoverThumbnailURL != thumb || s.CoverMediaKind != "image" {
			t.Fatalf("summary = %#v, want (%d,%d,%q,%q)", s, nodesN, assetsN, url, thumb)
		}
	}
	singleMap, _ := nodes.ProjectSummariesWithNodeOrder(ctx, []string{"project-a"}, nil)
	assertCover(singleMap["project-a"], 2, 2, a1.MediaURL, a1.ThumbnailURL)

	defaults, _ := nodes.ProjectSummariesWithNodeOrder(ctx, []string{"project-a", "project-b"}, nil)
	assertCover(defaults["project-a"], 2, 2, a1.MediaURL, a1.ThumbnailURL)
	assertCover(defaults["project-b"], 2, 2, a3.MediaURL, a3.ThumbnailURL)

	ordered, _ := nodes.ProjectSummariesWithNodeOrder(ctx, []string{"project-a"}, map[string][]string{"project-a": {n2, n1}})
	assertCover(ordered["project-a"], 2, 2, a2.MediaURL, a2.ThumbnailURL)

	unlisted, _ := nodes.ProjectSummariesWithNodeOrder(ctx, []string{"project-a"}, map[string][]string{"project-a": {"missing-node"}})
	assertCover(unlisted["project-a"], 2, 2, a1.MediaURL, a1.ThumbnailURL)

	isolated, _ := nodes.ProjectSummariesWithNodeOrder(ctx, []string{"project-a", "project-b"}, map[string][]string{
		"project-a": {n2}, "project-b": {n4},
	})
	assertCover(isolated["project-a"], 2, 2, a2.MediaURL, a2.ThumbnailURL)
	assertCover(isolated["project-b"], 2, 2, a4.MediaURL, a4.ThumbnailURL)

	fallback, err := assets.ImportImageFile(ctx, "project-fallback", testkit.WritePNG(t, "", "fallback.png", 640, 360))
	if err != nil {
		t.Fatal(err)
	}
	if fallback.ThumbnailURL == "" {
		t.Fatal("fallback image should expose a thumbnail URL")
	}
	fallbackSummaries, _ := nodes.ProjectSummariesWithNodeOrder(ctx, []string{"project-fallback"}, nil)
	assertCover(fallbackSummaries["project-fallback"], 0, 1, fallback.MediaURL, fallback.ThumbnailURL)

	dups, _ := nodes.ProjectSummariesWithNodeOrder(ctx, []string{"project-a", "project-a", "project-b"}, nil)
	if len(dups) != 2 {
		t.Fatalf("duplicate summaries = %#v", dups)
	}
	empty, _ := nodes.ProjectSummariesWithNodeOrder(ctx, nil, map[string][]string{"project-a": {n3}})
	if len(empty) != 0 {
		t.Fatalf("empty summaries = %#v", empty)
	}
}

func TestGetNodeSerializesEmptyConfigCollectionsAsArraysAndObjects(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	_, _, _, nodes, _ := newTestNodeStore(t)

	created, err := nodes.CreateNodeForTest(ctx, "project-json", "image")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := nodes.SaveNodeConfig(ctx, created.ID, node.NodeConfig{
		Prompt: []generation.PromptToken{{Type: generation.PromptTokenTypeText, Text: "空参考配置"}},
	}); err != nil {
		t.Fatal(err)
	}
	got, err := nodes.GetNode(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Config == nil {
		t.Fatalf("expected persisted config on node: %#v", got)
	}
	raw, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	payload := string(raw)
	for _, want := range []string{`"references":[]`, `"evaluated":{`, `"modes":[]`, `"parameters":[]`, `"summary_items":[]`, `"input_path_issues":[]`, `"submit_errors":[]`, `"warnings":[]`, `"params":{}`} {
		if !strings.Contains(payload, want) {
			t.Fatalf("GetNode JSON missing %s: %s", want, payload)
		}
	}
	if strings.Contains(payload, "param"+"_stash") {
		t.Fatalf("GetNode JSON retained legacy stash field: %s", payload)
	}
}

func TestCreateNodeStatementsRejectsSelectedVersionAndWritesNull(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, _, _, nodes, _ := newTestNodeStore(t)

	invalid := node.NewNode("project-new", "image")
	invalid.Name = "图片 1"
	invalid.SelectedVersionID = "ver-1"
	if _, err := nodes.CreateNodeStatements(invalid); err == nil {
		t.Fatal("CreateNodeStatements accepted non-empty SelectedVersionID")
	}

	valid := node.NewNode("project-new", "image")
	valid.Name = "图片 1"
	statements, err := nodes.CreateNodeStatements(valid)
	if err != nil {
		t.Fatal(err)
	}
	for _, stmt := range statements {
		if strings.Contains(stmt.SQL, "generation_versions") {
			t.Fatalf("CreateNodeStatements SQL should not query generation_versions: %s", stmt.SQL)
		}
	}
	if _, err := store.Transaction(ctx, statements); err != nil {
		t.Fatal(err)
	}
	got, err := nodes.GetNode(ctx, valid.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.SelectedVersionID != "" || got.NextVersionNumber != 1 {
		t.Fatalf("created node = %#v, want empty SelectedVersionID and NextVersionNumber=1", got)
	}
}
