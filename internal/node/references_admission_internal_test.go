package node

// 本文件仅覆盖参考准入核心对合成角色规则的判定
// 内置预设当前不含 ExclusiveWith 规则与显式 0 上限，这两类边界只能在此构造 InputMode

import (
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
)

func TestBuildDraftReferenceAdmissionHonorsExplicitZeroLimit(test *testing.T) {
	mode := generation.InputMode{
		ID: "zero-limit",
		Roles: map[string][]string{
			"reference": {"image"},
		},
		RoleRules: map[string]generation.RoleRule{
			"reference": {Kinds: []string{"image"}},
		},
		Limits: map[string]int{"image": 0},
	}
	admission := buildDraftReferenceAdmission(mode, nil)
	imageAdmission := admission.Kinds["image"]
	if !admission.Ready || !imageAdmission.Accepted || !imageAdmission.HasLimit ||
		imageAdmission.Limit != 0 {
		test.Fatalf("zero image admission = %#v", imageAdmission)
	}
	result := evaluateReferenceAdmission(admission, "image", 0)
	if result.Allowed || result.Reason != "该输入模式最多支持 0 个图片参考" {
		test.Fatalf("zero limit result = %#v", result)
	}
	result = evaluateReferenceAdmission(admission, "image", -3)
	if result.Allowed || result.Reason != "该输入模式最多支持 0 个图片参考" {
		test.Fatalf("negative reserved zero limit result = %#v", result)
	}
}

func TestApplyDedicatedImageRoleOrderDistinguishesAbsentAndZeroLimit(test *testing.T) {
	mode := generation.InputMode{
		ID: "first-last-frame",
		Roles: map[string][]string{
			"first_frame": {"image"},
			"last_frame":  {"image"},
		},
	}
	references := []ReferenceSlot{
		{Kind: "independent_asset", AssetID: "first"},
		{Kind: "independent_asset", AssetID: "second"},
	}
	kinds := []string{"image", "image"}

	unlimited := applyDedicatedImageRoleOrder(references, kinds, mode)
	if unlimited[0].Role != "first_frame" || unlimited[1].Role != "last_frame" {
		test.Fatalf("absent image limit roles = (%q, %q), want (first_frame, last_frame)",
			unlimited[0].Role, unlimited[1].Role)
	}

	mode.Limits = map[string]int{"image": 0}
	zeroLimit := applyDedicatedImageRoleOrder(references, kinds, mode)
	if zeroLimit[0].Role != "reference" || zeroLimit[1].Role != "reference" {
		test.Fatalf("explicit zero image limit roles = (%q, %q), want (reference, reference)",
			zeroLimit[0].Role, zeroLimit[1].Role)
	}
}

func TestEvaluateReferenceAdmissionHonorsBidirectionalExclusiveWith(test *testing.T) {
	alphaRulesBeta := generation.InputMode{
		ID: "alpha-excludes-beta",
		Roles: map[string][]string{
			"alpha": {"image"},
			"beta":  {"image"},
		},
		RoleRules: map[string]generation.RoleRule{
			"alpha": {Kinds: []string{"image"}, Max: 1, ExclusiveWith: []string{"beta"}},
			"beta":  {Kinds: []string{"image"}, Max: 1},
		},
		Limits: map[string]int{"image": 4},
	}
	admission := buildDraftReferenceAdmission(alphaRulesBeta, []generation.Input{{Kind: "image", Role: "alpha"}})
	imageAdmission := admission.Kinds["image"]
	if imageAdmission.RoleAvailable || imageAdmission.DefaultRole != "" {
		test.Fatalf("alpha exclusive image admission = %#v", imageAdmission)
	}
	if result := evaluateReferenceAdmission(admission, "image", 0); result.Allowed ||
		result.Reason != "没有可用的参考角色" {
		test.Fatalf("alpha exclusive result = %#v", result)
	}

	betaRulesAlpha := generation.InputMode{
		ID: "beta-excludes-alpha",
		Roles: map[string][]string{
			"alpha": {"image"},
			"beta":  {"image"},
		},
		RoleRules: map[string]generation.RoleRule{
			"alpha": {Kinds: []string{"image"}, Max: 1},
			"beta":  {Kinds: []string{"image"}, Max: 1, ExclusiveWith: []string{"alpha"}},
		},
		Limits: map[string]int{"image": 4},
	}
	admission = buildDraftReferenceAdmission(betaRulesAlpha, []generation.Input{{Kind: "image", Role: "beta"}})
	imageAdmission = admission.Kinds["image"]
	if imageAdmission.RoleAvailable || imageAdmission.DefaultRole != "" {
		test.Fatalf("beta exclusive image admission = %#v", imageAdmission)
	}
	if result := evaluateReferenceAdmission(admission, "image", 0); result.Allowed ||
		result.Reason != "没有可用的参考角色" {
		test.Fatalf("beta exclusive result = %#v", result)
	}
}

func TestDraftRoleCompatiblePreservesCallerRuleKindsSemantics(test *testing.T) {
	mode := generation.InputMode{
		ID: "empty-rule-kinds",
		Roles: map[string][]string{
			"reference": {"image"},
		},
		RoleRules: map[string]generation.RoleRule{
			"reference": {Kinds: nil, Max: 4},
		},
		Limits: map[string]int{"image": 4},
	}
	if canAssignDraftRole("reference", "image", mode, map[string]int{}) {
		test.Fatal("canAssignDraftRole should reject role rule with empty Kinds")
	}
	roleKnown, kindCompatible := draftRoleCompatible("reference", "image", mode, false)
	if !roleKnown || !kindCompatible {
		test.Fatalf("draftRoleCompatible(enforceRuleKinds=false) = (%v, %v), want (true, true)", roleKnown, kindCompatible)
	}
}
