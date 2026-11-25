package node

// 本文件仅覆盖 remapReferencesForMode 对合成角色规则的分配行为
// 内置预设当前不含 ExclusiveWith 规则，互斥与最小角色优先用例只能在此构造 InputMode

import (
	"reflect"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
)

func remappedRoles(references []ReferenceSlot) []string {
	roles := make([]string, len(references))
	for index, reference := range references {
		roles[index] = reference.Role
	}
	return roles
}

func TestRemapReferencesForModeHonorsExclusiveRoles(test *testing.T) {
	mode := generation.InputMode{
		ID: "exclusive",
		Roles: map[string][]string{
			"alpha":     {"image"},
			"beta":      {"image"},
			"gamma":     {"image"},
			"reference": {"text", "image"},
		},
		RoleRules: map[string]generation.RoleRule{
			"alpha": {Kinds: []string{"image"}, Max: 1, ExclusiveWith: []string{"beta"}},
			"beta":  {Kinds: []string{"image"}, Min: 1, Max: 1, ExclusiveWith: []string{"alpha"}},
			"gamma": {Kinds: []string{"image"}, Max: 1},
		},
		Limits: map[string]int{"image": 3},
	}
	references := []ReferenceSlot{
		{Kind: "independent_asset", AssetID: "alpha-1", Role: "alpha"},
		{Kind: "independent_asset", AssetID: "alpha-2", Role: "alpha"},
	}

	remapped := remapReferencesForMode(references, []string{"image", "image"}, mode)
	if got, want := remappedRoles(remapped), []string{"alpha", "gamma"}; !reflect.DeepEqual(got, want) {
		test.Fatalf("roles = %#v, want %#v", got, want)
	}
}

func TestRemapReferencesForModeFillsRequiredRolesFirst(test *testing.T) {
	mode := generation.InputMode{
		ID: "required-first",
		Roles: map[string][]string{
			"alpha":     {"image"},
			"beta":      {"image"},
			"reference": {"text", "image"},
		},
		RoleRules: map[string]generation.RoleRule{
			"alpha": {Kinds: []string{"image"}, Max: 1},
			"beta":  {Kinds: []string{"image"}, Min: 1, Max: 1},
		},
		Limits: map[string]int{"image": 2},
	}
	references := []ReferenceSlot{
		{Kind: "independent_asset", AssetID: "image-1"},
		{Kind: "independent_asset", AssetID: "image-2"},
	}

	remapped := remapReferencesForMode(references, []string{"image", "image"}, mode)
	if got, want := remappedRoles(remapped), []string{"beta", "alpha"}; !reflect.DeepEqual(got, want) {
		test.Fatalf("roles = %#v, want %#v", got, want)
	}
}

func TestRemapReferencesForModeKeepsRoleWhenNoRoleFits(test *testing.T) {
	mode := generation.InputMode{
		ID: "hero-only",
		Roles: map[string][]string{
			"hero":      {"image"},
			"reference": {"text", "image"},
		},
		RoleRules: map[string]generation.RoleRule{
			"hero":      {Kinds: []string{"image"}, Min: 1, Max: 1},
			"reference": {Kinds: []string{"text"}},
		},
		Limits: map[string]int{"image": 1},
	}
	references := []ReferenceSlot{
		{Kind: "independent_asset", AssetID: "hero-1", Role: "hero"},
		{Kind: "independent_asset", AssetID: "image-2", Role: "custom"},
	}

	remapped := remapReferencesForMode(references, []string{"image", "image"}, mode)
	if got, want := remappedRoles(remapped), []string{"hero", "custom"}; !reflect.DeepEqual(got, want) {
		test.Fatalf("roles = %#v, want %#v", got, want)
	}
}
