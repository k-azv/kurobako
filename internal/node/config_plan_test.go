package node_test

import (
	"errors"
	"reflect"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func refAsset(id, role string, mimeType ...string) node.ReferenceSlot {
	slot := node.ReferenceSlot{Kind: "independent_asset", AssetID: id, Role: role}
	if len(mimeType) > 0 {
		slot.Media = &asset.MediaPreview{MIMEType: mimeType[0]}
	}
	return slot
}

func refWire(id, role string, mimeType ...string) node.ReferenceSlot {
	slot := node.ReferenceSlot{Kind: "node_reference", SourceNodeID: id, Role: role}
	if len(mimeType) > 0 {
		slot.Media = &asset.MediaPreview{MIMEType: mimeType[0]}
	}
	return slot
}

func mustPlanEdit(t *testing.T, f *configPlanFixture, nodeID string, req node.PlanNodeConfigEditRequest) node.NodeConfig {
	t.Helper()
	planned, err := f.nodes.PlanNodeConfigEdit(f.ctx, nodeID, req)
	if err != nil {
		t.Fatal(err)
	}
	return planned
}

func mustPlanSwitch(t *testing.T, f *configPlanFixture, nodeID string, config node.NodeConfig, modeID string, srcTypes map[string]string) node.NodeConfig {
	t.Helper()
	return mustPlanEdit(t, f, nodeID, node.PlanNodeConfigEditRequest{
		Operation: node.ConfigEditSwitchInputMode, Config: config, SourceTypes: srcTypes, TargetModeID: modeID,
	})
}

func mustPlanModel(t *testing.T, f *configPlanFixture, nodeID string, config node.NodeConfig, pid, mid, modeID string, srcTypes map[string]string) node.NodeConfig {
	t.Helper()
	return mustPlanEdit(t, f, nodeID, node.PlanNodeConfigEditRequest{
		Operation: node.ConfigEditSwitchModel, Config: config, SourceTypes: srcTypes,
		TargetModeID: modeID, ProviderID: pid, ModelID: mid,
	})
}

func assertPlannedRoles(t *testing.T, refs []node.ReferenceSlot, want []string) {
	t.Helper()
	got := make([]string, len(refs))
	for i, r := range refs {
		got[i] = r.Role
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("roles = %#v, want %#v", got, want)
	}
}

func assertPlannedIdentities(t *testing.T, refs []node.ReferenceSlot, want []string) {
	t.Helper()
	got := make([]string, len(refs))
	for i, r := range refs {
		if r.Kind == "node_reference" {
			got[i] = r.SourceNodeID
		} else {
			got[i] = r.AssetID
		}
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("identities = %#v, want %#v", got, want)
	}
}

// newDirtyConfig 构造带脏诊断与参数暂存的未保存配置，用于只读隔离测试
func newDirtyConfig(base node.NodeConfig, prompt, mode string, stash map[string]map[string]string, refs []node.ReferenceSlot) node.NodeConfig {
	base.InputMode, base.Prompt = mode, promptTokens(prompt)
	base.ProviderName = "输入服务商"
	base.ParamStash = stash
	base.References = refs
	base.Evaluated = node.EvaluatedNodeConfig{
		ModelStatus:  node.ModelStatusUnavailable,
		SubmitErrors: []generation.ValidationIssue{{Severity: "error", Code: "input_error", Field: "x"}},
		Warnings:     []generation.ValidationIssue{{Severity: "warning", Code: "input_warning", Field: "x"}},
	}
	return base
}

func withConfig(d node.NodeConfig, fn func(*node.NodeConfig)) node.NodeConfig {
	fn(&d)
	return d
}

func intPointer(v int) *int { return &v }

func assertPlanReadOnly(
	t *testing.T, f *configPlanFixture, nodeID string,
	buildReq func() node.PlanNodeConfigEditRequest,
	checkRes func(node.NodeConfig), mutateRes func(node.NodeConfig),
) node.NodeConfig {
	t.Helper()
	rowsBefore, _ := f.store.Query(f.ctx, "SELECT config,revision FROM node_config WHERE node_id=?", nodeID)
	configBefore, _ := f.nodes.GetNodeConfig(f.ctx, nodeID)
	rec := testkit.NewChangeRecorder(t, f.changes)
	req, expected := buildReq(), buildReq()
	res := mustPlanEdit(t, f, nodeID, req)
	rowsAfter, _ := f.store.Query(f.ctx, "SELECT config,revision FROM node_config WHERE node_id=?", nodeID)
	configAfter, _ := f.nodes.GetNodeConfig(f.ctx, nodeID)
	if !reflect.DeepEqual(req, expected) || len(rec.Snapshot()) != 0 ||
		!reflect.DeepEqual(rowsAfter, rowsBefore) || !reflect.DeepEqual(configAfter, configBefore) {
		t.Fatalf("read-only/immutability violated: changes=%d rows=%v/%v", len(rec.Snapshot()), rowsBefore, rowsAfter)
	}
	if checkRes != nil {
		checkRes(res)
	}
	if mutateRes != nil {
		mutateRes(res)
		if !reflect.DeepEqual(req, expected) {
			t.Fatalf("planned result aliases request:\n got = %#v\nwant = %#v", req, expected)
		}
	}
	return res
}

func TestPlanConfigSwitchInputMode(t *testing.T) {
	t.Parallel()

	t.Run("effective_config_without_persistence_and_immutable", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		target := f.createNode(t, "video")
		saved, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
		saved.Prompt = promptTokens("已保存配置")
		saved.Params["duration"], saved.Params["aspect_ratio"] = "8", "16:9"
		saved.ParamStash[node.ParamStashKey(saved.ProviderID, saved.ModelID)] = map[string]string{"duration": "10"}
		saved, _ = f.nodes.SaveNodeConfig(f.ctx, target.ID, saved)
		img1, img2 := f.importImage(t, "plan-first.png"), f.importImage(t, "plan-second.png")
		buildReq := func() node.PlanNodeConfigEditRequest {
			eff := newDirtyConfig(saved, "未保存提示词", saved.InputMode, map[string]map[string]string{
				node.ParamStashKey(saved.ProviderID, saved.ModelID): {"duration": "10"},
				"provider|other": {"voice_id": "保留"},
			}, []node.ReferenceSlot{
				{Kind: "independent_asset", AssetID: img1.ID, Role: "reference", Media: &asset.MediaPreview{Name: "待保存.png", MIMEType: "image/png"}},
				refAsset(img2.ID, "reference"),
			})
			eff.Params = map[string]string{"duration": "10", "resolution": saved.Params["resolution"], "aspect_ratio": "16:9"}
			return node.PlanNodeConfigEditRequest{Operation: node.ConfigEditSwitchInputMode, Config: eff, TargetModeID: "first-last-frame"}
		}
		assertPlanReadOnly(t, f, target.ID, buildReq, func(p node.NodeConfig) {
			if p.InputMode != "first-last-frame" || p.Revision != saved.Revision || p.ExpectedRevision != saved.ExpectedRevision ||
				promptText(p.Prompt) != "未保存提示词" || p.Params["duration"] != "10" || p.Params["aspect_ratio"] != "16:9" ||
				p.ParamStash["provider|other"]["voice_id"] != "保留" || p.Evaluated.ModelStatus != node.ModelStatusAvailable ||
				p.ProviderName != "MiniMax 测试账号" || len(p.Evaluated.SubmitErrors) != 0 || len(p.Evaluated.Warnings) != 0 ||
				p.References[0].Media == nil || p.References[0].Media.Name != "待保存.png" {
				t.Fatalf("planned = %#v", p)
			}
			assertPlannedRoles(t, p.References, []string{"first_frame", "last_frame"})
		}, func(p node.NodeConfig) {
			p.Params["duration"], p.ParamStash["provider|other"]["voice_id"] = "15", "15"
			p.References[0].Role, p.References[0].Media.Name = "last_frame", "改写.png"
			p.Evaluated.SubmitErrors = append(p.Evaluated.SubmitErrors, generation.ValidationIssue{Severity: "error", Code: "plan_error", Field: "x"})
			p.Evaluated.Warnings = append(p.Evaluated.Warnings, generation.ValidationIssue{Severity: "warning", Code: "plan_warning", Field: "x"})
		})
	})

	t.Run("reference_kind_priority", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		target, wiredText, unwiredText := f.createNode(t, "video"), f.createNode(t, "text"), f.createNode(t, "text")
		base := f.saveConfigReferences(t, target.ID, []node.ReferenceSlot{refWire(wiredText.ID, "reference")})
		img := f.importImage(t, "priority.png")
		for _, tc := range []struct {
			name, wantRole string
			slot           node.ReferenceSlot
			sourceTypes    map[string]string
		}{
			{"media_overrides_all", "first_frame", refWire(wiredText.ID, "reference", "image/png"), map[string]string{wiredText.ID: "text"}},
			{"source_map_overrides_wire", "first_frame", refWire(wiredText.ID, "reference"), map[string]string{wiredText.ID: "image"}},
			{"wire_supplies_text", "reference", refWire(wiredText.ID, "reference"), nil},
			{"node_table_supplies_text", "reference", refWire(unwiredText.ID, "reference"), nil},
			{"video_media_overrides_image", "reference", refAsset(img.ID, "reference", "video/mp4"), nil},
			{"audio_media_stays_non_image", "reference", refAsset(img.ID, "reference", "audio/wav"), nil},
			{"asset_id_supplies_image", "first_frame", refAsset(img.ID, "reference"), nil},
			{"missing_asset_fallback_image", "first_frame", refAsset("missing-asset", "reference"), nil},
		} {
			t.Run(tc.name, func(t *testing.T) {
				d := base
				d.References = []node.ReferenceSlot{tc.slot}
				assertPlannedRoles(t, mustPlanSwitch(t, f, target.ID, d, "first-last-frame", tc.sourceTypes).References, []string{tc.wantRole})
			})
		}
	})

	t.Run("preset_remap_and_stable_order", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		target := f.createNode(t, "video")
		t1, t2, imgNode := f.createNode(t, "text"), f.createNode(t, "text"), f.createNode(t, "image")
		i1, i2, i3, i4 := f.importImage(t, "1.png"), f.importImage(t, "2.png"), f.importImage(t, "3.png"), f.importImage(t, "4.png")
		refs := []node.ReferenceSlot{
			refAsset(i1.ID, "last_frame"), refWire(t1.ID, "reference"), refAsset(i2.ID, "first_frame"),
			refWire(imgNode.ID, "reference"), refAsset(i3.ID, "reference"), refWire(t2.ID, "reference"), refAsset(i4.ID, "reference"),
		}
		base := f.saveConfigReferences(t, target.ID, refs)
		ids := []string{i1.ID, t1.ID, i2.ID, imgNode.ID, i3.ID, t2.ID, i4.ID}
		revIDs := []string{i4.ID, t2.ID, i3.ID, imgNode.ID, i2.ID, t1.ID, i1.ID}

		for _, tc := range []struct {
			mode        string
			rev         bool
			roles, want []string
		}{
			{"first-frame", false, []string{"first_frame", "reference", "reference", "reference", "reference", "reference", "reference"}, ids},
			{"first-last-frame", false, []string{"first_frame", "reference", "last_frame", "reference", "reference", "reference", "reference"}, ids},
			{"first-last-frame", true, []string{"first_frame", "reference", "last_frame", "reference", "reference", "reference", "reference"}, revIDs},
			{"omni-reference", false, []string{"reference", "reference", "reference", "reference", "reference", "reference", "reference"}, ids},
			{"text-to-video", false, []string{"last_frame", "reference", "first_frame", "reference", "reference", "reference", "reference"}, ids},
		} {
			d := base
			if tc.rev {
				d.References = []node.ReferenceSlot{refs[6], refs[5], refs[4], refs[3], refs[2], refs[1], refs[0]}
			}
			p := mustPlanSwitch(t, f, target.ID, d, tc.mode, nil)
			assertPlannedRoles(t, p.References, tc.roles)
			assertPlannedIdentities(t, p.References, tc.want)
		}
	})

	t.Run("image_modes_ordered_view_and_diagnostics", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		imgTarget, textSrc := f.createNode(t, "image"), f.createNode(t, "text")
		imgAsset := f.importImage(t, "img-mode.png")
		imgBase := f.saveConfigReferences(t, imgTarget.ID, []node.ReferenceSlot{refAsset(imgAsset.ID, "reference"), refWire(textSrc.ID, "reference")})
		p := mustPlanSwitch(t, f, imgTarget.ID, imgBase, "reference", nil)
		if hasConfigIssue(p.Evaluated.SubmitErrors, "input_kind_incompatible") || hasConfigIssue(p.Evaluated.SubmitErrors, "role_required") {
			t.Fatalf("reference errors = %#v", p.Evaluated.SubmitErrors)
		}
		if p = mustPlanSwitch(t, f, imgTarget.ID, p, "text-to-image", nil); len(p.Evaluated.SubmitErrors) == 0 {
			t.Fatal("text-to-image missing diagnostics")
		}
		if p = mustPlanSwitch(t, f, imgTarget.ID, p, "reference", nil); hasConfigIssue(p.Evaluated.SubmitErrors, "input_kind_incompatible") || hasConfigIssue(p.Evaluated.SubmitErrors, "role_required") {
			t.Fatalf("restored errors = %#v", p.Evaluated.SubmitErrors)
		}

		vidTarget := f.createNode(t, "video")
		vidBase, _ := f.nodes.GetNodeConfig(f.ctx, vidTarget.ID)
		vidBase.References = []node.ReferenceSlot{refAsset(imgAsset.ID, "reference", "image/png")}
		fl := mustPlanSwitch(t, f, vidTarget.ID, vidBase, "first-last-frame", nil)
		if !fl.OrderedImageMode {
			t.Fatalf("first-last-frame ordered = %#v", fl)
		}
		if omni := mustPlanSwitch(t, f, vidTarget.ID, fl, "omni-reference", nil); omni.OrderedImageMode {
			t.Fatalf("omni ordered = %#v", omni)
		}
		if miss := mustPlanSwitch(t, f, vidTarget.ID, vidBase, "missing-mode", nil); miss.InputMode != "missing-mode" || len(miss.Evaluated.SubmitErrors) == 0 {
			t.Fatalf("missing mode = %#v", miss)
		}
		emptyProv := mustPlanSwitch(t, f, vidTarget.ID, node.NodeConfig{
			ProviderName: "旧服务商",
			Params:       map[string]string{}, ParamStash: map[string]map[string]string{},
			References: []node.ReferenceSlot{refAsset("missing-asset", "reference")},
			Evaluated: node.EvaluatedNodeConfig{
				ModelStatus:  node.ModelStatusAvailable,
				SubmitErrors: []generation.ValidationIssue{{Severity: "error", Code: "old_error", Field: "x"}},
				Warnings:     []generation.ValidationIssue{{Severity: "warning", Code: "old_warning", Field: "x"}},
			},
		}, "first-last-frame", nil)
		if emptyProv.Evaluated.ModelStatus != node.ModelStatusUnavailable || emptyProv.ProviderName != "" ||
			!hasConfigIssue(emptyProv.Evaluated.SubmitErrors, "provider_required") || len(emptyProv.Evaluated.Warnings) != 0 {
			t.Fatalf("empty provider = %#v", emptyProv)
		}
		for _, op := range []string{"unsupported", node.ConfigEditSwitchInputMode} {
			if _, err := f.nodes.PlanNodeConfigEdit(f.ctx, "missing", node.PlanNodeConfigEditRequest{Operation: op}); err == nil {
				t.Fatalf("expected error for missing node op=%s", op)
			}
		}

		noCat := newConfigPlanFixtureWithCatalog(t, nil)
		ncTarget := noCat.createNode(t, "video")
		if np := mustPlanSwitch(t, noCat, ncTarget.ID, node.NodeConfig{
			ProviderID: "p", ProviderName: "old", ModelID: "m", OrderedImageMode: true,
			Params: map[string]string{}, ParamStash: map[string]map[string]string{}, References: []node.ReferenceSlot{},
			Evaluated: node.EvaluatedNodeConfig{
				ModelStatus:  node.ModelStatusAvailable,
				SubmitErrors: []generation.ValidationIssue{{Severity: "error", Code: "e", Field: "x"}},
				Warnings:     []generation.ValidationIssue{{Severity: "warning", Code: "w", Field: "x"}},
			},
		}, "first-frame", nil); np.Evaluated.ModelStatus != node.ModelStatusUnavailable || np.OrderedImageMode || len(np.Evaluated.SubmitErrors) != 0 || len(np.Evaluated.Warnings) != 0 {
			t.Fatalf("catalogless plan = %#v", np)
		}
		_ = f.catalog.DeleteProvider(f.ctx, vidBase.ProviderID)
		if rm := mustPlanEdit(t, f, vidTarget.ID, node.PlanNodeConfigEditRequest{Operation: node.ConfigEditRefreshView, Config: fl}); rm.Evaluated.ModelStatus != node.ModelStatusUnavailable ||
			rm.OrderedImageMode || !hasConfigIssue(rm.Evaluated.SubmitErrors, "provider_unavailable") {
			t.Fatalf("removed provider = %#v", rm)
		}
	})
}

func TestPlanConfigSwitchModelAndParams(t *testing.T) {
	t.Parallel()

	t.Run("isolates_dynamic_params_by_provider", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		target := f.createNode(t, "audio")
		providerState, _ := f.catalog.GetProvidersState(f.ctx)
		providers := providerState.Providers
		provA := providers[0]
		provB, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
			Name: "第二账号", PresetID: "minimax", SiteID: "cn", Models: allMiniMaxTestModels(),
		})
		if err != nil {
			t.Fatal(err)
		}
		mA := f.catalog.ResolveModelForNode(f.ctx, provA.ID, "speech-2.8-turbo", generation.NodeKindAudio)
		mB := f.catalog.ResolveModelForNode(f.ctx, provB.ID, "speech-2.8-turbo", generation.NodeKindAudio)
		textSrc := f.createNode(t, "text")
		config := node.NodeConfig{
			ProviderID: mA.ProviderID, ProviderName: mA.ProviderName,
			ModelID: mA.ModelID, InputMode: "tts", Prompt: promptTokens("保留提示词"),
			Params: generation.DefaultParamValues(mA.Capabilities, "tts"), ParamStash: map[string]map[string]string{},
			References: []node.ReferenceSlot{{Kind: "node_reference", SourceNodeID: textSrc.ID, AssetID: "text-asset", Role: "reference"}},
		}
		config.Params["voice_id"], config.Params["speed"] = "voice-a", "1.5"
		atB := mustPlanModel(t, f, target.ID, config, mB.ProviderID, mB.ModelID, "", nil)
		if atB.ProviderID != mB.ProviderID || atB.Params["voice_id"] != generation.DefaultParamValues(mB.Capabilities, "tts")["voice_id"] ||
			atB.Params["speed"] != "1.5" || atB.ParamStash[node.ParamStashKey(mA.ProviderID, mA.ModelID)]["voice_id"] != "voice-a" {
			t.Fatalf("atB = %#v", atB)
		}
		atB.Params["voice_id"], atB.Params["speed"] = "voice-b", "2"
		backA := mustPlanModel(t, f, target.ID, atB, mA.ProviderID, mA.ModelID, "", nil)
		if backA.Params["voice_id"] != "voice-a" || backA.Params["speed"] != "1.5" ||
			backA.ParamStash[node.ParamStashKey(mB.ProviderID, mB.ModelID)]["voice_id"] != "voice-b" ||
			backA.ParamStash[node.ParamStashKey(mB.ProviderID, mB.ModelID)]["speed"] != "2" {
			t.Fatalf("backA = %#v", backA)
		}
	})

	t.Run("preserves_disabled_params_and_mode_fallbacks", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		target := f.createNode(t, "video")
		base, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
		base.Prompt = promptTokens("保留提示词")
		ff := mustPlanModel(t, f, target.ID, base, base.ProviderID, "MiniMax-H3", "first-frame", nil)
		away := mustPlanModel(t, f, target.ID, ff, base.ProviderID, "MiniMax-Hailuo-02", "", nil)
		if _, ok := away.Params["aspect_ratio"]; ok || away.InputMode != "first-frame" || away.Params["duration"] != "6" {
			t.Fatalf("Hailuo = %#v", away)
		}
		ffBack := mustPlanModel(t, f, target.ID, away, base.ProviderID, "MiniMax-H3", "first-frame", nil)
		if _, ok := ffBack.Params["aspect_ratio"]; ok || ffBack.ParamStash[node.ParamStashKey(base.ProviderID, "MiniMax-H3")]["aspect_ratio"] != "16:9" {
			t.Fatalf("ffBack = %#v", ffBack)
		}
		if t2v := mustPlanModel(t, f, target.ID, ffBack, base.ProviderID, "MiniMax-H3", "text-to-video", nil); t2v.Params["aspect_ratio"] != "16:9" {
			t.Fatalf("restored t2v = %#v", t2v)
		}
		for _, tc := range []struct {
			name, cur, tgt, want string
		}{
			{"explicit", "text-to-video", "omni-reference", "omni-reference"},
			{"current_wins", "first-last-frame", "missing-mode", "first-last-frame"},
			{"catalog_first", "music", "missing-mode", "omni-reference"},
		} {
			d := base
			d.InputMode = tc.cur
			if p := mustPlanModel(t, f, target.ID, d, base.ProviderID, "MiniMax-H3", tc.tgt, nil); p.InputMode != tc.want {
				t.Fatalf("%s = %q, want %q", tc.name, p.InputMode, tc.want)
			}
		}
	})

	t.Run("remaps_references_and_reports_diagnostics", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		target, vidSrc, txtSrc := f.createNode(t, "video"), f.createNode(t, "video"), f.createNode(t, "text")
		img := f.importImage(t, "switch-model.png")
		refs := []node.ReferenceSlot{
			refAsset(img.ID, "reference"),
			{Kind: "node_reference", SourceNodeID: vidSrc.ID, AssetID: "v", Role: "reference"},
			{Kind: "node_reference", SourceNodeID: txtSrc.ID, AssetID: "t", Role: "reference"},
			refAsset(img.ID, "reference"), refAsset(img.ID, "reference"),
		}
		ids := []string{img.ID, vidSrc.ID, txtSrc.ID, img.ID, img.ID}
		base, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
		base.InputMode, base.Prompt, base.References = "omni-reference", promptTokens("保留提示词"), refs
		srcTypes := map[string]string{txtSrc.ID: "text"}

		h23 := mustPlanModel(t, f, target.ID, base, base.ProviderID, "MiniMax-Hailuo-2.3", "omni-reference", srcTypes)
		if h23.InputMode != "first-frame" || promptText(h23.Prompt) != "保留提示词" {
			t.Fatalf("Hailuo-2.3 = %#v", h23)
		}
		assertPlannedRoles(t, h23.References, []string{"first_frame", "reference", "reference", "reference", "reference"})
		assertPlannedIdentities(t, h23.References, ids)
		if !hasConfigIssueWithParams(h23.Evaluated.SubmitErrors, "input_kind_incompatible", map[string]string{"slot": "2", "kind": "video", "role": "reference"}) ||
			!hasConfigIssueWithParams(h23.Evaluated.SubmitErrors, "input_kind_incompatible", map[string]string{"slot": "4", "kind": "image", "role": "reference"}) {
			t.Fatalf("Hailuo-2.3 diagnostics = %#v", h23.Evaluated.SubmitErrors)
		}

		fl := mustPlanModel(t, f, target.ID, h23, base.ProviderID, "MiniMax-H3", "first-last-frame", srcTypes)
		assertPlannedRoles(t, fl.References, []string{"first_frame", "reference", "reference", "last_frame", "reference"})
		if !hasConfigIssueWithParams(fl.Evaluated.SubmitErrors, "input_kind_incompatible", map[string]string{"slot": "2", "kind": "video", "role": "reference"}) ||
			!hasConfigIssueWithParams(fl.Evaluated.SubmitErrors, "input_kind_incompatible", map[string]string{"slot": "5", "kind": "image", "role": "reference"}) {
			t.Fatalf("H3 fl diagnostics = %#v", fl.Evaluated.SubmitErrors)
		}
	})

	t.Run("resolution_errors_and_no_mutation", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		target, textTarget := f.createNode(t, "video"), f.createNode(t, "text")
		config, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
		noCat := newConfigPlanFixtureWithCatalog(t, nil)
		ncTarget := noCat.createNode(t, "video")

		for _, tc := range []struct {
			name     string
			fx       *configPlanFixture
			nid      string
			pid, mid string
			wantIs   error
			wantCode string
		}{
			{"missing_node", f, "missing", config.ProviderID, "MiniMax-H3", nil, "node_not_found"},
			{"missing_provider", f, target.ID, "missing-provider", "MiniMax-H3", generation.ErrProviderNotFound, "provider_unavailable_reselect"},
			{"missing_model", f, target.ID, config.ProviderID, "missing-model", generation.ErrModelNotFound, "model_unavailable_reselect"},
			{"kind_mismatch", f, textTarget.ID, config.ProviderID, "MiniMax-H3", generation.ErrModelNodeKind, "model_node_kind_mismatch"},
			{"catalogless", noCat, ncTarget.ID, "p", "MiniMax-H3", nil, "generation_service_unavailable"},
			{"catalogless_missing", noCat, "missing", "p", "MiniMax-H3", nil, "node_not_found"},
		} {
			_, err := tc.fx.nodes.PlanNodeConfigEdit(tc.fx.ctx, tc.nid, node.PlanNodeConfigEditRequest{
				Operation: node.ConfigEditSwitchModel, Config: config, ProviderID: tc.pid, ModelID: tc.mid,
			})
			if err == nil || (tc.wantIs != nil && !errors.Is(err, tc.wantIs)) {
				t.Fatalf("%s err = %v", tc.name, err)
			}
			if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != tc.wantCode {
				t.Fatalf("%s err = %v, want code %q", tc.name, err, tc.wantCode)
			}
		}

		saved, _ := f.nodes.SaveNodeConfig(f.ctx, target.ID, config)
		img := f.importImage(t, "switch-imm.png")
		stashKey := node.ParamStashKey(saved.ProviderID, saved.ModelID)
		buildReq := func() node.PlanNodeConfigEditRequest {
			d := newDirtyConfig(saved, "未保存", "text-to-video",
				map[string]map[string]string{stashKey: {"duration": "10"}},
				[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: img.ID, Role: "reference", Media: &asset.MediaPreview{Name: "输入.png", MIMEType: "image/png"}}})
			d.Params = map[string]string{"duration": "10", "resolution": "768P", "aspect_ratio": "16:9"}
			return node.PlanNodeConfigEditRequest{
				Operation: node.ConfigEditSwitchModel, Config: d,
				SourceTypes: map[string]string{"source": "text"}, TargetModeID: "first-frame",
				ProviderID: saved.ProviderID, ModelID: "MiniMax-Hailuo-02",
			}
		}
		assertPlanReadOnly(t, f, target.ID, buildReq, func(p node.NodeConfig) {
			if p.Revision != saved.Revision || p.ModelID != "MiniMax-Hailuo-02" || p.InputMode != "first-frame" {
				t.Fatalf("planned = %#v", p)
			}
		}, func(p node.NodeConfig) {
			p.Params["duration"], p.ParamStash[stashKey]["duration"] = "15", "15"
			p.References[0].Role, p.References[0].Media.Name = "last_frame", "改写.png"
			p.Evaluated.SubmitErrors = append(p.Evaluated.SubmitErrors, generation.ValidationIssue{Severity: "error", Code: "plan_error", Field: "x"})
			p.Evaluated.Warnings = append(p.Evaluated.Warnings, generation.ValidationIssue{Severity: "warning", Code: "plan_warning", Field: "x"})
		})
	})
}

func TestPlanConfigReferencesAndAdmission(t *testing.T) {
	t.Parallel()

	t.Run("reorder_references", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		target := f.createNode(t, "video")
		th, tm, tt := f.createNode(t, "text"), f.createNode(t, "text"), f.createNode(t, "text")
		vs, as := f.createNode(t, "video"), f.createNode(t, "audio")
		img := f.importImage(t, "reorder.png")
		config, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
		config.InputMode = "omni-reference"
		config.References = []node.ReferenceSlot{
			refWire(th.ID, "reference"), refAsset(img.ID, "reference"), refWire(vs.ID, "reference"),
			refWire(tm.ID, "reference"), refAsset(img.ID, "reference"), refWire(as.ID, "reference"), refWire(tt.ID, "reference"),
		}
		saved, _ := f.nodes.SaveNodeConfig(f.ctx, target.ID, config)
		roles := []string{"text_head", "image_first", "video_reference", "text_middle", "image_second", "audio_reference", "text_tail"}
		buildReq := func() node.PlanNodeConfigEditRequest {
			rd := saved
			rd.References = append([]node.ReferenceSlot(nil), saved.References...)
			for i, r := range roles {
				rd.References[i].Role = r
			}
			return node.PlanNodeConfigEditRequest{Operation: node.ConfigEditReorderReferences, Config: rd, FromSlotIndex: intPointer(1), ToSlotIndex: intPointer(5)}
		}
		assertPlanReadOnly(t, f, target.ID, buildReq, func(p node.NodeConfig) {
			assertPlannedRoles(t, p.References, []string{"text_head", "video_reference", "image_second", "text_middle", "audio_reference", "image_first", "text_tail"})
			assertPlannedIdentities(t, p.References, []string{th.ID, vs.ID, img.ID, tm.ID, as.ID, img.ID, tt.ID})
		}, func(p node.NodeConfig) { p.References[0].Role = "rewritten"; p.References[1].Media = nil })

		img1, img2 := f.importImage(t, "o1.png"), f.importImage(t, "o2.png")
		flConfig, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
		flConfig.InputMode = "first-last-frame"
		flConfig.References = []node.ReferenceSlot{
			refAsset(img1.ID, "first_frame"), refWire(vs.ID, "reference"), refAsset(img2.ID, "last_frame"), refWire(th.ID, "reference"),
		}
		flSaved, _ := f.nodes.SaveNodeConfig(f.ctx, target.ID, flConfig)
		flPlan := mustPlanEdit(t, f, target.ID, node.PlanNodeConfigEditRequest{
			Operation: node.ConfigEditReorderReferences, Config: flSaved, FromSlotIndex: intPointer(0), ToSlotIndex: intPointer(1),
		})
		assertPlannedRoles(t, flPlan.References, []string{"reference", "first_frame", "last_frame", "reference"})

		for _, tc := range []struct {
			name     string
			from, to *int
			wantCode string
		}{
			{"missing_from", nil, intPointer(1), "reference_slot_index_required"},
			{"missing_to", intPointer(1), nil, "reference_slot_index_required"},
			{"neg_from", intPointer(-1), intPointer(1), "reference_slot_out_of_range"},
			{"past_to", intPointer(1), intPointer(4), "reference_slot_out_of_range"},
			{"from_text", intPointer(3), intPointer(0), "text_reference_cannot_reorder"},
			{"to_text", intPointer(0), intPointer(3), "text_reference_cannot_reorder"},
		} {
			_, err := f.nodes.PlanNodeConfigEdit(f.ctx, target.ID, node.PlanNodeConfigEditRequest{
				Operation: node.ConfigEditReorderReferences, Config: flSaved, FromSlotIndex: tc.from, ToSlotIndex: tc.to,
			})
			if err == nil || appErrorCode(t, err).Code != tc.wantCode {
				t.Fatalf("%s err = %v, want code %q", tc.name, err, tc.wantCode)
			}
		}
	})

	t.Run("set_and_remove_role", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		target, txtSrc := f.createNode(t, "video"), f.createNode(t, "text")
		img1, img2 := f.importImage(t, "sr1.png"), f.importImage(t, "sr2.png")
		base, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
		base.InputMode = "first-last-frame"
		base.References = []node.ReferenceSlot{
			refAsset(img1.ID, "first_frame"), refAsset(img1.ID, "last_frame"), refWire(txtSrc.ID, "reference"), refAsset(img2.ID, "reference"),
		}
		saved, _ := f.nodes.SaveNodeConfig(f.ctx, target.ID, base)

		removed := mustPlanEdit(t, f, target.ID, node.PlanNodeConfigEditRequest{
			Operation: node.ConfigEditRemoveReference, Config: saved, SlotIndex: intPointer(0),
		})
		if !removed.OrderedImageMode {
			t.Fatalf("remove = %#v", removed)
		}
		assertPlannedIdentities(t, removed.References, []string{img1.ID, txtSrc.ID, img2.ID})
		assertPlannedRoles(t, removed.References, []string{"first_frame", "reference", "last_frame"})

		omni := saved
		omni.InputMode = "omni-reference"
		omni.References = []node.ReferenceSlot{refAsset(img1.ID, "reference", "image/png"), refAsset(img2.ID, "reference", "image/png")}
		if p := mustPlanEdit(t, f, target.ID, node.PlanNodeConfigEditRequest{
			Operation: node.ConfigEditSetReferenceRole, Config: omni, SlotIndex: intPointer(0), Role: "reference",
		}); hasConfigIssue(p.Evaluated.SubmitErrors, "input_role_invalid") || p.References[0].Role != "reference" {
			t.Fatalf("set role ok = %#v", p)
		}
		if p := mustPlanEdit(t, f, target.ID, node.PlanNodeConfigEditRequest{
			Operation: node.ConfigEditSetReferenceRole, Config: omni, SlotIndex: intPointer(1), Role: "first_frame",
		}); !hasConfigIssueWithParams(p.Evaluated.SubmitErrors, "input_role_invalid", map[string]string{"slot": "2", "role": "first_frame"}) {
			t.Fatalf("set incompatible role = %#v", p.Evaluated.SubmitErrors)
		}

		for _, tc := range []struct {
			op, role, wantCode string
			idx                *int
		}{
			{node.ConfigEditSetReferenceRole, "reference", "reference_slot_index_required", nil},
			{node.ConfigEditSetReferenceRole, "reference", "reference_slot_out_of_range", intPointer(2)},
			{node.ConfigEditSetReferenceRole, "  ", "reference_role_required", intPointer(0)},
			{node.ConfigEditRemoveReference, "", "reference_slot_index_required", nil},
			{node.ConfigEditRemoveReference, "", "reference_slot_out_of_range", intPointer(-1)},
		} {
			_, err := f.nodes.PlanNodeConfigEdit(f.ctx, target.ID, node.PlanNodeConfigEditRequest{
				Operation: tc.op, Config: omni, SlotIndex: tc.idx, Role: tc.role,
			})
			if err == nil || appErrorCode(t, err).Code != tc.wantCode {
				t.Fatalf("%s err = %v, want code %q", tc.op, err, tc.wantCode)
			}
		}

		_ = f.catalog.DeleteProvider(f.ctx, saved.ProviderID)
		for _, op := range []string{node.ConfigEditSetReferenceRole, node.ConfigEditRemoveReference} {
			p := mustPlanEdit(t, f, target.ID, node.PlanNodeConfigEditRequest{
				Operation: op, Config: saved, SlotIndex: intPointer(0), Role: "reference",
			})
			if p.Evaluated.ModelStatus != node.ModelStatusUnavailable || !hasConfigIssue(p.Evaluated.SubmitErrors, "provider_unavailable") {
				t.Fatalf("%s deleted provider = %#v", op, p)
			}
		}
	})

	t.Run("refresh_view_and_admission_isolation", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		target, txtSrc := f.createNode(t, "video"), f.createNode(t, "text")
		img1, img2 := f.importImage(t, "rf1.png"), f.importImage(t, "rf2.png")
		base, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
		model := f.catalog.ResolveModelForNode(f.ctx, base.ProviderID, base.ModelID, generation.NodeKindVideo)

		buildReq := func() node.PlanNodeConfigEditRequest {
			d := newDirtyConfig(base, "未保存的提示词", "first-last-frame",
				map[string]map[string]string{node.ParamStashKey(base.ProviderID, "stale"): {"duration": "8"}},
				[]node.ReferenceSlot{
					refAsset(img1.ID, "last_frame", "image/png"),
					refWire(txtSrc.ID, "reference", "text/plain"),
					refAsset(img2.ID, "first_frame", "image/png"),
				})
			d.Params = generation.DefaultParamValues(model.Capabilities, d.InputMode)
			d.ProviderName, d.OrderedImageMode = "old", false
			return node.PlanNodeConfigEditRequest{Operation: node.ConfigEditRefreshView, Config: d, SourceTypes: map[string]string{txtSrc.ID: "text"}}
		}
		assertPlanReadOnly(t, f, target.ID, buildReq, func(p node.NodeConfig) {
			if p.Evaluated.ModelStatus != node.ModelStatusAvailable || !p.OrderedImageMode || len(p.Evaluated.SubmitErrors) != 0 ||
				p.ReferenceAdmission == nil || p.ReferenceAdmission.Kinds["image"].Used != 2 || p.ReferenceAdmission.Kinds["image"].RoleAvailable {
				t.Fatalf("refresh = %#v", p)
			}
		}, func(p node.NodeConfig) {
			p.References[0].Role, p.Params["duration"] = "changed", "99"
			p.ReferenceAdmission.Ready = false
			p.ReferenceAdmission.Kinds["image"] = node.ConfigReferenceKindAdmission{}
		})
		if replanned := mustPlanEdit(t, f, target.ID, buildReq()); !replanned.ReferenceAdmission.Ready || replanned.ReferenceAdmission.Kinds["image"].Used != 2 {
			t.Fatalf("replanned = %#v", replanned)
		}

		noCat := newConfigPlanFixtureWithCatalog(t, nil)
		ncTarget := noCat.createNode(t, "video")
		if p := mustPlanEdit(t, noCat, ncTarget.ID, node.PlanNodeConfigEditRequest{
			Operation: node.ConfigEditRefreshView,
			Config: node.NodeConfig{
				Revision: 4, ExpectedRevision: 4, ProviderID: "removed",
				ModelID: "removed", OrderedImageMode: true, InputMode: "first-last-frame",
				Params: map[string]string{}, ParamStash: map[string]map[string]string{},
				References: []node.ReferenceSlot{refAsset("u", "first_frame", "image/png")},
				Evaluated: node.EvaluatedNodeConfig{
					ModelStatus:  node.ModelStatusAvailable,
					SubmitErrors: []generation.ValidationIssue{{Severity: "error", Code: "e", Field: "x"}},
					Warnings:     []generation.ValidationIssue{{Severity: "warning", Code: "w", Field: "x"}},
				},
			},
		}); p.Evaluated.ModelStatus != node.ModelStatusUnavailable || p.OrderedImageMode || p.ReferenceAdmission != nil || len(p.Evaluated.SubmitErrors) != 0 {
			t.Fatalf("catalogless refresh = %#v", p)
		}
	})

	t.Run("assess_admission_and_add_independent_asset", func(t *testing.T) {
		t.Parallel()
		f := newConfigPlanFixture(t)
		target := f.createNode(t, "video")
		config, _ := f.nodes.GetNodeConfig(f.ctx, target.ID)
		config.InputMode = "first-last-frame"
		config, _ = f.nodes.SaveNodeConfig(f.ctx, target.ID, config)
		img1, img2 := f.importImage(t, "a1.png"), f.importImage(t, "a2.png")
		txtAsset, _ := f.assets.CreateText(f.ctx, "project", "占位")

		oneImg := withConfig(config, func(d *node.NodeConfig) {
			d.References = []node.ReferenceSlot{refAsset(img1.ID, "first_frame", "image/png")}
		})
		occupied := withConfig(config, func(d *node.NodeConfig) {
			d.References = []node.ReferenceSlot{refAsset(txtAsset.ID, "first_frame"), refAsset(txtAsset.ID, "last_frame")}
		})
		for _, tc := range []struct {
			name, kind, wantRole, wantCode, wantLimit, wantKind string
			d                                                   node.NodeConfig
			reserved                                            map[string]int
			wantAllowed                                         bool
		}{
			{"empty", "image", "first_frame", "", "", "", config, nil, true},
			{"reserved_full", "image", "", "kind_limit_reached", "2", "image", oneImg, map[string]int{"image": 1}, false},
			{"neg_reserved", "image", "last_frame", "", "", "", oneImg, map[string]int{"image": -4}, true},
			{"audio_reject", "audio", "", "media_not_accepted", "", "", config, nil, false},
			{"occupied_roles", "image", "", "no_available_role", "", "", occupied, nil, false},
			{"empty_provider", "image", "", "not_loaded", "", "", node.NodeConfig{InputMode: "first-last-frame"}, nil, false},
			{"missing_provider", "image", "", "not_loaded", "", "", withConfig(config, func(d *node.NodeConfig) { d.ProviderID = "missing-provider" }), nil, false},
			{"missing_model", "image", "", "not_loaded", "", "", withConfig(config, func(d *node.NodeConfig) { d.ModelID = "missing-model" }), nil, false},
			{"kind_mismatch", "image", "", "not_loaded", "", "", withConfig(config, func(d *node.NodeConfig) { d.ModelID = "image-01" }), nil, false},
			{"unsupported_mode", "image", "", "not_loaded", "", "", withConfig(config, func(d *node.NodeConfig) { d.InputMode = "missing-mode" }), nil, false},
		} {
			r, err := f.nodes.AssessConfigReferenceAdmission(f.ctx, target.ID, node.AssessConfigReferenceAdmissionRequest{
				Config: tc.d, Kind: tc.kind, ReservedPendingKinds: tc.reserved,
			})
			if err != nil || r.Allowed != tc.wantAllowed || r.Role != tc.wantRole || r.ReasonCode != tc.wantCode {
				t.Fatalf("assess %s = %#v, %v", tc.name, r, err)
			}
			if tc.wantCode == "kind_limit_reached" &&
				(r.ReasonParams["limit"] != tc.wantLimit || r.ReasonParams["kind"] != tc.wantKind) {
				t.Fatalf("assess %s params = %#v", tc.name, r.ReasonParams)
			}
			if tc.wantCode != "kind_limit_reached" && len(r.ReasonParams) != 0 {
				t.Fatalf("assess %s unexpected params = %#v", tc.name, r.ReasonParams)
			}
		}
		if _, err := f.nodes.AssessConfigReferenceAdmission(f.ctx, "missing", node.AssessConfigReferenceAdmissionRequest{Config: config, Kind: "image"}); err == nil {
			t.Fatal("missing node assess succeeded")
		}
		noCat := newConfigPlanFixtureWithCatalog(t, nil)
		ncTarget := noCat.createNode(t, "video")
		if r, err := noCat.nodes.AssessConfigReferenceAdmission(noCat.ctx, ncTarget.ID, node.AssessConfigReferenceAdmissionRequest{Config: config, Kind: "image"}); err != nil || r.Allowed || r.ReasonCode != "not_loaded" || len(r.ReasonParams) != 0 {
			t.Fatalf("catalogless assess = %#v, %v", r, err)
		}

		planAdd := func(d node.NodeConfig, assetID string, reserved map[string]int) (node.NodeConfig, error) {
			return f.nodes.PlanNodeConfigEdit(f.ctx, target.ID, node.PlanNodeConfigEditRequest{
				Operation: node.ConfigEditAddIndependentAsset, Config: d, AssetID: assetID, Kind: "image", ReservedPendingKinds: reserved,
			})
		}
		if dup1, err := planAdd(config, img1.ID, nil); err != nil {
			t.Fatal(err)
		} else {
			dup2, err := planAdd(dup1, img1.ID, nil)
			if err != nil {
				t.Fatal(err)
			}
			assertPlannedIdentities(t, dup2.References, []string{img1.ID, img1.ID})
			assertPlannedRoles(t, dup2.References, []string{"first_frame", "last_frame"})
		}
		legacy := config
		legacy.References = []node.ReferenceSlot{refAsset(img1.ID, "reference", "image/png")}
		renorm, err := planAdd(legacy, img2.ID, nil)
		if err != nil {
			t.Fatal(err)
		}
		assertPlannedRoles(t, renorm.References, []string{"first_frame", "last_frame"})
		buildAddReq := func() node.PlanNodeConfigEditRequest {
			return node.PlanNodeConfigEditRequest{Operation: node.ConfigEditAddIndependentAsset, Config: oneImg, AssetID: img2.ID, Kind: "image"}
		}
		added := assertPlanReadOnly(t, f, target.ID, buildAddReq, nil, nil)
		assertPlannedIdentities(t, added.References, []string{img1.ID, img2.ID})
		assertPlannedRoles(t, added.References, []string{"first_frame", "last_frame"})

		otherAsset := importTestImage(t, f.assets, "other-project", "other.png", 3, 3)
		textMode := config
		textMode.InputMode = "text-to-video"
		unloaded := config
		unloaded.ProviderID, unloaded.ModelID = "", ""
		for _, tc := range []struct {
			name     string
			d        node.NodeConfig
			aid      string
			res      map[string]int
			wantCode string
		}{
			{"reserved_limit", oneImg, img2.ID, map[string]int{"image": 1}, "reference_kind_limit_exceeded"},
			{"occupied_roles", occupied, img1.ID, nil, "no_available_reference_role"},
			{"text_mode", textMode, img1.ID, nil, "reference_media_kind_not_accepted"},
			{"empty_asset", config, "", nil, "reference_asset_required"},
			{"missing_asset", config, "missing-asset", nil, "asset_not_found"},
			{"other_project", config, otherAsset.ID, nil, "project_media_asset_required"},
			{"text_asset", config, txtAsset.ID, nil, "project_media_asset_required"},
			{"unloaded", unloaded, img1.ID, nil, "node_config_not_loaded"},
		} {
			_, err := planAdd(tc.d, tc.aid, tc.res)
			if err == nil {
				t.Fatalf("add %s unexpectedly succeeded", tc.name)
			}
			appErr := appErrorCode(t, err)
			if appErr.Code != tc.wantCode {
				t.Fatalf("add %s err = %v, want code %q", tc.name, err, tc.wantCode)
			}
			if tc.name == "reserved_limit" && (appErr.Params["kind"] != "image" || appErr.Params["max"] != "2") {
				t.Fatalf("reserved_limit params = %#v", appErr.Params)
			}
		}
		if _, err := f.nodes.PlanNodeConfigEdit(f.ctx, "missing", buildAddReq()); err == nil {
			t.Fatal("missing node add succeeded")
		}
		ncAsset := noCat.importImage(t, "nc-add.png")
		if _, err := noCat.nodes.PlanNodeConfigEdit(noCat.ctx, ncTarget.ID, node.PlanNodeConfigEditRequest{
			Operation: node.ConfigEditAddIndependentAsset, Config: node.NodeConfig{InputMode: "first-last-frame"}, AssetID: ncAsset.ID, Kind: "image",
		}); err == nil || appErrorCode(t, err).Code != "node_config_not_loaded" {
			t.Fatalf("catalogless add err = %v", err)
		}
	})
}
