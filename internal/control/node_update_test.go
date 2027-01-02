package control_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/testkit"
)

func createFakeImageProvider(t *testing.T, createFn func(context.Context, generation.CreateProviderInput) (generation.ProviderSummary, error)) generation.ProviderSummary {
	t.Helper()
	provider, err := createFn(context.Background(), generation.CreateProviderInput{
		Name:    "Fake Update Provider",
		BaseURL: "https://example.invalid",
		APIKey:  "secret-update-key",
		Models: []generation.ProviderModelInput{
			{ModelID: "fake-img", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Binding: "protocol/fake/img", Enabled: true},
		},
	})
	if err != nil {
		t.Fatalf("CreateProvider: %v", err)
	}
	return provider
}

func TestControlNodeUpdateMultiDimensionAndPromptRoundTrip(t *testing.T) {
	t.Parallel()
	services, dataDir, run := openControlFixture(t, withFake25OptionImageModel)
	ctx := context.Background()

	provider := createFakeImageProvider(t, services.Catalog.CreateProvider)
	proj, err := services.Projects.CreateProject(ctx, "Node Update RoundTrip")
	if err != nil {
		t.Fatal(err)
	}
	target, err := services.Undo.CreateCanvasNode(ctx, proj.ID, "image", 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	sourceText, err := services.Projects.CreateCanvasNodeWithText(ctx, proj.ID, "hero description", -200, 0)
	if err != nil {
		t.Fatal(err)
	}
	emptyAudio, err := services.Projects.CreateCanvasNode(ctx, proj.ID, "audio", 400, 0)
	if err != nil {
		t.Fatal(err)
	}

	localDir := t.TempDir()
	refFile := filepath.Base(testkit.WritePNG(t, localDir, "ref-slot.png", 32, 32))
	mainFile := filepath.Base(testkit.WritePNG(t, localDir, "main-content.png", 80, 60))

	// Add two real reference slots via `node ref add`.
	code, out, errOut := run(localDir, "node", "ref", "add", "--node", target.Node.ID, "--source-node", sourceText.Node.ID)
	r1 := assertOKEnvelope[controlwire.NodeRefResult](t, code, out, errOut)
	code, out, errOut = run(localDir, "node", "ref", "add", "--node", target.Node.ID, "--file", refFile)
	r2 := assertOKEnvelope[controlwire.NodeRefResult](t, code, out, errOut)

	// Seed model and params to verify --delete-param removes 'drop' while preserving 'keep' atomically.
	code, out, errOut = run(localDir, "node", "update", target.Node.ID,
		"--provider", provider.ID,
		"--model", "fake-img",
		"--mode", "reference",
		"--param", "keep=yes",
		"--param", "drop=remove_me",
	)
	_ = assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut)

	undoBefore, err := services.Undo.State(ctx, proj.ID)
	if err != nil || !undoBefore.CanUndo {
		t.Fatalf("expected seeded undo state, got %+v err=%v", undoBefore, err)
	}

	promptExpr := "lead @{" + r1.Data.SlotID + `} literal \@{raw} tail @{` + r2.Data.SlotID + "}"
	code, out, errOut = run(localDir, "node", "update", target.Node.ID,
		"--name", "Hero Frame",
		"--x", "-120",
		"--y", "80",
		"--width", "360",
		"--height", "240",
		"--file", mainFile,
		"--provider", provider.ID,
		"--model", "fake-img",
		"--mode", "reference",
		"--param", "style=opt-05",
		"--param", "custom=a,b=c",
		"--delete-param", "drop",
		"--count", "2",
		"--prompt", promptExpr,
	)
	upd := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut)

	if upd.Data.Name != "Hero Frame" || upd.Data.X != -120 || upd.Data.Y != 80 || upd.Data.Width != 360 || upd.Data.Height != 240 {
		t.Fatalf("unexpected identity/layout after update: %+v", upd.Data)
	}
	if !upd.Data.TypeLocked || upd.Data.CurrentAssetID == "" || upd.Data.Media == nil || !upd.Data.Media.ReadOnly || upd.Data.Media.Width != 80 || upd.Data.Media.Height != 60 || !strings.HasPrefix(upd.Data.Media.FilePath, dataDir) {
		t.Fatalf("unexpected media after update: %+v", upd.Data.Media)
	}
	if upd.Data.Config == nil || upd.Data.Config.ProviderID != provider.ID || upd.Data.Config.ModelID != "fake-img" || upd.Data.Config.InputMode != "reference" || upd.Data.Config.CandidateCount != 2 {
		t.Fatalf("unexpected config after update: %+v", upd.Data.Config)
	}
	if upd.Data.Config.Prompt != promptExpr {
		t.Fatalf("prompt roundtrip mismatch: got %q want %q", upd.Data.Config.Prompt, promptExpr)
	}
	if upd.Data.Config.Params["style"] != "opt-05" || upd.Data.Config.Params["custom"] != "a,b=c" || upd.Data.Config.Params["keep"] != "yes" {
		t.Fatalf("unexpected params after update: %+v", upd.Data.Config.Params)
	}
	if _, exists := upd.Data.Config.Params["drop"]; exists {
		t.Fatalf("expected param 'drop' deleted, got %+v", upd.Data.Config.Params)
	}
	if len(upd.Data.Config.References) != 2 {
		t.Fatalf("expected existing reference slots preserved, got %+v", upd.Data.Config.References)
	}

	// Confirm `node get` returns the exact symmetric prompt and state.
	code, out, errOut = run(localDir, "node", "get", target.Node.ID)
	got := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut)
	if got.Data.Config == nil || got.Data.Config.Prompt != promptExpr || got.Data.Name != "Hero Frame" || got.Data.X != -120 || got.Data.Y != 80 || got.Data.Width != 360 || got.Data.Height != 240 {
		t.Fatalf("node get mismatch after update: %+v", got.Data)
	}

	// Empty audio node -> atomic type change to text + initial text body + text layout.
	code, out, errOut = run(localDir, "node", "update", emptyAudio.Node.ID,
		"--type", "text",
		"--text", "first draft",
		"--width", "320",
		"--height", "200",
		"--name", "Brief",
	)
	txtUpd := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut)
	if txtUpd.Data.Type != "text" || !txtUpd.Data.TypeLocked || txtUpd.Data.Name != "Brief" || txtUpd.Data.TextBody == nil || *txtUpd.Data.TextBody != "first draft" || txtUpd.Data.Width != 320 || txtUpd.Data.Height != 200 {
		t.Fatalf("unexpected empty->text atomic update: %+v", txtUpd.Data)
	}

	// Replace text body on existing text node.
	code, out, errOut = run(localDir, "node", "update", emptyAudio.Node.ID, "--text", "revised draft")
	txtRev := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut)
	if txtRev.Data.TextBody == nil || *txtRev.Data.TextBody != "revised draft" {
		t.Fatalf("unexpected revised text body: %+v", txtRev.Data)
	}

	// Replace media node content with an existing project asset ID.
	altAsset, err := services.Assets.ImportMediaFile(ctx, proj.ID, testkit.WritePNG(t, localDir, "alt-content.png", 52, 44))
	if err != nil {
		t.Fatal(err)
	}
	code, out, errOut = run(localDir, "node", "update", target.Node.ID, "--asset", altAsset.ID)
	assetUpd := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut)
	if assetUpd.Data.CurrentAssetID != altAsset.ID || assetUpd.Data.Media == nil || assetUpd.Data.Media.Width != 52 || assetUpd.Data.Media.Height != 44 {
		t.Fatalf("unexpected --asset replacement: %+v", assetUpd.Data)
	}

	// Undo stack must remain untouched across all CLI node updates.
	undoAfter, err := services.Undo.State(ctx, proj.ID)
	if err != nil || undoAfter != undoBefore {
		t.Fatalf("undo stack polluted by node update: before=%+v after=%+v err=%v", undoBefore, undoAfter, err)
	}
}

func countMediaFiles(t *testing.T, dataDir string) int {
	t.Helper()
	mediaDir := filepath.Join(dataDir, "media")
	entries, err := os.ReadDir(mediaDir)
	if os.IsNotExist(err) {
		return 0
	}
	if err != nil {
		t.Fatalf("ReadDir(%s): %v", mediaDir, err)
	}
	return len(entries)
}

func TestControlNodeUpdateAtomicRollbackAndZeroFileResidue(t *testing.T) {
	t.Parallel()
	services, dataDir, run := openControlFixture(t, withFake25OptionImageModel)
	ctx := context.Background()

	provider := createFakeImageProvider(t, services.Catalog.CreateProvider)
	proj, err := services.Projects.CreateProject(ctx, "Node Update Rollback")
	if err != nil {
		t.Fatal(err)
	}
	localDir := t.TempDir()
	seedFile := filepath.Base(testkit.WritePNG(t, localDir, "seed.png", 40, 30))
	rollbackFile := filepath.Base(testkit.WritePNG(t, localDir, "should-not-persist.png", 96, 72))

	target, err := services.Projects.CreateCanvasNodeFromMediaFile(ctx, proj.ID, filepath.Join(localDir, seedFile), 50, 60)
	if err != nil {
		t.Fatal(err)
	}
	code, out, errOut := run(localDir, "node", "update", target.Node.ID,
		"--name", "Original",
		"--provider", provider.ID,
		"--model", "fake-img",
		"--mode", "reference",
		"--prompt", "original prompt",
	)
	baseline := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut).Data

	mediaBefore := countMediaFiles(t, dataDir)
	blobsBefore := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM blobs")
	assetsBefore := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM project_assets")

	badCases := []struct {
		name     string
		wantExit int
		wantCode string
		args     []string
	}{
		{
			name:     "invalid_prompt_syntax",
			wantExit: controlwire.ExitInvalidArgs,
			wantCode: "invalid_prompt_ref_syntax",
			args:     []string{"--name", "Dirty1", "--x", "999", "--file", rollbackFile, "--prompt", "broken @{unclosed"},
		},
		{
			name:     "invalid_layout_width",
			wantExit: controlwire.ExitInvalidArgs,
			wantCode: "invalid_canvas_layout",
			args:     []string{"--name", "Dirty2", "--width", "10", "--file", rollbackFile, "--prompt", "new prompt"},
		},
		{
			name:     "type_locked_change",
			wantExit: controlwire.ExitFailed,
			wantCode: "node_type_locked",
			args:     []string{"--name", "Dirty3", "--type", "video", "--file", rollbackFile},
		},
		{
			name:     "unsupported_input_mode",
			wantExit: controlwire.ExitInvalidArgs,
			wantCode: "input_mode_unsupported",
			args:     []string{"--name", "Dirty4", "--x", "888", "--mode", "no-such-mode", "--file", rollbackFile},
		},
		{
			name:     "reject_prompt_tokens_json_flag",
			wantExit: controlwire.ExitInvalidArgs,
			wantCode: controlwire.CodeInvalidArgs,
			args:     []string{"--prompt-tokens-json", `[{"type":"text","text":"x"}]`},
		},
	}

	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			fullArgs := append([]string{"node", "update", target.Node.ID}, tc.args...)
			code, out, errOut := run(localDir, fullArgs...)
			assertErrorEnvelope(t, code, tc.wantExit, out, errOut, tc.wantCode)

			if got := countMediaFiles(t, dataDir); got != mediaBefore {
				t.Fatalf("staged media leaked: got %d files, want %d", got, mediaBefore)
			}
			if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM blobs"); got != blobsBefore {
				t.Fatalf("blobs count changed: got %d, want %d", got, blobsBefore)
			}
			if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM project_assets"); got != assetsBefore {
				t.Fatalf("project_assets count changed: got %d, want %d", got, assetsBefore)
			}
			code, out, errOut = run(localDir, "node", "get", target.Node.ID)
			after := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut).Data
			if after.Name != baseline.Name || after.X != baseline.X || after.Y != baseline.Y || after.Width != baseline.Width ||
				after.CurrentAssetID != baseline.CurrentAssetID || after.Config.Revision != baseline.Config.Revision ||
				after.Config.Prompt != baseline.Config.Prompt {
				t.Fatalf("node mutated despite rollback: before=%+v after=%+v", baseline, after)
			}
		})
	}

	// Non-terminal task locks node against compound update (zero file residue).
	if _, err := services.Store.Transaction(ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('lock-t1',?,?,'image','running',?,'fake-img','reference',1,1)`,
		Args: []any{proj.ID, target.Node.ID, provider.ID},
	}}); err != nil {
		t.Fatal(err)
	}
	code, out, errOut = run(localDir, "node", "update", target.Node.ID, "--name", "Blocked", "--file", rollbackFile, "--prompt", "blocked")
	assertErrorEnvelope(t, code, controlwire.ExitFailed, out, errOut, controlwire.CodeNodeLocked)
	if got := countMediaFiles(t, dataDir); got != mediaBefore {
		t.Fatalf("locked node update leaked staged media: got %d, want %d", got, mediaBefore)
	}
	if _, err := services.Store.Transaction(ctx, []sqlite.Statement{{SQL: `DELETE FROM generation_tasks WHERE id='lock-t1'`}}); err != nil {
		t.Fatal(err)
	}

	// Raw HTTP JSON must reject unknown `prompt_tokens` array field.
	disc, err := controlwire.ReadDiscovery(dataDir)
	if err != nil {
		t.Fatalf("ReadDiscovery: %v", err)
	}
	httpReq, err := http.NewRequest(http.MethodPost, "http://"+disc.Addr+controlwire.OpsPrefix+controlwire.OpNodeUpdate,
		bytes.NewBufferString(`{"node_id":"`+target.Node.ID+`","prompt_tokens":[{"type":"text","text":"hi"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	httpReq.Header.Set("Authorization", "Bearer "+disc.Token)
	httpReq.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(httpReq)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var httpErrEnv controlwire.ErrorEnvelope
	if err := json.NewDecoder(resp.Body).Decode(&httpErrEnv); err != nil || httpErrEnv.OK || httpErrEnv.Error == nil || httpErrEnv.Error.Code != controlwire.CodeInvalidJSON {
		t.Fatalf("expected invalid_json rejecting prompt_tokens, got status=%d env=%+v err=%v", resp.StatusCode, httpErrEnv, err)
	}

	// Alias syntax like @{node:<id>} must NOT be resolved to a node; validation reports missing_slot.
	code, out, errOut = run(localDir, "node", "update", target.Node.ID, "--prompt", "bad @{node:"+target.Node.ID+"}")
	aliasRes := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut).Data
	foundMissingSlot := false
	for _, issue := range aliasRes.Config.Validation.SubmitErrors {
		if issue.Code == "prompt_ref_invalid" && issue.Params["reason"] == "missing_slot" {
			foundMissingSlot = true
			break
		}
	}
	if !foundMissingSlot || aliasRes.Config.Validation.CanSubmit {
		t.Fatalf("expected @{node:...} alias to fail validation as missing_slot, got %+v", aliasRes.Config.Validation)
	}
}

func TestControlNodeUpdateRevisionConflictAndSavedPrompt(t *testing.T) {
	t.Parallel()
	services, dataDir, run := openControlFixture(t, withFake25OptionImageModel)
	ctx := context.Background()

	provider := createFakeImageProvider(t, services.Catalog.CreateProvider)
	proj, err := services.Projects.CreateProject(ctx, "Revision and SavedPrompt")
	if err != nil {
		t.Fatal(err)
	}
	target, err := services.Undo.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	videoNode, err := services.Projects.CreateCanvasNode(ctx, proj.ID, "video", 400, 0)
	if err != nil {
		t.Fatal(err)
	}
	undoBefore, err := services.Undo.State(ctx, proj.ID)
	if err != nil || !undoBefore.CanUndo {
		t.Fatalf("expected seeded undo state, got %+v err=%v", undoBefore, err)
	}

	localDir := t.TempDir()
	refPNG := testkit.WritePNG(t, localDir, "sp-ref.png", 36, 28)
	outPNG := testkit.WritePNG(t, localDir, "sp-out.png", 64, 64)
	unusedFile := filepath.Base(testkit.WritePNG(t, localDir, "stale-rev-file.png", 70, 50))

	refAsset, err := services.Assets.ImportMediaFile(ctx, proj.ID, refPNG)
	if err != nil {
		t.Fatal(err)
	}
	srcAsset, err := services.Assets.ImportMediaFile(ctx, proj.ID, outPNG)
	if err != nil {
		t.Fatal(err)
	}
	srcNode, err := services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 800, 0)
	if err != nil {
		t.Fatal(err)
	}
	slotZero := 0
	if err := services.Assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID:    srcAsset.ID,
		ProjectID:  proj.ID,
		ProviderID: provider.ID,
		ModelID:    "fake-img",
		InputMode:  "reference",
		Prompt: []asset.ArchivedPromptToken{
			asset.NewArchivedTextToken("hero using "),
			{Type: asset.ArchivedPromptTokenTypeRef, SlotIndex: &slotZero, FallbackLabel: "ref"},
		},
		ParamsJSON: `{"style":"opt-03"}`,
		Inputs: []asset.AssetMetadataInput{
			{SlotIndex: 0, Role: "reference", Kind: "image", Name: "sp-ref.png", InputAssetID: refAsset.ID, InputBlobID: refAsset.BlobID},
		},
	}); err != nil {
		t.Fatal(err)
	}
	savedPrompt, err := services.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope:               library.ScopeProject,
		ProjectID:           proj.ID,
		SourceNodeID:        srcNode.Node.ID,
		SourceAssetID:       srcAsset.ID,
		Name:                "Hero Preset",
		NodeKind:            "image",
		SelectedSlotIndices: []int{0},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Default write without --revision succeeds on latest state (rev 0 -> 1).
	code, out, errOut := run(localDir, "node", "update", target.Node.ID, "--prompt", "v1")
	r1 := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut).Data
	if r1.Config.Revision != 1 || r1.Config.Prompt != "v1" {
		t.Fatalf("unexpected rev1: %+v", r1.Config)
	}

	// Default write without --revision again succeeds on latest state (rev 1 -> 2).
	code, out, errOut = run(localDir, "node", "update", target.Node.ID, "--prompt", "v2")
	r2 := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut).Data
	if r2.Config.Revision != 2 || r2.Config.Prompt != "v2" {
		t.Fatalf("unexpected rev2: %+v", r2.Config)
	}

	// Explicit stale --revision returns exit 5 config_revision_conflict with zero staged-file residue.
	mediaBefore := countMediaFiles(t, dataDir)
	code, out, errOut = run(localDir, "node", "update", target.Node.ID,
		"--revision", "1",
		"--name", "ShouldFail",
		"--file", unusedFile,
		"--prompt", "stale",
	)
	assertErrorEnvelope(t, code, controlwire.ExitConflict, out, errOut, controlwire.CodeConfigRevisionConflict)
	if got := countMediaFiles(t, dataDir); got != mediaBefore {
		t.Fatalf("stale revision update leaked media file: got %d want %d", got, mediaBefore)
	}

	// Saved prompt kind mismatch rolls back cleanly (exit 2).
	code, out, errOut = run(localDir, "node", "update", videoNode.Node.ID, "--name", "WrongKind", "--saved-prompt", savedPrompt.ID)
	assertErrorEnvelope(t, code, controlwire.ExitInvalidArgs, out, errOut, "saved_prompt_node_kind_mismatch")
	code, out, errOut = run(localDir, "node", "get", videoNode.Node.ID)
	vidAfter := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut).Data
	if vidAfter.Name == "WrongKind" {
		t.Fatalf("video node name mutated despite saved prompt mismatch: %+v", vidAfter)
	}

	// Apply saved prompt + explicit param/count override with matching --revision 2 -> bumps revision once to 3.
	code, out, errOut = run(localDir, "node", "update", target.Node.ID,
		"--revision", "2",
		"--saved-prompt", savedPrompt.ID,
		"--param", "style=opt-07",
		"--count", "3",
	)
	applied := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut).Data
	if applied.Config.Revision != 3 || applied.Config.ProviderID != provider.ID || applied.Config.ModelID != "fake-img" || applied.Config.InputMode != "reference" || applied.Config.CandidateCount != 3 {
		t.Fatalf("unexpected saved prompt apply config: %+v", applied.Config)
	}
	if applied.Config.Params["style"] != "opt-07" {
		t.Fatalf("expected explicit --param override over saved prompt, got %+v", applied.Config.Params)
	}
	if len(applied.Config.References) != 1 || applied.Config.References[0].SlotID == "" {
		t.Fatalf("expected materialized saved prompt attachment slot, got %+v", applied.Config.References)
	}
	wantPrompt := "hero using @{" + applied.Config.References[0].SlotID + "}"
	if applied.Config.Prompt != wantPrompt {
		t.Fatalf("saved prompt inline ref mismatch: got %q want %q", applied.Config.Prompt, wantPrompt)
	}

	// Undo stack must remain untouched.
	undoAfter, err := services.Undo.State(ctx, proj.ID)
	if err != nil || undoAfter != undoBefore {
		t.Fatalf("undo stack polluted: before=%+v after=%+v err=%v", undoBefore, undoAfter, err)
	}
}
