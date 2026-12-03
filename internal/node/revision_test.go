package node_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestDraftDefaultsAndRevisionLifecycle(test *testing.T) {
	ctx := context.Background()
	store, _, _, nodes, _ := newTestNodeStore(test)
	video, err := nodes.CreateNode(ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, video.ID)
	if err != nil {
		test.Fatal(err)
	}
	if draft.Revision != 0 || draft.ExpectedRevision != 0 {
		test.Fatalf("initial revisions = %d/%d", draft.Revision, draft.ExpectedRevision)
	}
	if draft.ProviderID == "" || draft.ProviderName != "MiniMax 测试账号" || !draft.ProviderAvailable {
		test.Fatalf("default provider view = %#v", draft)
	}
	if draft.ModelID != "MiniMax-H3" || !draft.ModelAvailable || draft.InputMode != "omni-reference" {
		test.Fatalf("default model view = %#v", draft)
	}
	if draft.Params["duration"] != "5" || draft.Params["resolution"] != "768P" || draft.Params["aspect_ratio"] != "16:9" {
		test.Fatalf("default params = %#v", draft.Params)
	}
	if draft.ParamStash == nil || draft.References == nil || draft.Errors == nil || draft.Warnings == nil {
		test.Fatalf("non-null view fields = %#v", draft)
	}
	if len(draft.Errors) != 0 || len(draft.Warnings) != 0 {
		test.Fatalf("default validation = %#v", draft)
	}

	draft.Prompt = "第一版镜头"
	saved, err := nodes.SaveNodeDraft(ctx, video.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	if saved.Revision != 1 || saved.ExpectedRevision != 1 || saved.Prompt != "第一版镜头" {
		test.Fatalf("saved draft = %#v", saved)
	}

	stale := draft
	stale.Prompt = "过期覆盖"
	stale.ExpectedRevision = 0
	if _, err := nodes.SaveNodeDraft(ctx, video.ID, stale); !errors.Is(err, node.ErrDraftRevisionConflict) {
		test.Fatalf("stale save error = %v", err)
	}
	current, err := nodes.GetNodeDraft(ctx, video.ID)
	if err != nil || current.Revision != 1 || current.Prompt != "第一版镜头" {
		test.Fatalf("draft after conflict = %#v, err = %v", current, err)
	}

	key := node.ParamStashKey(current.ProviderID, current.ModelID)
	current.ParamStash[key] = map[string]string{"voice_id": "stashed-voice"}
	current.Prompt = "第二版镜头"
	saved, err = nodes.SaveNodeDraft(ctx, video.ID, current)
	if err != nil {
		test.Fatal(err)
	}
	if saved.Revision != 2 || saved.ExpectedRevision != 2 || saved.ParamStash[key]["voice_id"] != "stashed-voice" {
		test.Fatalf("second save = %#v", saved)
	}
	reloaded, err := nodes.GetNodeDraft(ctx, video.ID)
	if err != nil || reloaded.Revision != 2 || reloaded.Prompt != "第二版镜头" || reloaded.ParamStash[key]["voice_id"] != "stashed-voice" {
		test.Fatalf("reloaded draft = %#v, err = %v", reloaded, err)
	}

	rows, err := store.Query(ctx, "SELECT config,revision FROM node_config WHERE node_id=?", video.ID)
	if err != nil || len(rows.Values) != 1 {
		test.Fatalf("stored config rows = %#v, err = %v", rows, err)
	}
	raw, ok := rows.Values[0][0].(string)
	if !ok {
		test.Fatalf("stored config type = %T", rows.Values[0][0])
	}
	for _, forbidden := range []string{`"revision"`, `"expected_revision"`, `"provider_name"`, `"errors"`, `"warnings"`, `"media"`} {
		if strings.Contains(raw, forbidden) {
			test.Fatalf("stored config contains view field %s: %s", forbidden, raw)
		}
	}
	for _, required := range []string{`"provider_id"`, `"model_id"`, `"input_mode"`, `"param_stash"`, `"stashed-voice"`} {
		if !strings.Contains(raw, required) {
			test.Fatalf("stored config missing %s: %s", required, raw)
		}
	}
	if revision, ok := rows.Values[0][1].(int64); !ok || revision != 2 {
		test.Fatalf("stored revision = %#v", rows.Values[0][1])
	}
}

func TestDraftSaveKeepsDeletedProviderSelection(test *testing.T) {
	ctx := context.Background()
	_, _, _, nodes, catalog := newTestNodeStore(test)
	text, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, text.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.Prompt = "保留提示词"
	saved, err := nodes.SaveNodeDraft(ctx, text.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	providerID := saved.ProviderID
	modelID := saved.ModelID
	if err := catalog.DeleteProvider(ctx, providerID); err != nil {
		test.Fatal(err)
	}
	unavailable, err := nodes.GetNodeDraft(ctx, text.ID)
	if err != nil {
		test.Fatal(err)
	}
	if unavailable.ProviderAvailable || unavailable.ModelAvailable {
		test.Fatalf("deleted provider still available: %#v", unavailable)
	}
	if unavailable.ProviderID != providerID || unavailable.ModelID != modelID {
		test.Fatalf("deleted provider selection lost: %#v", unavailable)
	}
	if len(unavailable.Errors) == 0 {
		test.Fatalf("deleted provider did not surface an error: %#v", unavailable)
	}
	unavailable.Prompt = "仍可保存"
	kept, err := nodes.SaveNodeDraft(ctx, text.ID, unavailable)
	if err != nil {
		test.Fatal(err)
	}
	if kept.ProviderID != providerID || kept.ModelID != modelID || kept.Prompt != "仍可保存" || kept.Revision != 2 {
		test.Fatalf("saved with deleted provider = %#v", kept)
	}
}

func TestDraftSaveRejectsWrongNodeKind(test *testing.T) {
	ctx := context.Background()
	_, _, _, nodes, _ := newTestNodeStore(test)
	video, err := nodes.CreateNode(ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, video.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.ModelID = "MiniMax-H3-Image"
	if _, err := nodes.SaveNodeDraft(ctx, video.ID, draft); err == nil {
		test.Fatal("image model accepted for a video node")
	}
}

func TestDraftWithoutProvidersIsReadableAndSaveable(test *testing.T) {
	ctx := context.Background()
	_, _, _, nodes, _ := newTestNodeStoreWithCatalog(test, generation.New(nil, nil, ""))
	image, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, image.ID)
	if err != nil {
		test.Fatal(err)
	}
	if draft.Revision != 0 || draft.ProviderID != "" || draft.ModelID != "" || draft.ProviderAvailable || draft.ModelAvailable {
		test.Fatalf("unconfigured default draft = %#v", draft)
	}
	if !slices.Contains(draft.Errors, "尚未选择服务商") {
		test.Fatalf("missing provider error = %#v", draft.Errors)
	}
	draft.Prompt = "空服务商草稿"
	saved, err := nodes.SaveNodeDraft(ctx, image.ID, draft)
	if err != nil || saved.Revision != 1 || saved.Prompt != "空服务商草稿" {
		test.Fatalf("save without providers = %#v, err = %v", saved, err)
	}
}

func TestNodeReferenceAddRemoveBumpRevisions(test *testing.T) {
	ctx := context.Background()
	_, _, _, nodes, _ := newTestNodeStore(test)
	source, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil || draft.Revision != 0 {
		test.Fatalf("target before reference = %#v, err = %v", draft, err)
	}
	if err := nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	draft, err = nodes.GetNodeDraft(ctx, target.ID)
	if err != nil || draft.Revision != 1 || draft.ExpectedRevision != 1 {
		test.Fatalf("target after reference = %#v, err = %v", draft, err)
	}
	if len(draft.References) != 1 || draft.References[0].Kind != "node_reference" ||
		draft.References[0].SourceNodeID != source.ID || draft.References[0].AssetID != "" {
		test.Fatalf("reference slots = %#v", draft.References)
	}
	if err := nodes.AddNodeReference(ctx, source.ID, target.ID); err == nil {
		test.Fatal("duplicate reference accepted")
	}
	if draft, err = nodes.GetNodeDraft(ctx, target.ID); err != nil || draft.Revision != 1 {
		test.Fatalf("revision after duplicate = %#v, err = %v", draft, err)
	}
	if err := nodes.RemoveNodeReference(ctx, source.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	draft, err = nodes.GetNodeDraft(ctx, target.ID)
	if err != nil || draft.Revision != 2 || len(draft.References) != 0 {
		test.Fatalf("target after removal = %#v, err = %v", draft, err)
	}
	if err := nodes.RemoveNodeReference(ctx, source.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	if draft, err = nodes.GetNodeDraft(ctx, target.ID); err != nil || draft.Revision != 2 {
		test.Fatalf("idempotent removal = %#v, err = %v", draft, err)
	}
}

func TestChangeNodeTypeBumpsRevisionAndKeepsEdges(test *testing.T) {
	ctx := context.Background()
	_, assets, _, nodes, _ := newTestNodeStore(test)
	source, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "project", "video")
	if err != nil {
		test.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	path := filepath.Join(test.TempDir(), "draft.png")
	if err := os.WriteFile(path, testPNG(test, 4, 3), 0o600); err != nil {
		test.Fatal(err)
	}
	image, err := assets.ImportImageFile(ctx, "project", path)
	if err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.Prompt = "旧视频草稿"
	draft.Params["duration"] = "10"
	draft.References = append(draft.References, node.ReferenceSlot{
		Kind: "independent_asset", AssetID: image.ID, Role: "reference",
	})
	if _, err := nodes.SaveNodeDraft(ctx, target.ID, draft); err != nil {
		test.Fatal(err)
	}

	changed, err := nodes.ChangeNodeType(ctx, target.ID, "audio")
	if err != nil {
		test.Fatal(err)
	}
	if changed.Type != "audio" || changed.Draft == nil || changed.Draft.ModelID != "speech-2.8-turbo" || len(changed.DraftAssets) != 0 {
		test.Fatalf("changed node = %#v", changed)
	}
	detail, err := nodes.GetNode(ctx, target.ID)
	if err != nil || len(detail.DraftAssets) != 0 || len(detail.NodeReferences) != 1 {
		test.Fatalf("changed detail = %#v, err = %v", detail, err)
	}
	reset, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if reset.Revision != 3 || reset.ExpectedRevision != 3 {
		test.Fatalf("revision after type change = %d/%d", reset.Revision, reset.ExpectedRevision)
	}
	if reset.ModelID != "speech-2.8-turbo" || reset.InputMode != "tts" || reset.Prompt != "" {
		test.Fatalf("reset draft = %#v", reset)
	}
	if reset.Params["voice_id"] != "male-qn-qingse" || reset.Params["speed"] != "1" {
		test.Fatalf("reset params = %#v", reset.Params)
	}
	if len(reset.References) != 1 || reset.References[0].Kind != "node_reference" || reset.References[0].SourceNodeID != source.ID {
		test.Fatalf("reset references = %#v", reset.References)
	}
}

func TestSetDraftAssetBumpsRevisionAndAppearsInDraft(test *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(test)
	assets.RegisterUsageChecker(nodes)
	target, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	importAsset := func(name string) string {
		test.Helper()
		path := filepath.Join(test.TempDir(), name)
		if err := os.WriteFile(path, testPNG(test, 6, 2), 0o600); err != nil {
			test.Fatal(err)
		}
		record, err := assets.ImportImageFile(ctx, "project", path)
		if err != nil {
			test.Fatal(err)
		}
		return record.ID
	}
	assetA := importAsset("slot-a.png")
	assetB := importAsset("slot-b.png")
	assertDraft := func(revision int, want []string) {
		test.Helper()
		draft, err := nodes.GetNodeDraft(ctx, target.ID)
		if err != nil {
			test.Fatal(err)
		}
		if draft.Revision != revision || draft.ExpectedRevision != revision {
			test.Fatalf("revision = %d/%d, want %d", draft.Revision, draft.ExpectedRevision, revision)
		}
		got := make([]string, 0, len(draft.References))
		for _, reference := range draft.References {
			if reference.Kind != "independent_asset" || reference.Media == nil {
				test.Fatalf("draft reference = %#v", reference)
			}
			got = append(got, reference.AssetID)
		}
		if !slices.Equal(got, want) {
			test.Fatalf("draft references = %v, want %v", got, want)
		}
		rows, err := store.Query(ctx, "SELECT config FROM node_config WHERE node_id=?", target.ID)
		if err != nil || len(rows.Values) != 1 {
			test.Fatalf("stored draft config = %#v, %v", rows.Values, err)
		}
		raw, ok := rows.Values[0][0].(string)
		if !ok {
			test.Fatalf("stored config has type %T", rows.Values[0][0])
		}
		var config struct {
			References []node.ReferenceSlot `json:"references"`
		}
		if err := json.Unmarshal([]byte(raw), &config); err != nil {
			test.Fatal(err)
		}
		persisted := make([]string, 0, len(config.References))
		for _, reference := range config.References {
			persisted = append(persisted, reference.AssetID)
		}
		if !slices.Equal(persisted, want) {
			test.Fatalf("persisted references = %v, want %v", persisted, want)
		}
	}

	if err := nodes.SetDraftAsset(ctx, target.ID, "reference", assetA); err != nil {
		test.Fatal(err)
	}
	assertDraft(1, []string{assetA})
	if err := nodes.SetDraftAsset(ctx, target.ID, "reference", assetB); err != nil {
		test.Fatal(err)
	}
	assertDraft(2, []string{assetA, assetB})
	deletion, err := assets.DeleteProjectAsset(ctx, assetA, nil, false)
	if err != nil || deletion.Deleted || deletion.BlockedTier != asset.UsageTierBlocking {
		test.Fatalf("draft reference deletion = %+v, %v", deletion, err)
	}
	if err := nodes.SetDraftAsset(ctx, target.ID, "reference", assetB); err != nil {
		test.Fatal(err)
	}
	assertDraft(3, []string{assetA, assetB})
	if err := nodes.SetDraftAsset(ctx, target.ID, "reference", ""); err == nil {
		test.Fatal("empty slot asset was accepted")
	}
	assertDraft(3, []string{assetA, assetB})

	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.References = draft.References[1:]
	if _, err := nodes.SaveNodeDraft(ctx, target.ID, draft); err != nil {
		test.Fatal(err)
	}
	assertDraft(4, []string{assetB})
	deletion, err = assets.DeleteProjectAsset(ctx, assetA, nil, false)
	if err != nil || !deletion.Deleted {
		test.Fatalf("unreferenced asset deletion = %+v, %v", deletion, err)
	}
}

func TestDeleteNodeCascadesDownstreamRevisionAndNotifies(test *testing.T) {
	ctx := context.Background()
	_, _, changes, nodes, _ := newTestNodeStore(test)
	type event struct {
		resource string
		id       string
		kind     string
	}
	var mu sync.Mutex
	events := []event{}
	unsubscribe := changes.Subscribe(func(change platform.Change) {
		mu.Lock()
		defer mu.Unlock()
		events = append(events, event{resource: change.Resource, id: change.ID, kind: change.Kind})
	})
	defer unsubscribe()

	source, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		test.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		test.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	if err := nodes.DeleteNode(ctx, source.ID); err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil || draft.Revision != 2 || len(draft.References) != 0 {
		test.Fatalf("downstream draft = %#v, err = %v", draft, err)
	}
	detail, err := nodes.GetNode(ctx, target.ID)
	if err != nil || len(detail.NodeReferences) != 0 {
		test.Fatalf("downstream references = %#v, err = %v", detail, err)
	}
	mu.Lock()
	defer mu.Unlock()
	want := []event{
		{resource: platform.NodeResource, id: source.ID, kind: "created"},
		{resource: platform.NodeResource, id: target.ID, kind: "created"},
		{resource: platform.NodeResource, id: target.ID, kind: "updated"},
		{resource: platform.NodeResource, id: source.ID, kind: "deleted"},
		{resource: platform.NodeResource, id: target.ID, kind: "updated"},
	}
	if !slices.Equal(events, want) {
		test.Fatalf("node notifications = %#v, want %#v", events, want)
	}
}
