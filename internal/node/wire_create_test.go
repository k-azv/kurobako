package node_test

// 本文件经公开入口 PrepareNewNodeWithReferencesStatements 验证合成 Schema 规则
// （多必填角色联合分配、ExclusiveWith 互斥、显式 0 上限、MaxTotalMedia 与第 2/3 级回退）；
// 真实内置模型矩阵在 internal/project 集成测试验证

import (
	"context"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
)

type wireCreateTestProtocol struct {
	caps generation.Capabilities
}

func (p wireCreateTestProtocol) Spec() generation.MediaProtocolSpec {
	return generation.MediaProtocolSpec{
		Namespace:          "wirecreate",
		NamespaceName:      "Wire Create Test",
		ProtocolID:         "synthetic-video",
		DisplayName:        "Synthetic Video",
		NodeKind:           generation.NodeKindVideo,
		CommonCapabilities: p.caps,
	}
}

func (wireCreateTestProtocol) Submit(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
	return generation.SubmitOutcome{}, nil
}

func newWireCreateCatalog(t *testing.T, caps generation.Capabilities) (*generation.Service, generation.ProviderSummary) {
	t.Helper()
	catalog := generation.New(nil, nil, t.TempDir())
	reg := catalog.Registry()
	if err := reg.RegisterMediaProtocol(wireCreateTestProtocol{caps: caps}); err != nil {
		t.Fatal(err)
	}
	if err := reg.RegisterBuiltinMediaModel(generation.BuiltinMediaModel{
		Namespace:       "wirecreate",
		NamespaceName:   "Wire Create Test",
		ModelID:         "synthetic-model",
		DisplayName:     "Synthetic Model",
		NodeKind:        generation.NodeKindVideo,
		ProtocolBinding: "protocol/wirecreate/synthetic-video",
		Capabilities:    caps,
	}); err != nil {
		t.Fatal(err)
	}
	if err := reg.RegisterPreset(generation.Preset{
		ID:                 "wirecreate-preset",
		Name:               "Wire Create Preset",
		DefaultBaseURL:     "http://127.0.0.1:9/v1",
		SupportedNodeKinds: []string{generation.NodeKindVideo},
		BuiltinModels: []generation.PresetBuiltinModel{{
			ModelID:  "synthetic-model",
			NodeKind: generation.NodeKindVideo,
			Binding:  "model/wirecreate/synthetic-model",
		}},
	}); err != nil {
		t.Fatal(err)
	}
	if err := reg.Freeze(); err != nil {
		t.Fatal(err)
	}
	if err := catalog.LoadProviders(); err != nil {
		t.Fatal(err)
	}
	provider, err := catalog.CreateProvider(context.Background(), generation.CreateProviderInput{
		Name:     "Wire Create Account",
		PresetID: "wirecreate-preset",
		APIKey:   "wire-create-key",
		Models: []generation.ProviderModelInput{{
			ModelID:  "synthetic-model",
			NodeKind: generation.NodeKindVideo,
			Source:   generation.ModelSourceBuiltin,
			Enabled:  true,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return catalog, provider
}

func TestPrepareNewNodeWithReferencesSelectsCompatibleInputMode(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name        string
		caps        generation.Capabilities
		sourceTypes []string
		want        string
	}{
		{
			name:        "empty_modes_returns_empty",
			caps:        generation.Capabilities{},
			sourceTypes: []string{"image"},
			want:        "",
		},
		{
			name: "joint_required_roles_need_distinct_inputs",
			caps: generation.Capabilities{
				Modes: []generation.ModeSpec{
					{
						ID:    "dual-required",
						Roles: map[string][]string{"first_frame": {"image"}, "last_frame": {"image"}, "reference": {"text"}},
						RoleRules: map[string]generation.RoleRule{
							"first_frame": {Kinds: []string{"image"}, Min: 1, Max: 1},
							"last_frame":  {Kinds: []string{"image"}, Min: 1, Max: 1},
						},
						Limits: map[string]int{"image": 2},
					},
					{
						ID:    "single-required",
						Roles: map[string][]string{"first_frame": {"image"}, "reference": {"text"}},
						RoleRules: map[string]generation.RoleRule{
							"first_frame": {Kinds: []string{"image"}, Min: 1, Max: 1},
						},
						Limits: map[string]int{"image": 1},
					},
				},
			},
			sourceTypes: []string{"image"},
			want:        "single-required",
		},
		{
			name: "overlapping_required_roles_use_backtracking_assignment",
			caps: generation.Capabilities{
				Modes: []generation.ModeSpec{
					{
						ID:    "mixed-required",
						Roles: map[string][]string{"visual": {"image", "video"}, "frame": {"image"}},
						RoleRules: map[string]generation.RoleRule{
							"visual": {Kinds: []string{"image", "video"}, Min: 1, Max: 1},
							"frame":  {Kinds: []string{"image"}, Min: 1, Max: 1},
						},
					},
					{
						ID:    "fallback",
						Roles: map[string][]string{"reference": {"image", "video"}},
					},
				},
			},
			sourceTypes: []string{"image", "video"},
			want:        "mixed-required",
		},
		{
			name: "mutually_exclusive_required_roles_fail_tier1",
			caps: generation.Capabilities{
				Modes: []generation.ModeSpec{
					{
						ID:    "impossible-exclusive",
						Roles: map[string][]string{"alpha": {"image"}, "beta": {"image"}},
						RoleRules: map[string]generation.RoleRule{
							"alpha": {Kinds: []string{"image"}, Min: 1, Max: 1, ExclusiveWith: []string{"beta"}},
							"beta":  {Kinds: []string{"image"}, Min: 1, Max: 1},
						},
					},
					{
						ID:    "valid-mode",
						Roles: map[string][]string{"reference": {"image"}},
					},
				},
			},
			sourceTypes: []string{"image", "image"},
			want:        "valid-mode",
		},
		{
			name: "zero_limit_and_total_media_cap_fail_tier1",
			caps: generation.Capabilities{
				Modes: []generation.ModeSpec{
					{
						ID:     "zero-limit",
						Roles:  map[string][]string{"reference": {"image"}},
						Limits: map[string]int{"image": 0},
					},
					{
						ID:            "media-cap-1",
						Roles:         map[string][]string{"reference": {"image", "audio"}},
						MaxTotalMedia: 1,
					},
					{
						ID:            "media-cap-2",
						Roles:         map[string][]string{"reference": {"image", "audio"}},
						MaxTotalMedia: 2,
					},
				},
			},
			sourceTypes: []string{"image", "audio"},
			want:        "media-cap-2",
		},
		{
			name: "tier1_respects_rule_kinds_intersection",
			caps: generation.Capabilities{
				Modes: []generation.ModeSpec{
					{
						ID:        "empty-rule-kinds",
						Roles:     map[string][]string{"reference": {"image"}},
						RoleRules: map[string]generation.RoleRule{"reference": {Kinds: nil, Min: 1}},
					},
					{
						ID:        "accepts-image",
						Roles:     map[string][]string{"reference": {"image"}},
						RoleRules: map[string]generation.RoleRule{"reference": {Kinds: []string{"image"}, Min: 1}},
					},
				},
			},
			sourceTypes: []string{"image"},
			want:        "accepts-image",
		},
		{
			name: "tier1_rejects_required_role_missing_from_roles_or_exceeding_max",
			caps: generation.Capabilities{
				Modes: []generation.ModeSpec{
					{
						ID:        "missing-role",
						Roles:     map[string][]string{"reference": {"image"}},
						RoleRules: map[string]generation.RoleRule{"ghost": {Kinds: []string{"image"}, Min: 1}},
					},
					{
						ID:        "min_gt_max",
						Roles:     map[string][]string{"reference": {"image"}},
						RoleRules: map[string]generation.RoleRule{"reference": {Kinds: []string{"image"}, Min: 2, Max: 1}},
					},
					{
						ID:    "ok",
						Roles: map[string][]string{"reference": {"image"}},
					},
				},
			},
			sourceTypes: []string{"image", "image"},
			want:        "ok",
		},
		{
			name: "tier2a_prefers_full_source_type_coverage_ignoring_limits",
			caps: generation.Capabilities{
				Modes: []generation.ModeSpec{
					{
						ID:    "image-only",
						Roles: map[string][]string{"reference": {"image"}},
					},
					{
						ID:     "image-and-text-capped",
						Roles:  map[string][]string{"reference": {"image", "text"}},
						Limits: map[string]int{"image": 1},
					},
				},
			},
			sourceTypes: []string{"image", "image", "text"},
			want:        "image-and-text-capped",
		},
		{
			name: "tier2b_falls_back_to_any_accepted_media_type_ignoring_text",
			caps: generation.Capabilities{
				Modes: []generation.ModeSpec{
					{
						ID:    "text-only",
						Roles: map[string][]string{"reference": {"text"}},
					},
					{
						ID:    "accepts-audio",
						Roles: map[string][]string{"reference": {"audio"}},
					},
				},
			},
			sourceTypes: []string{"text", "video", "audio"},
			want:        "accepts-audio",
		},
		{
			name: "tier3_falls_back_to_first_mode_when_nothing_matches",
			caps: generation.Capabilities{
				Modes: []generation.ModeSpec{
					{
						ID:    "first-default",
						Roles: map[string][]string{"reference": {"text"}},
					},
					{
						ID:    "second-image",
						Roles: map[string][]string{"reference": {"image"}},
					},
				},
			},
			sourceTypes: []string{"video"},
			want:        "first-default",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			catalog, provider := newWireCreateCatalog(t, tc.caps)
			store, _, _, nodes, _ := newTestNodeStoreWithCatalog(t, catalog)

			sourceIDs := make([]string, 0, len(tc.sourceTypes))
			for _, sourceType := range tc.sourceTypes {
				created, err := nodes.CreateNodeForTest(ctx, "project", sourceType)
				if err != nil {
					t.Fatal(err)
				}
				sourceIDs = append(sourceIDs, created.ID)
			}

			var prepared node.PreparedWiredNode
			if err := store.WithWrite(ctx, func(ctx context.Context) error {
				var err error
				prepared, err = nodes.PrepareNewNodeWithReferencesStatements(ctx, "project", generation.NodeKindVideo, sourceIDs)
				return err
			}); err != nil {
				t.Fatalf("PrepareNewNodeWithReferencesStatements(%v) error = %v", tc.sourceTypes, err)
			}
			if prepared.Node.Config == nil {
				t.Fatalf("prepared node config is nil")
			}
			if prepared.Node.Config.ProviderID != provider.ID || prepared.Node.Config.ModelID != "synthetic-model" {
				t.Fatalf("resolved model = (%q, %q), want (%q, %q)",
					prepared.Node.Config.ProviderID, prepared.Node.Config.ModelID, provider.ID, "synthetic-model")
			}
			if got := prepared.Node.Config.InputMode; got != tc.want {
				t.Fatalf("InputMode(%v) = %q, want %q", tc.sourceTypes, got, tc.want)
			}
		})
	}
}
