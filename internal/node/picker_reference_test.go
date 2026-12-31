package node_test

import (
	"fmt"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestAddPickerNodeReferenceAtomicAndAdmission(t *testing.T) {
	t.Parallel()
	f := newConfigPlanFixture(t)
	ctx := f.ctx
	countNodeUpdates := func(nodeID string) func() int {
		events := 0
		unsub := f.changes.Subscribe(func(change platform.Change) {
			if change.Resource == platform.NodeResource && change.ID == nodeID && change.Kind == "updated" {
				events++
			}
		})
		t.Cleanup(unsub)
		return func() int { return events }
	}
	assertAppCode := func(t *testing.T, err error, want string) {
		t.Helper()
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != want {
			t.Fatalf("err = %v, want app error code %q", err, want)
		}
	}
	findSlot := func(t *testing.T, cfg node.NodeConfig, slotID string) node.ReferenceSlot {
		t.Helper()
		for _, slot := range cfg.References {
			if slot.ID == slotID {
				return slot
			}
		}
		t.Fatalf("slot %q not found in returned config references %#v", slotID, cfg.References)
		return node.ReferenceSlot{}
	}

	createFilledImage := func(name string) node.Node {
		t.Helper()
		n := f.createNode(t, "image")
		img := f.importImage(t, name)
		filled, err := f.nodes.FillEmptyNodeFromAsset(ctx, n.ID, img.ID)
		if err != nil {
			t.Fatal(err)
		}
		return filled
	}
	createFilledText := func(body string) node.Node {
		t.Helper()
		n := f.createNode(t, "text")
		filled, err := f.nodes.UpdateTextNodeBody(ctx, n.ID, body)
		if err != nil {
			t.Fatal(err)
		}
		return filled
	}

	t.Run("first_last_frame_quota_duplicate_and_text_bypass", func(t *testing.T) {
		target := f.createNode(t, "video")
		config, err := f.nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		config.InputMode = "first-last-frame"
		savedMode, err := f.nodes.SaveNodeConfig(ctx, target.ID, config)
		if err != nil {
			t.Fatal(err)
		}
		updates := countNodeUpdates(target.ID)

		src1 := createFilledImage("picker-1.png")
		src2 := createFilledImage("picker-2.png")
		src3 := createFilledImage("picker-3.png")
		txt := createFilledText("镜头描述正文")

		if _, err := f.store.Transaction(ctx, []sqlite.Statement{{
			SQL: `INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('other-project','Other',0,0,1,1,1)`,
		}}); err != nil {
			t.Fatal(err)
		}
		crossProjectSrc, err := f.nodes.CreateNodeForTest(ctx, "other-project", "image")
		if err != nil {
			t.Fatal(err)
		}

		res1, err := f.nodes.AddPickerNodeReference(ctx, src1.ID, target.ID)
		if err != nil {
			t.Fatalf("first image picker ref failed: %v", err)
		}
		if res1.SlotID == "" || res1.Config.Revision != savedMode.Revision+1 || res1.Config.ExpectedRevision != res1.Config.Revision {
			t.Fatalf("res1 = %#v, want non-empty slot and revision %d", res1, savedMode.Revision+1)
		}
		if res1.Config.InputMode != "first-last-frame" || res1.Config.Evaluated.ActiveMode != "first-last-frame" || res1.Config.ReferenceAdmission == nil {
			t.Fatalf("res1 view incomplete: %#v", res1.Config)
		}
		slot1 := findSlot(t, res1.Config, res1.SlotID)
		if slot1.Kind != "node_reference" || slot1.SourceNodeID != src1.ID || slot1.AssetID != src1.CurrentAssetID || slot1.Media == nil {
			t.Fatalf("slot1 = %#v, want populated media preview for %s", slot1, src1.ID)
		}
		if got := updates(); got != 1 {
			t.Fatalf("updates after first link = %d, want 1", got)
		}
		// Duplicate link rejected without publishing update event
		_, err = f.nodes.AddPickerNodeReference(ctx, src1.ID, target.ID)
		assertAppCode(t, err, "node_already_referenced")
		// Self-reference rejected
		_, err = f.nodes.AddPickerNodeReference(ctx, target.ID, target.ID)
		assertAppCode(t, err, "cannot_reference_self")
		// Cross-project reference rejected
		_, err = f.nodes.AddPickerNodeReference(ctx, crossProjectSrc.ID, target.ID)
		assertAppCode(t, err, "cannot_reference_cross_project")
		if got := updates(); got != 1 {
			t.Fatalf("updates after rejected links = %d, want 1", got)
		}
		// Second image fills 2/2 quota and gets normalized to first_frame / last_frame
		projectID, res2, added, err := f.nodes.AddPickerNodeReferenceCaptured(ctx, src2.ID, target.ID)
		if err != nil || !added || projectID != target.ProjectID {
			t.Fatalf("second image picker ref = (%q, %#v, %v, %v)", projectID, res2, added, err)
		}
		if res2.SlotID == "" || res2.SlotID == res1.SlotID || res2.Config.Revision != res1.Config.Revision+1 {
			t.Fatalf("res2 = %#v", res2)
		}
		slot2 := findSlot(t, res2.Config, res2.SlotID)
		if slot2.SourceNodeID != src2.ID || slot2.Media == nil || res2.Config.ReferenceAdmission == nil || res2.Config.ReferenceAdmission.MediaUsed != 2 {
			t.Fatalf("res2 slot/admission = %#v / %#v", slot2, res2.Config.ReferenceAdmission)
		}
		if got := updates(); got != 2 {
			t.Fatalf("updates after second link = %d, want 2", got)
		}
		// Third image rejected when quota became full
		if _, err := f.nodes.AddPickerNodeReference(ctx, src3.ID, target.ID); err == nil {
			t.Fatal("expected 3rd image in first-last-frame to be rejected")
		}
		// Unreferenced non-empty text node still allowed even when media quota is 2/2 full
		resTxt, err := f.nodes.AddPickerNodeReference(ctx, txt.ID, target.ID)
		if err != nil {
			t.Fatalf("text picker ref while media full failed: %v", err)
		}
		if resTxt.SlotID == "" || resTxt.Config.Revision != res2.Config.Revision+1 || resTxt.Config.InputMode != "first-last-frame" {
			t.Fatalf("resTxt = %#v", resTxt)
		}
		slotTxt := findSlot(t, resTxt.Config, resTxt.SlotID)
		if slotTxt.SourceNodeID != txt.ID || slotTxt.Role != "reference" {
			t.Fatalf("slotTxt = %#v", slotTxt)
		}
		if got := updates(); got != 3 {
			t.Fatalf("updates after text link = %d, want 3", got)
		}

		updatedTarget, err := f.nodes.GetNode(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		if len(updatedTarget.NodeReferences) != 3 {
			t.Fatalf("node_references count = %d, want 3", len(updatedTarget.NodeReferences))
		}
		updatedConfig, err := f.nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		if len(resTxt.Config.References) != 3 || len(updatedConfig.References) != 3 {
			t.Fatalf("config references = %#v / %#v, want 3", resTxt.Config.References, updatedConfig.References)
		}
		for i, slot := range resTxt.Config.References {
			if slot.ID == "" || slot.Kind != "node_reference" || slot.ID != updatedConfig.References[i].ID {
				t.Fatalf("invalid or mismatched slot[%d]: returned=%#v stored=%#v", i, slot, updatedConfig.References[i])
			}
		}
		if resTxt.Config.References[0].Role != "first_frame" || resTxt.Config.References[1].Role != "last_frame" || resTxt.Config.References[2].Role != "reference" {
			t.Fatalf("roles = [%s, %s, %s], want [first_frame, last_frame, reference]",
				resTxt.Config.References[0].Role, resTxt.Config.References[1].Role, resTxt.Config.References[2].Role)
		}
	})

	t.Run("empty_source_and_incompatible_mode_rejected", func(t *testing.T) {
		target := f.createNode(t, "video")
		config, err := f.nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		config.InputMode = "text-to-video"
		if _, err := f.nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
			t.Fatal(err)
		}

		emptyImg := f.createNode(t, "image")
		_, err = f.nodes.AddPickerNodeReference(ctx, emptyImg.ID, target.ID)
		assertAppCode(t, err, "source_node_empty")
		// Empty text node (cleared to whitespace) rejected
		txt := createFilledText("初始内容")
		if _, err := f.nodes.UpdateTextNodeBody(ctx, txt.ID, "   \n  "); err != nil {
			t.Fatal(err)
		}
		_, err = f.nodes.AddPickerNodeReference(ctx, txt.ID, target.ID)
		assertAppCode(t, err, "source_text_empty")
		// Filled image rejected in text-to-video mode
		filledImg := createFilledImage("t2v-reject.png")
		if _, err := f.nodes.AddPickerNodeReference(ctx, filledImg.ID, target.ID); err == nil {
			t.Fatal("expected image in text-to-video to be rejected")
		}
		// Non-empty text accepted in text-to-video mode
		validTxt := createFilledText("有效脚本文本")
		resTxt, err := f.nodes.AddPickerNodeReference(ctx, validTxt.ID, target.ID)
		if err != nil || resTxt.SlotID == "" || resTxt.Config.InputMode != "text-to-video" {
			t.Fatalf("text in text-to-video = %#v, err=%v", resTxt, err)
		}
		// Ordinary canvas drag-wire still allows wiring empty/incompatible nodes without breaking contract
		if err := f.nodes.AddNodeReference(ctx, emptyImg.ID, target.ID); err != nil {
			t.Fatalf("ordinary AddNodeReference should keep existing contract: %v", err)
		}
	})

	t.Run("missing_source_returns_source_node_not_found", func(t *testing.T) {
		target := f.createNode(t, "video")
		updates := countNodeUpdates(target.ID)
		_, err := f.nodes.AddPickerNodeReference(ctx, "missing-source-node", target.ID)
		assertAppCode(t, err, "source_node_not_found")
		if got := updates(); got != 0 {
			t.Fatalf("updates after missing source link = %d, want 0", got)
		}
		updatedTarget, err := f.nodes.GetNode(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		if len(updatedTarget.NodeReferences) != 0 {
			t.Fatalf("node_references after missing source link = %#v, want empty", updatedTarget.NodeReferences)
		}
	})

	t.Run("readonly_task_lock_rejected", func(t *testing.T) {
		target := f.createNode(t, "video")
		src := createFilledImage("locked-src.png")
		if _, err := f.store.Transaction(ctx, []sqlite.Statement{{
			SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('task-lock-1',?,?,'video','running','p1','MiniMax-H3','omni-reference',1,1)`,
			Args: []any{target.ProjectID, target.ID},
		}}); err != nil {
			t.Fatal(err)
		}
		_, err := f.nodes.AddPickerNodeReference(ctx, src.ID, target.ID)
		assertAppCode(t, err, "node_locked")
	})

	t.Run("omni_total_media_12_limit_enforced_while_text_allowed", func(t *testing.T) {
		target := f.createNode(t, "video")
		config, err := f.nodes.GetNodeConfig(ctx, target.ID)
		if err != nil {
			t.Fatal(err)
		}
		config.InputMode = "omni-reference"
		img := f.importImage(t, "omni-img.png")
		vid := importTestVideoMP4(t, f.assets, "project", "omni-vid.mp4")
		refs := make([]node.ReferenceSlot, 0, 12)
		for i := range 9 {
			_ = i
			refs = append(refs, node.ReferenceSlot{Kind: "independent_asset", AssetID: img.ID, Role: "reference"})
		}
		for i := range 3 {
			_ = i
			refs = append(refs, node.ReferenceSlot{Kind: "independent_asset", AssetID: vid.ID, Role: "reference"})
		}
		config.References = refs
		saved, err := f.nodes.SaveNodeConfig(ctx, target.ID, config)
		if err != nil {
			t.Fatal(err)
		}
		if saved.ReferenceAdmission == nil || saved.ReferenceAdmission.MediaUsed != 12 || saved.ReferenceAdmission.MediaLimit != 12 {
			t.Fatalf("admission = %#v", saved.ReferenceAdmission)
		}

		audNode := f.createNode(t, "audio")
		aud := importTestAudioWAV(t, f.assets, "project", "omni-aud.wav")
		if _, err := f.nodes.FillEmptyNodeFromAsset(ctx, audNode.ID, aud.ID); err != nil {
			t.Fatal(err)
		}
		_, err = f.nodes.AddPickerNodeReference(ctx, audNode.ID, target.ID)
		if err == nil {
			t.Fatal("13th media picker ref unexpectedly succeeded")
		}
		if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "reference_media_limit_exceeded" ||
			appErr.Params["max"] != "12" {
			t.Fatalf("13th media picker ref err = %v, want reference_media_limit_exceeded", err)
		}
		txt := createFilledText(fmt.Sprintf("媒体满 12 后仍可引用文本"))
		if resTxt, err := f.nodes.AddPickerNodeReference(ctx, txt.ID, target.ID); err != nil || resTxt.SlotID == "" {
			t.Fatalf("text picker ref when omni 12/12 full = %#v, err=%v", resTxt, err)
		}
	})
}
