package node_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestListNodeVersionsOrdersHydratesAndCounts(t *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	created, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	first := importVersionImage(t, assets, "project", "first.png")
	second := importVersionImage(t, assets, "project", "second.png")
	insertVersion(t, store, created.ID, "version-2", 2, second, 200)
	insertVersion(t, store, created.ID, "version-1", 1, first, 100)
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id=? WHERE id=?",
		Args: []any{first, "version-1", created.ID},
	}}); err != nil {
		t.Fatal(err)
	}

	versions, err := nodes.ListNodeVersions(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(versions) != 2 {
		t.Fatalf("versions = %#v", versions)
	}
	if versions[0].ID != "version-1" || versions[0].VersionNumber != 1 ||
		versions[0].OutputAssetID != first || !versions[0].Selected ||
		versions[0].Media == nil || versions[0].Media.MediaURL == "" {
		t.Fatalf("V1 = %#v", versions[0])
	}
	if versions[1].ID != "version-2" || versions[1].VersionNumber != 2 ||
		versions[1].OutputAssetID != second || versions[1].Selected ||
		versions[1].Media == nil || versions[1].Media.MediaURL == "" {
		t.Fatalf("V2 = %#v", versions[1])
	}

	detail, err := nodes.GetNode(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if detail.VersionCount != 2 {
		t.Fatalf("node version count = %d", detail.VersionCount)
	}
	summaries, err := nodes.ListProjectNodeSummaries(ctx, "project")
	if err != nil {
		t.Fatal(err)
	}
	if len(summaries) != 1 || summaries[0].VersionCount != 2 {
		t.Fatalf("summaries = %#v", summaries)
	}
}

func TestVersionWritesRespectNodeTaskLock(t *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	created, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	output := importVersionImage(t, assets, "project", "locked.png")
	insertVersion(t, store, created.ID, "version-1", 1, output, 100)
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id=? WHERE id=?",
		Args: []any{output, "version-1", created.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('running-task','project',?,'image','running','provider','image-01','reference',1,1)`,
		Args: []any{created.ID},
	}}); err != nil {
		t.Fatal(err)
	}

	if versions, err := nodes.ListNodeVersions(ctx, created.ID); err != nil || len(versions) != 1 {
		t.Fatalf("locked listing = %#v, %v", versions, err)
	}
	if _, err := nodes.SelectNodeVersion(ctx, created.ID, "version-1"); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("select while locked = %v", err)
	}
	if _, err := nodes.DeleteGenerationVersion(ctx, created.ID, "version-1"); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("delete while locked = %v", err)
	}
	if _, err := nodes.ApplyVersionConfigToDraft(ctx, created.ID, "version-1", 0); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("apply while locked = %v", err)
	}
}

func TestSelectNodeVersionSwitchesContentWithoutDraftMutation(t *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	created, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	first := importVersionImage(t, assets, "project", "select-first.png")
	second := importVersionImage(t, assets, "project", "select-second.png")
	insertVersion(t, store, created.ID, "version-1", 1, first, 100)
	insertVersion(t, store, created.ID, "version-2", 2, second, 200)
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL:  "UPDATE nodes SET next_version_number=7 WHERE id=?",
		Args: []any{created.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	draft.Prompt = "保持这份草稿"
	if _, err := nodes.SaveNodeDraft(ctx, created.ID, draft); err != nil {
		t.Fatal(err)
	}
	before, err := nodes.GetNodeDraft(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}

	selected, err := nodes.SelectNodeVersion(ctx, created.ID, "version-1")
	if err != nil {
		t.Fatal(err)
	}
	if selected.CurrentAssetID != first || selected.SelectedVersionID != "version-1" ||
		!selected.TypeLocked || selected.NextVersionNumber != 7 {
		t.Fatalf("selected V1 = %#v", selected)
	}
	after, err := nodes.GetNodeDraft(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(after, before) {
		t.Fatalf("select changed draft:\nbefore=%#v\nafter=%#v", before, after)
	}

	selected, err = nodes.SelectNodeVersion(ctx, created.ID, "version-2")
	if err != nil {
		t.Fatal(err)
	}
	if selected.CurrentAssetID != second || selected.SelectedVersionID != "version-2" ||
		selected.NextVersionNumber != 7 {
		t.Fatalf("selected V2 = %#v", selected)
	}
	after, err = nodes.GetNodeDraft(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(after, before) {
		t.Fatalf("second select changed draft:\nbefore=%#v\nafter=%#v", before, after)
	}
}

func TestDeleteGenerationVersionKeepsCounterAndOutputs(t *testing.T) {
	fixture := newTaskEngineFixture(t)
	gateReleaser(t, fixture.driver.release)()
	fixture.driver.output = testPNG(t, 8, 5)
	created, err := fixture.nodes.CreateNode(fixture.ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	provider, err := fixture.catalog.CreateProvider(fixture.ctx, generation.CreateProviderInput{
		Name: "版本删除账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		t.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(
		fixture.ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, created.ID, nodeDraft(
		provider.ID, "image-01", "text-to-image", "版本历史", generation.DefaultParams(model, "text-to-image"),
	)); err != nil {
		t.Fatal(err)
	}
	first, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	firstDone := waitForTask(t, fixture.catalog, first.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	second, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	secondDone := waitForTask(t, fixture.catalog, second.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})

	versions, err := fixture.nodes.ListNodeVersions(fixture.ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(versions) != 2 || versions[0].VersionNumber != 1 || versions[1].VersionNumber != 2 ||
		!versions[1].Selected {
		t.Fatalf("generated versions = %#v", versions)
	}
	firstVersion := versions[0]
	secondVersion := versions[1]
	if firstVersion.OutputAssetID != firstDone.OutputAssetID ||
		secondVersion.OutputAssetID != secondDone.OutputAssetID {
		t.Fatalf("task outputs do not match versions = %#v", versions)
	}
	if _, err := fixture.nodes.DeleteGenerationVersion(fixture.ctx, created.ID, secondVersion.ID); !errors.Is(err, node.ErrCannotDeleteSelectedVersion) {
		t.Fatalf("delete selected version = %v", err)
	}
	remaining, err := fixture.nodes.DeleteGenerationVersion(fixture.ctx, created.ID, firstVersion.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(remaining) != 1 || remaining[0].ID != secondVersion.ID || !remaining[0].Selected {
		t.Fatalf("remaining versions = %#v", remaining)
	}
	detail, err := fixture.nodes.GetNode(fixture.ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if detail.NextVersionNumber != 3 || detail.SelectedVersionID != secondVersion.ID ||
		detail.CurrentAssetID != secondDone.OutputAssetID || detail.VersionCount != 1 {
		t.Fatalf("node after delete = %#v", detail)
	}
	if _, err := fixture.assets.GetAsset(fixture.ctx, firstDone.OutputAssetID); err != nil {
		t.Fatalf("deleted version output was removed: %v", err)
	}
	metadata, err := fixture.assets.GetAssetMetadata(fixture.ctx, firstDone.OutputAssetID)
	if err != nil || metadata == nil {
		t.Fatalf("deleted version metadata = %#v, %v", metadata, err)
	}

	third, err := fixture.nodes.SubmitNodeTask(fixture.ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	thirdDone := waitForTask(t, fixture.catalog, third.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
	versions, err = fixture.nodes.ListNodeVersions(fixture.ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(versions) != 2 || versions[0].VersionNumber != 2 || versions[1].VersionNumber != 3 ||
		versions[1].OutputAssetID != thirdDone.OutputAssetID || !versions[1].Selected {
		t.Fatalf("versions after V3 = %#v", versions)
	}
}

func TestApplyVersionConfigToDraftPreservesWiresAndSkipsHistoricalInputs(t *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, catalog := newTestNodeStore(t)
	providers, err := catalog.ListProviders(ctx)
	if err != nil || len(providers) == 0 {
		t.Fatalf("providers = %#v, %v", providers, err)
	}
	providerID := providers[0].ID
	model, err := catalog.ResolveProviderModel(ctx, providerID, "MiniMax-H3-Image", generation.NodeKindImage)
	if err != nil {
		t.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	textSource, err := nodes.CreateNode(ctx, "project", "text")
	if err != nil {
		t.Fatal(err)
	}
	imageSource, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	wireText, err := assets.CreateText(ctx, "project", "当前文本连线")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := nodes.SetNodeContent(ctx, textSource.ID, wireText.ID); err != nil {
		t.Fatal(err)
	}
	wireImage := importVersionImage(t, assets, "project", "wire-image.png")
	if _, err := nodes.SetNodeContent(ctx, imageSource.ID, wireImage); err != nil {
		t.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, textSource.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, imageSource.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	draft.ProviderID = providerID
	draft.ModelID = "MiniMax-H3-Image"
	draft.InputMode = "reference"
	draft.Prompt = "当前草稿提示词"
	draft.Params = generation.DefaultParams(model, "reference")
	draft.ParamStash = map[string]map[string]string{
		node.ParamStashKey(providerID, "old-model"): {"resolution": "1K"},
	}
	draft.References = []node.ReferenceSlot{
		{Kind: "node_reference", SourceNodeID: imageSource.ID, Role: "reference"},
		{Kind: "node_reference", SourceNodeID: textSource.ID, Role: "reference"},
	}
	before, err := nodes.SaveNodeDraft(ctx, target.ID, draft)
	if err != nil {
		t.Fatal(err)
	}
	wireImageRecord, err := assets.GetAsset(ctx, wireImage)
	if err != nil {
		t.Fatal(err)
	}
	sharedBlobID := "shared-blob-image"
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO project_assets(
			id,project_id,kind,blob_id,text_body,name,created_at
		) VALUES(?,?,?,?,?,?,?)`,
		Args: []any{
			sharedBlobID, "project", wireImageRecord.Kind, wireImageRecord.BlobID,
			"", "shared-blob.png", 300,
		},
	}}); err != nil {
		t.Fatal(err)
	}
	oldText, err := assets.CreateText(ctx, "project", "已断开的旧文本")
	if err != nil {
		t.Fatal(err)
	}
	output := importVersionImage(t, assets, "project", "metadata-output.png")
	independent := importVersionImage(t, assets, "project", "metadata-independent.png")
	paramsJSON, err := json.Marshal(generation.DefaultParams(model, "reference"))
	if err != nil {
		t.Fatal(err)
	}
	if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: output, ProjectID: "project", ProviderID: providerID,
		ModelID: "MiniMax-H3-Image", InputMode: "reference", Prompt: "历史提示词",
		ParamsJSON: string(paramsJSON),
		Inputs: []asset.AssetMetadataInput{
			{SlotIndex: 0, Role: "reference", Kind: "text", InputAssetID: wireText.ID},
			{SlotIndex: 1, Role: "reference", Kind: "text", InputAssetID: oldText.ID, Name: "未连线文本.txt"},
			{SlotIndex: 2, Role: "reference", Kind: "text", InputAssetID: oldText.ID, Name: "已删除文本.txt", Removed: true},
			{SlotIndex: 3, Role: "reference", Kind: "image", InputAssetID: wireImage, InputBlobID: wireImageRecord.BlobID},
			{SlotIndex: 4, Role: "reference", Kind: "image", InputAssetID: sharedBlobID, InputBlobID: wireImageRecord.BlobID},
			{SlotIndex: 5, Role: "reference", Kind: "image", InputAssetID: sharedBlobID, InputBlobID: wireImageRecord.BlobID, Name: "已删除图片.png", Removed: true},
			{SlotIndex: 6, Role: "reference", Kind: "image", InputAssetID: independent, InputBlobID: mustAsset(t, assets, independent).BlobID},
		},
	}); err != nil {
		t.Fatal(err)
	}
	insertVersion(t, store, target.ID, "version-1", 1, output, 400)

	applied, err := nodes.ApplyVersionConfigToDraft(ctx, target.ID, "version-1", before.Revision)
	if err != nil {
		t.Fatal(err)
	}
	if applied.SkippedRemovedCount != 2 || applied.SkippedUnwiredTextCount != 1 {
		t.Fatalf("apply counts = %#v", applied)
	}
	if !reflect.DeepEqual(applied.SkippedRemovedNames, []string{"已删除文本.txt", "已删除图片.png"}) ||
		!reflect.DeepEqual(applied.SkippedUnwiredTextNames, []string{"未连线文本.txt"}) {
		t.Fatalf("apply skipped names = %#v", applied)
	}
	if applied.Draft.Revision != before.Revision+1 || applied.Draft.ProviderID != providerID ||
		applied.Draft.ModelID != "MiniMax-H3-Image" || applied.Draft.InputMode != "reference" ||
		applied.Draft.Prompt != "历史提示词" ||
		!reflect.DeepEqual(applied.Draft.Params, generation.DefaultParams(model, "reference")) ||
		!reflect.DeepEqual(applied.Draft.ParamStash, before.ParamStash) {
		t.Fatalf("applied draft = %#v", applied.Draft)
	}
	if len(applied.Draft.References) != 3 ||
		applied.Draft.References[0].Kind != "node_reference" ||
		applied.Draft.References[0].SourceNodeID != imageSource.ID ||
		applied.Draft.References[0].Role != "reference" ||
		applied.Draft.References[1].Kind != "node_reference" ||
		applied.Draft.References[1].SourceNodeID != textSource.ID ||
		applied.Draft.References[1].Role != "reference" ||
		applied.Draft.References[2].Kind != "independent_asset" ||
		applied.Draft.References[2].AssetID != independent ||
		applied.Draft.References[2].Role != "reference" {
		t.Fatalf("applied references = %#v", applied.Draft.References)
	}
	detail, err := nodes.GetNode(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(detail.NodeReferences) != 2 || len(detail.DraftAssets) != 1 ||
		detail.DraftAssets[0].AssetID != independent ||
		detail.NextVersionNumber != 1 || detail.CurrentAssetID != "" || detail.SelectedVersionID != "" {
		t.Fatalf("node after apply = %#v", detail)
	}
	if _, err := nodes.ApplyVersionConfigToDraft(ctx, target.ID, "version-1", before.Revision); !errors.Is(err, node.ErrDraftRevisionConflict) {
		t.Fatalf("stale apply = %v", err)
	}
}

func TestApplyVersionConfigKeepsSameBlobIndependentRoles(t *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, catalog := newTestNodeStore(t)
	providers, err := catalog.ListProviders(ctx)
	if err != nil || len(providers) == 0 {
		t.Fatalf("providers = %#v, %v", providers, err)
	}
	providerID := providers[0].ID
	model, err := catalog.ResolveProviderModel(ctx, providerID, "MiniMax-Hailuo-02", generation.NodeKindVideo)
	if err != nil {
		t.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "project", "video")
	if err != nil {
		t.Fatal(err)
	}
	input := importVersionImage(t, assets, "project", "multi-role.png")
	inputRecord := mustAsset(t, assets, input)
	output := importVersionVideo(t, assets, "project")
	paramsJSON, err := json.Marshal(generation.DefaultParams(model, "first-last-frame"))
	if err != nil {
		t.Fatal(err)
	}
	if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: output, ProjectID: "project", ProviderID: providerID,
		ModelID: "MiniMax-Hailuo-02", InputMode: "first-last-frame", Prompt: "首尾帧",
		ParamsJSON: string(paramsJSON),
		Inputs: []asset.AssetMetadataInput{
			{
				SlotIndex: 0, Role: "first_frame", Kind: "image", InputAssetID: input,
				InputBlobID: inputRecord.BlobID,
			},
			{
				SlotIndex: 1, Role: "last_frame", Kind: "image", InputAssetID: input,
				InputBlobID: inputRecord.BlobID,
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	insertVersion(t, store, target.ID, "version-1", 1, output, 100)

	applied, err := nodes.ApplyVersionConfigToDraft(ctx, target.ID, "version-1", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(applied.Draft.Errors) != 0 || len(applied.Draft.References) != 2 ||
		applied.Draft.References[0].Kind != "independent_asset" ||
		applied.Draft.References[0].AssetID != input ||
		applied.Draft.References[0].Role != "first_frame" ||
		applied.Draft.References[1].Kind != "independent_asset" ||
		applied.Draft.References[1].AssetID != input ||
		applied.Draft.References[1].Role != "last_frame" {
		t.Fatalf("same-blob roles = %#v", applied.Draft)
	}
}

func TestApplyVersionConfigAllowsOverQuotaDraftButBlocksSubmission(t *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, catalog := newTestNodeStore(t)
	providers, err := catalog.ListProviders(ctx)
	if err != nil || len(providers) == 0 {
		t.Fatalf("providers = %#v, %v", providers, err)
	}
	providerID := providers[0].ID
	model, err := catalog.ResolveProviderModel(ctx, providerID, "image-01", generation.NodeKindImage)
	if err != nil {
		t.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	first := importVersionImage(t, assets, "project", "over-quota-first.png")
	second := importVersionImage(t, assets, "project", "over-quota-second.png")
	output := importVersionImage(t, assets, "project", "over-quota-output.png")
	firstRecord := mustAsset(t, assets, first)
	secondRecord := mustAsset(t, assets, second)
	paramsJSON, err := json.Marshal(generation.DefaultParams(model, "reference"))
	if err != nil {
		t.Fatal(err)
	}
	if err := assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: output, ProjectID: "project", ProviderID: providerID,
		ModelID: "image-01", InputMode: "reference", Prompt: "超配额",
		ParamsJSON: string(paramsJSON),
		Inputs: []asset.AssetMetadataInput{
			{
				SlotIndex: 0, Role: "reference", Kind: "image",
				InputAssetID: first, InputBlobID: firstRecord.BlobID,
			},
			{
				SlotIndex: 1, Role: "reference", Kind: "image",
				InputAssetID: second, InputBlobID: secondRecord.BlobID,
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	insertVersion(t, store, target.ID, "version-1", 1, output, 100)

	applied, err := nodes.ApplyVersionConfigToDraft(ctx, target.ID, "version-1", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(applied.Draft.Errors) == 0 || len(applied.Draft.References) != 2 ||
		applied.Draft.Revision != 1 {
		t.Fatalf("over-quota draft = %#v", applied.Draft)
	}
	if _, err := nodes.SubmitNodeTask(ctx, target.ID); err == nil {
		t.Fatal("over-quota draft was submitted")
	}
	rows, err := store.Query(ctx, "SELECT COUNT(*) FROM generation_tasks")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 || rows.Values[0][0].(int64) != 0 {
		t.Fatalf("over-quota draft created tasks: %#v", rows.Values)
	}
}

func TestVersionOperationsRejectVersionFromAnotherNode(t *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	first, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	second, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	output := importVersionImage(t, assets, "project", "foreign-version.png")
	insertVersion(t, store, second.ID, "version-1", 1, output, 100)

	if _, err := nodes.SelectNodeVersion(ctx, first.ID, "version-1"); !errors.Is(err, node.ErrVersionNotFound) {
		t.Fatalf("foreign select = %v", err)
	}
	if _, err := nodes.DeleteGenerationVersion(ctx, first.ID, "version-1"); !errors.Is(err, node.ErrVersionNotFound) {
		t.Fatalf("foreign delete = %v", err)
	}
	if _, err := nodes.ApplyVersionConfigToDraft(ctx, first.ID, "version-1", 0); !errors.Is(err, node.ErrVersionNotFound) {
		t.Fatalf("foreign apply = %v", err)
	}
}

func TestApplyVersionConfigRequiresAssetMetadata(t *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	target, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	output := importVersionImage(t, assets, "project", "missing-metadata.png")
	insertVersion(t, store, target.ID, "version-1", 1, output, 100)
	if _, err := nodes.ApplyVersionConfigToDraft(ctx, target.ID, "version-1", 0); err == nil {
		t.Fatal("version without metadata was applied")
	}
	rows, err := store.Query(ctx, "SELECT COUNT(*) FROM node_config")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 || rows.Values[0][0].(int64) != 0 {
		t.Fatalf("metadata failure wrote a draft: %#v", rows.Values)
	}
}

func TestDeleteSelectionStatementsCapturesVersionsAndRepairsDownstream(t *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	source, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "project", "video")
	if err != nil {
		t.Fatal(err)
	}
	current := importVersionImage(t, assets, "project", "delete-current.png")
	if _, err := nodes.SetNodeContent(ctx, source.ID, current); err != nil {
		t.Fatal(err)
	}
	versionOutput := importVersionImage(t, assets, "project", "delete-version.png")
	insertVersion(t, store, source.ID, "version-1", 1, versionOutput, 10)
	if err := nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	before, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil || before.Revision != 1 || len(before.References) != 1 {
		t.Fatalf("target draft before delete = %#v, %v", before, err)
	}

	plan, err := nodes.DeleteSelectionStatements(ctx, []string{source.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.DeletedNodes) != 1 || len(plan.DeletedNodes[0].Versions) != 1 ||
		plan.DeletedNodes[0].Node.CurrentAssetID != current ||
		plan.DeletedNodes[0].Node.NextVersionNumber != 1 {
		t.Fatalf("deleted snapshot = %#v", plan.DeletedNodes)
	}
	if len(plan.References) != 1 || plan.References[0].SourceNodeID != source.ID ||
		plan.References[0].TargetNodeID != target.ID ||
		plan.References[0].Role != "reference" || plan.References[0].SlotIndex != 0 {
		t.Fatalf("deleted references = %#v", plan.References)
	}
	if len(plan.AffectedNodeIDs) != 1 || plan.AffectedNodeIDs[0] != target.ID {
		t.Fatalf("affected nodes = %#v", plan.AffectedNodeIDs)
	}
	if _, err := store.Transaction(ctx, plan.Statements); err != nil {
		t.Fatal(err)
	}
	after, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil || after.Revision != before.Revision+1 || len(after.References) != 0 {
		t.Fatalf("target draft after delete = %#v, %v", after, err)
	}
	if _, err := nodes.GetNode(ctx, source.ID); err == nil {
		t.Fatal("deleted source node remains")
	}
	if countRowsInStore(t, store, "generation_versions") != 0 {
		t.Fatal("deleted node versions remain")
	}
}

func TestDeleteSelectionStatementsDeletesStandaloneSelectedEdge(t *testing.T) {
	ctx := context.Background()
	store, _, _, nodes, _ := newTestNodeStore(t)
	source, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	target, err := nodes.CreateNode(ctx, "project", "video")
	if err != nil {
		t.Fatal(err)
	}
	if err := nodes.AddNodeReference(ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	before, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil || before.Revision != 1 {
		t.Fatalf("target draft before edge delete = %#v, %v", before, err)
	}
	plan, err := nodes.DeleteSelectionStatements(ctx, nil, []node.DeletedReferenceSnapshot{{
		SourceNodeID: source.ID, TargetNodeID: target.ID,
	}})
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.DeletedNodes) != 0 || len(plan.References) != 1 ||
		plan.References[0].Role != "reference" || plan.References[0].SlotIndex != 0 {
		t.Fatalf("edge deletion plan = %#v", plan)
	}
	if _, err := store.Transaction(ctx, plan.Statements); err != nil {
		t.Fatal(err)
	}
	after, err := nodes.GetNodeDraft(ctx, target.ID)
	if err != nil || after.Revision != before.Revision+1 || len(after.References) != 0 {
		t.Fatalf("target draft after edge delete = %#v, %v", after, err)
	}
}

func TestRestoreNodesStatementsRejectsDefaultDraftWithDeletedMedia(t *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	created, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	current := importVersionImage(t, assets, "project", "reject-current.png")
	independent := importVersionImage(t, assets, "project", "reject-independent.png")
	if _, err := nodes.SetNodeContent(ctx, created.ID, current); err != nil {
		t.Fatal(err)
	}
	if err := nodes.SetDraftAsset(ctx, created.ID, "reference", independent); err != nil {
		t.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, created.ID)
	if err != nil || draft.Prompt != "" || len(draft.References) != 1 {
		t.Fatalf("default draft = %#v, %v", draft, err)
	}
	snapshot := deleteNodeSnapshot(t, store, nodes, created.ID)
	for _, assetID := range []string{current, independent} {
		if _, err := assets.DeleteProjectAsset(ctx, assetID, nil, false); err != nil {
			t.Fatal(err)
		}
	}
	_, result, err := nodes.RestoreNodesStatements(ctx, "project",
		[]node.DeletedNodeSnapshot{snapshot}, nil)
	if !errors.Is(err, node.ErrRestoreMediaDeleted) {
		t.Fatalf("restore fully deleted media = %v", err)
	}
	if result.SkippedNodeCount != 1 || result.SkippedAssetCount != 2 ||
		len(result.RestoredNodeIDs) != 0 {
		t.Fatalf("restore result = %#v", result)
	}
}

func TestRestoreNodesStatementsRestoresCustomDraftAndEmptyMediaNode(t *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	created, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	current := importVersionImage(t, assets, "project", "custom-current.png")
	independent := importVersionImage(t, assets, "project", "custom-independent.png")
	if _, err := nodes.SetNodeContent(ctx, created.ID, current); err != nil {
		t.Fatal(err)
	}
	if err := nodes.SetDraftAsset(ctx, created.ID, "reference", independent); err != nil {
		t.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	draft.Prompt = "保留自定义提示词"
	if _, err := nodes.SaveNodeDraft(ctx, created.ID, draft); err != nil {
		t.Fatal(err)
	}
	empty, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}

	plan, err := nodes.DeleteSelectionStatements(ctx, []string{created.ID, empty.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Transaction(ctx, plan.Statements); err != nil {
		t.Fatal(err)
	}
	for _, assetID := range []string{current, independent} {
		if _, err := assets.DeleteProjectAsset(ctx, assetID, nil, false); err != nil {
			t.Fatal(err)
		}
	}
	statements, result, err := nodes.RestoreNodesStatements(ctx, "project", plan.DeletedNodes, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.RestoredNodeIDs) != 2 || result.SkippedNodeCount != 0 ||
		result.SkippedAssetCount != 2 {
		t.Fatalf("restore result = %#v", result)
	}
	if _, err := store.Transaction(ctx, statements); err != nil {
		t.Fatal(err)
	}
	restored, err := nodes.GetNode(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if restored.CurrentAssetID != "" || restored.SelectedVersionID != "" ||
		restored.Draft == nil || restored.Draft.Prompt != "保留自定义提示词" ||
		len(restored.DraftAssets) != 0 {
		t.Fatalf("restored custom node = %#v", restored)
	}
	if _, err := nodes.GetNode(ctx, empty.ID); err != nil {
		t.Fatalf("empty media node was not restored: %v", err)
	}
}

func TestRestoreNodesStatementsKeepsSurvivingVersionsAndTaskIDs(t *testing.T) {
	ctx := context.Background()
	store, assets, _, nodes, _ := newTestNodeStore(t)
	created, err := nodes.CreateNode(ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	first := importVersionImage(t, assets, "project", "keep-first.png")
	current := importVersionImage(t, assets, "project", "keep-current.png")
	third := importVersionImage(t, assets, "project", "keep-third.png")
	occupied := importVersionImage(t, assets, "project", "keep-occupied.png")
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('task-valid','project',?,'image','succeeded','provider','model','mode',1,1),
			('task-deleted','project',?,'image','succeeded','provider','model','mode',1,1),
			('task-occupied','project',?,'image','succeeded','provider','model','mode',1,1)`,
			Args: []any{created.ID, created.ID, created.ID}},
		{SQL: `INSERT INTO generation_versions(
			id,project_id,node_id,task_id,version_number,output_asset_id,created_at
		) VALUES('version-1','project',?,'task-valid',1,?,1),
			('version-2','project',?,'task-deleted',2,?,2),
			('version-3','project',?,'task-occupied',3,?,3)`,
			Args: []any{created.ID, first, created.ID, current, created.ID, third}},
		{SQL: `UPDATE nodes SET current_asset_id=?,selected_version_id='version-2',next_version_number=9
			WHERE id=?`, Args: []any{current, created.ID}},
	}); err != nil {
		t.Fatal(err)
	}
	snapshot := deleteNodeSnapshot(t, store, nodes, created.ID)
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: "DELETE FROM generation_tasks WHERE id='task-deleted'"},
		{SQL: `INSERT INTO generation_versions(
			id,project_id,node_id,task_id,version_number,output_asset_id,created_at
		) VALUES('occupied-version','project',?,'task-occupied',99,?,99)`,
			Args: []any{created.ID, occupied}},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := assets.DeleteProjectAsset(ctx, current, nil, false); err != nil {
		t.Fatal(err)
	}
	statements, result, err := nodes.RestoreNodesStatements(ctx, "project",
		[]node.DeletedNodeSnapshot{snapshot}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.RestoredNodeIDs) != 1 || result.SkippedAssetCount != 1 ||
		result.SkippedVersionCount != 1 {
		t.Fatalf("restore result = %#v", result)
	}
	if _, err := store.Transaction(ctx, statements); err != nil {
		t.Fatal(err)
	}
	restored, err := nodes.GetNode(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	if restored.CurrentAssetID != "" || restored.SelectedVersionID != "" ||
		restored.NextVersionNumber != 9 || restored.VersionCount != 3 {
		t.Fatalf("restored node = %#v", restored)
	}
	rows, err := store.Query(ctx, `SELECT id,COALESCE(task_id,'') FROM generation_versions
		WHERE node_id=? AND id IN ('version-1','version-3') ORDER BY version_number`, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"version-1": "task-valid", "version-3": ""}
	if len(rows.Values) != 2 {
		t.Fatalf("restored version rows = %#v", rows.Values)
	}
	for _, row := range rows.Values {
		id := row[0].(string)
		taskID := row[1].(string)
		if taskID != want[id] {
			t.Fatalf("version %s task_id = %q, want %q", id, taskID, want[id])
		}
	}
}

func deleteNodeSnapshot(t *testing.T, store *platform.Store, nodes *node.Service, nodeID string) node.DeletedNodeSnapshot {
	t.Helper()
	plan, err := nodes.DeleteSelectionStatements(context.Background(), []string{nodeID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.DeletedNodes) != 1 {
		t.Fatalf("deleted snapshots = %#v", plan.DeletedNodes)
	}
	if _, err := store.Transaction(context.Background(), plan.Statements); err != nil {
		t.Fatal(err)
	}
	return plan.DeletedNodes[0]
}

func countRowsInStore(t *testing.T, store *platform.Store, table string) int64 {
	t.Helper()
	rows, err := store.Query(context.Background(), "SELECT COUNT(*) FROM "+table)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		t.Fatalf("%s count = %#v", table, rows.Values)
	}
	return rows.Values[0][0].(int64)
}

func importVersionImage(t *testing.T, assets *asset.Service, projectID, name string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, testPNG(t, 6, 4), 0o600); err != nil {
		t.Fatal(err)
	}
	record, err := assets.ImportImageFile(context.Background(), projectID, path)
	if err != nil {
		t.Fatal(err)
	}
	return record.ID
}

func importVersionVideo(t *testing.T, assets *asset.Service, projectID string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "version.mp4")
	if err := os.WriteFile(path, testMP4(t), 0o600); err != nil {
		t.Fatal(err)
	}
	record, err := assets.ImportMediaFile(context.Background(), projectID, path)
	if err != nil {
		t.Fatal(err)
	}
	return record.ID
}

func mustAsset(t *testing.T, assets *asset.Service, assetID string) asset.Asset {
	t.Helper()
	record, err := assets.GetAsset(context.Background(), assetID)
	if err != nil {
		t.Fatal(err)
	}
	return record
}

func insertVersion(t *testing.T, store *platform.Store, nodeID, versionID string, number int, assetID string, createdAt int64) {
	t.Helper()
	if _, err := store.Transaction(context.Background(), []sqlite.Statement{{
		SQL: `INSERT INTO generation_versions(
			id,project_id,node_id,task_id,version_number,output_asset_id,created_at
		) VALUES(?,?,?,NULL,?,?,?)`,
		Args: []any{versionID, "project", nodeID, number, assetID, createdAt},
	}}); err != nil {
		t.Fatal(err)
	}
}

func nodeDraft(providerID, modelID, inputMode, prompt string, params map[string]string) node.NodeDraft {
	return node.NodeDraft{
		ProviderID: providerID, ModelID: modelID, InputMode: inputMode,
		Prompt: prompt, Params: params,
	}
}
