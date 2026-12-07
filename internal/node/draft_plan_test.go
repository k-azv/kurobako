package node_test

import (
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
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

func mustPlanEdit(t *testing.T, f *draftPlanFixture, nodeID string, req node.PlanNodeDraftEditRequest) node.NodeDraft {
	t.Helper()
	planned, err := f.nodes.PlanNodeDraftEdit(f.ctx, nodeID, req)
	if err != nil {
		t.Fatal(err)
	}
	return planned
}

func mustPlanSwitch(t *testing.T, f *draftPlanFixture, nodeID string, draft node.NodeDraft, modeID string, srcTypes map[string]string) node.NodeDraft {
	t.Helper()
	return mustPlanEdit(t, f, nodeID, node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditSwitchInputMode, Draft: draft, SourceTypes: srcTypes, TargetModeID: modeID,
	})
}

func mustPlanModel(t *testing.T, f *draftPlanFixture, nodeID string, draft node.NodeDraft, pid, mid, modeID string, srcTypes map[string]string) node.NodeDraft {
	t.Helper()
	return mustPlanEdit(t, f, nodeID, node.PlanNodeDraftEditRequest{
		Operation: node.DraftEditSwitchModel, Draft: draft, SourceTypes: srcTypes,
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

// newDirtyDraft 构造带脏诊断与参数暂存的未保存草稿，用于只读隔离测试
func newDirtyDraft(base node.NodeDraft, prompt, mode string, stash map[string]map[string]string, refs []node.ReferenceSlot) node.NodeDraft {
	base.InputMode, base.Prompt = mode, prompt
	base.ProviderName = "输入服务商"
	base.ProviderAvailable, base.ModelAvailable = true, true
	base.ParamStash = stash
	base.References = refs
	base.Errors, base.Warnings = []string{"输入错误"}, []string{"输入警告"}
	return base
}

func withDraft(d node.NodeDraft, fn func(*node.NodeDraft)) node.NodeDraft {
	fn(&d)
	return d
}

func intPointer(v int) *int { return &v }

func assertPlanReadOnly(
	t *testing.T, f *draftPlanFixture, nodeID string,
	buildReq func() node.PlanNodeDraftEditRequest,
	checkRes func(node.NodeDraft), mutateRes func(node.NodeDraft),
) node.NodeDraft {
	t.Helper()
	rowsBefore, _ := f.store.Query(f.ctx, "SELECT config,revision FROM node_config WHERE node_id=?", nodeID)
	draftBefore, _ := f.nodes.GetNodeDraft(f.ctx, nodeID)
	rec := testkit.NewChangeRecorder(t, f.changes)
	req, expected := buildReq(), buildReq()
	res := mustPlanEdit(t, f, nodeID, req)
	rowsAfter, _ := f.store.Query(f.ctx, "SELECT config,revision FROM node_config WHERE node_id=?", nodeID)
	draftAfter, _ := f.nodes.GetNodeDraft(f.ctx, nodeID)
	if !reflect.DeepEqual(req, expected) || len(rec.Snapshot()) != 0 ||
		!reflect.DeepEqual(rowsAfter, rowsBefore) || !reflect.DeepEqual(draftAfter, draftBefore) {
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

func TestPlanDraftSwitchInputMode(t *testing.T) {
	t.Parallel()

	t.Run("effective_draft_without_persistence_and_immutable", func(t *testing.T) {
		t.Parallel()
		f := newDraftPlanFixture(t)
		target := f.createNode(t, "video")
		saved, _ := f.nodes.GetNodeDraft(f.ctx, target.ID)
		saved.Prompt, saved.Params["duration"], saved.Params["aspect_ratio"] = "已保存草稿", "8", "16:9"
		saved.ParamStash[node.ParamStashKey(saved.ProviderID, saved.ModelID)] = map[string]string{"duration": "10"}
		saved, _ = f.nodes.SaveNodeDraft(f.ctx, target.ID, saved)
		img1, img2 := f.importImage(t, "plan-first.png"), f.importImage(t, "plan-second.png")
		buildReq := func() node.PlanNodeDraftEditRequest {
			eff := newDirtyDraft(saved, "未保存提示词", saved.InputMode, map[string]map[string]string{
				node.ParamStashKey(saved.ProviderID, saved.ModelID): {"duration": "10"},
				"provider|other": {"voice_id": "保留"},
			}, []node.ReferenceSlot{
				{Kind: "independent_asset", AssetID: img1.ID, Role: "reference", Media: &asset.MediaPreview{Name: "待保存.png", MIMEType: "image/png"}},
				refAsset(img2.ID, "reference"),
			})
			eff.Params = map[string]string{"duration": "10", "resolution": saved.Params["resolution"], "aspect_ratio": "16:9"}
			return node.PlanNodeDraftEditRequest{Operation: node.DraftEditSwitchInputMode, Draft: eff, TargetModeID: "first-last-frame"}
		}
		assertPlanReadOnly(t, f, target.ID, buildReq, func(p node.NodeDraft) {
			if p.InputMode != "first-last-frame" || p.Revision != saved.Revision || p.ExpectedRevision != saved.ExpectedRevision ||
				p.Prompt != "未保存提示词" || p.Params["duration"] != "10" || p.Params["aspect_ratio"] != "16:9" ||
				p.ParamStash["provider|other"]["voice_id"] != "保留" || !p.ProviderAvailable || !p.ModelAvailable ||
				p.ProviderName != "MiniMax 测试账号" || len(p.Errors) != 0 || len(p.Warnings) != 0 ||
				p.References[0].Media == nil || p.References[0].Media.Name != "待保存.png" {
				t.Fatalf("planned = %#v", p)
			}
			assertPlannedRoles(t, p.References, []string{"first_frame", "last_frame"})
		}, func(p node.NodeDraft) {
			p.Params["duration"], p.ParamStash["provider|other"]["voice_id"] = "15", "15"
			p.References[0].Role, p.References[0].Media.Name = "last_frame", "改写.png"
			p.Errors, p.Warnings = append(p.Errors, "e"), append(p.Warnings, "w")
		})
	})

	t.Run("reference_kind_priority", func(t *testing.T) {
		t.Parallel()
		f := newDraftPlanFixture(t)
		target, wiredText, unwiredText := f.createNode(t, "video"), f.createNode(t, "text"), f.createNode(t, "text")
		base := f.saveDraftReferences(t, target.ID, []node.ReferenceSlot{refWire(wiredText.ID, "reference")})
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
		f := newDraftPlanFixture(t)
		target := f.createNode(t, "video")
		t1, t2, imgNode := f.createNode(t, "text"), f.createNode(t, "text"), f.createNode(t, "image")
		i1, i2, i3, i4 := f.importImage(t, "1.png"), f.importImage(t, "2.png"), f.importImage(t, "3.png"), f.importImage(t, "4.png")
		refs := []node.ReferenceSlot{
			refAsset(i1.ID, "last_frame"), refWire(t1.ID, "reference"), refAsset(i2.ID, "first_frame"),
			refWire(imgNode.ID, "reference"), refAsset(i3.ID, "reference"), refWire(t2.ID, "reference"), refAsset(i4.ID, "reference"),
		}
		base := f.saveDraftReferences(t, target.ID, refs)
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
		f := newDraftPlanFixture(t)
		imgTarget, textSrc := f.createNode(t, "image"), f.createNode(t, "text")
		imgAsset := f.importImage(t, "img-mode.png")
		imgBase := f.saveDraftReferences(t, imgTarget.ID, []node.ReferenceSlot{refAsset(imgAsset.ID, "reference"), refWire(textSrc.ID, "reference")})
		p := mustPlanSwitch(t, f, imgTarget.ID, imgBase, "reference", nil)
		if len(p.Errors) != 0 {
			t.Fatalf("reference errors = %#v", p.Errors)
		}
		if p = mustPlanSwitch(t, f, imgTarget.ID, p, "text-to-image", nil); len(p.Errors) == 0 {
			t.Fatal("text-to-image missing diagnostics")
		}
		if p = mustPlanSwitch(t, f, imgTarget.ID, p, "reference", nil); len(p.Errors) != 0 {
			t.Fatalf("restored errors = %#v", p.Errors)
		}

		vidTarget := f.createNode(t, "video")
		vidBase, _ := f.nodes.GetNodeDraft(f.ctx, vidTarget.ID)
		vidBase.References = []node.ReferenceSlot{refAsset(imgAsset.ID, "reference", "image/png")}
		fl := mustPlanSwitch(t, f, vidTarget.ID, vidBase, "first-last-frame", nil)
		if !fl.OrderedImageMode {
			t.Fatalf("first-last-frame ordered = %#v", fl)
		}
		if omni := mustPlanSwitch(t, f, vidTarget.ID, fl, "omni-reference", nil); omni.OrderedImageMode {
			t.Fatalf("omni ordered = %#v", omni)
		}
		if miss := mustPlanSwitch(t, f, vidTarget.ID, vidBase, "missing-mode", nil); miss.InputMode != "missing-mode" || len(miss.Errors) == 0 {
			t.Fatalf("missing mode = %#v", miss)
		}
		emptyProv := mustPlanSwitch(t, f, vidTarget.ID, node.NodeDraft{
			ProviderAvailable: true, ProviderName: "旧服务商", ModelAvailable: true,
			Params: map[string]string{}, ParamStash: map[string]map[string]string{},
			References: []node.ReferenceSlot{refAsset("missing-asset", "reference")},
			Errors:     []string{"旧错误"}, Warnings: []string{"旧警告"},
		}, "first-last-frame", nil)
		if emptyProv.ProviderAvailable || emptyProv.ProviderName != "" || emptyProv.ModelAvailable ||
			!strings.Contains(strings.Join(emptyProv.Errors, "\n"), "尚未选择服务商") || len(emptyProv.Warnings) != 0 {
			t.Fatalf("empty provider = %#v", emptyProv)
		}
		for _, op := range []string{"unsupported", node.DraftEditSwitchInputMode} {
			if _, err := f.nodes.PlanNodeDraftEdit(f.ctx, "missing", node.PlanNodeDraftEditRequest{Operation: op}); err == nil {
				t.Fatalf("expected error for missing node op=%s", op)
			}
		}

		noCat := newDraftPlanFixtureWithCatalog(t, nil)
		ncTarget := noCat.createNode(t, "video")
		if np := mustPlanSwitch(t, noCat, ncTarget.ID, node.NodeDraft{
			ProviderID: "p", ProviderName: "old", ProviderAvailable: true, ModelID: "m", ModelAvailable: true, OrderedImageMode: true,
			Params: map[string]string{}, ParamStash: map[string]map[string]string{}, References: []node.ReferenceSlot{},
			Errors: []string{"e"}, Warnings: []string{"w"},
		}, "first-frame", nil); np.ProviderAvailable || np.ModelAvailable || np.OrderedImageMode || len(np.Errors) != 0 || len(np.Warnings) != 0 {
			t.Fatalf("catalogless plan = %#v", np)
		}
		_ = f.catalog.DeleteProvider(f.ctx, vidBase.ProviderID)
		if rm := mustPlanEdit(t, f, vidTarget.ID, node.PlanNodeDraftEditRequest{Operation: node.DraftEditRefreshView, Draft: fl}); rm.ProviderAvailable ||
			rm.ModelAvailable || rm.OrderedImageMode || !strings.Contains(strings.Join(rm.Errors, "\n"), "原服务商已被删除或不可用") {
			t.Fatalf("removed provider = %#v", rm)
		}
	})
}

func TestPlanDraftSwitchModelAndParams(t *testing.T) {
	t.Parallel()

	t.Run("isolates_dynamic_params_by_provider", func(t *testing.T) {
		t.Parallel()
		f := newDraftPlanFixture(t)
		target := f.createNode(t, "audio")
		providers, _ := f.catalog.ListProviders(f.ctx)
		provA := providers[0]
		provB, err := f.catalog.CreateProvider(f.ctx, generation.CreateProviderInput{
			Name: "第二账号", Track: generation.TrackMedia, PresetID: generation.PresetMiniMax, SiteID: "cn",
		})
		if err != nil {
			t.Fatal(err)
		}
		mA, _ := f.catalog.ResolveProviderModel(f.ctx, provA.ID, "speech-2.8-turbo", generation.NodeKindAudio)
		mB, _ := f.catalog.ResolveProviderModel(f.ctx, provB.ID, "speech-2.8-turbo", generation.NodeKindAudio)
		textSrc := f.createNode(t, "text")
		draft := node.NodeDraft{
			ProviderID: mA.ProviderID, ProviderName: mA.ProviderName, ProviderAvailable: true,
			ModelID: mA.ID, ModelAvailable: true, InputMode: "tts", Prompt: "保留提示词",
			Params: generation.DefaultParams(mA, "tts"), ParamStash: map[string]map[string]string{},
			References: []node.ReferenceSlot{{Kind: "node_reference", SourceNodeID: textSrc.ID, AssetID: "text-asset", Role: "reference"}},
		}
		draft.Params["voice_id"], draft.Params["speed"] = "voice-a", "1.5"
		atB := mustPlanModel(t, f, target.ID, draft, mB.ProviderID, mB.ID, "", nil)
		if atB.ProviderID != mB.ProviderID || atB.Params["voice_id"] != generation.DefaultParams(mB, "tts")["voice_id"] ||
			atB.Params["speed"] != "1.5" || atB.ParamStash[node.ParamStashKey(mA.ProviderID, mA.ID)]["voice_id"] != "voice-a" {
			t.Fatalf("atB = %#v", atB)
		}
		atB.Params["voice_id"], atB.Params["speed"] = "voice-b", "2"
		backA := mustPlanModel(t, f, target.ID, atB, mA.ProviderID, mA.ID, "", nil)
		if backA.Params["voice_id"] != "voice-a" || backA.Params["speed"] != "1.5" ||
			backA.ParamStash[node.ParamStashKey(mB.ProviderID, mB.ID)]["voice_id"] != "voice-b" ||
			backA.ParamStash[node.ParamStashKey(mB.ProviderID, mB.ID)]["speed"] != "2" {
			t.Fatalf("backA = %#v", backA)
		}
	})

	t.Run("preserves_disabled_params_and_mode_fallbacks", func(t *testing.T) {
		t.Parallel()
		f := newDraftPlanFixture(t)
		target := f.createNode(t, "video")
		base, _ := f.nodes.GetNodeDraft(f.ctx, target.ID)
		base.Prompt = "保留提示词"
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
		f := newDraftPlanFixture(t)
		target, vidSrc, txtSrc := f.createNode(t, "video"), f.createNode(t, "video"), f.createNode(t, "text")
		img := f.importImage(t, "switch-model.png")
		refs := []node.ReferenceSlot{
			refAsset(img.ID, "reference"),
			{Kind: "node_reference", SourceNodeID: vidSrc.ID, AssetID: "v", Role: "reference"},
			{Kind: "node_reference", SourceNodeID: txtSrc.ID, AssetID: "t", Role: "reference"},
			refAsset(img.ID, "reference"), refAsset(img.ID, "reference"),
		}
		ids := []string{img.ID, vidSrc.ID, txtSrc.ID, img.ID, img.ID}
		base, _ := f.nodes.GetNodeDraft(f.ctx, target.ID)
		base.InputMode, base.Prompt, base.References = "omni-reference", "保留提示词", refs
		srcTypes := map[string]string{txtSrc.ID: "text"}

		h23 := mustPlanModel(t, f, target.ID, base, base.ProviderID, "MiniMax-Hailuo-2.3", "omni-reference", srcTypes)
		if h23.InputMode != "first-frame" || h23.Prompt != "保留提示词" {
			t.Fatalf("Hailuo-2.3 = %#v", h23)
		}
		assertPlannedRoles(t, h23.References, []string{"first_frame", "reference", "reference", "reference", "reference"})
		assertPlannedIdentities(t, h23.References, ids)
		if errs := strings.Join(h23.Errors, "\n"); !strings.Contains(errs, "类型 image 与用途 reference 不兼容") || !strings.Contains(errs, "类型 video 与用途 reference 不兼容") {
			t.Fatalf("Hailuo-2.3 diagnostics = %#v", h23.Errors)
		}

		fl := mustPlanModel(t, f, target.ID, h23, base.ProviderID, "MiniMax-H3", "first-last-frame", srcTypes)
		assertPlannedRoles(t, fl.References, []string{"first_frame", "reference", "reference", "last_frame", "reference"})
		if errs := strings.Join(fl.Errors, "\n"); !strings.Contains(errs, "参考素材 2 的类型 video 与用途 reference 不兼容") || !strings.Contains(errs, "参考素材 5 的类型 image 与用途 reference 不兼容") {
			t.Fatalf("H3 fl diagnostics = %#v", fl.Errors)
		}
	})

	t.Run("resolution_errors_and_no_mutation", func(t *testing.T) {
		t.Parallel()
		f := newDraftPlanFixture(t)
		target, textTarget := f.createNode(t, "video"), f.createNode(t, "text")
		draft, _ := f.nodes.GetNodeDraft(f.ctx, target.ID)
		noCat := newDraftPlanFixtureWithCatalog(t, nil)
		ncTarget := noCat.createNode(t, "video")

		for _, tc := range []struct {
			name     string
			fx       *draftPlanFixture
			nid      string
			pid, mid string
			wantIs   error
			wantMsg  string
		}{
			{"missing_node", f, "missing", draft.ProviderID, "MiniMax-H3", nil, "node: not found: missing"},
			{"missing_provider", f, target.ID, "missing-provider", "MiniMax-H3", generation.ErrProviderNotFound, "所选服务商不可用"},
			{"missing_model", f, target.ID, draft.ProviderID, "missing-model", generation.ErrModelNotFound, "所选模型不可用"},
			{"kind_mismatch", f, textTarget.ID, draft.ProviderID, "MiniMax-H3", generation.ErrModelNodeKind, "所选模型与节点类型不匹配"},
			{"catalogless", noCat, ncTarget.ID, "p", "MiniMax-H3", nil, "node: 生成服务不可用"},
			{"catalogless_missing", noCat, "missing", "p", "MiniMax-H3", nil, "node: not found: missing"},
		} {
			_, err := tc.fx.nodes.PlanNodeDraftEdit(tc.fx.ctx, tc.nid, node.PlanNodeDraftEditRequest{
				Operation: node.DraftEditSwitchModel, Draft: draft, ProviderID: tc.pid, ModelID: tc.mid,
			})
			if err == nil || (tc.wantIs != nil && !errors.Is(err, tc.wantIs)) || !strings.Contains(err.Error(), tc.wantMsg) {
				t.Fatalf("%s err = %v", tc.name, err)
			}
		}

		saved, _ := f.nodes.SaveNodeDraft(f.ctx, target.ID, draft)
		img := f.importImage(t, "switch-imm.png")
		stashKey := node.ParamStashKey(saved.ProviderID, saved.ModelID)
		buildReq := func() node.PlanNodeDraftEditRequest {
			d := newDirtyDraft(saved, "未保存", "text-to-video",
				map[string]map[string]string{stashKey: {"duration": "10"}},
				[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: img.ID, Role: "reference", Media: &asset.MediaPreview{Name: "输入.png", MIMEType: "image/png"}}})
			d.Params = map[string]string{"duration": "10", "resolution": "768P", "aspect_ratio": "16:9"}
			return node.PlanNodeDraftEditRequest{
				Operation: node.DraftEditSwitchModel, Draft: d,
				SourceTypes: map[string]string{"source": "text"}, TargetModeID: "first-frame",
				ProviderID: saved.ProviderID, ModelID: "MiniMax-Hailuo-02",
			}
		}
		assertPlanReadOnly(t, f, target.ID, buildReq, func(p node.NodeDraft) {
			if p.Revision != saved.Revision || p.ModelID != "MiniMax-Hailuo-02" || p.InputMode != "first-frame" {
				t.Fatalf("planned = %#v", p)
			}
		}, func(p node.NodeDraft) {
			p.Params["duration"], p.ParamStash[stashKey]["duration"] = "15", "15"
			p.References[0].Role, p.References[0].Media.Name = "last_frame", "改写.png"
			p.Errors, p.Warnings = append(p.Errors, "x"), append(p.Warnings, "y")
		})
	})
}

func TestPlanDraftReferencesAndAdmission(t *testing.T) {
	t.Parallel()

	t.Run("reorder_references", func(t *testing.T) {
		t.Parallel()
		f := newDraftPlanFixture(t)
		target := f.createNode(t, "video")
		th, tm, tt := f.createNode(t, "text"), f.createNode(t, "text"), f.createNode(t, "text")
		vs, as := f.createNode(t, "video"), f.createNode(t, "audio")
		img := f.importImage(t, "reorder.png")
		draft, _ := f.nodes.GetNodeDraft(f.ctx, target.ID)
		draft.InputMode = "omni-reference"
		draft.References = []node.ReferenceSlot{
			refWire(th.ID, "reference"), refAsset(img.ID, "reference"), refWire(vs.ID, "reference"),
			refWire(tm.ID, "reference"), refAsset(img.ID, "reference"), refWire(as.ID, "reference"), refWire(tt.ID, "reference"),
		}
		saved, _ := f.nodes.SaveNodeDraft(f.ctx, target.ID, draft)
		roles := []string{"text_head", "image_first", "video_reference", "text_middle", "image_second", "audio_reference", "text_tail"}
		buildReq := func() node.PlanNodeDraftEditRequest {
			rd := saved
			rd.References = append([]node.ReferenceSlot(nil), saved.References...)
			for i, r := range roles {
				rd.References[i].Role = r
			}
			return node.PlanNodeDraftEditRequest{Operation: node.DraftEditReorderReferences, Draft: rd, FromSlotIndex: intPointer(1), ToSlotIndex: intPointer(5)}
		}
		assertPlanReadOnly(t, f, target.ID, buildReq, func(p node.NodeDraft) {
			assertPlannedRoles(t, p.References, []string{"text_head", "video_reference", "image_second", "text_middle", "audio_reference", "image_first", "text_tail"})
			assertPlannedIdentities(t, p.References, []string{th.ID, vs.ID, img.ID, tm.ID, as.ID, img.ID, tt.ID})
		}, func(p node.NodeDraft) { p.References[0].Role = "rewritten"; p.References[1].Media = nil })

		img1, img2 := f.importImage(t, "o1.png"), f.importImage(t, "o2.png")
		flDraft, _ := f.nodes.GetNodeDraft(f.ctx, target.ID)
		flDraft.InputMode = "first-last-frame"
		flDraft.References = []node.ReferenceSlot{
			refAsset(img1.ID, "first_frame"), refWire(vs.ID, "reference"), refAsset(img2.ID, "last_frame"), refWire(th.ID, "reference"),
		}
		flSaved, _ := f.nodes.SaveNodeDraft(f.ctx, target.ID, flDraft)
		flPlan := mustPlanEdit(t, f, target.ID, node.PlanNodeDraftEditRequest{
			Operation: node.DraftEditReorderReferences, Draft: flSaved, FromSlotIndex: intPointer(0), ToSlotIndex: intPointer(1),
		})
		if !strings.Contains(strings.Join(flPlan.Errors, "\n"), "参考素材 1 的类型 video 与用途 reference 不兼容") {
			t.Fatalf("fl reorder = %#v", flPlan.Errors)
		}
		assertPlannedRoles(t, flPlan.References, []string{"reference", "first_frame", "last_frame", "reference"})

		for _, tc := range []struct {
			name     string
			from, to *int
			want     string
		}{
			{"missing_from", nil, intPointer(1), "缺少 from_slot_index"},
			{"missing_to", intPointer(1), nil, "缺少 to_slot_index"},
			{"neg_from", intPointer(-1), intPointer(1), "from_slot_index 超出参考槽位范围"},
			{"past_to", intPointer(1), intPointer(4), "to_slot_index 超出参考槽位范围"},
			{"from_text", intPointer(3), intPointer(0), "参考槽位 3 是文本引用"},
			{"to_text", intPointer(0), intPointer(3), "参考槽位 3 是文本引用"},
		} {
			if _, err := f.nodes.PlanNodeDraftEdit(f.ctx, target.ID, node.PlanNodeDraftEditRequest{
				Operation: node.DraftEditReorderReferences, Draft: flSaved, FromSlotIndex: tc.from, ToSlotIndex: tc.to,
			}); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("%s err = %v, want %q", tc.name, err, tc.want)
			}
		}
	})

	t.Run("set_and_remove_role", func(t *testing.T) {
		t.Parallel()
		f := newDraftPlanFixture(t)
		target, txtSrc, vidSrc := f.createNode(t, "video"), f.createNode(t, "text"), f.createNode(t, "video")
		img1, img2 := f.importImage(t, "sr1.png"), f.importImage(t, "sr2.png")
		base, _ := f.nodes.GetNodeDraft(f.ctx, target.ID)
		base.InputMode = "first-last-frame"
		base.References = []node.ReferenceSlot{
			refAsset(img1.ID, "first_frame"), refAsset(img1.ID, "last_frame"), refWire(txtSrc.ID, "reference"), refAsset(img2.ID, "reference"),
		}
		saved, _ := f.nodes.SaveNodeDraft(f.ctx, target.ID, base)

		removed := mustPlanEdit(t, f, target.ID, node.PlanNodeDraftEditRequest{
			Operation: node.DraftEditRemoveReference, Draft: saved, SlotIndex: intPointer(0),
		})
		if !removed.OrderedImageMode {
			t.Fatalf("remove = %#v", removed)
		}
		assertPlannedIdentities(t, removed.References, []string{img1.ID, txtSrc.ID, img2.ID})
		assertPlannedRoles(t, removed.References, []string{"first_frame", "reference", "last_frame"})

		omni := saved
		omni.InputMode = "omni-reference"
		omni.References = []node.ReferenceSlot{refAsset(img1.ID, "last_frame", "image/png"), refWire(vidSrc.ID, "reference", "video/mp4")}
		if p := mustPlanEdit(t, f, target.ID, node.PlanNodeDraftEditRequest{
			Operation: node.DraftEditSetReferenceRole, Draft: omni, SlotIndex: intPointer(0), Role: "reference",
		}); len(p.Errors) != 0 || p.References[0].Role != "reference" {
			t.Fatalf("set role ok = %#v", p)
		}
		if p := mustPlanEdit(t, f, target.ID, node.PlanNodeDraftEditRequest{
			Operation: node.DraftEditSetReferenceRole, Draft: omni, SlotIndex: intPointer(1), Role: "first_frame",
		}); !strings.Contains(strings.Join(p.Errors, "\n"), "用途 first_frame 不受当前输入模式支持") {
			t.Fatalf("set incompatible role = %#v", p.Errors)
		}

		for _, tc := range []struct {
			op, role, want string
			idx            *int
		}{
			{node.DraftEditSetReferenceRole, "reference", "缺少 slot_index", nil},
			{node.DraftEditSetReferenceRole, "reference", "slot_index 超出参考槽位范围", intPointer(2)},
			{node.DraftEditSetReferenceRole, "  ", "role 不能为空", intPointer(0)},
			{node.DraftEditRemoveReference, "", "缺少 slot_index", nil},
			{node.DraftEditRemoveReference, "", "slot_index 超出参考槽位范围", intPointer(-1)},
		} {
			if _, err := f.nodes.PlanNodeDraftEdit(f.ctx, target.ID, node.PlanNodeDraftEditRequest{
				Operation: tc.op, Draft: omni, SlotIndex: tc.idx, Role: tc.role,
			}); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("%s err = %v, want %q", tc.op, err, tc.want)
			}
		}

		_ = f.catalog.DeleteProvider(f.ctx, saved.ProviderID)
		for _, op := range []string{node.DraftEditSetReferenceRole, node.DraftEditRemoveReference} {
			p := mustPlanEdit(t, f, target.ID, node.PlanNodeDraftEditRequest{
				Operation: op, Draft: saved, SlotIndex: intPointer(0), Role: "reference",
			})
			if p.ProviderAvailable || !strings.Contains(strings.Join(p.Errors, "\n"), "原服务商已被删除或不可用") {
				t.Fatalf("%s deleted provider = %#v", op, p)
			}
		}
	})

	t.Run("refresh_view_and_admission_isolation", func(t *testing.T) {
		t.Parallel()
		f := newDraftPlanFixture(t)
		target, txtSrc := f.createNode(t, "video"), f.createNode(t, "text")
		img1, img2 := f.importImage(t, "rf1.png"), f.importImage(t, "rf2.png")
		base, _ := f.nodes.GetNodeDraft(f.ctx, target.ID)
		model, _ := f.catalog.ResolveProviderModel(f.ctx, base.ProviderID, base.ModelID, generation.NodeKindVideo)

		buildReq := func() node.PlanNodeDraftEditRequest {
			d := newDirtyDraft(base, "未保存的提示词", "first-last-frame",
				map[string]map[string]string{node.ParamStashKey(base.ProviderID, "stale"): {"duration": "8"}},
				[]node.ReferenceSlot{
					refAsset(img1.ID, "last_frame", "image/png"),
					refWire(txtSrc.ID, "reference", "text/plain"),
					refAsset(img2.ID, "first_frame", "image/png"),
				})
			d.Params = generation.DefaultParams(model, d.InputMode)
			d.ProviderAvailable, d.ProviderName, d.ModelAvailable, d.OrderedImageMode = false, "old", false, false
			return node.PlanNodeDraftEditRequest{Operation: node.DraftEditRefreshView, Draft: d, SourceTypes: map[string]string{txtSrc.ID: "text"}}
		}
		assertPlanReadOnly(t, f, target.ID, buildReq, func(p node.NodeDraft) {
			if !p.ProviderAvailable || !p.ModelAvailable || !p.OrderedImageMode || len(p.Errors) != 0 ||
				p.ReferenceAdmission == nil || p.ReferenceAdmission.Kinds["image"].Used != 2 || p.ReferenceAdmission.Kinds["image"].RoleAvailable {
				t.Fatalf("refresh = %#v", p)
			}
		}, func(p node.NodeDraft) {
			p.References[0].Role, p.Params["duration"] = "changed", "99"
			p.ReferenceAdmission.Ready = false
			p.ReferenceAdmission.Kinds["image"] = node.DraftReferenceKindAdmission{}
		})
		if replanned := mustPlanEdit(t, f, target.ID, buildReq()); !replanned.ReferenceAdmission.Ready || replanned.ReferenceAdmission.Kinds["image"].Used != 2 {
			t.Fatalf("replanned = %#v", replanned)
		}

		noCat := newDraftPlanFixtureWithCatalog(t, nil)
		ncTarget := noCat.createNode(t, "video")
		if p := mustPlanEdit(t, noCat, ncTarget.ID, node.PlanNodeDraftEditRequest{
			Operation: node.DraftEditRefreshView,
			Draft: node.NodeDraft{
				Revision: 4, ExpectedRevision: 4, ProviderID: "removed", ProviderAvailable: true,
				ModelID: "removed", ModelAvailable: true, OrderedImageMode: true, InputMode: "first-last-frame",
				Params: map[string]string{}, ParamStash: map[string]map[string]string{},
				References: []node.ReferenceSlot{refAsset("u", "first_frame", "image/png")},
				Errors:     []string{"e"}, Warnings: []string{"w"},
			},
		}); p.ProviderAvailable || p.ModelAvailable || p.OrderedImageMode || p.ReferenceAdmission != nil || len(p.Errors) != 0 {
			t.Fatalf("catalogless refresh = %#v", p)
		}
	})

	t.Run("assess_admission_and_add_independent_asset", func(t *testing.T) {
		t.Parallel()
		f := newDraftPlanFixture(t)
		target := f.createNode(t, "video")
		draft, _ := f.nodes.GetNodeDraft(f.ctx, target.ID)
		draft.InputMode = "first-last-frame"
		draft, _ = f.nodes.SaveNodeDraft(f.ctx, target.ID, draft)
		img1, img2 := f.importImage(t, "a1.png"), f.importImage(t, "a2.png")
		txtAsset, _ := f.assets.CreateText(f.ctx, "project", "占位")

		oneImg := withDraft(draft, func(d *node.NodeDraft) {
			d.References = []node.ReferenceSlot{refAsset(img1.ID, "first_frame", "image/png")}
		})
		occupied := withDraft(draft, func(d *node.NodeDraft) {
			d.References = []node.ReferenceSlot{refAsset(txtAsset.ID, "first_frame"), refAsset(txtAsset.ID, "last_frame")}
		})
		for _, tc := range []struct {
			name, kind, wantRole, wantReason string
			d                                node.NodeDraft
			reserved                         map[string]int
			wantAllowed                      bool
		}{
			{"empty", "image", "first_frame", "", draft, nil, true},
			{"reserved_full", "image", "", "该输入模式最多支持 2 个图片参考", oneImg, map[string]int{"image": 1}, false},
			{"neg_reserved", "image", "last_frame", "", oneImg, map[string]int{"image": -4}, true},
			{"audio_reject", "audio", "", "当前输入模式不接受该媒体类型", draft, nil, false},
			{"occupied_roles", "image", "", "没有可用的参考角色", occupied, nil, false},
			{"empty_provider", "image", "", "节点草稿尚未加载", node.NodeDraft{InputMode: "first-last-frame"}, nil, false},
			{"missing_provider", "image", "", "节点草稿尚未加载", withDraft(draft, func(d *node.NodeDraft) { d.ProviderID = "missing-provider" }), nil, false},
			{"missing_model", "image", "", "节点草稿尚未加载", withDraft(draft, func(d *node.NodeDraft) { d.ModelID = "missing-model" }), nil, false},
			{"kind_mismatch", "image", "", "节点草稿尚未加载", withDraft(draft, func(d *node.NodeDraft) { d.ModelID = "image-01" }), nil, false},
			{"unsupported_mode", "image", "", "节点草稿尚未加载", withDraft(draft, func(d *node.NodeDraft) { d.InputMode = "missing-mode" }), nil, false},
		} {
			r, err := f.nodes.AssessDraftReferenceAdmission(f.ctx, target.ID, node.AssessDraftReferenceAdmissionRequest{
				Draft: tc.d, Kind: tc.kind, ReservedPendingKinds: tc.reserved,
			})
			if err != nil || r.Allowed != tc.wantAllowed || r.Role != tc.wantRole || r.Reason != tc.wantReason {
				t.Fatalf("assess %s = %#v, %v", tc.name, r, err)
			}
		}
		if _, err := f.nodes.AssessDraftReferenceAdmission(f.ctx, "missing", node.AssessDraftReferenceAdmissionRequest{Draft: draft, Kind: "image"}); err == nil {
			t.Fatal("missing node assess succeeded")
		}
		noCat := newDraftPlanFixtureWithCatalog(t, nil)
		ncTarget := noCat.createNode(t, "video")
		if r, err := noCat.nodes.AssessDraftReferenceAdmission(noCat.ctx, ncTarget.ID, node.AssessDraftReferenceAdmissionRequest{Draft: draft, Kind: "image"}); err != nil || r.Allowed || r.Reason != "节点草稿尚未加载" {
			t.Fatalf("catalogless assess = %#v, %v", r, err)
		}

		planAdd := func(d node.NodeDraft, assetID string, reserved map[string]int) (node.NodeDraft, error) {
			return f.nodes.PlanNodeDraftEdit(f.ctx, target.ID, node.PlanNodeDraftEditRequest{
				Operation: node.DraftEditAddIndependentAsset, Draft: d, AssetID: assetID, Kind: "image", ReservedPendingKinds: reserved,
			})
		}
		if dup1, err := planAdd(draft, img1.ID, nil); err != nil {
			t.Fatal(err)
		} else {
			dup2, err := planAdd(dup1, img1.ID, nil)
			if err != nil {
				t.Fatal(err)
			}
			assertPlannedIdentities(t, dup2.References, []string{img1.ID, img1.ID})
			assertPlannedRoles(t, dup2.References, []string{"first_frame", "last_frame"})
		}
		legacy := draft
		legacy.References = []node.ReferenceSlot{refAsset(img1.ID, "reference", "image/png")}
		renorm, err := planAdd(legacy, img2.ID, nil)
		if err != nil {
			t.Fatal(err)
		}
		assertPlannedRoles(t, renorm.References, []string{"first_frame", "last_frame"})
		buildAddReq := func() node.PlanNodeDraftEditRequest {
			return node.PlanNodeDraftEditRequest{Operation: node.DraftEditAddIndependentAsset, Draft: oneImg, AssetID: img2.ID, Kind: "image"}
		}
		added := assertPlanReadOnly(t, f, target.ID, buildAddReq, nil, nil)
		assertPlannedIdentities(t, added.References, []string{img1.ID, img2.ID})
		assertPlannedRoles(t, added.References, []string{"first_frame", "last_frame"})

		otherAsset := importTestImage(t, f.assets, "other-project", "other.png", 3, 3)
		textMode := draft
		textMode.InputMode = "text-to-video"
		unloaded := draft
		unloaded.ProviderID, unloaded.ModelID = "", ""
		for _, tc := range []struct {
			name    string
			d       node.NodeDraft
			aid     string
			res     map[string]int
			wantSub string
		}{
			{"reserved_limit", oneImg, img2.ID, map[string]int{"image": 1}, "该输入模式最多支持 2 个图片参考"},
			{"occupied_roles", occupied, img1.ID, nil, "没有可用的参考角色"},
			{"text_mode", textMode, img1.ID, nil, "当前输入模式不接受该媒体类型"},
			{"empty_asset", draft, "", nil, "缺少 asset_id"},
			{"missing_asset", draft, "missing-asset", nil, "not found"},
			{"other_project", draft, otherAsset.ID, nil, "请选择本项目媒体素材"},
			{"text_asset", draft, txtAsset.ID, nil, "请选择本项目媒体素材"},
			{"unloaded", unloaded, img1.ID, nil, "节点草稿尚未加载"},
		} {
			if _, err := planAdd(tc.d, tc.aid, tc.res); err == nil || !strings.Contains(err.Error(), tc.wantSub) {
				t.Fatalf("add %s err = %v, want %q", tc.name, err, tc.wantSub)
			}
		}
		if _, err := f.nodes.PlanNodeDraftEdit(f.ctx, "missing", buildAddReq()); err == nil {
			t.Fatal("missing node add succeeded")
		}
		ncAsset := noCat.importImage(t, "nc-add.png")
		if _, err := noCat.nodes.PlanNodeDraftEdit(noCat.ctx, ncTarget.ID, node.PlanNodeDraftEditRequest{
			Operation: node.DraftEditAddIndependentAsset, Draft: node.NodeDraft{InputMode: "first-last-frame"}, AssetID: ncAsset.ID, Kind: "image",
		}); err == nil || err.Error() != "node: 节点草稿尚未加载" {
			t.Fatalf("catalogless add err = %v", err)
		}
	})
}
