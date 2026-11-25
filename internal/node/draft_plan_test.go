package node_test

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

type draftPlanFixture struct {
	ctx     context.Context
	assets  *asset.Service
	changes *platform.Changes
	nodes   *node.Service
}

func newDraftPlanFixture(test *testing.T) *draftPlanFixture {
	test.Helper()
	_, assets, changes, nodes, _ := newTestNodeStore(test)
	return &draftPlanFixture{
		ctx:     context.Background(),
		assets:  assets,
		changes: changes,
		nodes:   nodes,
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
