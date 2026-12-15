package node_test

import (
	"errors"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
)

func TestCommitPromptEditPersistsNetChangeAndGuardsRevision(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	target := f.createNode(t, "image")
	updates, unsubscribe := countNodeUpdated(f.changes, target.ID)
	defer unsubscribe()

	baseline := generation.PromptTokensFromText("草稿 A")
	final := generation.PromptTokensFromText("最终 B")

	// 尚无 node_config 行时按默认配置初始化，并连同最终提示词一起写入递增 revision
	saved, transition, err := f.nodes.CommitPromptEditWithTransition(f.ctx, target.ID, 0, baseline, final)
	if err != nil {
		t.Fatal(err)
	}
	if saved.Revision != 1 || promptText(saved.Prompt) != "最终 B" {
		t.Fatalf("saved = %#v", saved)
	}
	if transition.ProjectID != "project" || transition.NodeType != "image" ||
		promptText(transition.Before.Prompt) != "草稿 A" || promptText(transition.After.Prompt) != "最终 B" {
		t.Fatalf("transition = %#v", transition)
	}
	if updates() != 1 {
		t.Fatalf("node updated events = %d, want 1", updates())
	}

	// 存储提示词已归一化等于最终值时零写库、不递增 revision、不发布事件，但 transition 仍报告净变化
	storedEqual, equalTransition, err := f.nodes.CommitPromptEditWithTransition(
		f.ctx, target.ID, 1, baseline, append(generation.ClonePromptTokens(final), generation.PromptToken{Type: "text", Text: ""}),
	)
	if err != nil {
		t.Fatal(err)
	}
	if storedEqual.Revision != 1 || promptText(storedEqual.Prompt) != "最终 B" {
		t.Fatalf("stored equal saved = %#v", storedEqual)
	}
	if promptText(equalTransition.Before.Prompt) != "草稿 A" || promptText(equalTransition.After.Prompt) != "最终 B" {
		t.Fatalf("stored equal transition = %#v", equalTransition)
	}
	if updates() != 1 {
		t.Fatalf("stored equal node updated events = %d, want 1", updates())
	}

	// 过期 expectedRevision 必须拒绝且不写配置
	if _, _, err := f.nodes.CommitPromptEditWithTransition(f.ctx, target.ID, 0, baseline, final); !errors.Is(err, node.ErrConfigRevisionConflict) {
		t.Fatalf("stale revision err = %v, want ErrConfigRevisionConflict", err)
	}
	if revision := requireConfigRevision(t, f.ctx, f.nodes, target.ID); revision != 1 {
		t.Fatalf("stale revision changed stored revision: %d", revision)
	}
	if updates() != 1 {
		t.Fatalf("stale revision published node updated: %d", updates())
	}

	// 草稿自动保存已写入最终值后，CommitPromptEdit 仍携带会话基线用于撤销入栈且不再写库
	autoSaved := generation.PromptTokensFromText("自动保存 C")
	if _, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{Prompt: &autoSaved}); err != nil {
		t.Fatal(err)
	}
	afterAutoSave := requireConfigRevision(t, f.ctx, f.nodes, target.ID)
	eventsBefore := updates()
	restored, draftTransition, err := f.nodes.CommitPromptEditWithTransition(
		f.ctx, target.ID, afterAutoSave, final, autoSaved,
	)
	if err != nil {
		t.Fatal(err)
	}
	if restored.Revision != afterAutoSave || updates() != eventsBefore {
		t.Fatalf("auto-saved commit wrote db: revision=%d events=%d", restored.Revision, updates())
	}
	if promptText(draftTransition.Before.Prompt) != "最终 B" || promptText(draftTransition.After.Prompt) != "自动保存 C" {
		t.Fatalf("auto-saved transition = %#v", draftTransition)
	}
}

func TestCommitPromptEditPreservesConfigAndRejectsLockedNode(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	provider := createValProvider(t, f.catalog, "提示词保留账号")
	target := f.createNode(t, "image")
	existing, err := f.nodes.UpdateNodeConfig(f.ctx, target.ID, node.NodeConfigPatch{
		ProviderID: &provider.ID,
		ModelID:    strPtr("image-01"),
		InputMode:  strPtr("text"),
		Prompt:     promptTokensPtr("旧提示词"),
		Params:     map[string]string{"aspect_ratio": "16:9"},
	})
	if err != nil {
		t.Fatal(err)
	}
	saved, err := f.nodes.CommitPromptEdit(f.ctx, target.ID, existing.Revision, generation.PromptTokensFromText("旧提示词"), generation.PromptTokensFromText("新提示词"))
	if err != nil {
		t.Fatal(err)
	}
	if saved.Revision != existing.Revision+1 || promptText(saved.Prompt) != "新提示词" ||
		saved.ProviderID != provider.ID || saved.ModelID != "image-01" || saved.InputMode != existing.InputMode ||
		saved.Params["aspect_ratio"] != "16:9" {
		t.Fatalf("saved config = %#v", saved)
	}

	now := time.Now().UnixMilli()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,provider_id,model_id,input_mode,
			prompt,params_json,status,created_at,updated_at
		) VALUES('prompt-lock-task',? ,?,'image',?,'image-01','text','x','{}','running',?,?)`,
		Args: []any{"project", target.ID, provider.ID, now, now},
	}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.nodes.CommitPromptEdit(f.ctx, target.ID, saved.Revision, generation.PromptTokensFromText("新提示词"), generation.PromptTokensFromText("锁定期间修改")); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("locked node err = %v, want ErrNodeLocked", err)
	}
	config, err := f.nodes.GetNodeConfig(f.ctx, target.ID)
	if err != nil || config.Revision != saved.Revision || promptText(config.Prompt) != "新提示词" {
		t.Fatalf("locked node mutated config = %#v, err=%v", config, err)
	}
}

func TestCommitPromptEditRejectsMissingNode(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	if _, err := f.nodes.CommitPromptEdit(f.ctx, "missing-node", 0, nil, generation.PromptTokensFromText("x")); err == nil {
		t.Fatal("expected missing node error")
	}
}
