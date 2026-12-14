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

	createFilledImage := func(name string) node.Node {
		t.Helper()
		n := f.createNode(t, "image")
		img := f.importImage(t, name)
		filled, err := f.nodes.SetNodeContent(ctx, n.ID, img.ID)
		if err != nil {
			t.Fatal(err)
		}
		return filled
	}
	createFilledText := func(body string) node.Node {
		t.Helper()
		n := f.createNode(t, "text")
		filled, err := f.nodes.FillEmptyTextNode(ctx, n.ID, body)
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
		if _, err := f.nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
			t.Fatal(err)
		}

		src1 := createFilledImage("picker-1.png")
		src2 := createFilledImage("picker-2.png")
		src3 := createFilledImage("picker-3.png")
		txt := createFilledText("镜头描述正文")

		if err := f.nodes.AddPickerNodeReference(ctx, src1.ID, target.ID); err != nil {
			t.Fatalf("first image picker ref failed: %v", err)
		}
		// Duplicate link rejected
		if err := f.nodes.AddPickerNodeReference(ctx, src1.ID, target.ID); err == nil {
			t.Fatal("expected duplicate picker reference to fail")
		}
		// Self-reference rejected
		if err := f.nodes.AddPickerNodeReference(ctx, target.ID, target.ID); err == nil {
			t.Fatal("expected self picker reference to fail")
		}
		// Second image fills 2/2 quota and gets normalized to first_frame / last_frame
		if err := f.nodes.AddPickerNodeReference(ctx, src2.ID, target.ID); err != nil {
			t.Fatalf("second image picker ref failed: %v", err)
		}
		// Third image rejected when quota became full
		if err := f.nodes.AddPickerNodeReference(ctx, src3.ID, target.ID); err == nil {
			t.Fatal("expected 3rd image in first-last-frame to be rejected")
		}
		// Unreferenced non-empty text node still allowed even when media quota is 2/2 full
		if err := f.nodes.AddPickerNodeReference(ctx, txt.ID, target.ID); err != nil {
			t.Fatalf("text picker ref while media full failed: %v", err)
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
		if len(updatedConfig.References) != 3 {
			t.Fatalf("config references = %#v, want 3", updatedConfig.References)
		}
		for _, slot := range updatedConfig.References {
			if slot.ID == "" || slot.Kind != "node_reference" {
				t.Fatalf("invalid slot: %#v", slot)
			}
		}
		if updatedConfig.References[0].Role != "first_frame" || updatedConfig.References[1].Role != "last_frame" || updatedConfig.References[2].Role != "reference" {
			t.Fatalf("roles = [%s, %s, %s], want [first_frame, last_frame, reference]",
				updatedConfig.References[0].Role, updatedConfig.References[1].Role, updatedConfig.References[2].Role)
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
		if err := f.nodes.AddPickerNodeReference(ctx, emptyImg.ID, target.ID); err == nil {
			t.Fatal("expected empty image source to be rejected")
		}
		// Empty text node (cleared to whitespace) rejected
		txt := createFilledText("初始内容")
		if _, err := f.nodes.UpdateTextNodeBody(ctx, txt.ID, "   \n  "); err != nil {
			t.Fatal(err)
		}
		if err := f.nodes.AddPickerNodeReference(ctx, txt.ID, target.ID); err == nil {
			t.Fatal("expected whitespace-only text source to be rejected")
		}
		// Filled image rejected in text-to-video mode
		filledImg := createFilledImage("t2v-reject.png")
		if err := f.nodes.AddPickerNodeReference(ctx, filledImg.ID, target.ID); err == nil {
			t.Fatal("expected image in text-to-video to be rejected")
		}
		// Non-empty text accepted in text-to-video mode
		validTxt := createFilledText("有效脚本文本")
		if err := f.nodes.AddPickerNodeReference(ctx, validTxt.ID, target.ID); err != nil {
			t.Fatalf("text in text-to-video failed: %v", err)
		}
		// Ordinary canvas drag-wire still allows wiring empty/incompatible nodes without breaking contract
		if err := f.nodes.AddNodeReference(ctx, emptyImg.ID, target.ID); err != nil {
			t.Fatalf("ordinary AddNodeReference should keep existing contract: %v", err)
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
		err := f.nodes.AddPickerNodeReference(ctx, src.ID, target.ID)
		if err == nil {
			t.Fatal("locked picker ref unexpectedly succeeded")
		}
		if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "node_locked" {
			t.Fatalf("locked picker ref err = %v, want node_locked", err)
		}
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
		if _, err := f.nodes.SetNodeContent(ctx, audNode.ID, aud.ID); err != nil {
			t.Fatal(err)
		}
		err = f.nodes.AddPickerNodeReference(ctx, audNode.ID, target.ID)
		if err == nil {
			t.Fatal("13th media picker ref unexpectedly succeeded")
		}
		if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "reference_media_limit_exceeded" ||
			appErr.Params["max"] != "12" {
			t.Fatalf("13th media picker ref err = %v, want reference_media_limit_exceeded", err)
		}
		txt := createFilledText(fmt.Sprintf("媒体满 12 后仍可引用文本"))
		if err := f.nodes.AddPickerNodeReference(ctx, txt.ID, target.ID); err != nil {
			t.Fatalf("text picker ref when omni 12/12 full failed: %v", err)
		}
	})
}
