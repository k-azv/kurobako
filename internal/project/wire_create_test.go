package project_test

import (
	"errors"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
	"github.com/k-azv/kurobako/internal/generation/provider/minimax"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestCreateCanvasNodeWithReferencesAtomicEventsAndTaskLock(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	firstMiniMaxProviderID(t, f)
	proj, err := f.projects.CreateProject(f.ctx, "拖线建连原子性")
	if err != nil {
		t.Fatal(err)
	}
	src1, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	src2, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 180)
	if err != nil {
		t.Fatal(err)
	}
	// 锁定第一个源节点，验证建连创建不受源节点任务锁阻断
	seedActiveTask(t, f, proj.ID, src1.Node.ID, "image", "locked-source-task")
	if err := generation.EnsureNodeWritable(f.ctx, f.store, src1.Node.ID); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("source lock check = %v, want ErrNodeLocked", err)
	}
	src1Before, err := f.nodes.GetNode(f.ctx, src1.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	src2Before, err := f.nodes.GetNode(f.ctx, src2.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	projBefore, err := f.projects.GetProject(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(5 * time.Millisecond)

	recorder := testkit.NewChangeRecorder(t, f.changes)
	// 传入重复源 ID 验证去重保序
	res, err := f.projects.CreateCanvasNodeWithReferences(
		f.ctx, proj.ID, "video", 320, 40,
		[]string{src1.Node.ID, src2.Node.ID, src1.Node.ID},
	)
	if err != nil {
		t.Fatal(err)
	}
	wantSources := []string{src1.Node.ID, src2.Node.ID}
	if !reflect.DeepEqual(res.ConnectedSourceIDs, wantSources) {
		t.Fatalf("ConnectedSourceIDs = %v, want %v", res.ConnectedSourceIDs, wantSources)
	}
	created := res.Node
	if created.X != 320 || created.Y != 40 || created.Width != 224 || created.Height != 126 ||
		created.ZIndex <= max(src1.ZIndex, src2.ZIndex) {
		t.Fatalf("created layout = %#v", created)
	}
	if created.Node.Type != "video" || created.Node.TypeLocked || !created.Node.NameIsAuto ||
		created.Node.Name == "" || created.Node.NextVersionNumber != 1 || created.Node.CurrentAssetID != "" {
		t.Fatalf("created node = %#v", created.Node)
	}
	if created.Node.Config == nil || created.Node.Config.Revision != 1 ||
		created.Node.Config.InputMode != "omni-reference" || len(created.Node.Config.References) != 2 {
		t.Fatalf("created config = %#v", created.Node.Config)
	}
	for i, wantID := range wantSources {
		slot := created.Node.Config.References[i]
		if slot.Kind != "node_reference" || slot.SourceNodeID != wantID || slot.ID == "" {
			t.Fatalf("slot[%d] = %#v, want source %q with slot id", i, slot, wantID)
		}
	}
	if created.Node.Config.References[0].ID == created.Node.Config.References[1].ID {
		t.Fatalf("duplicate slot ids: %#v", created.Node.Config.References)
	}

	// 仅发布画布更新与新建节点 created 事件，绝不修改或发布源节点事件
	wantChanges := []platform.Change{
		{Resource: platform.ProjectResource, ID: proj.ID, Kind: "canvas-updated"},
		{Resource: platform.NodeResource, ID: created.Node.ID, Kind: "created"},
	}
	assertProjectChanges(t, recorder.Snapshot(), wantChanges)

	projAfter, err := f.projects.GetProject(f.ctx, proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	if projAfter.UpdatedAt <= projBefore.UpdatedAt {
		t.Fatalf("updated_at did not advance: before=%d after=%d", projBefore.UpdatedAt, projAfter.UpdatedAt)
	}
	src1After, err := f.nodes.GetNode(f.ctx, src1.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	src2After, err := f.nodes.GetNode(f.ctx, src2.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(src1After, src1Before) || !reflect.DeepEqual(src2After, src2Before) {
		t.Fatalf("source nodes mutated: %#v / %#v", src1After, src2After)
	}

	persisted, err := f.nodes.GetNode(f.ctx, created.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	if persisted.Config == nil || persisted.Config.Revision != 1 ||
		len(persisted.Config.References) != 2 ||
		persisted.Config.References[0].ID != created.Node.Config.References[0].ID ||
		persisted.Config.References[1].ID != created.Node.Config.References[1].ID {
		t.Fatalf("persisted config mismatch: %#v vs %#v", persisted.Config, created.Node.Config)
	}

	// 四类目标节点默认持久化尺寸契约
	dimCases := []struct {
		kind         string
		wantW, wantH float64
	}{
		{"text", 224, 0},
		{"image", 224, 126},
		{"video", 224, 126},
		{"audio", 224, 64},
	}
	for _, tc := range dimCases {
		out, err := f.projects.CreateCanvasNodeWithReferences(f.ctx, proj.ID, tc.kind, 400, 100, []string{src2.Node.ID})
		if err != nil {
			t.Fatal(err)
		}
		if out.Node.Width != tc.wantW || out.Node.Height != tc.wantH {
			t.Fatalf("kind %q default dims = (%v, %v), want (%v, %v)", tc.kind, out.Node.Width, out.Node.Height, tc.wantW, tc.wantH)
		}
	}
}

func TestCreateCanvasNodeWithReferencesInputModeSelectionMatrix(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name             string
		defaultModelID   string
		targetKind       string
		sourceKinds      []string
		wantMode         string
		wantRoles        []string
		wantParamKey     string
		wantParamPresent bool
		wantParamValue   string
	}{
		{
			name:             "image_to_h3_image_selects_reference_and_hides_prompt_enhanced",
			defaultModelID:   "MiniMax-H3-Image",
			targetKind:       generation.NodeKindImage,
			sourceKinds:      []string{"image"},
			wantMode:         "reference",
			wantRoles:        []string{"reference"},
			wantParamKey:     "disable_prompt_enhanced",
			wantParamPresent: false,
		},
		{
			name:             "text_to_h3_image_keeps_text_to_image",
			defaultModelID:   "MiniMax-H3-Image",
			targetKind:       generation.NodeKindImage,
			sourceKinds:      []string{"text"},
			wantMode:         "text-to-image",
			wantRoles:        []string{"reference"},
			wantParamKey:     "disable_prompt_enhanced",
			wantParamPresent: true,
			wantParamValue:   "false",
		},
		{
			name:             "video_and_image_to_h3_image_uses_tier2b_reference",
			defaultModelID:   "MiniMax-H3-Image",
			targetKind:       generation.NodeKindImage,
			sourceKinds:      []string{"video", "image"},
			wantMode:         "reference",
			wantRoles:        []string{"reference", "reference"},
			wantParamKey:     "disable_prompt_enhanced",
			wantParamPresent: false,
		},
		{
			name:             "video_only_to_h3_image_falls_back_tier3_text_to_image",
			defaultModelID:   "MiniMax-H3-Image",
			targetKind:       generation.NodeKindImage,
			sourceKinds:      []string{"video"},
			wantMode:         "text-to-image",
			wantRoles:        []string{"reference"},
			wantParamKey:     "disable_prompt_enhanced",
			wantParamPresent: true,
			wantParamValue:   "false",
		},
		{
			name:             "two_images_to_image_v1_uses_tier2a_reference_and_keeps_both_wires",
			defaultModelID:   "image-01",
			targetKind:       generation.NodeKindImage,
			sourceKinds:      []string{"image", "image"},
			wantMode:         "reference",
			wantRoles:        []string{"reference", "reference"},
			wantParamKey:     "prompt_optimizer",
			wantParamPresent: true,
			wantParamValue:   "false",
		},
		{
			name:             "single_image_to_hailuo_02_selects_first_frame",
			defaultModelID:   "MiniMax-Hailuo-02",
			targetKind:       generation.NodeKindVideo,
			sourceKinds:      []string{"image"},
			wantMode:         "first-frame",
			wantRoles:        []string{"first_frame"},
			wantParamKey:     "duration",
			wantParamPresent: true,
			wantParamValue:   "6",
		},
		{
			name:             "two_images_to_hailuo_02_selects_first_last_frame_in_order",
			defaultModelID:   "MiniMax-Hailuo-02",
			targetKind:       generation.NodeKindVideo,
			sourceKinds:      []string{"image", "image"},
			wantMode:         "first-last-frame",
			wantRoles:        []string{"first_frame", "last_frame"},
			wantParamKey:     "resolution",
			wantParamPresent: true,
			wantParamValue:   "768P",
		},
		{
			name:             "text_to_hailuo_02_selects_text_to_video",
			defaultModelID:   "MiniMax-Hailuo-02",
			targetKind:       generation.NodeKindVideo,
			sourceKinds:      []string{"text"},
			wantMode:         "text-to-video",
			wantRoles:        []string{"reference"},
			wantParamKey:     "prompt_optimizer",
			wantParamPresent: true,
			wantParamValue:   "false",
		},
		{
			name:             "two_images_to_hailuo_23_uses_tier2a_first_frame_and_degrades_second",
			defaultModelID:   "MiniMax-Hailuo-2.3",
			targetKind:       generation.NodeKindVideo,
			sourceKinds:      []string{"image", "image"},
			wantMode:         "first-frame",
			wantRoles:        []string{"first_frame", "reference"},
			wantParamKey:     "duration",
			wantParamPresent: true,
			wantParamValue:   "6",
		},
		{
			name:             "two_images_to_h3_prefers_omni_reference_declaration_order",
			defaultModelID:   "MiniMax-H3",
			targetKind:       generation.NodeKindVideo,
			sourceKinds:      []string{"image", "image"},
			wantMode:         "omni-reference",
			wantRoles:        []string{"reference", "reference"},
			wantParamKey:     "aspect_ratio",
			wantParamPresent: true,
			wantParamValue:   "16:9",
		},
		{
			name:             "text_to_h3_keeps_omni_reference",
			defaultModelID:   "MiniMax-H3",
			targetKind:       generation.NodeKindVideo,
			sourceKinds:      []string{"text"},
			wantMode:         "omni-reference",
			wantRoles:        []string{"reference"},
			wantParamKey:     "duration",
			wantParamPresent: true,
			wantParamValue:   "5",
		},
		{
			name:             "three_images_to_hailuo_02_uses_tier2a_first_frame_and_keeps_all_wires",
			defaultModelID:   "MiniMax-Hailuo-02",
			targetKind:       generation.NodeKindVideo,
			sourceKinds:      []string{"image", "image", "image"},
			wantMode:         "first-frame",
			wantRoles:        []string{"first_frame", "reference", "reference"},
			wantParamKey:     "duration",
			wantParamPresent: true,
			wantParamValue:   "6",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			f := newProjectFixture(t)
			if _, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
				Name: "MiniMax", PresetID: "minimax", SiteID: "cn",
				Models: []generation.ProviderModelInput{{
					ModelID: tc.defaultModelID, NodeKind: tc.targetKind,
					Source: generation.ModelSourceBuiltin, Enabled: true,
				}},
			}); err != nil {
				t.Fatal(err)
			}
			proj, err := f.projects.CreateProject(f.ctx, "模式矩阵-"+tc.name)
			if err != nil {
				t.Fatal(err)
			}
			sourceIDs := make([]string, 0, len(tc.sourceKinds))
			for i, kind := range tc.sourceKinds {
				src, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, kind, float64(i*20), float64(i*100))
				if err != nil {
					t.Fatal(err)
				}
				sourceIDs = append(sourceIDs, src.Node.ID)
			}
			res, err := f.projects.CreateCanvasNodeWithReferences(f.ctx, proj.ID, tc.targetKind, 360, 40, sourceIDs)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(res.ConnectedSourceIDs, sourceIDs) {
				t.Fatalf("connected = %v, want %v", res.ConnectedSourceIDs, sourceIDs)
			}
			cfg := res.Node.Node.Config
			if cfg == nil || cfg.ModelID != tc.defaultModelID || cfg.InputMode != tc.wantMode || cfg.Revision != 1 {
				t.Fatalf("config = %#v, want model=%q mode=%q rev=1", cfg, tc.defaultModelID, tc.wantMode)
			}
			gotRoles := make([]string, len(cfg.References))
			for i, slot := range cfg.References {
				gotRoles[i] = slot.Role
			}
			if !reflect.DeepEqual(gotRoles, tc.wantRoles) {
				t.Fatalf("roles = %v, want %v", gotRoles, tc.wantRoles)
			}
			gotVal, present := cfg.Params[tc.wantParamKey]
			if present != tc.wantParamPresent || (tc.wantParamPresent && gotVal != tc.wantParamValue) {
				t.Fatalf("param %q = (%q, %v), want (%q, %v)", tc.wantParamKey, gotVal, present, tc.wantParamValue, tc.wantParamPresent)
			}
		})
	}
}

func TestCreateCanvasNodeWithReferencesWithoutDefaultModelAndProtectedMode(t *testing.T) {
	t.Parallel()

	t.Run("no_default_model", func(t *testing.T) {
		t.Parallel()
		f := newProjectFixture(t)
		proj, err := f.projects.CreateProject(f.ctx, "无默认模型")
		if err != nil {
			t.Fatal(err)
		}
		src1, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		src2, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 120)
		if err != nil {
			t.Fatal(err)
		}
		res, err := f.projects.CreateCanvasNodeWithReferences(f.ctx, proj.ID, "video", 300, 0, []string{src1.Node.ID, src2.Node.ID})
		if err != nil {
			t.Fatal(err)
		}
		cfg := res.Node.Node.Config
		if cfg == nil || cfg.Revision != 1 || cfg.ProviderID != "" || cfg.ModelID != "" || cfg.InputMode != "" ||
			len(cfg.References) != 2 || cfg.References[0].Role != "reference" || cfg.References[1].Role != "reference" ||
			cfg.References[0].ID == "" || cfg.References[1].ID == "" || cfg.References[0].ID == cfg.References[1].ID {
			t.Fatalf("no-default config = %#v", cfg)
		}
		if len(res.Node.Node.NodeReferences) != 2 {
			t.Fatalf("node refs = %#v", res.Node.Node.NodeReferences)
		}
	})

	t.Run("provider_store_protected_mode", func(t *testing.T) {
		t.Parallel()
		dataDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dataDir, "providers.json"), []byte("{corrupt"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dataDir, "providers.json.bak"), []byte("{corrupt"), 0o600); err != nil {
			t.Fatal(err)
		}
		store := testkit.OpenStoreAt(t, filepath.Join(dataDir, "protected.db"), allMigrations()...)
		changes := testkit.NewChanges(t)
		media := testkit.NewMediaServer(t)
		assets := asset.New(store, changes, media)
		catalog := generation.New(nil, nil, dataDir)
		if _, err := llm.Register(catalog.Registry(), llm.Options{DataDir: dataDir}); err != nil {
			t.Fatal(err)
		}
		if err := minimax.Register(catalog.Registry(), minimax.Options{DataDir: dataDir}); err != nil {
			t.Fatal(err)
		}
		if err := catalog.Registry().Freeze(); err != nil {
			t.Fatal(err)
		}
		if err := catalog.LoadProviders(); err != nil {
			t.Fatal(err)
		}
		nodes := node.New(store, assets, changes, catalog)
		assets.RegisterUsageChecker(nodes)
		projects := project.New(store, changes, project.Dependencies{Nodes: nodes})
		assets.RegisterProjectChecker(projects)
		ctx := t.Context()

		state, err := catalog.GetProvidersState(ctx)
		if err != nil || state.Status != generation.ProviderStoreStatusReadOnlyProtected {
			t.Fatalf("expected protected mode, state=%#v err=%v", state, err)
		}
		proj, err := projects.CreateProject(ctx, "保护态建连")
		if err != nil {
			t.Fatal(err)
		}
		src, err := projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		res, err := projects.CreateCanvasNodeWithReferences(ctx, proj.ID, "image", 260, 0, []string{src.Node.ID})
		if err != nil {
			t.Fatal(err)
		}
		cfg := res.Node.Node.Config
		if cfg == nil || cfg.Revision != 1 || cfg.ProviderID != "" || cfg.ModelID != "" ||
			len(cfg.References) != 1 || cfg.References[0].Role != "reference" || cfg.References[0].ID == "" {
			t.Fatalf("protected config = %#v", cfg)
		}
	})
}

func TestCreateCanvasNodeWithReferencesConcurrencyAndValidationGuards(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)
	firstMiniMaxProviderID(t, f)
	proj, err := f.projects.CreateProject(f.ctx, "并发与边界")
	if err != nil {
		t.Fatal(err)
	}
	otherProj, err := f.projects.CreateProject(f.ctx, "其他项目")
	if err != nil {
		t.Fatal(err)
	}
	live1, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	live2, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "text", 0, 120)
	if err != nil {
		t.Fatal(err)
	}
	otherNode, err := f.projects.CreateCanvasNode(f.ctx, otherProj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}

	// 部分源节点缺失时按原顺序连接存活源节点
	partial, err := f.projects.CreateCanvasNodeWithReferences(
		f.ctx, proj.ID, "video", 300, 0,
		[]string{"deleted-source", live1.Node.ID, "", "also-deleted", live2.Node.ID},
	)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(partial.ConnectedSourceIDs, []string{live1.Node.ID, live2.Node.ID}) {
		t.Fatalf("partial connected = %v", partial.ConnectedSourceIDs)
	}
	if len(partial.Node.Node.NodeReferences) != 2 {
		t.Fatalf("partial refs = %#v", partial.Node.Node.NodeReferences)
	}

	nodesBefore := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes")
	canvasBefore := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes")
	refsBefore := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM node_references")
	recorder := testkit.NewChangeRecorder(t, f.changes)

	cases := []struct {
		name      string
		projectID string
		kind      string
		x, y      float64
		sources   []string
		wantCode  string
	}{
		{"nan_x", proj.ID, "image", math.NaN(), 0, []string{live1.Node.ID}, "invalid_canvas_position"},
		{"inf_y", proj.ID, "image", 0, math.Inf(-1), []string{live1.Node.ID}, "invalid_canvas_position"},
		{"missing_project", "no-such-project", "image", 0, 0, []string{live1.Node.ID}, "project_not_found"},
		{"invalid_kind", proj.ID, "diagram", 0, 0, []string{live1.Node.ID}, "invalid_node_type"},
		{"empty_sources", proj.ID, "image", 0, 0, nil, "source_node_not_found"},
		{"blank_sources", proj.ID, "image", 0, 0, []string{"", ""}, "source_node_not_found"},
		{"all_sources_missing", proj.ID, "image", 0, 0, []string{"gone-1", "gone-2"}, "source_node_not_found"},
		{"cross_project_only", proj.ID, "image", 0, 0, []string{otherNode.Node.ID}, "incompatible_node_reference"},
		{"cross_project_mixed_with_live", proj.ID, "image", 0, 0, []string{live1.Node.ID, otherNode.Node.ID}, "incompatible_node_reference"},
		{"cross_project_mixed_with_missing", proj.ID, "image", 0, 0, []string{"gone-1", otherNode.Node.ID}, "incompatible_node_reference"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := f.projects.CreateCanvasNodeWithReferences(f.ctx, tc.projectID, tc.kind, tc.x, tc.y, tc.sources)
			assertAppErrorCode(t, err, tc.wantCode)
		})
	}
	if testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes") != nodesBefore ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes") != canvasBefore ||
		testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM node_references") != refsBefore ||
		len(recorder.Snapshot()) != 0 {
		t.Fatalf("rejected calls mutated state or published events: nodes=%d/%d canvas=%d/%d refs=%d/%d events=%#v",
			testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM nodes"), nodesBefore,
			testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM canvas_nodes"), canvasBefore,
			testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM node_references"), refsBefore,
			recorder.Snapshot())
	}
}
