package node_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestValidateNodeDraftReportsUnavailableModelOrMode(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	provider := createValidationProvider(test, fixture.catalog, "预校验不可用账号")
	target := fixture.createNode(test, "video")
	base := saveValidationVideoDraft(
		test, fixture.nodes, fixture.catalog, target.ID, provider.ID, "text-to-video", "镜头缓慢推进",
	)

	cases := []struct {
		name   string
		mutate func(*node.NodeDraft)
	}{
		{name: "provider missing", mutate: func(draft *node.NodeDraft) { draft.ProviderID = "" }},
		{name: "model missing", mutate: func(draft *node.NodeDraft) { draft.ModelID = "missing-model" }},
		{name: "input mode missing", mutate: func(draft *node.NodeDraft) { draft.InputMode = "missing-mode" }},
	}
	for _, testCase := range cases {
		test.Run(testCase.name, func(test *testing.T) {
			draft := base
			testCase.mutate(&draft)
			result, err := fixture.nodes.ValidateNodeDraft(fixture.ctx, target.ID, node.ValidateNodeDraftRequest{Draft: draft})
			if err != nil {
				test.Fatal(err)
			}
			assertValidationUnavailable(test, result)
		})
	}

	test.Run("catalog unavailable", func(test *testing.T) {
		_, _, _, nodes, _ := newTestNodeStoreWithCatalog(test, nil)
		created, err := nodes.CreateNode(context.Background(), "project", "video")
		if err != nil {
			test.Fatal(err)
		}
		_, err = nodes.ValidateNodeDraft(context.Background(), created.ID, node.ValidateNodeDraftRequest{})
		if err == nil || !strings.Contains(err.Error(), "node: 生成服务不可用") {
			test.Fatalf("catalog-less validation error = %v", err)
		}
	})
}

func TestValidateNodeDraftRejectsBlankTextBeforeSubmit(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	provider := createValidationProvider(test, fixture.catalog, "空白文本预校验账号")
	source := fixture.createNode(test, "text")
	target := fixture.createNode(test, "video")
	saveValidationVideoDraft(
		test, fixture.nodes, fixture.catalog, target.ID, provider.ID, "text-to-video", "",
	)
	if err := fixture.nodes.AddNodeReference(fixture.ctx, source.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, source.ID, "\t \n "); err != nil {
		test.Fatal(err)
	}
	sourceRecord, err := fixture.nodes.GetNode(fixture.ctx, source.ID)
	if err != nil {
		test.Fatal(err)
	}
	if sourceRecord.CurrentAssetID == "" {
		test.Fatal("blank text body did not materialize an asset")
	}
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	result, err := fixture.nodes.ValidateNodeDraft(fixture.ctx, target.ID, node.ValidateNodeDraftRequest{
		Draft: draft,
		Sources: map[string]node.DraftSourceFact{
			source.ID: {Type: sourceRecord.Type, CurrentAssetID: sourceRecord.CurrentAssetID},
		},
	})
	if err != nil {
		test.Fatal(err)
	}
	if result.Valid || len(result.Errors) != 1 || result.Errors[0].Code != "prompt_required" ||
		len(result.Warnings) != 0 {
		test.Fatalf("blank text preflight validation = %#v", result)
	}

	var published atomic.Int32
	unsubscribe := fixture.changes.Subscribe(func(platform.Change) {
		published.Add(1)
	})
	defer unsubscribe()
	_, err = fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
	if err == nil ||
		!strings.Contains(err.Error(), "提交前需要填写提示词或提供文本参考") ||
		strings.Contains(err.Error(), "尚未包含可用内容") {
		test.Fatalf("submission error = %v", err)
	}
	assertValidationTaskCount(test, fixture.store, 0)
	if published.Load() != 0 {
		test.Fatalf("failed submission published %d changes", published.Load())
	}
}

func TestValidateNodeDraftSnapshotPrecedesAuthoritativeSubmit(test *testing.T) {
	test.Run("blank text after preflight is rejected", func(test *testing.T) {
		fixture := newDraftPlanFixture(test)
		provider := createValidationProvider(test, fixture.catalog, "文本快照预校验账号")
		source := fixture.createNode(test, "text")
		target := fixture.createNode(test, "video")
		saveValidationVideoDraft(
			test, fixture.nodes, fixture.catalog, target.ID, provider.ID, "text-to-video", "",
		)
		if _, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, source.ID, "有效台词"); err != nil {
			test.Fatal(err)
		}
		if err := fixture.nodes.AddNodeReference(fixture.ctx, source.ID, target.ID); err != nil {
			test.Fatal(err)
		}
		sourceRecord, err := fixture.nodes.GetNode(fixture.ctx, source.ID)
		if err != nil {
			test.Fatal(err)
		}
		draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
		if err != nil {
			test.Fatal(err)
		}
		result, err := fixture.nodes.ValidateNodeDraft(fixture.ctx, target.ID, node.ValidateNodeDraftRequest{
			Draft: draft,
			Sources: map[string]node.DraftSourceFact{
				source.ID: {Type: sourceRecord.Type, CurrentAssetID: sourceRecord.CurrentAssetID},
			},
		})
		if err != nil {
			test.Fatal(err)
		}
		if !result.Valid {
			test.Fatalf("text preflight validation = %#v", result)
		}
		if _, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, source.ID, "   "); err != nil {
			test.Fatal(err)
		}
		_, err = fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
		if err == nil ||
			!strings.Contains(err.Error(), "提交前需要填写提示词或提供文本参考") ||
			strings.Contains(err.Error(), "尚未包含可用内容") {
			test.Fatalf("stale text submission error = %v", err)
		}
		assertValidationTaskCount(test, fixture.store, 0)
	})

	test.Run("image replacement after preflight is frozen", func(test *testing.T) {
		release := make(chan struct{})
		var releaseOnce sync.Once
		releaseDriver := func() {
			releaseOnce.Do(func() { close(release) })
		}
		defer releaseDriver()
		driver := &syncMediaDriver{release: release}
		fixture := newTaskEngineFixtureWith(test, func(catalog *generation.Service) error {
			return catalog.RegisterMediaDriver("minimax", "MiniMax-H3", driver)
		})
		provider := createValidationProvider(test, fixture.catalog, "图片快照预校验账号")
		source := createValidationNode(test, fixture.nodes, "image")
		target := createValidationNode(test, fixture.nodes, "video")
		assetA := importValidationPNG(test, fixture.assets, "validation-a.png", 5, 3)
		assetB := importValidationPNG(test, fixture.assets, "validation-b.png", 7, 2)
		if assetA.BlobID == assetB.BlobID {
			test.Fatal("image fixtures reused the same blob")
		}
		if _, err := fixture.nodes.SetNodeContent(fixture.ctx, source.ID, assetA.ID); err != nil {
			test.Fatal(err)
		}
		saveValidationVideoDraft(
			test, fixture.nodes, fixture.catalog, target.ID, provider.ID, "first-frame", "沿用最新首帧",
		)
		if err := fixture.nodes.AddNodeReference(fixture.ctx, source.ID, target.ID); err != nil {
			test.Fatal(err)
		}
		sourceRecord, err := fixture.nodes.GetNode(fixture.ctx, source.ID)
		if err != nil {
			test.Fatal(err)
		}
		draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
		if err != nil {
			test.Fatal(err)
		}
		result, err := fixture.nodes.ValidateNodeDraft(fixture.ctx, target.ID, node.ValidateNodeDraftRequest{
			Draft: draft,
			Sources: map[string]node.DraftSourceFact{
				source.ID: {Type: sourceRecord.Type, CurrentAssetID: sourceRecord.CurrentAssetID},
			},
		})
		if err != nil {
			test.Fatal(err)
		}
		if !result.Valid {
			test.Fatalf("first-frame preflight validation = %#v", result)
		}
		if _, err := fixture.nodes.SetNodeContent(fixture.ctx, source.ID, assetB.ID); err != nil {
			test.Fatal(err)
		}
		submitted, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
		if err != nil {
			test.Fatal(err)
		}
		rows, err := fixture.store.Query(fixture.ctx, `SELECT
			slot_index,role,kind,name,input_asset_id,COALESCE(input_blob_id,'')
			FROM generation_task_inputs WHERE task_id=? ORDER BY slot_index`, submitted.ID)
		if err != nil {
			test.Fatal(err)
		}
		if len(rows.Values) != 1 || len(rows.Values[0]) != 6 {
			test.Fatalf("frozen input rows = %#v", rows.Values)
		}
		row := rows.Values[0]
		if row[0] != int64(0) || row[1] != "first_frame" || row[2] != generation.NodeKindImage ||
			row[4] != assetB.ID || row[5] != assetB.BlobID {
			test.Fatalf("frozen replacement input = %#v; asset A = %#v", row, assetA)
		}
		releaseDriver()
		waitForTask(test, fixture.catalog, submitted.ID, func(task generation.TaskSummary) bool {
			return task.Status == generation.TaskStatusSucceeded || task.Status == generation.TaskStatusFailed
		})
	})
}

func TestValidateNodeDraftEffectiveAssetFallback(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	provider := createValidationProvider(test, fixture.catalog, "素材回退预校验账号")
	target := fixture.createNode(test, "video")
	emptySource := fixture.createNode(test, "text")
	fullSource := fixture.createNode(test, "text")
	slotSource := fixture.createNode(test, "text")
	saveValidationVideoDraft(
		test, fixture.nodes, fixture.catalog, target.ID, provider.ID, "text-to-video", "",
	)
	if _, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, fullSource.ID, "数据库正文"); err != nil {
		test.Fatal(err)
	}
	slotAsset, err := fixture.assets.CreateText(fixture.ctx, "project", "槽位正文")
	if err != nil {
		test.Fatal(err)
	}
	blankViewAsset, err := fixture.assets.CreateText(fixture.ctx, "project", " \t\n ")
	if err != nil {
		test.Fatal(err)
	}
	if err := fixture.nodes.AddNodeReference(fixture.ctx, emptySource.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	if err := fixture.nodes.AddNodeReference(fixture.ctx, fullSource.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	if err := fixture.nodes.AddNodeReference(fixture.ctx, slotSource.ID, target.ID); err != nil {
		test.Fatal(err)
	}
	base, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}

	cases := []struct {
		name    string
		slot    node.ReferenceSlot
		sources map[string]node.DraftSourceFact
		want    string
	}{
		{
			name: "view fact wins",
			slot: node.ReferenceSlot{Kind: "node_reference", SourceNodeID: emptySource.ID, Role: "reference"},
			sources: map[string]node.DraftSourceFact{
				emptySource.ID: {Type: "image", CurrentAssetID: slotAsset.ID},
			},
		},
		{
			name: "database reference fallback",
			slot: node.ReferenceSlot{Kind: "node_reference", SourceNodeID: fullSource.ID, Role: "reference"},
			sources: map[string]node.DraftSourceFact{
				fullSource.ID: {Type: "text"},
			},
		},
		{
			name: "real slot asset fallback",
			slot: node.ReferenceSlot{
				Kind: "node_reference", SourceNodeID: slotSource.ID, Role: "reference", AssetID: slotAsset.ID,
			},
		},
		{
			name: "existing blank view does not fall back",
			slot: node.ReferenceSlot{Kind: "node_reference", SourceNodeID: fullSource.ID, Role: "reference"},
			sources: map[string]node.DraftSourceFact{
				fullSource.ID: {Type: "text", CurrentAssetID: blankViewAsset.ID},
			},
			want: "prompt_required",
		},
		{
			name: "missing view falls back to database reference",
			slot: node.ReferenceSlot{
				Kind: "node_reference", SourceNodeID: fullSource.ID, Role: "reference", AssetID: blankViewAsset.ID,
			},
			sources: map[string]node.DraftSourceFact{
				fullSource.ID: {Type: "text", CurrentAssetID: "missing-view-asset"},
			},
		},
		{
			name: "all non-empty candidates are missing",
			slot: node.ReferenceSlot{
				Kind: "node_reference", SourceNodeID: emptySource.ID, Role: "reference",
				AssetID: "missing-slot-asset",
			},
			sources: map[string]node.DraftSourceFact{
				emptySource.ID: {Type: "text", CurrentAssetID: "missing-view-asset"},
			},
			want: "prompt_required",
		},
		{
			name: "all empty",
			slot: node.ReferenceSlot{Kind: "node_reference", SourceNodeID: emptySource.ID, Role: "reference"},
			want: "prompt_required",
		},
	}
	for _, testCase := range cases {
		test.Run(testCase.name, func(test *testing.T) {
			draft := base
			draft.References = []node.ReferenceSlot{testCase.slot}
			result, err := fixture.nodes.ValidateNodeDraft(fixture.ctx, target.ID, node.ValidateNodeDraftRequest{
				Draft:   draft,
				Sources: testCase.sources,
			})
			if err != nil {
				test.Fatal(err)
			}
			if testCase.want != "" {
				if result.Valid || len(result.Errors) != 1 || result.Errors[0].Code != testCase.want {
					test.Fatalf("empty input validation = %#v", result)
				}
				return
			}
			if !result.Valid || len(result.Errors) != 0 {
				test.Fatalf("fallback validation = %#v", result)
			}
		})
	}
}

func TestSubmitRequiresFirstFrameWhenLastFrameIsEffective(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	provider := createValidationProvider(test, fixture.catalog, "首尾帧空首帧账号")
	source := fixture.createNode(test, "image")
	target := fixture.createNode(test, "video")
	lastFrame := fixture.importImage(test, "effective-last-frame.png")
	model, err := fixture.catalog.ResolveProviderModel(
		fixture.ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo,
	)
	if err != nil {
		test.Fatal(err)
	}
	saved, err := fixture.nodes.SaveNodeDraft(fixture.ctx, target.ID, node.NodeDraft{
		ProviderID: provider.ID,
		ModelID:    "MiniMax-H3",
		InputMode:  "first-last-frame",
		Prompt:     "保留有效尾帧",
		Params:     generation.DefaultParams(model, "first-last-frame"),
		References: []node.ReferenceSlot{
			{Kind: "node_reference", SourceNodeID: source.ID, Role: "first_frame"},
			{Kind: "independent_asset", AssetID: lastFrame.ID, Role: "last_frame"},
		},
	})
	if err != nil {
		test.Fatal(err)
	}
	result, err := fixture.nodes.ValidateNodeDraft(fixture.ctx, target.ID, node.ValidateNodeDraftRequest{
		Draft: saved,
		Sources: map[string]node.DraftSourceFact{
			source.ID: {Type: "image"},
		},
	})
	if err != nil {
		test.Fatal(err)
	}
	if result.Valid || len(result.Errors) != 1 || result.Errors[0].Code != "role_required" {
		test.Fatalf("empty first frame validation = %#v", result)
	}
	if _, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID); err == nil ||
		!strings.Contains(err.Error(), "提交前需要至少 1 个首帧参考") {
		test.Fatalf("empty first frame submission error = %v", err)
	}
	assertValidationTaskCount(test, fixture.store, 0)
}

func TestSubmitFreezesOnlyEffectiveInputs(test *testing.T) {
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseDriver := func() {
		releaseOnce.Do(func() { close(release) })
	}
	defer releaseDriver()
	driver := &syncMediaDriver{release: release, output: testMP4(test), name: "mixed-input.mp4", mimeType: "video/mp4"}
	fixture := newTaskEngineFixtureWith(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "MiniMax-H3", driver)
	})
	provider := createValidationProvider(test, fixture.catalog, "混合输入冻结账号")
	source := createValidationNode(test, fixture.nodes, "image")
	target := createValidationNode(test, fixture.nodes, "video")
	effective := importValidationPNG(test, fixture.assets, "effective-reference.png", 6, 4)
	fullSource := createValidationNode(test, fixture.nodes, "image")
	if _, err := fixture.nodes.SetNodeContent(fixture.ctx, fullSource.ID, effective.ID); err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(
		fixture.ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo,
	)
	if err != nil {
		test.Fatal(err)
	}
	saved, err := fixture.nodes.SaveNodeDraft(fixture.ctx, target.ID, node.NodeDraft{
		ProviderID: provider.ID,
		ModelID:    "MiniMax-H3",
		InputMode:  "omni-reference",
		Prompt:     "只冻结有效输入",
		Params:     generation.DefaultParams(model, "omni-reference"),
		References: []node.ReferenceSlot{
			{Kind: "node_reference", SourceNodeID: source.ID, Role: "reference"},
			{Kind: "node_reference", SourceNodeID: fullSource.ID, Role: "reference"},
		},
	})
	if err != nil {
		test.Fatal(err)
	}
	if len(saved.References) != 2 || saved.References[1].Role != "reference" {
		test.Fatalf("saved mixed references = %#v", saved.References)
	}
	submitted, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	rows, err := fixture.store.Query(fixture.ctx, `SELECT
		slot_index,role,kind,name,input_asset_id,COALESCE(input_blob_id,'')
		FROM generation_task_inputs WHERE task_id=? ORDER BY slot_index`, submitted.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 6 {
		test.Fatalf("frozen mixed inputs = %#v", rows.Values)
	}
	row := rows.Values[0]
	if row[0] != int64(0) || row[1] != "reference" || row[2] != generation.NodeKindImage ||
		row[4] != effective.ID || row[5] != effective.BlobID {
		test.Fatalf("frozen mixed input = %#v; effective asset = %#v", row, effective)
	}
	releaseDriver()
	waitForTask(test, fixture.catalog, submitted.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded
	})
}

func TestValidateNodeDraftAndSubmitPropagateAssetReadFailure(test *testing.T) {
	fixture := newTaskEngineFixture(test)
	provider := createValidationProvider(test, fixture.catalog, "素材读取失败账号")
	target := createValidationNode(test, fixture.nodes, "image")
	source := createValidationNode(test, fixture.nodes, "text")
	reference, err := fixture.nodes.UpdateTextNodeBody(fixture.ctx, source.ID, "正文")
	if err != nil {
		test.Fatal(err)
	}
	model, err := fixture.catalog.ResolveProviderModel(
		fixture.ctx, provider.ID, "image-01", generation.NodeKindImage,
	)
	if err != nil {
		test.Fatal(err)
	}
	saved, err := fixture.nodes.SaveNodeDraft(fixture.ctx, target.ID, node.NodeDraft{
		ProviderID: provider.ID,
		ModelID:    "image-01",
		InputMode:  "reference",
		Prompt:     "读取真实素材",
		Params:     generation.DefaultParams(model, "reference"),
		References: []node.ReferenceSlot{
			{Kind: "node_reference", SourceNodeID: source.ID, Role: "reference"},
		},
	})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: "UPDATE project_assets SET text_body=x'00' WHERE id=?", Args: []any{reference.CurrentAssetID},
	}}); err != nil {
		test.Fatal(err)
	}
	_, err = fixture.nodes.ValidateNodeDraft(fixture.ctx, target.ID, node.ValidateNodeDraftRequest{Draft: saved})
	if err == nil || !strings.Contains(err.Error(), "stored row has unexpected column types") {
		test.Fatalf("preflight asset read error = %v", err)
	}
	_, err = fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
	if err == nil || !strings.Contains(err.Error(), "stored row has unexpected column types") {
		test.Fatalf("submit asset read error = %v", err)
	}
	assertValidationTaskCount(test, fixture.store, 0)
}

func TestValidateNodeDraftIsReadOnlyAndIgnoresTaskLock(test *testing.T) {
	fixture := newDraftPlanFixture(test)
	provider := createValidationProvider(test, fixture.catalog, "只读预校验账号")
	target := fixture.createNode(test, "video")
	saveValidationVideoDraft(
		test, fixture.nodes, fixture.catalog, target.ID, provider.ID, "text-to-video", "只读校验",
	)
	draft, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	result, err := fixture.nodes.ValidateNodeDraft(fixture.ctx, target.ID, node.ValidateNodeDraftRequest{Draft: draft})
	if err != nil {
		test.Fatal(err)
	}
	if !result.Valid {
		test.Fatalf("saved draft preflight validation = %#v", result)
	}
	before := readValidationConfig(test, fixture.store, target.ID)

	var published atomic.Int32
	unsubscribe := fixture.changes.Subscribe(func(platform.Change) {
		published.Add(1)
	})
	defer unsubscribe()
	if _, err := fixture.store.Transaction(fixture.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at
		) VALUES('validation-locked',?,?,'video','local_queued',?,'MiniMax-H3','text-to-video',1,1)`,
		Args: []any{"project", target.ID, provider.ID},
	}}); err != nil {
		test.Fatal(err)
	}
	result, err = fixture.nodes.ValidateNodeDraft(fixture.ctx, target.ID, node.ValidateNodeDraftRequest{Draft: draft})
	if err != nil {
		test.Fatal(err)
	}
	if !result.Valid {
		test.Fatalf("locked node preflight validation = %#v", result)
	}
	after := readValidationConfig(test, fixture.store, target.ID)
	if !reflect.DeepEqual(before, after) {
		test.Fatalf("preflight changed node_config: before=%#v after=%#v", before, after)
	}
	if published.Load() != 0 {
		test.Fatalf("preflight published %d changes", published.Load())
	}
	if _, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID); !errors.Is(err, generation.ErrNodeLocked) ||
		!strings.Contains(err.Error(), "node has non-terminal tasks") {
		test.Fatalf("locked submission error = %v", err)
	}
	if _, err := fixture.nodes.ValidateNodeDraft(fixture.ctx, "missing-node", node.ValidateNodeDraftRequest{Draft: draft}); err == nil ||
		!strings.Contains(err.Error(), "node: not found: missing-node") {
		test.Fatalf("missing node validation error = %v", err)
	}
}

func TestValidateNodeDraftWarningsDoNotBlockSubmission(test *testing.T) {
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseDriver := func() {
		releaseOnce.Do(func() { close(release) })
	}
	defer releaseDriver()
	driver := &syncMediaDriver{
		release: release, output: testMP4(test), name: "validation-warning.mp4", mimeType: "video/mp4",
	}
	fixture := newTaskEngineFixtureWith(test, func(catalog *generation.Service) error {
		return catalog.RegisterMediaDriver("minimax", "MiniMax-H3", driver)
	})
	provider := createValidationProvider(test, fixture.catalog, "警告预校验账号")
	target := createValidationNode(test, fixture.nodes, "video")
	model, err := fixture.catalog.ResolveProviderModel(fixture.ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	params := generation.DefaultParams(model, "text-to-video")
	params["fast_pretreatment"] = "true"
	params["prompt_optimizer"] = "false"
	if _, err := fixture.nodes.SaveNodeDraft(fixture.ctx, target.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video",
		Prompt: "镜头缓慢推进", Params: params,
	}); err != nil {
		test.Fatal(err)
	}
	saved, err := fixture.nodes.GetNodeDraft(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	result, err := fixture.nodes.ValidateNodeDraft(fixture.ctx, target.ID, node.ValidateNodeDraftRequest{Draft: saved})
	if err != nil {
		test.Fatal(err)
	}
	if !result.Valid || len(result.Warnings) == 0 {
		test.Fatalf("warning preflight validation = %#v", result)
	}
	submitted, err := fixture.nodes.SubmitNodeTask(fixture.ctx, target.ID)
	if err != nil {
		test.Fatal(err)
	}
	releaseDriver()
	finished := waitForTask(test, fixture.catalog, submitted.ID, func(task generation.TaskSummary) bool {
		return task.Status == generation.TaskStatusSucceeded || task.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded {
		test.Fatalf("warning submission task = %#v", finished)
	}
}

func createValidationNode(test *testing.T, nodes *node.Service, kind string) node.Node {
	test.Helper()
	created, err := nodes.CreateNode(context.Background(), "project", kind)
	if err != nil {
		test.Fatal(err)
	}
	return created
}

func createValidationProvider(test *testing.T, catalog *generation.Service, name string) generation.ProviderSummary {
	test.Helper()
	provider, err := catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name: name, Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	return provider
}

func saveValidationVideoDraft(
	test *testing.T,
	nodes *node.Service,
	catalog *generation.Service,
	nodeID, providerID, inputMode, prompt string,
) node.NodeDraft {
	test.Helper()
	ctx := context.Background()
	model, err := catalog.ResolveProviderModel(ctx, providerID, "MiniMax-H3", generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	draft, err := nodes.GetNodeDraft(ctx, nodeID)
	if err != nil {
		test.Fatal(err)
	}
	draft.ProviderID = providerID
	draft.ModelID = "MiniMax-H3"
	draft.InputMode = inputMode
	draft.Prompt = prompt
	draft.Params = generation.DefaultParams(model, inputMode)
	saved, err := nodes.SaveNodeDraft(ctx, nodeID, draft)
	if err != nil {
		test.Fatal(err)
	}
	return saved
}

func importValidationPNG(
	test *testing.T,
	assets *asset.Service,
	name string,
	width, height int,
) asset.Asset {
	test.Helper()
	path := filepath.Join(test.TempDir(), name)
	if err := os.WriteFile(path, testPNG(test, width, height), 0o600); err != nil {
		test.Fatal(err)
	}
	imported, err := assets.ImportImageFile(context.Background(), "project", path)
	if err != nil {
		test.Fatal(err)
	}
	return imported
}

func assertValidationUnavailable(test *testing.T, result generation.ValidationResult) {
	test.Helper()
	if result.Valid || len(result.Errors) != 1 ||
		result.Errors[0].Code != "model_or_mode_unavailable" ||
		result.Errors[0].Field != "model_id" ||
		result.Errors[0].Message != "请选择可用的服务商与模型" ||
		len(result.Warnings) != 0 {
		test.Fatalf("unavailable validation = %#v", result)
	}
}

func assertValidationTaskCount(test *testing.T, store *platform.Store, want int64) {
	test.Helper()
	rows, err := store.Query(context.Background(), "SELECT COUNT(*) FROM generation_tasks")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 || rows.Values[0][0] != want {
		test.Fatalf("generation task rows = %#v, want %d", rows.Values, want)
	}
}

func readValidationConfig(test *testing.T, store *platform.Store, nodeID string) []any {
	test.Helper()
	rows, err := store.Query(context.Background(),
		"SELECT config,revision FROM node_config WHERE node_id=?", nodeID)
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 2 {
		test.Fatalf("node_config rows = %#v", rows.Values)
	}
	return rows.Values[0]
}
