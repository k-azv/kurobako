package node

// 本文件仅覆盖参考准入与重映射对合成角色规则的判定，内置预设不含 ExclusiveWith 与显式 0 上限

import (
	"reflect"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
)

func evaluateReferenceAdmission(admission ConfigReferenceAdmission, kind string, reservedKinds map[string]int) ConfigReferenceAdmissionResult {
	result, _ := evaluateReferenceAdmissionResult(admission, kind, reservedKinds)
	return result
}

func TestReferenceAdmissionSyntheticRules(t *testing.T) {
	t.Parallel()
	t.Run("explicit_zero_limit", func(t *testing.T) {
		t.Parallel()
		mode := generation.ModeSpec{
			ID:        "zero-limit",
			Roles:     map[string][]string{"reference": {"image"}},
			RoleRules: map[string]generation.RoleRule{"reference": {Kinds: []string{"image"}}},
			Limits:    map[string]int{"image": 0},
		}
		admission := buildConfigReferenceAdmission(mode, nil)
		img := admission.Kinds["image"]
		if !admission.Ready || !img.Accepted || !img.HasLimit || img.Limit != 0 {
			t.Fatalf("zero image admission = %#v", img)
		}
		for _, reserved := range []int{0, -3} {
			res := evaluateReferenceAdmission(admission, "image", map[string]int{"image": reserved})
			if res.Allowed || res.ReasonCode != "kind_limit_reached" ||
				res.ReasonParams["limit"] != "0" || res.ReasonParams["kind"] != "image" {
				t.Fatalf("reserved=%d result = %#v", reserved, res)
			}
		}
	})

	t.Run("dedicated_image_order_absent_vs_zero_limit", func(t *testing.T) {
		t.Parallel()
		mode := generation.ModeSpec{
			ID:    "first-last-frame",
			Roles: map[string][]string{"first_frame": {"image"}, "last_frame": {"image"}},
		}
		refs := []ReferenceSlot{
			{Kind: "independent_asset", AssetID: "first"},
			{Kind: "independent_asset", AssetID: "second"},
		}
		kinds := []string{"image", "image"}
		unlimited := applyDedicatedImageRoleOrder(refs, kinds, mode)
		if unlimited[0].Role != "first_frame" || unlimited[1].Role != "last_frame" {
			t.Fatalf("absent limit roles = (%q, %q)", unlimited[0].Role, unlimited[1].Role)
		}
		mode.Limits = map[string]int{"image": 0}
		zero := applyDedicatedImageRoleOrder(refs, kinds, mode)
		if zero[0].Role != "reference" || zero[1].Role != "reference" {
			t.Fatalf("zero limit roles = (%q, %q)", zero[0].Role, zero[1].Role)
		}
	})

	t.Run("bidirectional_exclusive_with", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name      string
			usedRole  string
			ruleAlpha generation.RoleRule
			ruleBeta  generation.RoleRule
		}{
			{
				name: "alpha_excludes_beta", usedRole: "alpha",
				ruleAlpha: generation.RoleRule{Kinds: []string{"image"}, Max: 1, ExclusiveWith: []string{"beta"}},
				ruleBeta:  generation.RoleRule{Kinds: []string{"image"}, Max: 1},
			},
			{
				name: "beta_excludes_alpha", usedRole: "beta",
				ruleAlpha: generation.RoleRule{Kinds: []string{"image"}, Max: 1},
				ruleBeta:  generation.RoleRule{Kinds: []string{"image"}, Max: 1, ExclusiveWith: []string{"alpha"}},
			},
		} {
			mode := generation.ModeSpec{
				ID:        tc.name,
				Roles:     map[string][]string{"alpha": {"image"}, "beta": {"image"}},
				RoleRules: map[string]generation.RoleRule{"alpha": tc.ruleAlpha, "beta": tc.ruleBeta},
				Limits:    map[string]int{"image": 4},
			}
			admission := buildConfigReferenceAdmission(mode, []generation.Input{{Kind: "image", Role: tc.usedRole}})
			img := admission.Kinds["image"]
			if img.RoleAvailable || img.DefaultRole != "" {
				t.Fatalf("%s image admission = %#v", tc.name, img)
			}
			if res := evaluateReferenceAdmission(admission, "image", nil); res.Allowed || res.ReasonCode != "no_available_role" || len(res.ReasonParams) != 0 {
				t.Fatalf("%s result = %#v", tc.name, res)
			}
		}
	})

	t.Run("empty_rule_kinds_semantics", func(t *testing.T) {
		t.Parallel()
		mode := generation.ModeSpec{
			ID:        "empty-rule-kinds",
			Roles:     map[string][]string{"reference": {"image"}},
			RoleRules: map[string]generation.RoleRule{"reference": {Kinds: nil, Max: 4}},
			Limits:    map[string]int{"image": 4},
		}
		if canAssignConfigRole("reference", "image", mode, map[string]int{}) {
			t.Fatal("canAssignConfigRole should reject role rule with empty Kinds")
		}
		roleKnown, kindOK := configRoleCompatible("reference", "image", mode, false)
		if !roleKnown || !kindOK {
			t.Fatalf("configRoleCompatible = (%v, %v), want (true, true)", roleKnown, kindOK)
		}
	})
}

func TestRemapReferencesForModeSyntheticRules(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		mode generation.ModeSpec
		refs []ReferenceSlot
		want []string
	}{
		{
			name: "exclusive_roles",
			mode: generation.ModeSpec{
				ID:    "exclusive",
				Roles: map[string][]string{"alpha": {"image"}, "beta": {"image"}, "gamma": {"image"}, "reference": {"text", "image"}},
				RoleRules: map[string]generation.RoleRule{
					"alpha": {Kinds: []string{"image"}, Max: 1, ExclusiveWith: []string{"beta"}},
					"beta":  {Kinds: []string{"image"}, Min: 1, Max: 1, ExclusiveWith: []string{"alpha"}},
					"gamma": {Kinds: []string{"image"}, Max: 1},
				},
				Limits: map[string]int{"image": 3},
			},
			refs: []ReferenceSlot{
				{Kind: "independent_asset", AssetID: "alpha-1", Role: "alpha"},
				{Kind: "independent_asset", AssetID: "alpha-2", Role: "alpha"},
			},
			want: []string{"alpha", "gamma"},
		},
		{
			name: "required_roles_first",
			mode: generation.ModeSpec{
				ID:    "required-first",
				Roles: map[string][]string{"alpha": {"image"}, "beta": {"image"}, "reference": {"text", "image"}},
				RoleRules: map[string]generation.RoleRule{
					"alpha": {Kinds: []string{"image"}, Max: 1},
					"beta":  {Kinds: []string{"image"}, Min: 1, Max: 1},
				},
				Limits: map[string]int{"image": 2},
			},
			refs: []ReferenceSlot{
				{Kind: "independent_asset", AssetID: "image-1"},
				{Kind: "independent_asset", AssetID: "image-2"},
			},
			want: []string{"beta", "alpha"},
		},
		{
			name: "keeps_role_when_none_fits",
			mode: generation.ModeSpec{
				ID:    "hero-only",
				Roles: map[string][]string{"hero": {"image"}, "reference": {"text", "image"}},
				RoleRules: map[string]generation.RoleRule{
					"hero":      {Kinds: []string{"image"}, Min: 1, Max: 1},
					"reference": {Kinds: []string{"text"}},
				},
				Limits: map[string]int{"image": 1},
			},
			refs: []ReferenceSlot{
				{Kind: "independent_asset", AssetID: "hero-1", Role: "hero"},
				{Kind: "independent_asset", AssetID: "image-2", Role: "custom"},
			},
			want: []string{"hero", "custom"},
		},
	}
	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			remapped := remapReferencesForMode(tc.refs, []string{"image", "image"}, tc.mode)
			got := make([]string, len(remapped))
			for i, r := range remapped {
				got[i] = r.Role
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("roles = %#v, want %#v", got, tc.want)
			}
		})
	}
}
