package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/project"
)

type assembledLockDriver struct{}

func (driver *assembledLockDriver) Submit(context.Context, generation.Connection, generation.ExecutionRequest) (generation.SubmitResult, error) {
	return generation.SubmitResult{
		Mode: generation.SubmitModeAsyncMedia, RemoteTaskID: "assembled-lock",
		Status: generation.RemoteStatusQueued,
	}, nil
}

func (driver *assembledLockDriver) GetTask(context.Context, generation.Connection, string) (generation.RemoteTask, error) {
	return generation.RemoteTask{
		RemoteTaskID: "assembled-lock", Status: generation.RemoteStatusQueued,
	}, nil
}

func (driver *assembledLockDriver) Download(context.Context, generation.Connection, string, *generation.RemoteOutput) (*generation.MediaOutput, error) {
	return nil, errors.New("unexpected download")
}

func (driver *assembledLockDriver) Cancel(context.Context, generation.Connection, string) (generation.CancelResult, error) {
	return generation.CancelResult{}, nil
}

func (driver *assembledLockDriver) StreamText(context.Context, generation.Connection, generation.ExecutionRequest, func(string) error) error {
	return nil
}

func TestAssembledServicesEnforceTaskOwnershipAndProviderBoundaries(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	services, err := assembleAppServices(ctx, appServiceOptions{
		DataDir: dataDir,
		DBPath:  filepath.Join(dataDir, "kurobako.db"),
		RegisterDrivers: func(catalog *generation.Service) error {
			return catalog.RegisterMediaDriver("minimax", "image-01", &assembledLockDriver{})
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = closeAssembledServices(services) })
	created, err := services.projects.CreateProject(ctx, "装配锁项目")
	if err != nil {
		t.Fatal(err)
	}
	source, err := services.projects.CreateCanvasNode(ctx, created.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	target, err := services.projects.CreateCanvasNode(ctx, created.ID, "image", 240, 0)
	if err != nil {
		t.Fatal(err)
	}
	imagePath := filepath.Join(dataDir, "locked.png")
	if err := os.WriteFile(imagePath, assemblyPNG(t), 0o600); err != nil {
		t.Fatal(err)
	}
	input, err := services.assets.ImportImageFile(ctx, created.ID, imagePath)
	if err != nil {
		t.Fatal(err)
	}
	sourceAsset, err := services.assets.ImportImageFile(ctx, created.ID, imagePath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := services.nodes.SetNodeContent(ctx, source.Node.ID, sourceAsset.ID); err != nil {
		t.Fatal(err)
	}
	provider, err := services.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "装配锁账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		APIKey: "original-assembled-key",
	})
	if err != nil {
		t.Fatal(err)
	}
	model, err := services.catalog.ResolveProviderModel(ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := services.nodes.SaveNodeDraft(ctx, target.Node.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "reference",
		Prompt: "装配锁", Params: generation.DefaultParams(model, "reference"),
		References: []node.ReferenceSlot{{Kind: "independent_asset", AssetID: input.ID, Role: "reference"}},
	}); err != nil {
		t.Fatal(err)
	}
	task, err := services.nodes.SubmitNodeTask(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	waitAssemblyTask(t, generationAPI{service: services.catalog}, task.ID, func(current generation.TaskSummary) bool {
		return current.Status == generation.TaskStatusQueued
	})
	if err := services.projects.DeleteProject(ctx, created.ID); !errors.Is(err, project.ErrProjectHasActiveTasks) {
		t.Fatalf("project deletion during task = %v", err)
	}
	if err := services.catalog.DeleteProvider(ctx, provider.ID); !errors.Is(err, generation.ErrProviderLocked) {
		t.Fatalf("provider deletion during task = %v", err)
	}
	before, err := services.catalog.GetProviderSummary(ctx, provider.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := services.catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, Track: generation.TrackMedia,
		PresetID: provider.PresetID, SiteID: provider.SiteID,
		APIKey: "rotated-assembled-key",
	}); !errors.Is(err, generation.ErrProviderKeyConfirmation) {
		t.Fatalf("credential rotation without confirmation = %v", err)
	}
	unchanged, err := services.catalog.GetProviderSummary(ctx, provider.ID)
	if err != nil {
		t.Fatal(err)
	}
	if unchanged.APIKeyMasked != before.APIKeyMasked {
		t.Fatalf("rejected rotation changed credential: before=%s after=%s",
			before.APIKeyMasked, unchanged.APIKeyMasked)
	}
	if _, err := services.catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, Track: generation.TrackMedia,
		PresetID: provider.PresetID, SiteID: provider.SiteID,
		APIKey: "rotated-assembled-key", ConfirmSameAccount: true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := services.catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, Track: generation.TrackMedia,
		PresetID: provider.PresetID, SiteID: provider.SiteID,
		BaseURL: "http://127.0.0.1:9", KeepAPIKey: true,
	}); !errors.Is(err, generation.ErrProviderLocked) {
		t.Fatalf("endpoint change during task = %v", err)
	}

	deletion, err := services.assets.DeleteProjectAsset(ctx, input.ID, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	if deletion.Deleted || deletion.BlockedTier != 1 ||
		len(deletion.Usages) == 0 || deletion.Usages[0].Kind != "generation_task_input" {
		t.Fatalf("frozen asset deletion = %#v", deletion)
	}
	beforeDraft, err := services.nodes.GetNodeDraft(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	frozenBefore := frozenRows(t, services, task.ID)
	if err := services.nodes.AddNodeReference(ctx, source.Node.ID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	afterAdd, err := services.nodes.GetNodeDraft(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterAdd.Revision != beforeDraft.Revision+1 ||
		frozenRows(t, services, task.ID) != frozenBefore {
		t.Fatalf("wire addition changed frozen task input: before=%s after=%s",
			frozenBefore, frozenRows(t, services, task.ID))
	}
	if err := services.nodes.RemoveNodeReference(ctx, source.Node.ID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	afterRemove, err := services.nodes.GetNodeDraft(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterRemove.Revision != afterAdd.Revision+1 ||
		frozenRows(t, services, task.ID) != frozenBefore {
		testFatalFrozenChange(t, frozenBefore, frozenRows(t, services, task.ID))
	}

	abandoned, err := services.catalog.AbandonTask(ctx, task.ID)
	if err != nil || abandoned.Status != generation.TaskStatusAbandoned {
		t.Fatalf("abandon = %#v, %v", abandoned, err)
	}
	if frozenRows(t, services, task.ID) != fmt.Sprint([][]any{}) {
		t.Fatalf("abandon retained frozen inputs: %s", frozenRows(t, services, task.ID))
	}
	draft, err := services.nodes.GetNodeDraft(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := services.nodes.SaveNodeDraft(ctx, target.Node.ID, draft); err != nil {
		t.Fatalf("terminal task kept the node locked: %v", err)
	}
	if err := services.catalog.DeleteProvider(ctx, provider.ID); err != nil {
		t.Fatal(err)
	}
	if err := services.projects.DeleteProject(ctx, created.ID); err != nil {
		t.Fatal(err)
	}
	rows, err := services.store.Query(ctx, "PRAGMA foreign_key_check")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 0 {
		t.Fatalf("foreign key violations = %#v", rows.Values)
	}
}

func TestAssembledServicesKeepDetachedWireAssetFrozen(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	services, err := assembleAppServices(ctx, appServiceOptions{
		DataDir: dataDir,
		DBPath:  filepath.Join(dataDir, "kurobako.db"),
		RegisterDrivers: func(catalog *generation.Service) error {
			return catalog.RegisterMediaDriver("minimax", "image-01", &assembledLockDriver{})
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = closeAssembledServices(services) })
	created, err := services.projects.CreateProject(ctx, "断线冻结输入")
	if err != nil {
		t.Fatal(err)
	}
	source, err := services.projects.CreateCanvasNode(ctx, created.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	target, err := services.projects.CreateCanvasNode(ctx, created.ID, "image", 240, 0)
	if err != nil {
		t.Fatal(err)
	}
	originalPath := filepath.Join(dataDir, "wire-original.png")
	replacementPath := filepath.Join(dataDir, "wire-replacement.png")
	for _, path := range []string{originalPath, replacementPath} {
		if err := os.WriteFile(path, assemblyPNG(t), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	original, err := services.assets.ImportImageFile(ctx, created.ID, originalPath)
	if err != nil {
		t.Fatal(err)
	}
	replacement, err := services.assets.ImportImageFile(ctx, created.ID, replacementPath)
	if err != nil {
		t.Fatal(err)
	}
	if original.ID == replacement.ID {
		t.Fatal("replacement reused the original asset id")
	}
	if _, err := services.nodes.SetNodeContent(ctx, source.Node.ID, original.ID); err != nil {
		t.Fatal(err)
	}
	sourceDraft, err := services.nodes.GetNodeDraft(ctx, source.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	sourceDraft.References = []node.ReferenceSlot{{
		Kind: "independent_asset", AssetID: original.ID, Role: "reference",
	}}
	if _, err := services.nodes.SaveNodeDraft(ctx, source.Node.ID, sourceDraft); err != nil {
		t.Fatal(err)
	}
	sourceDraft, err = services.nodes.GetNodeDraft(ctx, source.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(sourceDraft.References) != 1 ||
		sourceDraft.References[0].Kind != "independent_asset" ||
		sourceDraft.References[0].AssetID != original.ID {
		t.Fatalf("source independent draft = %#v", sourceDraft.References)
	}
	rows, err := services.store.Query(ctx,
		"SELECT COUNT(*) FROM node_drafts WHERE node_id=? AND asset_id=?",
		source.Node.ID, original.ID)
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0].(int64) != 1 {
		t.Fatalf("source draft rows = %#v, %v", rows.Values, err)
	}
	provider, err := services.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "断线冻结账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		APIKey: "original-assembled-key",
	})
	if err != nil {
		t.Fatal(err)
	}
	model, err := services.catalog.ResolveProviderModel(ctx, provider.ID, "image-01", generation.NodeKindImage)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := services.nodes.SaveNodeDraft(ctx, target.Node.ID, node.NodeDraft{
		ProviderID: provider.ID, ModelID: "image-01", InputMode: "reference",
		Prompt: "断线后仍冻结", Params: generation.DefaultParams(model, "reference"),
	}); err != nil {
		t.Fatal(err)
	}
	if err := services.nodes.AddNodeReference(ctx, source.Node.ID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	referenceDraft, err := services.nodes.GetNodeDraft(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(referenceDraft.References) != 1 {
		t.Fatalf("target references = %#v", referenceDraft.References)
	}
	wire := referenceDraft.References[0]
	if wire.Kind != "node_reference" || wire.SourceNodeID != source.Node.ID ||
		wire.AssetID != original.ID || wire.Media == nil {
		t.Fatalf("wire reference = %#v", wire)
	}
	task, err := services.nodes.SubmitNodeTask(ctx, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	queued := waitAssemblyTask(t, generationAPI{service: services.catalog}, task.ID,
		func(current generation.TaskSummary) bool {
			return current.Status == generation.TaskStatusQueued
		})
	rows, err = services.store.Query(ctx, `SELECT slot_index,input_asset_id,
		COALESCE(input_blob_id,'') FROM generation_task_inputs WHERE task_id=?`,
		task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 3 ||
		rows.Values[0][0].(int64) != 0 || rows.Values[0][1] != original.ID ||
		rows.Values[0][2] != original.BlobID {
		t.Fatalf("frozen wire input = %#v", rows.Values)
	}
	if err := services.nodes.RemoveNodeReference(ctx, source.Node.ID, target.Node.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := services.nodes.SetNodeContent(ctx, source.Node.ID, replacement.ID); err != nil {
		t.Fatal(err)
	}
	sourceNode, err := services.nodes.GetNode(ctx, source.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if sourceNode.CurrentAssetID != replacement.ID {
		t.Fatalf("source current asset = %s, want %s", sourceNode.CurrentAssetID, replacement.ID)
	}
	sourceDraft, err = services.nodes.GetNodeDraft(ctx, source.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	sourceDraft.References = nil
	if _, err := services.nodes.SaveNodeDraft(ctx, source.Node.ID, sourceDraft); err != nil {
		t.Fatal(err)
	}
	rows, err = services.store.Query(ctx, `SELECT COUNT(*) FROM node_references
		WHERE source_node_id=? AND target_node_id=?`, source.Node.ID, target.Node.ID)
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
		t.Fatalf("detached wire rows = %#v, %v", rows.Values, err)
	}
	rows, err = services.store.Query(ctx, "SELECT COUNT(*) FROM node_drafts WHERE asset_id=?", original.ID)
	if err != nil || len(rows.Values) != 1 || rows.Values[0][0].(int64) != 0 {
		t.Fatalf("original draft rows = %#v, %v", rows.Values, err)
	}
	type storedReference struct {
		Kind         string `json:"kind"`
		SourceNodeID string `json:"source_node_id"`
		AssetID      string `json:"asset_id"`
	}
	type storedConfig struct {
		References []storedReference `json:"references"`
	}
	readConfig := func(nodeID string) storedConfig {
		t.Helper()
		rows, err := services.store.Query(ctx, "SELECT config FROM node_config WHERE node_id=?", nodeID)
		if err != nil || len(rows.Values) != 1 {
			t.Fatalf("node config for %s = %#v, %v", nodeID, rows.Values, err)
		}
		encoded, ok := rows.Values[0][0].(string)
		if !ok {
			t.Fatalf("node config for %s has type %T", nodeID, rows.Values[0][0])
		}
		var config storedConfig
		if err := json.Unmarshal([]byte(encoded), &config); err != nil {
			t.Fatalf("decode node config for %s: %v", nodeID, err)
		}
		return config
	}
	for _, nodeID := range []string{source.Node.ID, target.Node.ID} {
		for _, reference := range readConfig(nodeID).References {
			if reference.AssetID == original.ID || reference.SourceNodeID == source.Node.ID {
				t.Fatalf("active config reference after detach: node=%s reference=%#v", nodeID, reference)
			}
		}
	}
	usages, err := services.nodes.AssetUsages(ctx, original.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(usages) != 0 {
		t.Fatalf("active node usages = %#v", usages)
	}
	err = services.assets.DeleteAsset(ctx, original.ID)
	var inUse *asset.InUseError
	if !errors.As(err, &inUse) {
		t.Fatalf("delete detached wire asset = %v, want *asset.InUseError", err)
	}
	if len(inUse.Usages) != 1 {
		t.Fatalf("asset usages = %#v", inUse.Usages)
	}
	wantLocation := fmt.Sprintf("task:%s:0:%s", task.ID, wire.Role)
	if inUse.Usages[0].Kind != "generation_task_input" ||
		inUse.Usages[0].NodeID != target.Node.ID ||
		inUse.Usages[0].Location != wantLocation {
		t.Fatalf("frozen asset usage = %#v, want location %s", inUse.Usages[0], wantLocation)
	}
	if countRowsInAssembled(t, services, "generation_task_inputs", task.ID) != 1 ||
		queued.Status == generation.TaskStatusAbandoned {
		t.Fatalf("frozen task state changed before abandon: %#v", queued)
	}
	if _, err := services.catalog.AbandonTask(ctx, task.ID); err != nil {
		t.Fatal(err)
	}
	if countRowsInAssembled(t, services, "generation_task_inputs", task.ID) != 0 {
		t.Fatal("abandon retained frozen inputs")
	}
	if err := services.assets.DeleteAsset(ctx, original.ID); err != nil {
		t.Fatalf("delete after abandon: %v", err)
	}
	if _, err := services.assets.GetAsset(ctx, original.ID); !strings.Contains(err.Error(), "not found") {
		t.Fatalf("deleted asset read = %v", err)
	}
}

func countRowsInAssembled(t *testing.T, services *appServices, table, taskID string) int64 {
	t.Helper()
	rows, err := services.store.Query(context.Background(),
		"SELECT COUNT(*) FROM "+table+" WHERE task_id=?", taskID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		t.Fatalf("%s rows = %#v", table, rows.Values)
	}
	return rows.Values[0][0].(int64)
}

func frozenRows(t *testing.T, services *appServices, taskID string) string {
	t.Helper()
	rows, err := services.store.Query(context.Background(), `SELECT slot_index,role,kind,name,
		input_asset_id,COALESCE(input_blob_id,'') FROM generation_task_inputs
		WHERE task_id=? ORDER BY slot_index`, taskID)
	if err != nil {
		t.Fatal(err)
	}
	return fmt.Sprint(rows.Values)
}

func testFatalFrozenChange(t *testing.T, before, after string) {
	t.Helper()
	t.Fatalf("wire removal changed frozen task input: before=%q after=%q", before, after)
}
