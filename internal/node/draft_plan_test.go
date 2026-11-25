package node_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

type draftPlanFixture struct {
	ctx     context.Context
	store   *platform.Store
	assets  *asset.Service
	changes *platform.Changes
	nodes   *node.Service
	catalog *generation.Service
}

func newDraftPlanFixture(test *testing.T) *draftPlanFixture {
	test.Helper()
	return newDraftPlanFixtureWithCatalog(test, newTestGeneration(test))
}

func newDraftPlanFixtureWithCatalog(test *testing.T, catalog *generation.Service) *draftPlanFixture {
	test.Helper()
	store, assets, changes, nodes, catalog := newTestNodeStoreWithCatalog(test, catalog)
	return &draftPlanFixture{
		ctx:     context.Background(),
		store:   store,
		assets:  assets,
		changes: changes,
		nodes:   nodes,
		catalog: catalog,
	}
}

func (fixture *draftPlanFixture) createNode(test *testing.T, kind string) node.Node {
	test.Helper()
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", kind)
	if err != nil {
		test.Fatal(err)
	}
	return created
}

func (fixture *draftPlanFixture) importImage(test *testing.T, name string) asset.Asset {
	test.Helper()
	path := filepath.Join(test.TempDir(), name)
	if err := os.WriteFile(path, testPNG(test, 4, 3), 0o600); err != nil {
		test.Fatal(err)
	}
	imported, err := fixture.assets.ImportImageFile(fixture.ctx, "project", path)
	if err != nil {
		test.Fatal(err)
	}
	return imported
}

func (fixture *draftPlanFixture) saveDraftReferences(
	test *testing.T,
	nodeID string,
	references []node.ReferenceSlot,
) node.NodeDraft {
	test.Helper()
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, nodeID)
	if err != nil {
		test.Fatal(err)
	}
	draft.References = references
	saved, err := fixture.nodes.SaveNodeDraft(fixture.ctx, nodeID, draft)
	if err != nil {
		test.Fatal(err)
	}
	return saved
}

func (fixture *draftPlanFixture) planSwitch(
	test *testing.T,
	nodeID string,
	draft node.NodeDraft,
	targetModeID string,
	sourceTypes map[string]string,
) (node.NodeDraft, error) {
	test.Helper()
	return fixture.nodes.PlanNodeDraftEdit(fixture.ctx, nodeID, node.PlanNodeDraftEditRequest{
		Operation:    node.DraftEditSwitchInputMode,
		Draft:        draft,
		SourceTypes:  sourceTypes,
		TargetModeID: targetModeID,
	})
}

func (fixture *draftPlanFixture) planSwitchModel(
	test *testing.T,
	nodeID string,
	draft node.NodeDraft,
	providerID, modelID, targetModeID string,
	sourceTypes map[string]string,
) (node.NodeDraft, error) {
	test.Helper()
	return fixture.nodes.PlanNodeDraftEdit(fixture.ctx, nodeID, node.PlanNodeDraftEditRequest{
		Operation:    node.DraftEditSwitchModel,
		Draft:        draft,
		SourceTypes:  sourceTypes,
		TargetModeID: targetModeID,
		ProviderID:   providerID,
		ModelID:      modelID,
	})
}

func assertPlannedRoles(test *testing.T, references []node.ReferenceSlot, want []string) {
	test.Helper()
	got := make([]string, len(references))
	for index, reference := range references {
		got[index] = reference.Role
	}
	if !reflect.DeepEqual(got, want) {
		test.Fatalf("roles = %#v, want %#v; references = %#v", got, want, references)
	}
}

func assertPlannedIdentities(test *testing.T, references []node.ReferenceSlot, want []string) {
	test.Helper()
	got := make([]string, len(references))
	for index, reference := range references {
		if reference.Kind == "node_reference" {
			got[index] = reference.SourceNodeID
		} else {
			got[index] = reference.AssetID
		}
	}
	if !reflect.DeepEqual(got, want) {
		test.Fatalf("identities = %#v, want %#v", got, want)
	}
}

func TestPlanNodeDraftEditSwitchInputModeUsesEffectiveDraftWithoutPersistence(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	saved, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	saved.Prompt = "已保存草稿"
	saved.Params["duration"] = "8"
	saved.Params["aspect_ratio"] = "16:9"
	stashKey := node.ParamStashKey(saved.ProviderID, saved.ModelID)
	saved.ParamStash[stashKey] = map[string]string{"duration": "10"}
	saved, err = fixture.nodes.SaveNodeDraft(fixture.ctx, target.ID, saved)
	if err != nil {
		test.Fatal(err)
	}
	savedRevision := saved.Revision
	savedExpectedRevision := saved.ExpectedRevision
	savedPrompt := saved.Prompt
	firstImage := fixture.importImage(test, "plan-first.png")
	secondImage := fixture.importImage(test, "plan-second.png")

	effective := saved
	effective.Prompt = "未保存提示词"
	effective.Params["duration"] = "10"
	effective.ParamStash["provider|other"] = map[string]string{"voice_id": "保留"}
	effective.References = []node.ReferenceSlot{
		{
			Kind: "independent_asset", AssetID: firstImage.ID, Role: "reference",
			Media: &asset.MediaPreview{Name: "待保存.png", MIMEType: "image/png"},
		},
		{Kind: "independent_asset", AssetID: secondImage.ID, Role: "reference"},
	}
	effective.Errors = []string{"旧错误"}
	effective.Warnings = []string{"旧警告"}

	var changesMu sync.Mutex
	changes := []platform.Change{}
	unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
		changesMu.Lock()
		defer changesMu.Unlock()
		changes = append(changes, change)
	})
	defer unsubscribe()

	planned, err := fixture.planSwitch(test, target.ID, effective, "first-last-frame", nil)
	if err != nil {
		test.Fatal(err)
	}
	if planned.InputMode != "first-last-frame" {
		test.Fatalf("input mode = %q", planned.InputMode)
	}
	if planned.Revision != savedRevision || planned.ExpectedRevision != savedExpectedRevision {
		test.Fatalf("planned revisions = %d/%d, want %d/%d", planned.Revision, planned.ExpectedRevision, savedRevision, savedExpectedRevision)
	}
	if planned.Prompt != "未保存提示词" || planned.Params["duration"] != "10" ||
		planned.Params["aspect_ratio"] != "16:9" {
		test.Fatalf("planned effective fields = %#v", planned)
	}
	if !reflect.DeepEqual(planned.ParamStash, effective.ParamStash) {
		test.Fatalf("planned param_stash = %#v, want %#v", planned.ParamStash, effective.ParamStash)
	}
	assertPlannedRoles(test, planned.References, []string{"first_frame", "last_frame"})
	if planned.References[0].Media == nil || planned.References[0].Media == effective.References[0].Media ||
		planned.References[0].Media.Name != "待保存.png" {
		test.Fatalf("planned media = %#v", planned.References[0].Media)
	}
	if !planned.ProviderAvailable || !planned.ModelAvailable || planned.ProviderName != "MiniMax 测试账号" {
		test.Fatalf("planned availability = %#v", planned)
	}
	if len(planned.Errors) != 0 || len(planned.Warnings) != 0 {
		test.Fatalf("planned diagnostics = %#v / %#v", planned.Errors, planned.Warnings)
	}

	changesMu.Lock()
	observedChanges := append([]platform.Change(nil), changes...)
	changesMu.Unlock()
	if len(observedChanges) != 0 {
		test.Fatalf("plan published changes: %#v", observedChanges)
	}
	current, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if current.Revision != savedRevision || current.Prompt != savedPrompt ||
		len(current.References) != 0 {
		test.Fatalf("draft view changed: %#v", current)
	}
}

func TestPlanNodeDraftEditResolvesReferenceKindsInPriorityOrder(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	wiredText := fixture.createNode(test, "text")
	unwiredText := fixture.createNode(test, "text")
	base := fixture.saveDraftReferences(test, target.ID, []node.ReferenceSlot{{
		Kind: "node_reference", SourceNodeID: wiredText.ID, Role: "reference",
	}})
	imageAsset := fixture.importImage(test, "priority-image.png")

	tests := []struct {
		name        string
		slot        node.ReferenceSlot
		sourceTypes map[string]string
		wantRole    string
	}{
		{
			name: "media overrides source map and wire",
			slot: node.ReferenceSlot{
				Kind: "node_reference", SourceNodeID: wiredText.ID, Role: "reference",
				Media: &asset.MediaPreview{MIMEType: "image/png"},
			},
			sourceTypes: map[string]string{wiredText.ID: "text"},
			wantRole:    "first_frame",
		},
		{
			name:        "source map overrides wire",
			slot:        node.ReferenceSlot{Kind: "node_reference", SourceNodeID: wiredText.ID, Role: "reference"},
			sourceTypes: map[string]string{wiredText.ID: "image"},
			wantRole:    "first_frame",
		},
		{
			name:     "wire supplies text",
			slot:     node.ReferenceSlot{Kind: "node_reference", SourceNodeID: wiredText.ID, Role: "reference"},
			wantRole: "reference",
		},
		{
			name:     "node table supplies text",
			slot:     node.ReferenceSlot{Kind: "node_reference", SourceNodeID: unwiredText.ID, Role: "reference"},
			wantRole: "reference",
		},
		{
			name: "video media overrides image asset",
			slot: node.ReferenceSlot{
				Kind: "independent_asset", AssetID: imageAsset.ID, Role: "reference",
				Media: &asset.MediaPreview{MIMEType: "video/mp4"},
			},
			wantRole: "reference",
		},
		{
			name: "audio media stays non-image",
			slot: node.ReferenceSlot{
				Kind: "independent_asset", AssetID: imageAsset.ID, Role: "reference",
				Media: &asset.MediaPreview{MIMEType: "audio/wav"},
			},
			wantRole: "reference",
		},
		{
			name:     "asset id supplies image",
			slot:     node.ReferenceSlot{Kind: "independent_asset", AssetID: imageAsset.ID, Role: "reference"},
			wantRole: "first_frame",
		},
		{
			name:     "missing asset falls back to image",
			slot:     node.ReferenceSlot{Kind: "independent_asset", AssetID: "missing-asset", Role: "reference"},
			wantRole: "first_frame",
		},
	}
	for _, testCase := range tests {
		test.Run(testCase.name, func(test *testing.T) {
			draft := base
			draft.References = []node.ReferenceSlot{testCase.slot}
			planned, err := fixture.planSwitch(test, target.ID, draft, "first-last-frame", testCase.sourceTypes)
			if err != nil {
				test.Fatal(err)
			}
			assertPlannedRoles(test, planned.References, []string{testCase.wantRole})
		})
	}
}

func TestPlanNodeDraftEditRemapsPresetReferencesAndKeepsStableOrder(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	textOne := fixture.createNode(test, "text")
	textTwo := fixture.createNode(test, "text")
	imageNode := fixture.createNode(test, "image")
	firstImage := fixture.importImage(test, "first.png")
	secondImage := fixture.importImage(test, "second.png")
	thirdImage := fixture.importImage(test, "third.png")
	fourthImage := fixture.importImage(test, "fourth.png")
	references := []node.ReferenceSlot{
		{Kind: "independent_asset", AssetID: firstImage.ID, Role: "last_frame"},
		{Kind: "node_reference", SourceNodeID: textOne.ID, Role: "reference"},
		{Kind: "independent_asset", AssetID: secondImage.ID, Role: "first_frame"},
		{Kind: "node_reference", SourceNodeID: imageNode.ID, Role: "reference"},
		{Kind: "independent_asset", AssetID: thirdImage.ID, Role: "reference"},
		{Kind: "node_reference", SourceNodeID: textTwo.ID, Role: "reference"},
		{Kind: "independent_asset", AssetID: fourthImage.ID, Role: "reference"},
	}
	base := fixture.saveDraftReferences(test, target.ID, references)
	identities := []string{
		firstImage.ID,
		textOne.ID,
		secondImage.ID,
		imageNode.ID,
		thirdImage.ID,
		textTwo.ID,
		fourthImage.ID,
	}

	planned, err := fixture.planSwitch(test, target.ID, base, "first-frame", nil)
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedRoles(test, planned.References, []string{
		"first_frame", "reference", "reference", "reference", "reference", "reference", "reference",
	})
	assertPlannedIdentities(test, planned.References, identities)

	planned, err = fixture.planSwitch(test, target.ID, base, "first-last-frame", nil)
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedRoles(test, planned.References, []string{
		"first_frame", "reference", "last_frame", "reference", "reference", "reference", "reference",
	})
	assertPlannedIdentities(test, planned.References, identities)

	reordered := []node.ReferenceSlot{
		references[6],
		references[5],
		references[4],
		references[3],
		references[2],
		references[1],
		references[0],
	}
	reorderedDraft := base
	reorderedDraft.References = reordered
	planned, err = fixture.planSwitch(test, target.ID, reorderedDraft, "first-last-frame", nil)
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedRoles(test, planned.References, []string{
		"first_frame", "reference", "last_frame", "reference", "reference", "reference", "reference",
	})
	assertPlannedIdentities(test, planned.References, []string{
		fourthImage.ID,
		textTwo.ID,
		thirdImage.ID,
		imageNode.ID,
		secondImage.ID,
		textOne.ID,
		firstImage.ID,
	})

	planned, err = fixture.planSwitch(test, target.ID, base, "omni-reference", nil)
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedRoles(test, planned.References, []string{
		"reference", "reference", "reference", "reference", "reference", "reference", "reference",
	})
	assertPlannedIdentities(test, planned.References, identities)

	planned, err = fixture.planSwitch(test, target.ID, base, "text-to-video", nil)
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedRoles(test, planned.References, []string{
		"last_frame", "reference", "first_frame", "reference", "reference", "reference", "reference",
	})
	assertPlannedIdentities(test, planned.References, identities)
}

func TestPlanNodeDraftEditSwitchesImageReferenceModes(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "image")
	textSource := fixture.createNode(test, "text")
	imageAsset := fixture.importImage(test, "image-mode.png")
	base := fixture.saveDraftReferences(test, target.ID, []node.ReferenceSlot{
		{Kind: "independent_asset", AssetID: imageAsset.ID, Role: "reference"},
		{Kind: "node_reference", SourceNodeID: textSource.ID, Role: "reference"},
	})

	planned, err := fixture.planSwitch(test, target.ID, base, "reference", nil)
	if err != nil {
		test.Fatal(err)
	}
	if planned.InputMode != "reference" {
		test.Fatalf("input mode = %q", planned.InputMode)
	}
	assertPlannedRoles(test, planned.References, []string{"reference", "reference"})
	if len(planned.Errors) != 0 {
		test.Fatalf("reference mode errors = %#v", planned.Errors)
	}

	planned, err = fixture.planSwitch(test, target.ID, planned, "text-to-image", nil)
	if err != nil {
		test.Fatal(err)
	}
	if planned.InputMode != "text-to-image" {
		test.Fatalf("input mode = %q", planned.InputMode)
	}
	assertPlannedRoles(test, planned.References, []string{"reference", "reference"})
	if len(planned.Errors) == 0 {
		test.Fatal("text-to-image with an image reference did not produce diagnostics")
	}

	planned, err = fixture.planSwitch(test, target.ID, planned, "reference", nil)
	if err != nil {
		test.Fatal(err)
	}
	if planned.InputMode != "reference" {
		test.Fatalf("input mode = %q", planned.InputMode)
	}
	assertPlannedRoles(test, planned.References, []string{"reference", "reference"})
	if len(planned.Errors) != 0 {
		test.Fatalf("restored reference mode errors = %#v", planned.Errors)
	}
}

func TestPlanNodeDraftEditRejectsUnsupportedOperationAndMissingNode(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	_, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, "missing", node.PlanNodeDraftEditRequest{
		Operation:    "unsupported",
		TargetModeID: "text-to-video",
	})
	if err == nil || !strings.Contains(err.Error(), `unsupported draft edit operation "unsupported"`) {
		test.Fatalf("unsupported operation error = %v", err)
	}
	_, err = fixture.nodes.PlanNodeDraftEdit(fixture.ctx, "missing", node.PlanNodeDraftEditRequest{
		Operation:    node.DraftEditSwitchInputMode,
		TargetModeID: "text-to-video",
	})
	if err == nil || err.Error() != "node: not found: missing" {
		test.Fatalf("missing node error = %v", err)
	}
}

func TestPlanNodeDraftEditRefreshesEmptyProviderDiagnostics(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	draft := node.NodeDraft{
		ProviderAvailable: true,
		ProviderName:      "旧服务商",
		ModelAvailable:    true,
		Params:            map[string]string{},
		ParamStash:        map[string]map[string]string{},
		References: []node.ReferenceSlot{{
			Kind: "independent_asset", AssetID: "missing-asset", Role: "reference",
		}},
		Errors:   []string{"旧错误"},
		Warnings: []string{"旧警告"},
	}
	planned, err := fixture.planSwitch(test, target.ID, draft, "first-last-frame", nil)
	if err != nil {
		test.Fatal(err)
	}
	if planned.ProviderAvailable || planned.ProviderName != "" || planned.ModelAvailable {
		test.Fatalf("provider availability = %#v", planned)
	}
	if planned.InputMode != "first-last-frame" {
		test.Fatalf("input mode = %q", planned.InputMode)
	}
	assertPlannedRoles(test, planned.References, []string{"reference"})
	if !strings.Contains(strings.Join(planned.Errors, "\n"), "尚未选择服务商") {
		test.Fatalf("errors = %#v", planned.Errors)
	}
	if len(planned.Warnings) != 0 {
		test.Fatalf("warnings = %#v", planned.Warnings)
	}
}

func TestPlanNodeDraftEditMissingTargetModeKeepsReferences(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	imageAsset := fixture.importImage(test, "missing-mode.png")
	base := fixture.saveDraftReferences(test, target.ID, []node.ReferenceSlot{{
		Kind: "independent_asset", AssetID: imageAsset.ID, Role: "reference",
	}})
	planned, err := fixture.planSwitch(test, target.ID, base, "missing-mode", nil)
	if err != nil {
		test.Fatal(err)
	}
	if planned.InputMode != "missing-mode" {
		test.Fatalf("input mode = %q", planned.InputMode)
	}
	assertPlannedRoles(test, planned.References, []string{"reference"})
	if len(planned.Errors) == 0 {
		test.Fatal("missing target mode did not produce diagnostics")
	}
}

func TestPlanNodeDraftEditDoesNotMutateRequest(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	base, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	imageAsset := fixture.importImage(test, "immutable-request.png")
	newRequest := func() node.PlanNodeDraftEditRequest {
		return node.PlanNodeDraftEditRequest{
			Operation: node.DraftEditSwitchInputMode,
			Draft: node.NodeDraft{
				Revision:          9,
				ExpectedRevision:  7,
				ProviderID:        base.ProviderID,
				ProviderName:      "输入服务商",
				ProviderAvailable: true,
				ModelID:           base.ModelID,
				ModelAvailable:    true,
				InputMode:         "text-to-video",
				Prompt:            "输入提示词",
				Params:            map[string]string{"duration": "8"},
				ParamStash:        map[string]map[string]string{"provider|model": {"duration": "10"}},
				References: []node.ReferenceSlot{{
					Kind: "independent_asset", AssetID: imageAsset.ID, Role: "reference",
					Media: &asset.MediaPreview{Name: "输入媒体.png", MIMEType: "image/png"},
				}},
				Errors:   []string{"输入错误"},
				Warnings: []string{"输入警告"},
			},
			SourceTypes:  map[string]string{"source": "text"},
			TargetModeID: "first-last-frame",
		}
	}
	req := newRequest()
	expected := newRequest()
	planned, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, req)
	if err != nil {
		test.Fatal(err)
	}
	if !reflect.DeepEqual(req, expected) {
		test.Fatalf("plan mutated request:\n got = %#v\nwant = %#v", req, expected)
	}
	planned.Params["duration"] = "15"
	planned.ParamStash["provider|model"]["duration"] = "15"
	planned.References[0].Role = "last_frame"
	planned.References[0].Media.Name = "改写.png"
	planned.Errors = append(planned.Errors, "新增错误")
	planned.Warnings = append(planned.Warnings, "新增警告")
	if !reflect.DeepEqual(req, expected) {
		test.Fatalf("planned result aliases request:\n got = %#v\nwant = %#v", req, expected)
	}
}

func TestPlanNodeDraftEditSwitchModelIsolatesDynamicParamsByProvider(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "audio")
	providers, err := fixture.catalog.ListProviders(fixture.ctx)
	if err != nil {
		test.Fatal(err)
	}
	if len(providers) == 0 {
		test.Fatal("missing default provider")
	}
	providerA := providers[0]
	modelA, err := fixture.catalog.ResolveProviderModel(fixture.ctx, providerA.ID, "speech-2.8-turbo", generation.NodeKindAudio)
	if err != nil {
		test.Fatal(err)
	}
	providerB, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "第二 MiniMax 测试账号", Track: generation.TrackMedia, PresetID: generation.PresetMiniMax, SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	modelB, err := fixture.catalog.ResolveProviderModel(fixture.ctx, providerB.ID, "speech-2.8-turbo", generation.NodeKindAudio)
	if err != nil {
		test.Fatal(err)
	}
	textSource := fixture.createNode(test, "text")
	draft := node.NodeDraft{
		ProviderID:        modelA.ProviderID,
		ProviderName:      modelA.ProviderName,
		ProviderAvailable: true,
		ModelID:           modelA.ID,
		ModelAvailable:    true,
		InputMode:         "tts",
		Prompt:            "保留提示词",
		Params:            generation.DefaultParams(modelA, "tts"),
		ParamStash:        map[string]map[string]string{},
		References: []node.ReferenceSlot{{
			Kind: "node_reference", SourceNodeID: textSource.ID, AssetID: "text-asset", Role: "reference",
		}},
		Errors:   []string{"旧错误"},
		Warnings: []string{"旧警告"},
	}
	draft.Params["voice_id"] = "voice-a-selected"
	draft.Params["speed"] = "1.5"
	stashA := node.ParamStashKey(modelA.ProviderID, modelA.ID)
	stashB := node.ParamStashKey(modelB.ProviderID, modelB.ID)

	atB, err := fixture.planSwitchModel(test, target.ID, draft, modelB.ProviderID, modelB.ID, "", nil)
	if err != nil {
		test.Fatal(err)
	}
	if atB.ProviderID != modelB.ProviderID || atB.ProviderName != modelB.ProviderName ||
		atB.ModelID != modelB.ID || atB.InputMode != "tts" {
		test.Fatalf("provider B selection = %#v", atB)
	}
	if atB.Prompt != "保留提示词" || !reflect.DeepEqual(atB.References, draft.References) {
		test.Fatalf("provider B draft facts = %#v", atB)
	}
	if atB.Params["voice_id"] != generation.DefaultParams(modelB, "tts")["voice_id"] {
		test.Fatalf("provider B voice = %q, params = %#v", atB.Params["voice_id"], atB.Params)
	}
	if atB.Params["speed"] != "1.5" {
		test.Fatalf("provider B speed = %q", atB.Params["speed"])
	}
	if atB.ParamStash[stashA]["voice_id"] != "voice-a-selected" {
		test.Fatalf("provider A stash = %#v", atB.ParamStash[stashA])
	}
	if len(atB.Errors) != 0 || len(atB.Warnings) != 0 {
		test.Fatalf("provider B diagnostics = %#v / %#v", atB.Errors, atB.Warnings)
	}

	atB.Params["voice_id"] = "voice-b-selected"
	atB.Params["speed"] = "2"
	backAtA, err := fixture.planSwitchModel(test, target.ID, atB, modelA.ProviderID, modelA.ID, "", nil)
	if err != nil {
		test.Fatal(err)
	}
	if backAtA.ProviderID != modelA.ProviderID || backAtA.ModelID != modelA.ID ||
		backAtA.InputMode != "tts" {
		test.Fatalf("provider A selection = %#v", backAtA)
	}
	if backAtA.Prompt != "保留提示词" || !reflect.DeepEqual(backAtA.References, draft.References) {
		test.Fatalf("provider A draft facts = %#v", backAtA)
	}
	if backAtA.Params["voice_id"] != "voice-a-selected" || backAtA.Params["speed"] != "1.5" {
		test.Fatalf("provider A restored params = %#v", backAtA.Params)
	}
	if backAtA.ParamStash[stashB]["voice_id"] != "voice-b-selected" ||
		backAtA.ParamStash[stashB]["speed"] != "2" {
		test.Fatalf("provider B stash = %#v", backAtA.ParamStash[stashB])
	}
}

func TestPlanNodeDraftEditSwitchModelPreservesDisabledParameters(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	base, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	base.Prompt = "保留提示词"
	if base.ProviderID == "" {
		test.Fatal("missing default provider")
	}
	h3 := "MiniMax-H3"
	hailuo := "MiniMax-Hailuo-02"

	firstFrame, err := fixture.planSwitchModel(test, target.ID, base, base.ProviderID, h3, "first-frame", nil)
	if err != nil {
		test.Fatal(err)
	}
	if firstFrame.InputMode != "first-frame" || firstFrame.Params["aspect_ratio"] != "16:9" {
		test.Fatalf("H3 first-frame = %#v", firstFrame)
	}

	away, err := fixture.planSwitchModel(test, target.ID, firstFrame, base.ProviderID, hailuo, "", nil)
	if err != nil {
		test.Fatal(err)
	}
	if away.InputMode != "first-frame" || away.Params["duration"] != "6" {
		test.Fatalf("Hailuo first-frame = %#v", away)
	}
	if _, ok := away.Params["aspect_ratio"]; ok {
		test.Fatalf("Hailuo params contain aspect_ratio: %#v", away.Params)
	}

	restored, err := fixture.planSwitchModel(test, target.ID, away, base.ProviderID, h3, "text-to-video", nil)
	if err != nil {
		test.Fatal(err)
	}
	if restored.InputMode != "text-to-video" || restored.Params["aspect_ratio"] != "16:9" ||
		restored.Params["duration"] != "5" {
		test.Fatalf("restored H3 text-to-video = %#v", restored)
	}

	firstFrameFromHailuo, err := fixture.planSwitchModel(test, target.ID, away, base.ProviderID, h3, "first-frame", nil)
	if err != nil {
		test.Fatal(err)
	}
	if firstFrameFromHailuo.InputMode != "first-frame" {
		test.Fatalf("mode from Hailuo = %q", firstFrameFromHailuo.InputMode)
	}
	if _, ok := firstFrameFromHailuo.Params["aspect_ratio"]; ok {
		test.Fatalf("disabled aspect_ratio was restored from stash: %#v", firstFrameFromHailuo.Params)
	}
	if firstFrameFromHailuo.ParamStash[node.ParamStashKey(base.ProviderID, h3)]["aspect_ratio"] != "16:9" {
		test.Fatalf("H3 stash = %#v", firstFrameFromHailuo.ParamStash[node.ParamStashKey(base.ProviderID, h3)])
	}

	leftFirstFrame, err := fixture.planSwitchModel(test, target.ID, firstFrameFromHailuo, base.ProviderID, h3, "text-to-video", nil)
	if err != nil {
		test.Fatal(err)
	}
	if leftFirstFrame.InputMode != "text-to-video" || leftFirstFrame.Params["aspect_ratio"] != "16:9" {
		test.Fatalf("left H3 first-frame = %#v", leftFirstFrame)
	}
}

func TestPlanNodeDraftEditSwitchModelSelectsInputModeFallbacks(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	base, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if base.ProviderID == "" {
		test.Fatal("missing default provider")
	}
	tests := []struct {
		name         string
		inputMode    string
		targetModeID string
		want         string
	}{
		{name: "explicit target wins", inputMode: "text-to-video", targetModeID: "omni-reference", want: "omni-reference"},
		{name: "current mode wins when target is invalid", inputMode: "first-last-frame", targetModeID: "missing-mode", want: "first-last-frame"},
		{name: "first catalog mode wins when current mode is incompatible", inputMode: "music", targetModeID: "missing-mode", want: "text-to-video"},
	}
	for _, testCase := range tests {
		test.Run(testCase.name, func(test *testing.T) {
			draft := base
			draft.InputMode = testCase.inputMode
			planned, err := fixture.planSwitchModel(test, target.ID, draft, base.ProviderID, "MiniMax-H3", testCase.targetModeID, nil)
			if err != nil {
				test.Fatal(err)
			}
			if planned.InputMode != testCase.want {
				test.Fatalf("input mode = %q, want %q", planned.InputMode, testCase.want)
			}
		})
	}
}

func TestPlanNodeDraftEditSwitchModelRemapsReferencesAndReportsDiagnostics(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	videoSource := fixture.createNode(test, "video")
	textSource := fixture.createNode(test, "text")
	imageAsset := fixture.importImage(test, "switch-model-reference.png")
	imageReference := node.ReferenceSlot{
		Kind: "independent_asset", AssetID: imageAsset.ID, Role: "reference",
	}
	references := []node.ReferenceSlot{
		imageReference,
		{Kind: "node_reference", SourceNodeID: videoSource.ID, AssetID: "video-asset", Role: "reference"},
		{Kind: "node_reference", SourceNodeID: textSource.ID, AssetID: "text-asset", Role: "reference"},
		imageReference,
		imageReference,
	}
	identities := []string{imageAsset.ID, videoSource.ID, textSource.ID, imageAsset.ID, imageAsset.ID}
	base, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	base.InputMode = "omni-reference"
	base.Prompt = "保留提示词"
	base.References = references
	sourceTypes := map[string]string{textSource.ID: "text"}

	atHailuo23, err := fixture.planSwitchModel(test, target.ID, base, base.ProviderID, "MiniMax-Hailuo-2.3", "omni-reference", sourceTypes)
	if err != nil {
		test.Fatal(err)
	}
	if atHailuo23.InputMode != "text-to-video" {
		test.Fatalf("Hailuo 2.3 mode = %q", atHailuo23.InputMode)
	}
	if atHailuo23.Prompt != "保留提示词" {
		test.Fatalf("Hailuo 2.3 prompt = %q", atHailuo23.Prompt)
	}
	assertPlannedRoles(test, atHailuo23.References, []string{"reference", "reference", "reference", "reference", "reference"})
	assertPlannedIdentities(test, atHailuo23.References, identities)
	errorsAtHailuo23 := strings.Join(atHailuo23.Errors, "\n")
	if !strings.Contains(errorsAtHailuo23, "类型 image 与用途 reference 不兼容") ||
		!strings.Contains(errorsAtHailuo23, "类型 video 与用途 reference 不兼容") {
		test.Fatalf("Hailuo 2.3 diagnostics = %#v", atHailuo23.Errors)
	}

	atHailuo02, err := fixture.planSwitchModel(test, target.ID, atHailuo23, base.ProviderID, "MiniMax-Hailuo-02", "", sourceTypes)
	if err != nil {
		test.Fatal(err)
	}
	if atHailuo02.InputMode != "text-to-video" {
		test.Fatalf("Hailuo 02 mode = %q", atHailuo02.InputMode)
	}
	assertPlannedRoles(test, atHailuo02.References, []string{"reference", "reference", "reference", "reference", "reference"})
	assertPlannedIdentities(test, atHailuo02.References, identities)

	firstLast, err := fixture.planSwitchModel(test, target.ID, atHailuo02, base.ProviderID, "MiniMax-H3", "first-last-frame", sourceTypes)
	if err != nil {
		test.Fatal(err)
	}
	if firstLast.InputMode != "first-last-frame" || firstLast.Prompt != "保留提示词" {
		test.Fatalf("H3 first-last-frame = %#v", firstLast)
	}
	assertPlannedRoles(test, firstLast.References, []string{"first_frame", "reference", "reference", "last_frame", "reference"})
	assertPlannedIdentities(test, firstLast.References, identities)
	errorsAtFirstLast := strings.Join(firstLast.Errors, "\n")
	if !strings.Contains(errorsAtFirstLast, "参考素材 2 的类型 video 与用途 reference 不兼容") ||
		!strings.Contains(errorsAtFirstLast, "参考素材 5 的类型 image 与用途 reference 不兼容") {
		test.Fatalf("H3 first-last-frame diagnostics = %#v", firstLast.Errors)
	}
}

func TestPlanNodeDraftEditSwitchModelReportsResolutionErrors(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if draft.ProviderID == "" {
		test.Fatal("missing default provider")
	}

	_, err = fixture.planSwitchModel(test, "missing", node.NodeDraft{}, draft.ProviderID, "MiniMax-H3", "", nil)
	if err == nil || err.Error() != "node: not found: missing" {
		test.Fatalf("missing node error = %v", err)
	}

	_, err = fixture.planSwitchModel(test, target.ID, draft, "missing-provider", "MiniMax-H3", "", nil)
	if !errors.Is(err, generation.ErrProviderNotFound) ||
		!strings.Contains(err.Error(), "所选服务商不可用") {
		test.Fatalf("missing provider error = %v", err)
	}

	_, err = fixture.planSwitchModel(test, target.ID, draft, draft.ProviderID, "missing-model", "", nil)
	if !errors.Is(err, generation.ErrModelNotFound) ||
		!strings.Contains(err.Error(), "所选模型不可用") {
		test.Fatalf("missing model error = %v", err)
	}

	textTarget := fixture.createNode(test, "text")
	_, err = fixture.planSwitchModel(test, textTarget.ID, draft, draft.ProviderID, "MiniMax-H3", "", nil)
	if !errors.Is(err, generation.ErrModelNodeKind) ||
		!strings.Contains(err.Error(), "所选模型与节点类型不匹配") {
		test.Fatalf("node kind mismatch error = %v", err)
	}

	withoutCatalog := newDraftPlanFixtureWithCatalog(test, nil)
	cataloglessTarget := withoutCatalog.createNode(test, "video")
	_, err = withoutCatalog.planSwitchModel(test, cataloglessTarget.ID, node.NodeDraft{}, "provider", "MiniMax-H3", "", nil)
	if err == nil || err.Error() != "node: 生成服务不可用" {
		test.Fatalf("missing catalog error = %v", err)
	}
	_, err = withoutCatalog.planSwitchModel(test, "missing", node.NodeDraft{}, "provider", "MiniMax-H3", "", nil)
	if err == nil || err.Error() != "node: not found: missing" {
		test.Fatalf("missing node without catalog error = %v", err)
	}
}

func TestPlanNodeDraftEditSwitchModelDoesNotPersistOrMutateRequest(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	saved, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	saved.Prompt = "已保存提示词"
	saved, err = fixture.nodes.SaveNodeDraft(fixture.ctx, target.ID, saved)
	if err != nil {
		test.Fatal(err)
	}
	before, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	imageAsset := fixture.importImage(test, "switch-model-immutable.png")
	stashKey := node.ParamStashKey(before.ProviderID, before.ModelID)
	newRequest := func() node.PlanNodeDraftEditRequest {
		return node.PlanNodeDraftEditRequest{
			Operation: node.DraftEditSwitchModel,
			Draft: node.NodeDraft{
				Revision:          before.Revision,
				ExpectedRevision:  before.ExpectedRevision,
				ProviderID:        before.ProviderID,
				ProviderName:      "输入服务商",
				ProviderAvailable: true,
				ModelID:           before.ModelID,
				ModelAvailable:    true,
				InputMode:         "text-to-video",
				Prompt:            "未保存提示词",
				Params: map[string]string{
					"duration": "10", "resolution": "768P", "aspect_ratio": "16:9",
				},
				ParamStash: map[string]map[string]string{stashKey: {"duration": "10"}},
				References: []node.ReferenceSlot{{
					Kind: "independent_asset", AssetID: imageAsset.ID, Role: "reference",
					Media: &asset.MediaPreview{Name: "输入媒体.png", MIMEType: "image/png"},
				}},
				Errors:   []string{"输入错误"},
				Warnings: []string{"输入警告"},
			},
			SourceTypes:  map[string]string{"source": "text"},
			TargetModeID: "first-frame",
			ProviderID:   before.ProviderID,
			ModelID:      "MiniMax-Hailuo-02",
		}
	}
	req := newRequest()
	expected := newRequest()
	rowsBefore, err := fixture.store.Query(fixture.ctx, "SELECT config,revision FROM node_config WHERE node_id=?", target.ID)
	if err != nil {
		test.Fatal(err)
	}

	var changesMu sync.Mutex
	observedChanges := []platform.Change{}
	unsubscribe := fixture.changes.Subscribe(func(change platform.Change) {
		changesMu.Lock()
		defer changesMu.Unlock()
		observedChanges = append(observedChanges, change)
	})
	defer unsubscribe()

	planned, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, req)
	if err != nil {
		test.Fatal(err)
	}
	if !reflect.DeepEqual(req, expected) {
		test.Fatalf("plan mutated request:\n got = %#v\nwant = %#v", req, expected)
	}
	if planned.Revision != before.Revision || planned.ExpectedRevision != before.ExpectedRevision {
		test.Fatalf("planned revisions = %d/%d, want %d/%d", planned.Revision, planned.ExpectedRevision, before.Revision, before.ExpectedRevision)
	}
	if planned.Prompt != "未保存提示词" || planned.ProviderID != before.ProviderID ||
		planned.ModelID != "MiniMax-Hailuo-02" || planned.InputMode != "first-frame" {
		test.Fatalf("planned effective draft = %#v", planned)
	}

	rowsAfter, err := fixture.store.Query(fixture.ctx, "SELECT config,revision FROM node_config WHERE node_id=?", target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if !reflect.DeepEqual(rowsAfter, rowsBefore) {
		test.Fatalf("node_config changed:\n before = %#v\n after = %#v", rowsBefore, rowsAfter)
	}
	current, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if current.Revision != before.Revision || current.Prompt != before.Prompt ||
		!reflect.DeepEqual(current.Params, before.Params) ||
		!reflect.DeepEqual(current.References, before.References) {
		test.Fatalf("stored draft changed:\n before = %#v\n after = %#v", before, current)
	}
	changesMu.Lock()
	changes := append([]platform.Change(nil), observedChanges...)
	changesMu.Unlock()
	if len(changes) != 0 {
		test.Fatalf("plan published changes: %#v", changes)
	}

	planned.Params["duration"] = "15"
	planned.ParamStash[stashKey]["duration"] = "15"
	planned.References[0].Role = "last_frame"
	planned.References[0].Media.Name = "改写.png"
	planned.Errors = append(planned.Errors, "新增错误")
	planned.Warnings = append(planned.Warnings, "新增警告")
	if !reflect.DeepEqual(req, expected) {
		test.Fatalf("planned result aliases request:\n got = %#v\nwant = %#v", req, expected)
	}
}
