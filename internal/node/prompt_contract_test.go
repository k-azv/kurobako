package node_test

import (
	"errors"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func saveStructuredConfig(t *testing.T, f *configPlanFixture, providerID, nodeID, mode string, prompt []generation.PromptToken) node.NodeConfig {
	t.Helper()
	model := f.catalog.ResolveModelForNode(f.ctx, providerID, "image-01", generation.NodeKindImage)
	config, err := f.nodes.GetNodeConfig(f.ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	config.ProviderID, config.ModelID, config.InputMode = providerID, "image-01", mode
	config.Prompt = prompt
	config.Params = generation.DefaultParamValues(model.Capabilities, mode)
	saved, err := f.nodes.SaveNodeConfig(f.ctx, nodeID, config)
	if err != nil {
		t.Fatal(err)
	}
	return saved
}

func findPromptRefSlot(t *testing.T, config node.NodeConfig) string {
	t.Helper()
	if len(config.References) != 1 || config.References[0].ID == "" {
		t.Fatalf("expected one identified reference slot, got %#v", config.References)
	}
	return config.References[0].ID
}

func TestNodeConfigStructuredPromptPersistenceAndConditionalReplacement(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	provider := createValProvider(t, f.catalog, "结构化提示词账号")
	target := f.createNode(t, "image")
	image := f.importImage(t, "structured.png")
	if err := f.nodes.SetConfigAsset(f.ctx, target.ID, "reference", image.ID); err != nil {
		t.Fatal(err)
	}
	base, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	slotID := findPromptRefSlot(t, base)

	first := []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "镜头 "},
		{Type: generation.PromptTokenTypeRef, SlotID: slotID, FallbackLabel: "参考"},
	}
	saved := saveStructuredConfig(t, f, provider.ID, target.ID, "reference", first)
	if !generation.PromptTokensEqual(saved.Prompt, first) {
		t.Fatalf("saved prompt = %#v", saved.Prompt)
	}
	reloaded, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil || !generation.PromptTokensEqual(reloaded.Prompt, first) {
		t.Fatalf("reloaded prompt = %#v, err=%v", reloaded.Prompt, err)
	}

	stale := reloaded
	stale.Revision = reloaded.Revision - 1
	stale.ExpectedRevision = stale.Revision
	stale.Prompt = generation.PromptTokensFromText("过期覆盖")
	if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, stale); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("stale save err = %v", err)
	}

	second := generation.PromptTokensFromText("第二次")
	updated, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{})
	if err != nil || !generation.PromptTokensEqual(updated.Prompt, first) {
		t.Fatalf("update with empty patch = %#v, err=%v", updated.Prompt, err)
	}

	expectedFirst := generation.ClonePromptTokens(first)
	patch := node.NodeConfigPatch{Prompt: &second, ExpectedPrompt: &expectedFirst}
	replaced, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, patch)
	if err != nil || !generation.PromptTokensEqual(replaced.Prompt, second) {
		t.Fatalf("conditional replace = %#v, err=%v", replaced.Prompt, err)
	}

	third := generation.PromptTokensFromText("迟到的条件替换")
	stalePatch := node.NodeConfigPatch{Prompt: &third, ExpectedPrompt: &expectedFirst}
	kept, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, stalePatch)
	if err != nil || !generation.PromptTokensEqual(kept.Prompt, second) {
		t.Fatalf("stale conditional replace must keep current prompt: %#v, err=%v", kept.Prompt, err)
	}

	restored, applied, err := f.nodes.RestoreNodeConfigFieldsChecked(f.ctx, target.ID, node.NodeConfigPatch{
		Prompt: &third, ExpectedPrompt: &expectedFirst,
	})
	if err != nil || applied || !generation.PromptTokensEqual(restored.Prompt, second) {
		t.Fatalf("checked restore = applied=%v prompt=%#v err=%v", applied, restored.Prompt, err)
	}
}

func TestPromptRefValidationBlocksSubmitButAllowsSave(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	provider := createValProvider(t, f.catalog, "提示词引用校验账号")
	target := f.createNode(t, "image")
	image := f.importImage(t, "prompt-ref.png")
	if err := f.nodes.SetConfigAsset(f.ctx, target.ID, "reference", image.ID); err != nil {
		t.Fatal(err)
	}
	base, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	slotID := findPromptRefSlot(t, base)
	prompt := []generation.PromptToken{{Type: generation.PromptTokenTypeRef, SlotID: slotID, FallbackLabel: "参考"}}
	config := saveStructuredConfig(t, f, provider.ID, target.ID, "reference", prompt)

	valid, err := validateNodeConfigStored(t, f.ctx, f.nodes, target.ID)
	if err != nil || !valid.Valid {
		t.Fatalf("valid prompt config = %#v, err=%v", valid, err)
	}
	// 移除槽位后引用失效，但保存仍可继续
	remaining := []node.ReferenceSlot{}
	revision := config.Revision
	removed, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
		ExpectedRevision: &revision, References: &remaining,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !generation.PromptTokensEqual(removed.Prompt, prompt) {
		t.Fatalf("slot removal dropped prompt refs: %#v", removed.Prompt)
	}
	invalid, err := validateNodeConfigStored(t, f.ctx, f.nodes, target.ID)
	if err != nil || invalid.Valid || !hasValidationCode(invalid, "prompt_ref_invalid") {
		t.Fatalf("removed slot validation = %#v, err=%v", invalid, err)
	}
	if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, removed); err != nil {
		t.Fatalf("invalid refs must stay saveable: %v", err)
	}
}

func TestPromptRefInvalidForEmptySourceAndModeSwitch(t *testing.T) {
	t.Parallel()
	t.Run("empty source", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		provider := createValProvider(t, f.catalog, "空源引用账号")
		target := f.createNode(t, "image")
		source := f.createNode(t, "image")
		if err := f.nodes.AddNodeReference(f.ctx, source.ID, target.ID); err != nil {
			t.Fatal(err)
		}
		base, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
		slotID := findPromptRefSlot(t, base)
		saveStructuredConfig(t, f, provider.ID, target.ID, "reference", []generation.PromptToken{
			{Type: generation.PromptTokenTypeRef, SlotID: slotID, FallbackLabel: "空源"},
		})
		result, err := validateNodeConfigStored(t, f.ctx, f.nodes, target.ID)
		if err != nil || result.Valid || !hasValidationCode(result, "prompt_ref_invalid") {
			t.Fatalf("empty source validation = %#v, err=%v", result, err)
		}
		for _, issue := range result.Errors {
			if issue.Code == "prompt_ref_invalid" && issue.Params["reason"] != "empty" {
				t.Fatalf("empty source issue = %#v", issue)
			}
		}
		if _, err := f.nodes.SubmitNodeTask(f.ctx, target.ID); err == nil {
			t.Fatalf("empty source submit err = %v", err)
		} else {
			appErr := appErrorCode(t, err)
			if appErr.Code != "config_validation_failed" ||
				!hasAppErrorIssueWith(appErr, "prompt_ref_invalid", map[string]string{"reason": "empty"}) {
				t.Fatalf("empty source submit err = %v", err)
			}
		}
	})
	t.Run("mode switch", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		provider := createValProvider(t, f.catalog, "切模式引用账号")
		target := f.createNode(t, "image")
		image := f.importImage(t, "mode-switch.png")
		if err := f.nodes.SetConfigAsset(f.ctx, target.ID, "reference", image.ID); err != nil {
			t.Fatal(err)
		}
		base, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
		slotID := findPromptRefSlot(t, base)
		saveStructuredConfig(t, f, provider.ID, target.ID, "reference", []generation.PromptToken{
			{Type: generation.PromptTokenTypeRef, SlotID: slotID, FallbackLabel: "参考"},
		})
		switched, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{InputMode: strPtrValue("text-to-image")})
		if err != nil {
			t.Fatalf("mode switch must stay saveable: %v", err)
		}
		if switched.InputMode != "text-to-image" {
			t.Fatalf("input mode = %q", switched.InputMode)
		}
		result, err := validateNodeConfigStored(t, f.ctx, f.nodes, target.ID)
		if err != nil || result.Valid || !hasValidationCode(result, "prompt_ref_invalid") {
			t.Fatalf("mode switch validation = %#v, err=%v", result, err)
		}
	})
}

func TestPromptRefUndoRestoringSlotRevivesReference(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	provider := createValProvider(t, f.catalog, "撤销复活账号")
	target := f.createNode(t, "image")
	source := f.createNode(t, "image")
	image := f.importImage(t, "revived.png")
	if _, err := f.nodes.FillEmptyNodeFromAsset(f.ctx, source.ID, image.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.AddNodeReference(f.ctx, source.ID, target.ID); err != nil {
		t.Fatal(err)
	}
	base, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
	slotID := findPromptRefSlot(t, base)
	saveStructuredConfig(t, f, provider.ID, target.ID, "reference", []generation.PromptToken{
		{Type: generation.PromptTokenTypeRef, SlotID: slotID, FallbackLabel: "来源"},
	})

	_, snapshot, removed, err := f.nodes.RemoveNodeReferenceCaptured(f.ctx, source.ID, target.ID)
	if err != nil || !removed || snapshot.SlotID != slotID {
		t.Fatalf("remove snapshot = %#v removed=%v err=%v", snapshot, removed, err)
	}
	result, err := validateNodeConfigStored(t, f.ctx, f.nodes, target.ID)
	if err != nil || result.Valid || !hasValidationCode(result, "prompt_ref_invalid") {
		t.Fatalf("after removal validation = %#v, err=%v", result, err)
	}
	if err := f.nodes.RestoreNodeReference(f.ctx, snapshot); err != nil {
		t.Fatal(err)
	}
	restored, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil || len(restored.References) != 1 || restored.References[0].ID != slotID {
		t.Fatalf("restored slot = %#v, err=%v", restored.References, err)
	}
	if len(restored.Prompt) != 1 || restored.Prompt[0].SlotID != slotID {
		t.Fatalf("prompt ref changed across undo: %#v", restored.Prompt)
	}
	result, err = validateNodeConfigStored(t, f.ctx, f.nodes, target.ID)
	if err != nil || !result.Valid {
		t.Fatalf("restored reference validation = %#v, err=%v", result, err)
	}
}

func TestRestoreNodesStatementsPreservesStructuredPromptRef(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	provider := createValProvider(t, f.catalog, "删除恢复提示词账号")
	target := f.createNode(t, "image")
	image := f.importImage(t, "restored-ref.png")
	if err := f.nodes.SetConfigAsset(f.ctx, target.ID, "reference", image.ID); err != nil {
		t.Fatal(err)
	}
	base, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
	slotID := findPromptRefSlot(t, base)
	prompt := []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "保留 "},
		{Type: generation.PromptTokenTypeRef, SlotID: slotID, FallbackLabel: "参考"},
	}
	saveStructuredConfig(t, f, provider.ID, target.ID, "reference", prompt)

	deleted, err := f.nodes.DeleteSelectionStatements(f.ctx, []string{target.ID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Transaction(f.ctx, deleted.Statements); err != nil {
		t.Fatal(err)
	}
	statements, result, err := f.nodes.RestoreNodesStatements(f.ctx, "project", deleted.DeletedNodes, deleted.References, node.RestoreNodesOptions{})
	if err != nil || len(result.RestoredNodeIDs) != 1 {
		t.Fatalf("restore result = %#v, err=%v", result, err)
	}
	if _, err := f.store.Transaction(f.ctx, statements); err != nil {
		t.Fatal(err)
	}
	restored, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil || !generation.PromptTokensEqual(restored.Prompt, prompt) {
		t.Fatalf("restored prompt = %#v, err=%v", restored.Prompt, err)
	}
	if len(restored.References) != 1 || restored.References[0].ID != slotID {
		t.Fatalf("restored slot = %#v", restored.References)
	}
}

func TestSubmitNodeTaskFreezesStructuredPromptRef(t *testing.T) {
	t.Parallel()
	gate := newNodeClaimGate()
	t.Cleanup(gate.releaseAll)
	f := newTaskEngineFixtureOptions(t, hookOptions(gate), nil)
	fake := testkit.NewMiniMaxFakeServer(t)
	provider, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
		Name: "结构化引用提交", PresetID: "minimax", BaseURL: fake.URL(), Models: allMiniMaxTestModels(),
	})
	if err != nil {
		t.Fatal(err)
	}
	image := importTestImage(t, f.assets, "project", "submit-ref.png", 5, 4)
	target, err := f.nodes.CreateNodeForTest(f.ctx, "project", "image")
	if err != nil {
		t.Fatal(err)
	}
	if err := f.nodes.SetConfigAsset(f.ctx, target.ID, "reference", image.ID); err != nil {
		t.Fatal(err)
	}
	base, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
	slotID := findPromptRefSlot(t, base)
	prompt := []generation.PromptToken{{Type: generation.PromptTokenTypeRef, SlotID: slotID, FallbackLabel: "参考"}}
	saveStructuredConfig(t, &configPlanFixture{ctx: f.ctx, nodes: f.nodes, catalog: f.catalog}, provider.ID, target.ID, "reference", prompt)

	task, err := f.nodes.SubmitNodeTask(f.ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	if task.Status != generation.TaskStatusPending {
		t.Fatalf("task status = %s", task.Status)
	}
	waitNodeClaim(t, gate, task.ID)
	// 任务未终结期间配置写入被拒绝，冻结输入不随后续编辑变化
	if _, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
		Prompt: &[]generation.PromptToken{{Type: generation.PromptTokenTypeText, Text: "并发写入"}},
	}); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("concurrent config write err = %v", err)
	}
	snapshot, _, status, _ := snapshotRow(t, f, task.ID)
	if status != "submitting" || len(snapshot.Inputs) != 1 || snapshot.Inputs[0].AssetID != image.ID ||
		len(snapshot.Prompt) != 1 || snapshot.Prompt[0].FallbackLabel != "submit-ref" {
		t.Fatalf("frozen structured ref snapshot = %#v status=%s", snapshot, status)
	}
	if count := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM generation_task_inputs WHERE task_id=?", task.ID); count != 1 {
		t.Fatalf("frozen structured ref inputs = %d", count)
	}
	gate.release(task.ID)
	finished := waitForTask(t, f.catalog, task.ID, func(s generation.TaskSummary) bool {
		return s.Status == generation.TaskStatusSucceeded || s.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded || finished.OutputAssetID == "" {
		t.Fatalf("media task = %#v", finished)
	}
	config, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if _, err := f.nodes.SaveNodeConfig(f.ctx, target.ID, config); err != nil {
		t.Fatalf("node stayed locked after task terminal: %v", err)
	}
}

func hasValidationCode(result generation.ValidationResult, code string) bool {
	for _, issue := range result.Errors {
		if issue.Code == code {
			return true
		}
	}
	return false
}

func strPtrValue(value string) *string { return &value }
