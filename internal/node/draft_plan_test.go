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

func intPointer(value int) *int {
	return &value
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
		{name: "first catalog mode wins when current mode is incompatible", inputMode: "music", targetModeID: "missing-mode", want: "omni-reference"},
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
	if atHailuo23.InputMode != "first-frame" {
		test.Fatalf("Hailuo 2.3 mode = %q", atHailuo23.InputMode)
	}
	if atHailuo23.Prompt != "保留提示词" {
		test.Fatalf("Hailuo 2.3 prompt = %q", atHailuo23.Prompt)
	}
	assertPlannedRoles(test, atHailuo23.References, []string{"first_frame", "reference", "reference", "reference", "reference"})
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
	if atHailuo02.InputMode != "first-frame" {
		test.Fatalf("Hailuo 02 mode = %q", atHailuo02.InputMode)
	}
	assertPlannedRoles(test, atHailuo02.References, []string{"first_frame", "reference", "reference", "reference", "reference"})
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

func TestPlanNodeDraftEditReorderReferencesMovesMediaAndPreservesText(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	textHead := fixture.createNode(test, "text")
	textMiddle := fixture.createNode(test, "text")
	textTail := fixture.createNode(test, "text")
	videoSource := fixture.createNode(test, "video")
	audioSource := fixture.createNode(test, "audio")
	imageAsset := fixture.importImage(test, "reorder-shared.png")

	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.InputMode = "omni-reference"
	draft.References = []node.ReferenceSlot{
		{Kind: "node_reference", SourceNodeID: textHead.ID, Role: "reference"},
		{Kind: "independent_asset", AssetID: imageAsset.ID, Role: "reference"},
		{Kind: "node_reference", SourceNodeID: videoSource.ID, Role: "reference"},
		{Kind: "node_reference", SourceNodeID: textMiddle.ID, Role: "reference"},
		{Kind: "independent_asset", AssetID: imageAsset.ID, Role: "reference"},
		{Kind: "node_reference", SourceNodeID: audioSource.ID, Role: "reference"},
		{Kind: "node_reference", SourceNodeID: textTail.ID, Role: "reference"},
	}
	saved, err := fixture.nodes.SaveNodeDraft(fixture.ctx, target.ID, draft)
	if err != nil {
		test.Fatal(err)
	}

	effective := saved
	effective.References = append([]node.ReferenceSlot(nil), saved.References...)
	for index, role := range []string{
		"text_head", "image_first", "video_reference", "text_middle",
		"image_second", "audio_reference", "text_tail",
	} {
		effective.References[index].Role = role
	}
	newRequest := func() node.PlanNodeDraftEditRequest {
		requestDraft := effective
		requestDraft.References = append([]node.ReferenceSlot(nil), effective.References...)
		return node.PlanNodeDraftEditRequest{
			Operation:     node.DraftEditReorderReferences,
			Draft:         requestDraft,
			FromSlotIndex: intPointer(1),
			ToSlotIndex:   intPointer(5),
		}
	}
	req := newRequest()
	expectedRequest := newRequest()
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
	if !reflect.DeepEqual(req, expectedRequest) {
		test.Fatalf("plan mutated request:\n got = %#v\nwant = %#v", req, expectedRequest)
	}
	assertPlannedRoles(test, planned.References, []string{
		"text_head", "video_reference", "image_second", "text_middle",
		"audio_reference", "image_first", "text_tail",
	})
	assertPlannedIdentities(test, planned.References, []string{
		textHead.ID, videoSource.ID, imageAsset.ID, textMiddle.ID,
		audioSource.ID, imageAsset.ID, textTail.ID,
	})
	sharedImages := 0
	for _, slot := range planned.References {
		if slot.AssetID == imageAsset.ID {
			sharedImages++
		}
	}
	if sharedImages != 2 {
		test.Fatalf("shared image slots = %d, references = %#v", sharedImages, planned.References)
	}
	if planned.OrderedImageMode {
		test.Fatal("omni-reference reported ordered image mode")
	}
	if planned.Revision != saved.Revision || planned.ExpectedRevision != saved.ExpectedRevision {
		test.Fatalf("planned revisions = %d/%d, want %d/%d", planned.Revision, planned.ExpectedRevision, saved.Revision, saved.ExpectedRevision)
	}

	rowsAfter, err := fixture.store.Query(fixture.ctx, "SELECT config,revision FROM node_config WHERE node_id=?", target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if !reflect.DeepEqual(rowsAfter, rowsBefore) {
		test.Fatalf("reorder wrote node_config:\n before = %#v\n after = %#v", rowsBefore, rowsAfter)
	}
	current, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if !reflect.DeepEqual(current, saved) {
		test.Fatalf("stored draft changed:\n before = %#v\n after = %#v", saved, current)
	}
	changesMu.Lock()
	changes := append([]platform.Change(nil), observedChanges...)
	changesMu.Unlock()
	if len(changes) != 0 {
		test.Fatalf("reorder published changes: %#v", changes)
	}

	planned.References[0].Role = "rewritten"
	planned.References[1].Media = nil
	if !reflect.DeepEqual(req, expectedRequest) {
		test.Fatalf("planned result aliases request:\n got = %#v\nwant = %#v", req, expectedRequest)
	}
}

func TestPlanNodeDraftEditReorderReferencesRenormalizesOrderedImageRoles(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	textSource := fixture.createNode(test, "text")
	firstImage := fixture.importImage(test, "ordered-reorder-first.png")
	secondImage := fixture.importImage(test, "ordered-reorder-second.png")
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.InputMode = "first-last-frame"
	draft.References = []node.ReferenceSlot{
		{Kind: "independent_asset", AssetID: firstImage.ID, Role: "last_frame"},
		{Kind: "node_reference", SourceNodeID: textSource.ID, Role: "reference"},
		{Kind: "independent_asset", AssetID: secondImage.ID, Role: "first_frame"},
	}
	base, err := fixture.nodes.SaveNodeDraft(fixture.ctx, target.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	if !base.OrderedImageMode {
		test.Fatalf("saved ordered image mode = %#v", base)
	}
	assertPlannedRoles(test, base.References, []string{"first_frame", "reference", "last_frame"})

	planned, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, node.PlanNodeDraftEditRequest{
		Operation:     node.DraftEditReorderReferences,
		Draft:         base,
		FromSlotIndex: intPointer(2),
		ToSlotIndex:   intPointer(0),
	})
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedIdentities(test, planned.References, []string{secondImage.ID, textSource.ID, firstImage.ID})
	assertPlannedRoles(test, planned.References, []string{"first_frame", "reference", "last_frame"})
	if !planned.OrderedImageMode {
		test.Fatal("first-last-frame did not report ordered image mode")
	}

	sameIndex, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, node.PlanNodeDraftEditRequest{
		Operation:     node.DraftEditReorderReferences,
		Draft:         base,
		FromSlotIndex: intPointer(0),
		ToSlotIndex:   intPointer(0),
	})
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedIdentities(test, sameIndex.References, []string{firstImage.ID, textSource.ID, secondImage.ID})
	assertPlannedRoles(test, sameIndex.References, []string{"first_frame", "reference", "last_frame"})
}

func TestPlanNodeDraftEditReorderReferencesKeepsKindsAligned(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	textSource := fixture.createNode(test, "text")
	videoSource := fixture.createNode(test, "video")
	firstImage := fixture.importImage(test, "kinds-first.png")
	secondImage := fixture.importImage(test, "kinds-second.png")
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.InputMode = "first-last-frame"
	draft.References = []node.ReferenceSlot{
		{Kind: "independent_asset", AssetID: firstImage.ID, Role: "first_frame"},
		{Kind: "node_reference", SourceNodeID: videoSource.ID, Role: "reference"},
		{Kind: "independent_asset", AssetID: secondImage.ID, Role: "last_frame"},
		{Kind: "node_reference", SourceNodeID: textSource.ID, Role: "reference"},
	}
	base, err := fixture.nodes.SaveNodeDraft(fixture.ctx, target.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	planned, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, node.PlanNodeDraftEditRequest{
		Operation:     node.DraftEditReorderReferences,
		Draft:         base,
		FromSlotIndex: intPointer(0),
		ToSlotIndex:   intPointer(1),
	})
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedIdentities(test, planned.References, []string{
		videoSource.ID, firstImage.ID, secondImage.ID, textSource.ID,
	})
	assertPlannedRoles(test, planned.References, []string{
		"reference", "first_frame", "last_frame", "reference",
	})
	errors := strings.Join(planned.Errors, "\n")
	if !strings.Contains(errors, "参考素材 1 的类型 video 与用途 reference 不兼容") {
		test.Fatalf("video diagnostic = %#v", planned.Errors)
	}
	if strings.Contains(errors, "类型 video 与用途 first_frame 不兼容") ||
		strings.Contains(errors, "类型 image 与用途 reference 不兼容") {
		test.Fatalf("kinds did not follow references: %#v", planned.Errors)
	}
}

func TestPlanNodeDraftEditReorderReferencesValidatesIndices(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	textSource := fixture.createNode(test, "text")
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.InputMode = "omni-reference"
	draft.References = []node.ReferenceSlot{
		{Kind: "node_reference", SourceNodeID: textSource.ID, Role: "reference"},
		{
			Kind: "independent_asset", AssetID: "planned-image", Role: "reference",
			Media: &asset.MediaPreview{MIMEType: "image/png"},
		},
	}
	valid := func() node.PlanNodeDraftEditRequest {
		return node.PlanNodeDraftEditRequest{
			Operation:     node.DraftEditReorderReferences,
			Draft:         draft,
			FromSlotIndex: intPointer(0),
			ToSlotIndex:   intPointer(1),
		}
	}
	tests := []struct {
		name string
		edit func(*node.PlanNodeDraftEditRequest)
		want string
	}{
		{
			name: "missing from",
			edit: func(req *node.PlanNodeDraftEditRequest) { req.FromSlotIndex = nil },
			want: "缺少 from_slot_index",
		},
		{
			name: "missing to",
			edit: func(req *node.PlanNodeDraftEditRequest) { req.ToSlotIndex = nil },
			want: "缺少 to_slot_index",
		},
		{
			name: "negative from",
			edit: func(req *node.PlanNodeDraftEditRequest) { req.FromSlotIndex = intPointer(-1) },
			want: "from_slot_index 超出参考槽位范围",
		},
		{
			name: "to past end",
			edit: func(req *node.PlanNodeDraftEditRequest) { req.ToSlotIndex = intPointer(2) },
			want: "to_slot_index 超出参考槽位范围",
		},
		{
			name: "from text reference",
			edit: func(req *node.PlanNodeDraftEditRequest) { req.FromSlotIndex = intPointer(0) },
			want: "参考槽位 0 是文本引用",
		},
		{
			name: "to text reference",
			edit: func(req *node.PlanNodeDraftEditRequest) { req.ToSlotIndex = intPointer(0) },
			want: "参考槽位 0 是文本引用",
		},
	}
	for _, testCase := range tests {
		test.Run(testCase.name, func(test *testing.T) {
			req := valid()
			testCase.edit(&req)
			_, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, req)
			if err == nil || !strings.Contains(err.Error(), testCase.want) {
				test.Fatalf("reorder error = %v, want %q", err, testCase.want)
			}
		})
	}

	withImageFirst := draft
	withImageFirst.References = []node.ReferenceSlot{
		{
			Kind: "independent_asset", AssetID: "planned-image", Role: "reference",
			Media: &asset.MediaPreview{MIMEType: "image/png"},
		},
		{Kind: "node_reference", SourceNodeID: textSource.ID, Role: "reference"},
	}
	planned, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, node.PlanNodeDraftEditRequest{
		Operation:     node.DraftEditReorderReferences,
		Draft:         withImageFirst,
		FromSlotIndex: intPointer(0),
		ToSlotIndex:   intPointer(0),
	})
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedIdentities(test, planned.References, []string{"planned-image", textSource.ID})

	_, err = fixture.nodes.PlanNodeDraftEdit(fixture.ctx, "missing", valid())
	if err == nil || err.Error() != "node: not found: missing" {
		test.Fatalf("missing node error = %v", err)
	}
}

func TestPlanNodeDraftEditSetReferenceRole(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	textSource := fixture.createNode(test, "text")
	videoSource := fixture.createNode(test, "video")
	imageAsset := fixture.importImage(test, "role-change.png")
	base, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	base.InputMode = "omni-reference"
	newDraft := func(roles ...string) node.NodeDraft {
		draft := base
		draft.References = []node.ReferenceSlot{
			{
				Kind: "independent_asset", AssetID: imageAsset.ID, Role: roles[0],
				Media: &asset.MediaPreview{MIMEType: "image/png"},
			},
			{
				Kind: "node_reference", SourceNodeID: videoSource.ID, Role: roles[1],
				Media: &asset.MediaPreview{MIMEType: "video/mp4"},
			},
			{
				Kind: "node_reference", SourceNodeID: textSource.ID, Role: roles[2],
				Media: &asset.MediaPreview{MIMEType: "text/plain"},
			},
		}
		return draft
	}

	planned, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditSetReferenceRole,
		Draft:     newDraft("last_frame", "reference", "reference"),
		SlotIndex: intPointer(0),
		Role:      "reference",
	})
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedRoles(test, planned.References, []string{"reference", "reference", "reference"})
	if len(planned.Errors) != 0 {
		test.Fatalf("index 0 role errors = %#v", planned.Errors)
	}

	planned, err = fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditSetReferenceRole,
		Draft:     newDraft("reference", "reference", "last_frame"),
		SlotIndex: intPointer(2),
		Role:      "reference",
	})
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedRoles(test, planned.References, []string{"reference", "reference", "reference"})
	if len(planned.Errors) != 0 {
		test.Fatalf("index 2 role errors = %#v", planned.Errors)
	}

	planned, err = fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditSetReferenceRole,
		Draft:     newDraft("reference", "reference", "reference"),
		SlotIndex: intPointer(1),
		Role:      "first_frame",
	})
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedRoles(test, planned.References, []string{"reference", "first_frame", "reference"})
	if !strings.Contains(strings.Join(planned.Errors, "\n"), "用途 first_frame 不受当前输入模式支持") {
		test.Fatalf("incompatible role errors = %#v", planned.Errors)
	}

	boundaryTests := []struct {
		name string
		edit func(*node.PlanNodeDraftEditRequest)
		want string
	}{
		{
			name: "missing index",
			edit: func(req *node.PlanNodeDraftEditRequest) { req.SlotIndex = nil },
			want: "缺少 slot_index",
		},
		{
			name: "negative index",
			edit: func(req *node.PlanNodeDraftEditRequest) { req.SlotIndex = intPointer(-1) },
			want: "slot_index 超出参考槽位范围",
		},
		{
			name: "index past end",
			edit: func(req *node.PlanNodeDraftEditRequest) { req.SlotIndex = intPointer(3) },
			want: "slot_index 超出参考槽位范围",
		},
		{
			name: "blank role",
			edit: func(req *node.PlanNodeDraftEditRequest) { req.Role = "   " },
			want: "role 不能为空",
		},
	}
	for _, testCase := range boundaryTests {
		test.Run(testCase.name, func(test *testing.T) {
			req := node.PlanNodeDraftEditRequest{
				Operation: node.DraftEditSetReferenceRole,
				Draft:     newDraft("reference", "reference", "reference"),
				SlotIndex: intPointer(0),
				Role:      "reference",
			}
			testCase.edit(&req)
			_, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, req)
			if err == nil || !strings.Contains(err.Error(), testCase.want) {
				test.Fatalf("set role error = %v, want %q", err, testCase.want)
			}
		})
	}

	staleFixture := newDraftPlanFixture(test)
	staleTarget := staleFixture.createNode(test, "video")
	staleBase, err := staleFixture.nodes.GetNodeDraft(staleFixture.ctx, staleTarget.ID)
	if err != nil {
		test.Fatal(err)
	}
	staleImage := staleFixture.importImage(test, "role-removed-provider.png")
	staleDraft := staleBase
	staleDraft.References = []node.ReferenceSlot{{
		Kind: "independent_asset", AssetID: staleImage.ID, Role: "reference",
		Media: &asset.MediaPreview{MIMEType: "image/png"},
	}}
	if err := staleFixture.catalog.DeleteProvider(staleFixture.ctx, staleBase.ProviderID); err != nil {
		test.Fatal(err)
	}
	planned, err = staleFixture.nodes.PlanNodeDraftEdit(staleFixture.ctx, staleTarget.ID, node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditSetReferenceRole,
		Draft:     staleDraft,
		SlotIndex: intPointer(0),
		Role:      "reference",
	})
	if err != nil {
		test.Fatal(err)
	}
	if planned.ProviderAvailable || planned.ModelAvailable || planned.OrderedImageMode {
		test.Fatalf("removed provider view = %#v", planned)
	}
	if !strings.Contains(strings.Join(planned.Errors, "\n"), "原服务商已被删除或不可用") {
		test.Fatalf("removed provider errors = %#v", planned.Errors)
	}
	assertPlannedRoles(test, planned.References, []string{"reference"})

	_, err = fixture.nodes.PlanNodeDraftEdit(fixture.ctx, "missing", node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditSetReferenceRole,
		Draft:     newDraft("reference", "reference", "reference"),
		SlotIndex: intPointer(0),
		Role:      "reference",
	})
	if err == nil || err.Error() != "node: not found: missing" {
		test.Fatalf("missing node error = %v", err)
	}
}

func TestPlanNodeDraftEditRemoveReference(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	textSource := fixture.createNode(test, "text")
	firstImage := fixture.importImage(test, "remove-first.png")
	secondImage := fixture.importImage(test, "remove-second.png")
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.InputMode = "first-last-frame"
	draft.References = []node.ReferenceSlot{
		{Kind: "independent_asset", AssetID: firstImage.ID, Role: "first_frame"},
		{Kind: "independent_asset", AssetID: firstImage.ID, Role: "last_frame"},
		{Kind: "node_reference", SourceNodeID: textSource.ID, Role: "reference"},
		{Kind: "independent_asset", AssetID: secondImage.ID, Role: "reference"},
	}
	base, err := fixture.nodes.SaveNodeDraft(fixture.ctx, target.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedRoles(test, base.References, []string{
		"first_frame", "last_frame", "reference", "reference",
	})

	planned, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditRemoveReference,
		Draft:     base,
		SlotIndex: intPointer(0),
	})
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedIdentities(test, planned.References, []string{firstImage.ID, textSource.ID, secondImage.ID})
	assertPlannedRoles(test, planned.References, []string{"first_frame", "reference", "last_frame"})
	sharedImages := 0
	for _, slot := range planned.References {
		if slot.AssetID == firstImage.ID {
			sharedImages++
		}
	}
	if sharedImages != 1 {
		test.Fatalf("remaining shared image slots = %d, references = %#v", sharedImages, planned.References)
	}
	if !planned.OrderedImageMode {
		test.Fatal("first-last-frame did not report ordered image mode")
	}

	withoutText, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditRemoveReference,
		Draft:     planned,
		SlotIndex: intPointer(1),
	})
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedIdentities(test, withoutText.References, []string{firstImage.ID, secondImage.ID})
	assertPlannedRoles(test, withoutText.References, []string{"first_frame", "last_frame"})
	if !withoutText.OrderedImageMode {
		test.Fatal("removing text left ordered image mode disabled")
	}

	boundaryTests := []struct {
		name string
		edit func(*node.PlanNodeDraftEditRequest)
		want string
	}{
		{
			name: "missing index",
			edit: func(req *node.PlanNodeDraftEditRequest) { req.SlotIndex = nil },
			want: "缺少 slot_index",
		},
		{
			name: "negative index",
			edit: func(req *node.PlanNodeDraftEditRequest) { req.SlotIndex = intPointer(-1) },
			want: "slot_index 超出参考槽位范围",
		},
		{
			name: "index past end",
			edit: func(req *node.PlanNodeDraftEditRequest) { req.SlotIndex = intPointer(len(base.References)) },
			want: "slot_index 超出参考槽位范围",
		},
	}
	for _, testCase := range boundaryTests {
		test.Run(testCase.name, func(test *testing.T) {
			req := node.PlanNodeDraftEditRequest{
				Operation: node.DraftEditRemoveReference,
				Draft:     base,
				SlotIndex: intPointer(0),
			}
			testCase.edit(&req)
			_, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, req)
			if err == nil || !strings.Contains(err.Error(), testCase.want) {
				test.Fatalf("remove error = %v, want %q", err, testCase.want)
			}
		})
	}

	staleFixture := newDraftPlanFixture(test)
	staleTarget := staleFixture.createNode(test, "video")
	staleText := staleFixture.createNode(test, "text")
	staleFirst := staleFixture.importImage(test, "remove-stale-first.png")
	staleSecond := staleFixture.importImage(test, "remove-stale-second.png")
	staleDraft, err := staleFixture.nodes.GetNodeDraft(staleFixture.ctx, staleTarget.ID)
	if err != nil {
		test.Fatal(err)
	}
	staleDraft.InputMode = "first-last-frame"
	staleDraft.References = []node.ReferenceSlot{
		{Kind: "independent_asset", AssetID: staleFirst.ID, Role: "first_frame"},
		{Kind: "node_reference", SourceNodeID: staleText.ID, Role: "reference"},
		{Kind: "independent_asset", AssetID: staleSecond.ID, Role: "last_frame"},
	}
	staleSaved, err := staleFixture.nodes.SaveNodeDraft(staleFixture.ctx, staleTarget.ID, staleDraft)
	if err != nil {
		test.Fatal(err)
	}
	if err := staleFixture.catalog.DeleteProvider(staleFixture.ctx, staleSaved.ProviderID); err != nil {
		test.Fatal(err)
	}
	planned, err = staleFixture.nodes.PlanNodeDraftEdit(staleFixture.ctx, staleTarget.ID, node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditRemoveReference,
		Draft:     staleSaved,
		SlotIndex: intPointer(1),
	})
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedIdentities(test, planned.References, []string{staleFirst.ID, staleSecond.ID})
	assertPlannedRoles(test, planned.References, []string{"first_frame", "last_frame"})
	if planned.ProviderAvailable || planned.ModelAvailable || planned.OrderedImageMode {
		test.Fatalf("removed provider view = %#v", planned)
	}
	if !strings.Contains(strings.Join(planned.Errors, "\n"), "原服务商已被删除或不可用") {
		test.Fatalf("removed provider errors = %#v", planned.Errors)
	}

	_, err = fixture.nodes.PlanNodeDraftEdit(fixture.ctx, "missing", node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditRemoveReference,
		Draft:     base,
		SlotIndex: intPointer(0),
	})
	if err == nil || err.Error() != "node: not found: missing" {
		test.Fatalf("missing node error = %v", err)
	}
}

func TestPlanNodeDraftEditRefreshViewPreservesDraftFacts(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	textSource := fixture.createNode(test, "text")
	firstImage := fixture.importImage(test, "refresh-first.png")
	secondImage := fixture.importImage(test, "refresh-second.png")
	base, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, base.ProviderID, base.ModelID, generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	draft := base
	draft.InputMode = "first-last-frame"
	draft.Prompt = "未保存的提示词"
	draft.Params = generation.DefaultParams(model, draft.InputMode)
	draft.ParamStash = map[string]map[string]string{
		node.ParamStashKey(base.ProviderID, "stale-model"): {"duration": "8"},
	}
	draft.References = []node.ReferenceSlot{
		{
			Kind: "independent_asset", AssetID: firstImage.ID, Role: "last_frame",
			Media: &asset.MediaPreview{Name: "首图.png", MIMEType: "image/png"},
		},
		{
			Kind: "node_reference", SourceNodeID: textSource.ID,
			AssetID: "unwired-text-asset", Role: "reference",
			Media: &asset.MediaPreview{Name: "文本", MIMEType: "text/plain"},
		},
		{
			Kind: "independent_asset", AssetID: secondImage.ID, Role: "first_frame",
			Media: &asset.MediaPreview{Name: "尾图.png", MIMEType: "image/png"},
		},
	}
	draft.ProviderAvailable = false
	draft.ProviderName = "旧服务商"
	draft.ModelAvailable = false
	draft.OrderedImageMode = false
	draft.Errors = []string{"旧错误"}
	draft.Warnings = []string{"旧警告"}
	req := node.PlanNodeDraftEditRequest{
		Operation:   node.DraftEditRefreshView,
		Draft:       draft,
		SourceTypes: map[string]string{textSource.ID: "text"},
	}
	expectedRequest := req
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
	if !reflect.DeepEqual(req, expectedRequest) {
		test.Fatalf("refresh mutated request:\n got = %#v\nwant = %#v", req, expectedRequest)
	}
	if planned.ProviderID != draft.ProviderID || planned.ModelID != draft.ModelID ||
		planned.InputMode != draft.InputMode || planned.Prompt != draft.Prompt ||
		!reflect.DeepEqual(planned.Params, draft.Params) ||
		!reflect.DeepEqual(planned.ParamStash, draft.ParamStash) ||
		!reflect.DeepEqual(planned.References, draft.References) {
		test.Fatalf("refresh changed draft facts:\n got = %#v\nwant = %#v", planned, draft)
	}
	if planned.Revision != draft.Revision || planned.ExpectedRevision != draft.ExpectedRevision {
		test.Fatalf("refresh changed revisions = %d/%d, want %d/%d",
			planned.Revision, planned.ExpectedRevision, draft.Revision, draft.ExpectedRevision)
	}
	if !planned.ProviderAvailable || planned.ProviderName != "MiniMax 测试账号" ||
		!planned.ModelAvailable || !planned.OrderedImageMode {
		test.Fatalf("refreshed availability = %#v", planned)
	}
	if len(planned.Errors) != 0 || len(planned.Warnings) != 0 {
		test.Fatalf("refreshed diagnostics = %#v / %#v", planned.Errors, planned.Warnings)
	}
	assertPlannedRoles(test, planned.References, []string{"last_frame", "reference", "first_frame"})
	if planned.ReferenceAdmission == nil || !planned.ReferenceAdmission.Ready {
		test.Fatalf("refreshed reference admission = %#v", planned.ReferenceAdmission)
	}
	refreshedImage := planned.ReferenceAdmission.Kinds["image"]
	if !refreshedImage.Accepted || refreshedImage.Used != 2 || !refreshedImage.HasLimit ||
		refreshedImage.Limit != 2 || refreshedImage.RoleAvailable || refreshedImage.DefaultRole != "" {
		test.Fatalf("refreshed image admission = %#v", refreshedImage)
	}

	rowsAfter, err := fixture.store.Query(fixture.ctx, "SELECT config,revision FROM node_config WHERE node_id=?", target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if !reflect.DeepEqual(rowsAfter, rowsBefore) {
		test.Fatalf("refresh wrote node_config:\n before = %#v\n after = %#v", rowsBefore, rowsAfter)
	}
	changesMu.Lock()
	changes := append([]platform.Change(nil), observedChanges...)
	changesMu.Unlock()
	if len(changes) != 0 {
		test.Fatalf("refresh published changes: %#v", changes)
	}

	withoutCatalog := newDraftPlanFixtureWithCatalog(test, nil)
	cataloglessTarget := withoutCatalog.createNode(test, "video")
	cataloglessDraft := node.NodeDraft{
		Revision:          4,
		ExpectedRevision:  4,
		ProviderID:        "removed-provider",
		ProviderName:      "旧服务商",
		ProviderAvailable: true,
		ModelID:           "removed-model",
		ModelAvailable:    true,
		OrderedImageMode:  true,
		InputMode:         "first-last-frame",
		Prompt:            "保留提示词",
		Params:            map[string]string{"duration": "8"},
		ParamStash:        map[string]map[string]string{"removed|model": {"duration": "10"}},
		References: []node.ReferenceSlot{{
			Kind: "independent_asset", AssetID: "unverified-asset", Role: "first_frame",
			Media: &asset.MediaPreview{MIMEType: "image/png"},
		}},
		Errors:   []string{"旧错误"},
		Warnings: []string{"旧警告"},
	}
	planned, err = withoutCatalog.nodes.PlanNodeDraftEdit(withoutCatalog.ctx, cataloglessTarget.ID, node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditRefreshView,
		Draft:     cataloglessDraft,
	})
	if err != nil {
		test.Fatal(err)
	}
	if planned.ProviderID != cataloglessDraft.ProviderID ||
		planned.ModelID != cataloglessDraft.ModelID ||
		planned.InputMode != cataloglessDraft.InputMode ||
		planned.Prompt != cataloglessDraft.Prompt ||
		!reflect.DeepEqual(planned.Params, cataloglessDraft.Params) ||
		!reflect.DeepEqual(planned.ParamStash, cataloglessDraft.ParamStash) ||
		!reflect.DeepEqual(planned.References, cataloglessDraft.References) {
		test.Fatalf("catalogless refresh changed draft facts:\n got = %#v\nwant = %#v", planned, cataloglessDraft)
	}
	if planned.ProviderAvailable || planned.ProviderName != "" ||
		planned.ModelAvailable || planned.OrderedImageMode {
		test.Fatalf("catalogless refreshed availability = %#v", planned)
	}
	if len(planned.Errors) != 0 || len(planned.Warnings) != 0 {
		test.Fatalf("catalogless refreshed diagnostics = %#v / %#v", planned.Errors, planned.Warnings)
	}
	if planned.ReferenceAdmission != nil {
		test.Fatalf("catalogless refreshed reference admission = %#v", planned.ReferenceAdmission)
	}
}

func TestPlanNodeDraftEditOrderedImageModeView(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	imageAsset := fixture.importImage(test, "ordered-view.png")
	base, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	base.References = []node.ReferenceSlot{{
		Kind: "independent_asset", AssetID: imageAsset.ID, Role: "reference",
		Media: &asset.MediaPreview{MIMEType: "image/png"},
	}}

	firstLast, err := fixture.planSwitch(test, target.ID, base, "first-last-frame", nil)
	if err != nil {
		test.Fatal(err)
	}
	if !firstLast.OrderedImageMode {
		test.Fatalf("first-last-frame ordered mode = %#v", firstLast)
	}
	omni, err := fixture.planSwitch(test, target.ID, firstLast, "omni-reference", nil)
	if err != nil {
		test.Fatal(err)
	}
	if omni.OrderedImageMode {
		test.Fatalf("omni-reference ordered mode = %#v", omni)
	}

	withoutCatalog := newDraftPlanFixtureWithCatalog(test, nil)
	cataloglessTarget := withoutCatalog.createNode(test, "video")
	stale := node.NodeDraft{
		ProviderID:        "provider",
		ProviderName:      "旧服务商",
		ProviderAvailable: true,
		ModelID:           "model",
		ModelAvailable:    true,
		OrderedImageMode:  true,
		InputMode:         "text-to-video",
		Params:            map[string]string{},
		ParamStash:        map[string]map[string]string{},
		References:        []node.ReferenceSlot{},
		Errors:            []string{"旧错误"},
		Warnings:          []string{"旧警告"},
	}
	planned, err := withoutCatalog.planSwitch(test, cataloglessTarget.ID, stale, "first-frame", nil)
	if err != nil {
		test.Fatal(err)
	}
	if planned.ProviderAvailable || planned.ProviderName != "" ||
		planned.ModelAvailable || planned.OrderedImageMode {
		test.Fatalf("catalogless planned view = %#v", planned)
	}
	if len(planned.Errors) != 0 || len(planned.Warnings) != 0 {
		test.Fatalf("catalogless planned diagnostics = %#v / %#v", planned.Errors, planned.Warnings)
	}

	if err := fixture.catalog.DeleteProvider(fixture.ctx, base.ProviderID); err != nil {
		test.Fatal(err)
	}
	removed, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditRefreshView,
		Draft:     firstLast,
	})
	if err != nil {
		test.Fatal(err)
	}
	if removed.ProviderAvailable || removed.ModelAvailable || removed.OrderedImageMode {
		test.Fatalf("removed provider ordered view = %#v", removed)
	}
	if !strings.Contains(strings.Join(removed.Errors, "\n"), "原服务商已被删除或不可用") {
		test.Fatalf("removed provider errors = %#v", removed.Errors)
	}
}

func TestAssessDraftReferenceAdmissionAppliesReservedLimitsAndRoles(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.InputMode = "first-last-frame"
	draft, err = fixture.nodes.SaveNodeDraft(fixture.ctx, target.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	firstImage := fixture.importImage(test, "assess-first.png")
	secondImage := fixture.importImage(test, "assess-second.png")
	textAsset, err := fixture.assets.CreateText(fixture.ctx, "project", "角色占位")
	if err != nil {
		test.Fatal(err)
	}
	imageMedia := &asset.MediaPreview{Name: "参考.png", MIMEType: "image/png"}
	assess := func(effective node.NodeDraft, kind string, reserved map[string]int) (node.DraftReferenceAdmissionResult, error) {
		test.Helper()
		return fixture.nodes.AssessDraftReferenceAdmission(fixture.ctx, target.ID, node.AssessDraftReferenceAdmissionRequest{
			Draft:                effective,
			Kind:                 kind,
			ReservedPendingKinds: reserved,
		})
	}

	result, err := assess(draft, "image", nil)
	if err != nil {
		test.Fatal(err)
	}
	if !result.Allowed || result.Role != "first_frame" || result.Reason != "" {
		test.Fatalf("empty image assessment = %#v", result)
	}

	oneImage := draft
	oneImage.References = []node.ReferenceSlot{{
		Kind: "independent_asset", AssetID: firstImage.ID, Role: "first_frame", Media: imageMedia,
	}}
	result, err = assess(oneImage, "image", map[string]int{"image": 1})
	if err != nil {
		test.Fatal(err)
	}
	if result.Allowed || result.Reason != "该输入模式最多支持 2 个图片参考" {
		test.Fatalf("reserved image assessment = %#v", result)
	}
	result, err = assess(oneImage, "image", nil)
	if err != nil {
		test.Fatal(err)
	}
	if !result.Allowed || result.Role != "last_frame" {
		test.Fatalf("unreserved image assessment = %#v", result)
	}
	result, err = assess(oneImage, "image", map[string]int{"image": -4})
	if err != nil {
		test.Fatal(err)
	}
	if !result.Allowed || result.Role != "last_frame" {
		test.Fatalf("negative reserved assessment = %#v", result)
	}

	twoImages := draft
	twoImages.References = []node.ReferenceSlot{
		{Kind: "independent_asset", AssetID: firstImage.ID, Role: "first_frame", Media: imageMedia},
		{Kind: "independent_asset", AssetID: secondImage.ID, Role: "last_frame", Media: imageMedia},
	}
	result, err = assess(twoImages, "image", nil)
	if err != nil {
		test.Fatal(err)
	}
	if result.Allowed || result.Reason != "该输入模式最多支持 2 个图片参考" {
		test.Fatalf("full image assessment = %#v", result)
	}

	result, err = assess(draft, "audio", nil)
	if err != nil {
		test.Fatal(err)
	}
	if result.Allowed || result.Reason != "当前输入模式不接受该媒体类型" {
		test.Fatalf("audio assessment = %#v", result)
	}

	occupied := draft
	occupied.References = []node.ReferenceSlot{
		{Kind: "independent_asset", AssetID: textAsset.ID, Role: "first_frame"},
		{Kind: "independent_asset", AssetID: textAsset.ID, Role: "last_frame"},
	}
	result, err = assess(occupied, "image", nil)
	if err != nil {
		test.Fatal(err)
	}
	if result.Allowed || result.Reason != "没有可用的参考角色" {
		test.Fatalf("occupied roles assessment = %#v", result)
	}
}

func TestAssessDraftReferenceAdmissionReportsUnloadedDraft(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	saved, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	assess := func(nodeID string, draft node.NodeDraft) (node.DraftReferenceAdmissionResult, error) {
		test.Helper()
		return fixture.nodes.AssessDraftReferenceAdmission(fixture.ctx, nodeID, node.AssessDraftReferenceAdmissionRequest{
			Draft: draft,
			Kind:  "image",
		})
	}
	assertNotLoaded := func(label string, draft node.NodeDraft) {
		test.Helper()
		result, assessErr := assess(target.ID, draft)
		if assessErr != nil {
			test.Fatalf("%s assessment error = %v", label, assessErr)
		}
		if result.Allowed || result.Reason != "节点草稿尚未加载" {
			test.Fatalf("%s assessment = %#v", label, result)
		}
	}

	assertNotLoaded("empty provider", node.NodeDraft{InputMode: "first-last-frame"})
	missingProvider := saved
	missingProvider.ProviderID = "missing-provider"
	assertNotLoaded("missing provider", missingProvider)
	missingModel := saved
	missingModel.ModelID = "missing-model"
	assertNotLoaded("missing model", missingModel)
	otherKind := saved
	otherKind.ModelID = "image-01"
	assertNotLoaded("model kind mismatch", otherKind)
	missingMode := saved
	missingMode.InputMode = "missing-mode"
	assertNotLoaded("unsupported mode", missingMode)

	withoutCatalog := newDraftPlanFixtureWithCatalog(test, nil)
	cataloglessTarget := withoutCatalog.createNode(test, "video")
	result, err := withoutCatalog.nodes.AssessDraftReferenceAdmission(withoutCatalog.ctx, cataloglessTarget.ID, node.AssessDraftReferenceAdmissionRequest{
		Draft: saved,
		Kind:  "image",
	})
	if err != nil {
		test.Fatal(err)
	}
	if result.Allowed || result.Reason != "节点草稿尚未加载" {
		test.Fatalf("catalogless assessment = %#v", result)
	}

	if _, err := assess("missing", saved); err == nil || err.Error() != "node: not found: missing" {
		test.Fatalf("missing node assessment error = %v", err)
	}
}

func TestAssessDraftReferenceAdmissionDoesNotWriteOrMutateRequest(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	saved, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	saved.InputMode = "first-last-frame"
	saved, err = fixture.nodes.SaveNodeDraft(fixture.ctx, target.ID, saved)
	if err != nil {
		test.Fatal(err)
	}
	imageAsset := fixture.importImage(test, "assess-readonly.png")
	newRequest := func() node.AssessDraftReferenceAdmissionRequest {
		return node.AssessDraftReferenceAdmissionRequest{
			Draft: node.NodeDraft{
				Revision:          saved.Revision,
				ExpectedRevision:  saved.ExpectedRevision,
				ProviderID:        saved.ProviderID,
				ProviderName:      saved.ProviderName,
				ProviderAvailable: true,
				ModelID:           saved.ModelID,
				ModelAvailable:    true,
				InputMode:         saved.InputMode,
				Prompt:            "未保存提示词",
				Params:            map[string]string{"duration": "8"},
				ParamStash:        map[string]map[string]string{"provider|model": {"duration": "10"}},
				References: []node.ReferenceSlot{{
					Kind: "independent_asset", AssetID: imageAsset.ID, Role: "first_frame",
					Media: &asset.MediaPreview{Name: "输入媒体.png", MIMEType: "image/png"},
				}},
				ReferenceAdmission: &node.DraftReferenceAdmission{
					Ready: true,
					Kinds: map[string]node.DraftReferenceKindAdmission{
						"image": {Accepted: true, Used: 1, HasLimit: true, Limit: 2, RoleAvailable: true, DefaultRole: "last_frame"},
					},
				},
				Errors:   []string{"输入错误"},
				Warnings: []string{"输入警告"},
			},
			SourceTypes:          map[string]string{"source": "text"},
			Kind:                 "image",
			ReservedPendingKinds: map[string]int{"image": 1},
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

	result, err := fixture.nodes.AssessDraftReferenceAdmission(fixture.ctx, target.ID, req)
	if err != nil {
		test.Fatal(err)
	}
	if result.Allowed || result.Reason != "该输入模式最多支持 2 个图片参考" {
		test.Fatalf("readonly assessment = %#v", result)
	}
	if !reflect.DeepEqual(req, expected) {
		test.Fatalf("assessment mutated request:\n got = %#v\nwant = %#v", req, expected)
	}
	rowsAfter, err := fixture.store.Query(fixture.ctx, "SELECT config,revision FROM node_config WHERE node_id=?", target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if !reflect.DeepEqual(rowsAfter, rowsBefore) {
		test.Fatalf("assessment wrote node_config:\n before = %#v\n after = %#v", rowsBefore, rowsAfter)
	}
	changesMu.Lock()
	changes := append([]platform.Change(nil), observedChanges...)
	changesMu.Unlock()
	if len(changes) != 0 {
		test.Fatalf("assessment published changes: %#v", changes)
	}
}

func TestPlanNodeDraftEditAddIndependentAssetAppendsAndRenormalizes(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	draft.InputMode = "first-last-frame"
	draft, err = fixture.nodes.SaveNodeDraft(fixture.ctx, target.ID, draft)
	if err != nil {
		test.Fatal(err)
	}
	firstImage := fixture.importImage(test, "add-first.png")
	secondImage := fixture.importImage(test, "add-second.png")
	textAsset, err := fixture.assets.CreateText(fixture.ctx, "project", "角色占位")
	if err != nil {
		test.Fatal(err)
	}
	planAdd := func(base node.NodeDraft, assetID, kind string, reserved map[string]int) (node.NodeDraft, error) {
		test.Helper()
		return fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, node.PlanNodeDraftEditRequest{
			Operation:            node.DraftEditAddIndependentAsset,
			Draft:                base,
			AssetID:              assetID,
			Kind:                 kind,
			ReservedPendingKinds: reserved,
		})
	}

	planned, err := planAdd(draft, firstImage.ID, "image", nil)
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedIdentities(test, planned.References, []string{firstImage.ID})
	assertPlannedRoles(test, planned.References, []string{"first_frame"})
	if planned.References[0].Media == nil || planned.References[0].Media.MIMEType != "image/png" {
		test.Fatalf("planned media = %#v", planned.References[0].Media)
	}
	if planned.ReferenceAdmission == nil || !planned.ReferenceAdmission.Ready {
		test.Fatalf("planned reference admission = %#v", planned.ReferenceAdmission)
	}
	firstAdmission := planned.ReferenceAdmission.Kinds["image"]
	if firstAdmission.Used != 1 || firstAdmission.DefaultRole != "last_frame" || !firstAdmission.RoleAvailable {
		test.Fatalf("planned image admission = %#v", firstAdmission)
	}

	if _, err := planAdd(planned, secondImage.ID, "image", map[string]int{"image": 1}); err == nil ||
		err.Error() != "node: 该输入模式最多支持 2 个图片参考" {
		test.Fatalf("reserved add error = %v", err)
	}
	withNegativeReservation, err := planAdd(draft, firstImage.ID, "image", map[string]int{"image": -2})
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedRoles(test, withNegativeReservation.References, []string{"first_frame"})

	plannedTwo, err := planAdd(planned, secondImage.ID, "image", nil)
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedIdentities(test, plannedTwo.References, []string{firstImage.ID, secondImage.ID})
	assertPlannedRoles(test, plannedTwo.References, []string{"first_frame", "last_frame"})

	duplicated, err := planAdd(draft, firstImage.ID, "image", nil)
	if err != nil {
		test.Fatal(err)
	}
	duplicated, err = planAdd(duplicated, firstImage.ID, "image", nil)
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedIdentities(test, duplicated.References, []string{firstImage.ID, firstImage.ID})
	assertPlannedRoles(test, duplicated.References, []string{"first_frame", "last_frame"})

	occupied := draft
	occupied.References = []node.ReferenceSlot{
		{Kind: "independent_asset", AssetID: textAsset.ID, Role: "first_frame"},
		{Kind: "independent_asset", AssetID: textAsset.ID, Role: "last_frame"},
	}
	if _, err := planAdd(occupied, firstImage.ID, "image", nil); err == nil ||
		err.Error() != "node: 没有可用的参考角色" {
		test.Fatalf("occupied roles add error = %v", err)
	}

	legacy := draft
	legacy.References = []node.ReferenceSlot{{
		Kind: "independent_asset", AssetID: firstImage.ID, Role: "reference",
		Media: &asset.MediaPreview{Name: "旧首图.png", MIMEType: "image/png"},
	}}
	renormalized, err := planAdd(legacy, secondImage.ID, "image", nil)
	if err != nil {
		test.Fatal(err)
	}
	assertPlannedIdentities(test, renormalized.References, []string{firstImage.ID, secondImage.ID})
	assertPlannedRoles(test, renormalized.References, []string{"first_frame", "last_frame"})

	textMode := draft
	textMode.InputMode = "text-to-video"
	if _, err := planAdd(textMode, firstImage.ID, "image", nil); err == nil ||
		err.Error() != "node: 当前输入模式不接受该媒体类型" {
		test.Fatalf("unaccepted kind add error = %v", err)
	}
	if _, err := planAdd(draft, "", "image", nil); err == nil || err.Error() != "node: 缺少 asset_id" {
		test.Fatalf("empty asset id error = %v", err)
	}
	if _, err := planAdd(draft, "missing-asset", "image", nil); err == nil {
		test.Fatal("missing asset accepted")
	}
	otherPath := filepath.Join(test.TempDir(), "other-project.png")
	if err := os.WriteFile(otherPath, testPNG(test, 3, 3), 0o600); err != nil {
		test.Fatal(err)
	}
	otherProjectAsset, err := fixture.assets.ImportImageFile(fixture.ctx, "other-project", otherPath)
	if err != nil {
		test.Fatal(err)
	}
	if _, err := planAdd(draft, otherProjectAsset.ID, "image", nil); err == nil ||
		err.Error() != "node: 请选择本项目媒体素材" {
		test.Fatalf("cross project add error = %v", err)
	}
	if _, err := planAdd(draft, textAsset.ID, "image", nil); err == nil ||
		err.Error() != "node: 请选择本项目媒体素材" {
		test.Fatalf("text asset add error = %v", err)
	}
	notReady := draft
	notReady.ProviderID = ""
	notReady.ModelID = ""
	if _, err := planAdd(notReady, firstImage.ID, "image", nil); err == nil ||
		err.Error() != "node: 节点草稿尚未加载" {
		test.Fatalf("unloaded model add error = %v", err)
	}
	if _, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, "missing", node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditAddIndependentAsset,
		Draft:     draft,
		AssetID:   firstImage.ID,
		Kind:      "image",
	}); err == nil || err.Error() != "node: not found: missing" {
		test.Fatalf("missing node add error = %v", err)
	}

	withoutCatalog := newDraftPlanFixtureWithCatalog(test, nil)
	cataloglessTarget := withoutCatalog.createNode(test, "video")
	cataloglessAsset := withoutCatalog.importImage(test, "catalogless-add.png")
	if _, err := withoutCatalog.nodes.PlanNodeDraftEdit(withoutCatalog.ctx, cataloglessTarget.ID, node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditAddIndependentAsset,
		Draft:     node.NodeDraft{InputMode: "first-last-frame"},
		AssetID:   cataloglessAsset.ID,
		Kind:      "image",
	}); err == nil || err.Error() != "node: 节点草稿尚未加载" {
		test.Fatalf("catalogless add error = %v", err)
	}
}

func TestPlanNodeDraftEditAddIndependentAssetDoesNotWriteOrNotify(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	saved, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	saved.InputMode = "first-last-frame"
	saved.Prompt = "已保存草稿"
	saved, err = fixture.nodes.SaveNodeDraft(fixture.ctx, target.ID, saved)
	if err != nil {
		test.Fatal(err)
	}
	imageAsset := fixture.importImage(test, "add-readonly.png")
	newRequest := func() node.PlanNodeDraftEditRequest {
		return node.PlanNodeDraftEditRequest{
			Operation: node.DraftEditAddIndependentAsset,
			Draft: node.NodeDraft{
				Revision:          saved.Revision,
				ExpectedRevision:  saved.ExpectedRevision,
				ProviderID:        saved.ProviderID,
				ProviderName:      saved.ProviderName,
				ProviderAvailable: true,
				ModelID:           saved.ModelID,
				ModelAvailable:    true,
				InputMode:         saved.InputMode,
				Prompt:            "未保存提示词",
				Params:            map[string]string{"duration": "8"},
				ParamStash:        map[string]map[string]string{"provider|model": {"duration": "10"}},
				References: []node.ReferenceSlot{{
					Kind: "independent_asset", AssetID: imageAsset.ID, Role: "first_frame",
					Media: &asset.MediaPreview{Name: "输入媒体.png", MIMEType: "image/png"},
				}},
				ReferenceAdmission: &node.DraftReferenceAdmission{
					Ready: true,
					Kinds: map[string]node.DraftReferenceKindAdmission{
						"image": {Accepted: true, Used: 1, HasLimit: true, Limit: 3, RoleAvailable: true, DefaultRole: "last_frame"},
					},
				},
				Errors:   []string{"输入错误"},
				Warnings: []string{"输入警告"},
			},
			AssetID:              imageAsset.ID,
			Kind:                 "image",
			ReservedPendingKinds: map[string]int{"image": 1},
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

	// One existing reference plus one reserved upload fills the image limit.
	if _, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, req); err == nil ||
		err.Error() != "node: 该输入模式最多支持 2 个图片参考" {
		test.Fatalf("reserved add error = %v", err)
	}
	if !reflect.DeepEqual(req, expected) {
		test.Fatalf("add mutated request:\n got = %#v\nwant = %#v", req, expected)
	}
	allowedRequest := newRequest()
	allowedRequest.ReservedPendingKinds = nil
	allowedExpected := newRequest()
	allowedExpected.ReservedPendingKinds = nil
	planned, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, allowedRequest)
	if err != nil {
		test.Fatal(err)
	}
	if !reflect.DeepEqual(allowedRequest, allowedExpected) {
		test.Fatalf("add mutated allowed request:\n got = %#v\nwant = %#v", allowedRequest, allowedExpected)
	}
	if planned.Revision != saved.Revision || planned.ExpectedRevision != saved.ExpectedRevision {
		test.Fatalf("planned revisions = %d/%d, want %d/%d",
			planned.Revision, planned.ExpectedRevision, saved.Revision, saved.ExpectedRevision)
	}
	assertPlannedRoles(test, planned.References, []string{"first_frame", "last_frame"})
	rowsAfter, err := fixture.store.Query(fixture.ctx, "SELECT config,revision FROM node_config WHERE node_id=?", target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if !reflect.DeepEqual(rowsAfter, rowsBefore) {
		test.Fatalf("add wrote node_config:\n before = %#v\n after = %#v", rowsBefore, rowsAfter)
	}
	changesMu.Lock()
	changes := append([]platform.Change(nil), observedChanges...)
	changesMu.Unlock()
	if len(changes) != 0 {
		test.Fatalf("add published changes: %#v", changes)
	}
}

func TestPlanNodeDraftEditIsolatesReferenceAdmissionFromResultMutation(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	target := fixture.createNode(test, "video")
	imageAsset := fixture.importImage(test, "admission-isolation.png")
	base, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	base.InputMode = "first-last-frame"
	base.Prompt = "隔离测试"
	base.Params = map[string]string{"duration": "8"}
	base.ParamStash = map[string]map[string]string{
		node.ParamStashKey(base.ProviderID, "stashed-model"): {"duration": "10"},
	}
	base.References = []node.ReferenceSlot{{
		Kind: "independent_asset", AssetID: imageAsset.ID, Role: "first_frame",
		Media: &asset.MediaPreview{Name: "隔离.png", MIMEType: "image/png"},
	}}
	base, err = fixture.nodes.SaveNodeDraft(fixture.ctx, target.ID, base)
	if err != nil {
		test.Fatal(err)
	}
	storedBefore, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	req := node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditRefreshView,
		Draft:     base,
	}
	planned, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, req)
	if err != nil {
		test.Fatal(err)
	}
	if planned.ReferenceAdmission == nil {
		test.Fatal("planned reference admission is nil")
	}
	imageAdmission := planned.ReferenceAdmission.Kinds["image"]
	referenceCount := len(planned.References)
	kindCount := len(planned.ReferenceAdmission.Kinds)

	planned.References[0].Role = "last_frame"
	planned.References = append(planned.References, node.ReferenceSlot{
		Kind: "independent_asset", AssetID: imageAsset.ID, Role: "last_frame",
	})
	planned.Params["duration"] = "99"
	planned.ParamStash[node.ParamStashKey(base.ProviderID, "stashed-model")]["duration"] = "99"
	planned.ReferenceAdmission.Ready = false
	planned.ReferenceAdmission.Kinds["image"] = node.DraftReferenceKindAdmission{Accepted: false}
	planned.ReferenceAdmission.Kinds["video"] = node.DraftReferenceKindAdmission{Accepted: true}

	replanned, err := fixture.nodes.PlanNodeDraftEdit(fixture.ctx, target.ID, req)
	if err != nil {
		test.Fatal(err)
	}
	if replanned.ReferenceAdmission == nil || !replanned.ReferenceAdmission.Ready ||
		replanned.ReferenceAdmission.Kinds["image"] != imageAdmission ||
		len(replanned.ReferenceAdmission.Kinds) != kindCount ||
		len(replanned.References) != referenceCount ||
		replanned.References[0].Role != "first_frame" {
		test.Fatalf("mutated result changed replanned draft = %#v", replanned)
	}
	if replanned.Params["duration"] != "8" ||
		replanned.ParamStash[node.ParamStashKey(base.ProviderID, "stashed-model")]["duration"] != "10" {
		test.Fatalf("mutated result changed replanned params = %#v / %#v",
			replanned.Params, replanned.ParamStash)
	}

	storedAfter, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	if !reflect.DeepEqual(storedAfter, storedBefore) {
		test.Fatalf("mutated result changed stored draft:\n before = %#v\n after = %#v",
			storedBefore, storedAfter)
	}
}
