package node

// 本文件仅覆盖 selectCompatibleInputMode 对合成 Schema 规则（多必填角色联合分配、
// ExclusiveWith 互斥、显式 0 上限与第 2/3 级回退）的判定；真实内置模型矩阵在 internal/project 集成测试验证

import (
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
)

func TestSelectCompatibleInputModeSyntheticRules(t *testing.T) {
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
			if got := selectCompatibleInputMode(tc.caps, tc.sourceTypes); got != tc.want {
				t.Fatalf("selectCompatibleInputMode(%v) = %q, want %q", tc.sourceTypes, got, tc.want)
			}
		})
	}
}
