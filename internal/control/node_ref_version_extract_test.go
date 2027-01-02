package control_test

import (
	"bytes"
	"context"
	"encoding/json"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/testkit"
)

func assertErrorEnvelope(t *testing.T, code, wantExit int, out, errOut, wantCode string) controlwire.ErrorEnvelope {
	t.Helper()
	if code != wantExit || errOut != "" {
		t.Fatalf("CLI error mismatch: code=%d (want %d) stderr=%q stdout=%q", code, wantExit, errOut, out)
	}
	if strings.Count(strings.TrimSuffix(out, "\n"), "\n") != 0 {
		t.Fatalf("default error JSON output must be single-line: %q", out)
	}
	var env controlwire.ErrorEnvelope
	if err := json.Unmarshal([]byte(out), &env); err != nil || env.OK || env.Schema != controlwire.EnvelopeSchema || env.Error == nil {
		t.Fatalf("unexpected error envelope: %q (err=%v)", out, err)
	}
	if env.Error.Code != wantCode {
		t.Fatalf("error code = %q, want %q (stdout=%q)", env.Error.Code, wantCode, out)
	}
	return env
}

func TestControlNodeRefFiveSourcesValidationRevisionAndUndoIsolation(t *testing.T) {
	t.Parallel()
	services, _, run := openControlFixture(t)
	ctx := context.Background()

	proj, err := services.Projects.CreateProject(ctx, "Ref Project")
	if err != nil {
		t.Fatal(err)
	}
	target, err := services.Undo.CreateCanvasNode(ctx, proj.ID, "image", 300, 0)
	if err != nil {
		t.Fatal(err)
	}
	sourceNode, err := services.Projects.CreateCanvasNodeWithText(ctx, proj.ID, "character brief", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	assetPath := testkit.WritePNG(t, t.TempDir(), "asset.png", 32, 32)
	projAsset, err := services.Assets.ImportMediaFile(ctx, proj.ID, assetPath)
	if err != nil {
		t.Fatal(err)
	}
	libSrcPath := testkit.WritePNG(t, t.TempDir(), "lib.png", 24, 24)
	libSrcAsset, err := services.Assets.ImportMediaFile(ctx, proj.ID, libSrcPath)
	if err != nil {
		t.Fatal(err)
	}
	libItem, err := services.Libraries.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope:     library.ScopeProject,
		ProjectID: proj.ID,
		AssetID:   libSrcAsset.ID,
		Name:      "Lib Ref",
	})
	if err != nil {
		t.Fatal(err)
	}
	sheetPath := testkit.WritePNG(t, t.TempDir(), "sheet.png", 40, 40)
	sheetAsset, err := services.Assets.ImportMediaFile(ctx, proj.ID, sheetPath)
	if err != nil {
		t.Fatal(err)
	}
	sheet, err := services.Libraries.CreateDesignSheet(ctx, library.CreateDesignSheetInput{
		Scope:       library.ScopeProject,
		ProjectID:   proj.ID,
		Name:        "Hero Sheet",
		Description: "red coat",
		Items:       []library.DesignSheetItemInput{{ProjectAssetID: sheetAsset.ID}},
	})
	if err != nil {
		t.Fatal(err)
	}
	localDir := t.TempDir()
	localAbs := testkit.WritePNG(t, localDir, "local-ref.png", 48, 36)
	localRel := filepath.Base(localAbs)

	undoBefore, err := services.Undo.State(ctx, proj.ID)
	if err != nil || !undoBefore.CanUndo {
		t.Fatalf("expected seeded undo state, got %+v err=%v", undoBefore, err)
	}

	// Parameter mutual exclusion and missing source must fail with exit code 2.
	code, out, errOut := run(localDir, "node", "ref", "add", "--node", target.Node.ID)
	assertErrorEnvelope(t, code, controlwire.ExitInvalidArgs, out, errOut, controlwire.CodeInvalidArgs)

	code, out, errOut = run(localDir, "node", "ref", "add", "--node", target.Node.ID, "--source-node", sourceNode.Node.ID, "--asset", projAsset.ID)
	assertErrorEnvelope(t, code, controlwire.ExitInvalidArgs, out, errOut, controlwire.CodeInvalidArgs)

	// 1. Source node (default role "reference").
	code, out, errOut = run(localDir, "node", "ref", "add", "--node", target.Node.ID, "--source-node", sourceNode.Node.ID)
	r1 := assertOKEnvelope[controlwire.NodeRefResult](t, code, out, errOut)
	if r1.Data.SlotID == "" || r1.Data.Reference.Kind != "node_reference" || r1.Data.Reference.Role != "reference" || r1.Data.Reference.SourceNodeID != sourceNode.Node.ID {
		t.Fatalf("source-node ref add = %+v", r1.Data)
	}

	// 2. Project asset.
	code, out, errOut = run(localDir, "node", "ref", "add", "--node", target.Node.ID, "--asset", projAsset.ID)
	r2 := assertOKEnvelope[controlwire.NodeRefResult](t, code, out, errOut)
	if r2.Data.SlotID == "" || r2.Data.Reference.Kind != "independent_asset" || r2.Data.Reference.Role != "reference" || r2.Data.Reference.AssetID != projAsset.ID {
		t.Fatalf("asset ref add = %+v", r2.Data)
	}

	// 3. Library item.
	code, out, errOut = run(localDir, "node", "ref", "add", "--node", target.Node.ID, "--library-item", libItem.ID)
	r3 := assertOKEnvelope[controlwire.NodeRefResult](t, code, out, errOut)
	if r3.Data.SlotID == "" || r3.Data.Reference.Kind != "independent_asset" || r3.Data.Reference.AssetID == "" || r3.Data.Reference.Media == nil || !r3.Data.Reference.Media.ReadOnly || r3.Data.Reference.Media.FilePath == "" {
		t.Fatalf("library-item ref add = %+v", r3.Data)
	}

	// 4. Local file with relative path resolved from CLI CWD.
	code, out, errOut = run(localDir, "node", "ref", "add", "--node", target.Node.ID, "--file", localRel)
	r4 := assertOKEnvelope[controlwire.NodeRefResult](t, code, out, errOut)
	if r4.Data.SlotID == "" || r4.Data.Reference.Kind != "independent_asset" || r4.Data.Reference.Media == nil || r4.Data.Reference.Media.Width != 48 || r4.Data.Reference.Media.Height != 36 || !r4.Data.Reference.Media.ReadOnly || r4.Data.Reference.Media.FilePath == "" {
		t.Fatalf("file ref add = %+v", r4.Data)
	}
	if _, err := services.Assets.GetAsset(ctx, r4.Data.Reference.AssetID); err != nil {
		t.Fatalf("file ref asset not persisted: %v", err)
	}

	// 5. Design sheet.
	code, out, errOut = run(localDir, "node", "ref", "add", "--node", target.Node.ID, "--design-sheet", sheet.ID)
	r5 := assertOKEnvelope[controlwire.NodeRefResult](t, code, out, errOut)
	if r5.Data.SlotID == "" || r5.Data.Reference.Kind != "design_sheet" || r5.Data.Reference.Role != "reference" || r5.Data.Reference.DesignSheetID != sheet.ID || r5.Data.Reference.DesignSheet == nil || r5.Data.Reference.DesignSheet.ItemCount != 1 {
		t.Fatalf("design-sheet ref add = %+v", r5.Data)
	}
	// Non-reference role on design sheet must be rejected (exit 2).
	code, out, errOut = run(localDir, "node", "ref", "update", "--node", target.Node.ID, "--slot", r5.Data.SlotID, "--role", "first_frame")
	assertErrorEnvelope(t, code, controlwire.ExitInvalidArgs, out, errOut, "reference_role_unsupported")

	// Live reflection in canvas get edges[] and node get config.references[].
	code, out, errOut = run(localDir, "canvas", "get", proj.ID)
	canvasEnv := assertOKEnvelope[controlwire.CanvasGetResult](t, code, out, errOut)
	if len(canvasEnv.Data.Edges) != 1 || canvasEnv.Data.Edges[0].SlotID != r1.Data.SlotID || canvasEnv.Data.Edges[0].SourceNodeID != sourceNode.Node.ID || canvasEnv.Data.Edges[0].TargetNodeID != target.Node.ID {
		t.Fatalf("canvas edges mismatch: %+v", canvasEnv.Data.Edges)
	}

	code, out, errOut = run(localDir, "node", "get", target.Node.ID)
	nodeEnv := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut)
	if nodeEnv.Data.Config == nil || len(nodeEnv.Data.Config.References) != 5 {
		t.Fatalf("node get references = %+v", nodeEnv.Data.Config)
	}

	// Stale --revision must fail with exit code 5 (config_revision_conflict).
	staleRev := nodeEnv.Data.Config.Revision - 1
	code, out, errOut = run(localDir, "node", "ref", "update", "--node", target.Node.ID, "--slot", r2.Data.SlotID, "--role", "first_frame", "--revision", intStr(staleRev))
	assertErrorEnvelope(t, code, controlwire.ExitConflict, out, errOut, controlwire.CodeConfigRevisionConflict)

	code, out, errOut = run(localDir, "node", "ref", "remove", "--node", target.Node.ID, "--slot", r2.Data.SlotID, "--revision", intStr(staleRev))
	assertErrorEnvelope(t, code, controlwire.ExitConflict, out, errOut, controlwire.CodeConfigRevisionConflict)

	code, out, errOut = run(localDir, "node", "ref", "add", "--node", target.Node.ID, "--asset", projAsset.ID, "--revision", intStr(staleRev))
	assertErrorEnvelope(t, code, controlwire.ExitConflict, out, errOut, controlwire.CodeConfigRevisionConflict)

	// Valid update with matching --revision updates role and is reflected live in canvas get edges[].
	curRev := nodeEnv.Data.Config.Revision
	code, out, errOut = run(localDir, "node", "ref", "update", "--node", target.Node.ID, "--slot", r1.Data.SlotID, "--role", "style_ref", "--revision", intStr(curRev))
	upd := assertOKEnvelope[controlwire.NodeRefResult](t, code, out, errOut)
	if upd.Data.Reference.Role != "style_ref" || upd.Data.Revision != curRev+1 {
		t.Fatalf("ref update = %+v", upd.Data)
	}
	code, out, errOut = run(localDir, "canvas", "get", proj.ID)
	canvasEnv = assertOKEnvelope[controlwire.CanvasGetResult](t, code, out, errOut)
	if len(canvasEnv.Data.Edges) != 1 || canvasEnv.Data.Edges[0].Role != "style_ref" {
		t.Fatalf("canvas edge role not updated: %+v", canvasEnv.Data.Edges)
	}

	// Remove source-node reference and confirm edge vanishes from canvas get & node get.
	code, out, errOut = run(localDir, "node", "ref", "remove", "--node", target.Node.ID, "--slot", r1.Data.SlotID, "--revision", intStr(upd.Data.Revision))
	rem := assertOKEnvelope[controlwire.NodeRefRemoveResult](t, code, out, errOut)
	if !rem.Data.Removed || rem.Data.SlotID != r1.Data.SlotID || rem.Data.Kind != "node_reference" {
		t.Fatalf("ref remove = %+v", rem.Data)
	}
	code, out, errOut = run(localDir, "canvas", "get", proj.ID)
	canvasEnv = assertOKEnvelope[controlwire.CanvasGetResult](t, code, out, errOut)
	if len(canvasEnv.Data.Edges) != 0 {
		t.Fatalf("expected edge removed from canvas, got %+v", canvasEnv.Data.Edges)
	}
	code, out, errOut = run(localDir, "node", "get", target.Node.ID)
	nodeEnv = assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut)
	if nodeEnv.Data.Config == nil || len(nodeEnv.Data.Config.References) != 4 {
		t.Fatalf("expected 4 refs after remove, got %+v", nodeEnv.Data.Config)
	}

	// Undo stack must remain untouched.
	undoAfter, err := services.Undo.State(ctx, proj.ID)
	if err != nil || undoAfter != undoBefore {
		t.Fatalf("undo stack polluted by node ref commands: before=%+v after=%+v err=%v", undoBefore, undoAfter, err)
	}

	// Silence unused import check when asset package is used in later slices.
	_ = asset.StatusReady
}

func intStr(v int) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func TestControlNodeVersionPaginationSelectDeleteProtectionAndUndoIsolation(t *testing.T) {
	t.Parallel()
	services, dataDir, run := openControlFixture(t)
	ctx := context.Background()

	proj, err := services.Projects.CreateProject(ctx, "Version Project")
	if err != nil {
		t.Fatal(err)
	}
	imgNode, err := services.Undo.CreateCanvasNode(ctx, proj.ID, "image", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	a1, err := services.Assets.ImportMediaFile(ctx, proj.ID, testkit.WritePNG(t, t.TempDir(), "v1.png", 16, 16))
	if err != nil {
		t.Fatal(err)
	}
	a2, err := services.Assets.ImportMediaFile(ctx, proj.ID, testkit.WritePNG(t, t.TempDir(), "v2.png", 20, 20))
	if err != nil {
		t.Fatal(err)
	}
	a3, err := services.Assets.ImportMediaFile(ctx, proj.ID, testkit.WritePNG(t, t.TempDir(), "v3.png", 24, 24))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := services.Store.Transaction(ctx, []sqlite.Statement{
		{SQL: `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES
			('vt-1',?,?,'image','succeeded','p','m','i2i',1,1),
			('vt-2',?,?,'image','succeeded','p','m','i2i',2,2),
			('vt-3',?,?,'image','succeeded','p','m','i2i',3,3)`, Args: []any{proj.ID, imgNode.Node.ID, proj.ID, imgNode.Node.ID, proj.ID, imgNode.Node.ID}},
		{SQL: `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES
			('ver-1',?,?,'vt-1',1,?,10),
			('ver-2',?,?,'vt-2',2,?,20),
			('ver-3',?,?,'vt-3',3,?,30)`, Args: []any{proj.ID, imgNode.Node.ID, a1.ID, proj.ID, imgNode.Node.ID, a2.ID, proj.ID, imgNode.Node.ID, a3.ID}},
		{SQL: `UPDATE nodes SET current_asset_id=?,selected_version_id='ver-1',type_locked=1,next_version_number=4 WHERE id=?`, Args: []any{a1.ID, imgNode.Node.ID}},
	}); err != nil {
		t.Fatal(err)
	}

	undoBefore, err := services.Undo.State(ctx, proj.ID)
	if err != nil || !undoBefore.CanUndo {
		t.Fatalf("expected seeded undo state, got %+v err=%v", undoBefore, err)
	}

	// Paginated list page 1 (limit=2, offset=0).
	code, out, errOut := run("", "node", "version", "list", imgNode.Node.ID, "--limit", "2", "--offset", "0")
	page1 := assertOKEnvelope[controlwire.NodeVersionListResult](t, code, out, errOut)
	for _, forbidden := range []string{"media_url", "thumbnail_url", "http://127.0.0.1"} {
		if strings.Contains(out, forbidden) {
			t.Fatalf("version list leaked temporary URL %q: %s", forbidden, out)
		}
	}
	if page1.Data.Total != 3 || page1.Data.Limit != 2 || page1.Data.Offset != 0 || !page1.Data.HasMore || len(page1.Data.Items) != 2 {
		t.Fatalf("unexpected page1: %+v", page1.Data)
	}
	if page1.Data.Items[0].ID != "ver-1" || !page1.Data.Items[0].Selected || !page1.Data.Items[0].ReadOnly || !strings.HasPrefix(page1.Data.Items[0].FilePath, dataDir) {
		t.Fatalf("unexpected item[0]: %+v", page1.Data.Items[0])
	}

	// Paginated list page 2 (limit=2, offset=2).
	code, out, errOut = run("", "node", "version", "list", imgNode.Node.ID, "--limit", "2", "--offset", "2")
	page2 := assertOKEnvelope[controlwire.NodeVersionListResult](t, code, out, errOut)
	if page2.Data.Total != 3 || page2.Data.HasMore || len(page2.Data.Items) != 1 || page2.Data.Items[0].ID != "ver-3" {
		t.Fatalf("unexpected page2: %+v", page2.Data)
	}

	// Select ver-2 (bypasses undo).
	code, out, errOut = run("", "node", "version", "select", "--node", imgNode.Node.ID, "--version", "ver-2")
	sel := assertOKEnvelope[controlwire.NodeVersionSelectResult](t, code, out, errOut)
	if sel.Data.SelectedVersionID != "ver-2" || sel.Data.VersionNumber != 2 || !sel.Data.ReadOnly || sel.Data.FilePath == "" {
		t.Fatalf("version select = %+v", sel.Data)
	}

	// Dry-run delete of selected version exits 0 with can_delete=false.
	code, out, errOut = run("", "node", "version", "delete", "--node", imgNode.Node.ID, "--version", "ver-2")
	drySel := assertOKEnvelope[controlwire.NodeVersionDeleteResult](t, code, out, errOut)
	if !drySel.Data.DryRun || drySel.Data.Deleted || !drySel.Data.Selected || drySel.Data.CanDelete || drySel.Data.BlockedReason != "cannot_delete_selected_version" {
		t.Fatalf("dry-run delete selected = %+v", drySel.Data)
	}

	// --apply delete of selected version is protected (exit 1).
	code, out, errOut = run("", "node", "version", "delete", "--node", imgNode.Node.ID, "--version", "ver-2", "--apply")
	assertErrorEnvelope(t, code, controlwire.ExitFailed, out, errOut, "cannot_delete_selected_version")

	// Dry-run delete of unselected version ver-1 exits 0 with can_delete=true, then --apply deletes it.
	code, out, errOut = run("", "node", "version", "delete", "--node", imgNode.Node.ID, "--version", "ver-1")
	dryOk := assertOKEnvelope[controlwire.NodeVersionDeleteResult](t, code, out, errOut)
	if !dryOk.Data.DryRun || dryOk.Data.Deleted || !dryOk.Data.CanDelete || dryOk.Data.Remaining != 3 {
		t.Fatalf("dry-run delete unselected = %+v", dryOk.Data)
	}

	code, out, errOut = run("", "node", "version", "delete", "--node", imgNode.Node.ID, "--version", "ver-1", "--apply")
	delOk := assertOKEnvelope[controlwire.NodeVersionDeleteResult](t, code, out, errOut)
	if delOk.Data.DryRun || !delOk.Data.Deleted || delOk.Data.Remaining != 2 {
		t.Fatalf("apply delete unselected = %+v", delOk.Data)
	}

	code, out, errOut = run("", "node", "version", "list", imgNode.Node.ID)
	after := assertOKEnvelope[controlwire.NodeVersionListResult](t, code, out, errOut)
	if after.Data.Total != 2 || after.Data.Items[0].ID != "ver-2" || !after.Data.Items[0].Selected {
		t.Fatalf("versions after delete = %+v", after.Data)
	}

	undoAfter, err := services.Undo.State(ctx, proj.ID)
	if err != nil || undoAfter != undoBefore {
		t.Fatalf("undo stack polluted by node version commands: before=%+v after=%+v err=%v", undoBefore, undoAfter, err)
	}
}

func writeTwoFrameTestMP4(t *testing.T, dir, name string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	cmd := exec.Command("ffmpeg", "-v", "error", "-y", "-threads", "1",
		"-f", "lavfi", "-i", "color=c=red:s=64x48:r=2:d=0.5",
		"-f", "lavfi", "-i", "color=c=blue:s=64x48:r=2:d=0.5",
		"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
		"-map", "[v]", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg fixture failed: %v %s", err, out)
	}
	return path
}

func TestControlNodeExtractFrameAndUndoIsolation(t *testing.T) {
	t.Parallel()
	services, dataDir, run := openControlFixture(t)
	ctx := context.Background()

	proj, err := services.Projects.CreateProject(ctx, "Extract Frame Project")
	if err != nil {
		t.Fatal(err)
	}
	textNode, err := services.Undo.CreateCanvasNode(ctx, proj.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	videoPath := writeTwoFrameTestMP4(t, t.TempDir(), "shot.mp4")
	videoAsset, err := services.Assets.ImportMediaFile(ctx, proj.ID, videoPath)
	if err != nil {
		t.Fatal(err)
	}
	videoNode, err := services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, videoAsset.ID, 100, 50)
	if err != nil {
		t.Fatal(err)
	}
	undoBefore, err := services.Undo.State(ctx, proj.ID)
	if err != nil || !undoBefore.CanUndo {
		t.Fatalf("expected seeded undo state, got %+v err=%v", undoBefore, err)
	}

	// Non-video node and invalid flag combinations return exit code 2.
	code, out, errOut := run("", "node", "extract-frame", textNode.Node.ID, "--at-ms", "0")
	assertErrorEnvelope(t, code, controlwire.ExitInvalidArgs, out, errOut, controlwire.CodeInvalidMediaKind)

	code, out, errOut = run("", "node", "extract-frame", videoNode.Node.ID, "--mode", "last", "--at-ms", "100")
	assertErrorEnvelope(t, code, controlwire.ExitInvalidArgs, out, errOut, controlwire.CodeInvalidArgs)

	// Extract blue frame at 600ms into a new right-side image node.
	code, out, errOut = run("", "node", "extract-frame", videoNode.Node.ID, "--at-ms", "600")
	extracted := assertOKEnvelope[controlwire.NodeExtractFrameResult](t, code, out, errOut)
	if extracted.Data.ID == "" || extracted.Data.ID == videoNode.Node.ID || extracted.Data.Type != "image" || !extracted.Data.TypeLocked {
		t.Fatalf("unexpected extracted node: %+v", extracted.Data)
	}
	if extracted.Data.SourceNodeID != videoNode.Node.ID || extracted.Data.SourceAssetID != videoAsset.ID || extracted.Data.Mode != "current" || extracted.Data.TimestampMS != 500 {
		t.Fatalf("unexpected extraction metadata: %+v", extracted.Data)
	}
	if extracted.Data.X < videoNode.X+videoNode.Width {
		t.Fatalf("expected new node placed to the right: new.x=%v video.x=%v video.w=%v", extracted.Data.X, videoNode.X, videoNode.Width)
	}
	if !extracted.Data.ReadOnly || !strings.HasPrefix(extracted.Data.FilePath, dataDir) || extracted.Data.Media == nil || extracted.Data.Media.MIMEType != "image/png" || extracted.Data.Media.Width != 64 || extracted.Data.Media.Height != 48 {
		t.Fatalf("unexpected extracted file metadata: %+v", extracted.Data)
	}
	imgBytes, err := os.ReadFile(extracted.Data.FilePath)
	if err != nil {
		t.Fatalf("read extracted PNG: %v", err)
	}
	img, err := png.Decode(bytes.NewReader(imgBytes))
	if err != nil {
		t.Fatalf("decode extracted PNG: %v", err)
	}
	r, g, b, _ := img.At(img.Bounds().Min.X+img.Bounds().Dx()/2, img.Bounds().Min.Y+img.Bounds().Dy()/2).RGBA()
	if uint8(b>>8) <= 180 || uint8(r>>8) >= 90 || uint8(g>>8) >= 90 {
		t.Fatalf("expected blue frame at 600ms, got rgb(%d,%d,%d)", uint8(r>>8), uint8(g>>8), uint8(b>>8))
	}

	// Undo stack must remain untouched.
	undoAfter, err := services.Undo.State(ctx, proj.ID)
	if err != nil || undoAfter != undoBefore {
		t.Fatalf("undo stack polluted by node extract-frame: before=%+v after=%+v err=%v", undoBefore, undoAfter, err)
	}
}
