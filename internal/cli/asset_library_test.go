package cli_test

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/app"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/cli"
	"github.com/k-azv/kurobako/internal/control"
	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/testkit"
)

type cliHarness struct {
	t        *testing.T
	dataDir  string
	services *app.Services
	server   *control.Server
}

func newCLIHarness(t *testing.T) *cliHarness {
	t.Helper()
	dataDir := t.TempDir()
	services, err := app.Assemble(context.Background(), app.Options{
		DataDir: dataDir,
		DBPath:  filepath.Join(dataDir, "kurobako.db"),
	})
	if err != nil {
		t.Fatalf("app.Assemble: %v", err)
	}
	t.Cleanup(func() { _ = services.Close() })

	srv, err := control.Start(control.Options{
		Services: services,
		DataDir:  dataDir,
		Version:  "0.1.0-test",
	})
	if err != nil {
		t.Fatalf("control.Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.CloseForQuit(context.Background()) })

	return &cliHarness{
		t:        t,
		dataDir:  dataDir,
		services: services,
		server:   srv,
	}
}

func (h *cliHarness) run(cwd string, args ...string) (int, string, string) {
	h.t.Helper()
	fullArgs := append([]string{"--data-dir", h.dataDir}, args...)
	var stdout, stderr bytes.Buffer
	code := cli.Run(context.Background(), fullArgs, cli.Options{
		Version: "0.1.0-test",
		Cwd:     cwd,
		Stdout:  &stdout,
		Stderr:  &stderr,
	})
	return code, stdout.String(), stderr.String()
}

func (h *cliHarness) mustRunOK(cwd string, out any, args ...string) string {
	h.t.Helper()
	code, raw, errOut := h.run(cwd, args...)
	if code != controlwire.ExitOK || errOut != "" {
		h.t.Fatalf("cli %v = (code=%d, stderr=%q, stdout=%q)", args, code, errOut, raw)
	}
	if strings.Count(strings.TrimSuffix(raw, "\n"), "\n") != 0 {
		h.t.Fatalf("default JSON output must be single-line: %q", raw)
	}
	var env struct {
		Schema string          `json:"schema"`
		OK     bool            `json:"ok"`
		Data   json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal([]byte(raw), &env); err != nil || !env.OK || env.Schema != controlwire.EnvelopeSchema {
		h.t.Fatalf("unexpected ok envelope for %v: %q (err=%v)", args, raw, err)
	}
	if out != nil {
		if err := json.Unmarshal(env.Data, out); err != nil {
			h.t.Fatalf("decode data for %v: %v (raw=%s)", args, err, env.Data)
		}
	}
	return raw
}

func (h *cliHarness) mustRunErr(cwd string, wantExit int, wantCode string, args ...string) controlwire.APIError {
	h.t.Helper()
	code, raw, errOut := h.run(cwd, args...)
	if errOut != "" {
		h.t.Fatalf("expected silent stderr for %v, got %q", args, errOut)
	}
	if code != wantExit {
		h.t.Fatalf("cli %v exit = %d, want %d (stdout=%q)", args, code, wantExit, raw)
	}
	var env controlwire.ErrorEnvelope
	if err := json.Unmarshal([]byte(raw), &env); err != nil || env.OK || env.Schema != controlwire.EnvelopeSchema || env.Error == nil {
		h.t.Fatalf("unexpected error envelope for %v: %q (err=%v)", args, raw, err)
	}
	if env.Error.Code != wantCode {
		h.t.Fatalf("cli %v error.code = %q, want %q (full=%s)", args, env.Error.Code, wantCode, raw)
	}
	return *env.Error
}

func TestCLIAssetImportListAndGet(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	h := newCLIHarness(t)

	proj, err := h.services.Projects.CreateProject(ctx, "素材测试项目")
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}

	cwd := t.TempDir()
	imgDir := filepath.Join(cwd, "nested")
	if err := os.MkdirAll(imgDir, 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	absImg1 := testkit.WritePNG(t, imgDir, "alpha.png", 8, 6)
	absImg2 := testkit.WritePNG(t, imgDir, "beta.png", 4, 4)
	srcBytes, err := os.ReadFile(absImg1)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}

	// Import via relative path resolved against CLI CWD.
	var imported1 struct {
		ID        string `json:"id"`
		ProjectID string `json:"project_id"`
		Kind      string `json:"kind"`
		Name      string `json:"name"`
		FilePath  string `json:"file_path"`
		ReadOnly  bool   `json:"read_only"`
	}
	raw := h.mustRunOK(cwd, &imported1, "asset", "import", "--project", proj.ID, "--file", filepath.Join("nested", "alpha.png"))
	if imported1.ID == "" || imported1.ProjectID != proj.ID || imported1.Kind != "image" || !imported1.ReadOnly {
		t.Fatalf("unexpected import result: %+v", imported1)
	}
	if strings.Contains(raw, "media_url") || strings.Contains(raw, "thumbnail_url") {
		t.Fatalf("import leaked temporary URL: %s", raw)
	}
	var imported2 struct {
		ID string `json:"id"`
	}
	h.mustRunOK(cwd, &imported2, "asset", "import", "--project", proj.ID, "--file", absImg2)

	// Missing source file fails cleanly with exit 2.
	h.mustRunErr(cwd, controlwire.ExitInvalidArgs, "source_file_not_found", "asset", "import", "--project", proj.ID, "--file", "missing.png")

	// List with pagination and search filter; zero temporary URLs.
	var page struct {
		Items []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
			Kind string `json:"kind"`
		} `json:"items"`
		Total   int  `json:"total"`
		Limit   int  `json:"limit"`
		Offset  int  `json:"offset"`
		HasMore bool `json:"has_more"`
	}
	raw = h.mustRunOK(cwd, &page, "asset", "list", proj.ID, "--limit", "1", "--offset", "0")
	if len(page.Items) != 1 || page.Total != 2 || page.Limit != 1 || page.Offset != 0 || !page.HasMore {
		t.Fatalf("unexpected paginated asset list: %+v", page)
	}
	if strings.Contains(raw, "media_url") || strings.Contains(raw, "thumbnail_url") {
		t.Fatalf("asset list leaked temporary URL: %s", raw)
	}

	var filtered struct {
		Items []struct {
			ID string `json:"id"`
		} `json:"items"`
		Total   int  `json:"total"`
		HasMore bool `json:"has_more"`
	}
	h.mustRunOK(cwd, &filtered, "asset", "list", proj.ID, "--search", "beta")
	if filtered.Total != 1 || len(filtered.Items) != 1 || filtered.Items[0].ID != imported2.ID || filtered.HasMore {
		t.Fatalf("unexpected filtered asset list: %+v", filtered)
	}

	// Get media asset returns real managed disk absolute file_path + read_only: true (never .thumb.* or URLs).
	var detail struct {
		ID       string `json:"id"`
		Kind     string `json:"kind"`
		FilePath string `json:"file_path"`
		ReadOnly bool   `json:"read_only"`
		Media    *struct {
			MIMEType  string `json:"mime_type"`
			Width     int    `json:"width"`
			Height    int    `json:"height"`
			SizeBytes int64  `json:"size_bytes"`
		} `json:"media"`
		Usages []struct {
			Tier int `json:"tier"`
		} `json:"usages"`
	}
	raw = h.mustRunOK(cwd, &detail, "asset", "get", imported1.ID)
	if detail.ID != imported1.ID || detail.Kind != "image" || !detail.ReadOnly || !filepath.IsAbs(detail.FilePath) {
		t.Fatalf("unexpected asset get: %+v", detail)
	}
	if strings.Contains(detail.FilePath, ".thumb.") {
		t.Fatalf("asset get exposed thumbnail cache path: %q", detail.FilePath)
	}
	if strings.Contains(raw, "media_url") || strings.Contains(raw, "thumbnail_url") {
		t.Fatalf("asset get leaked temporary URL: %s", raw)
	}
	if detail.Media == nil || detail.Media.Width != 8 || detail.Media.Height != 6 || detail.Media.MIMEType != "image/png" {
		t.Fatalf("unexpected media spec: %+v", detail.Media)
	}
	diskBytes, err := os.ReadFile(detail.FilePath)
	if err != nil || !bytes.Equal(diskBytes, srcBytes) {
		t.Fatalf("managed file_path mismatch: err=%v len=%d want=%d", err, len(diskBytes), len(srcBytes))
	}

	// Get text asset returns text_body and omits file_path.
	txtAsset, err := h.services.Assets.CreateText(ctx, proj.ID, "scene script line")
	if err != nil {
		t.Fatalf("CreateText: %v", err)
	}
	var txtDetail struct {
		ID       string  `json:"id"`
		Kind     string  `json:"kind"`
		TextBody *string `json:"text_body"`
		FilePath string  `json:"file_path"`
		ReadOnly bool    `json:"read_only"`
	}
	h.mustRunOK(cwd, &txtDetail, "asset", "get", txtAsset.ID)
	if txtDetail.Kind != "text" || txtDetail.TextBody == nil || *txtDetail.TextBody != "scene script line" || txtDetail.FilePath != "" || txtDetail.ReadOnly {
		t.Fatalf("unexpected text asset detail: %+v", txtDetail)
	}
}

func TestCLIAssetExport(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	h := newCLIHarness(t)

	proj, err := h.services.Projects.CreateProject(ctx, "导出测试项目")
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	cwd := t.TempDir()
	srcPath := testkit.WritePNG(t, cwd, "source.png", 6, 4)
	srcBytes, err := os.ReadFile(srcPath)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}

	var imported struct {
		ID       string `json:"id"`
		FilePath string `json:"file_path"`
	}
	h.mustRunOK(cwd, &imported, "asset", "import", "--project", proj.ID, "--file", "source.png")

	outDir := filepath.Join(cwd, "out")
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	relOut := filepath.Join("out", "copy.png")
	var exported struct {
		AssetID   string `json:"asset_id"`
		FilePath  string `json:"file_path"`
		SizeBytes int64  `json:"size_bytes"`
		MIMEType  string `json:"mime_type"`
	}
	h.mustRunOK(cwd, &exported, "asset", "export", imported.ID, "--out", relOut)
	wantOut := filepath.Join(cwd, relOut)
	if exported.AssetID != imported.ID || exported.FilePath != wantOut || exported.SizeBytes != int64(len(srcBytes)) || exported.MIMEType != "image/png" {
		t.Fatalf("unexpected export result: %+v (wantOut=%q)", exported, wantOut)
	}
	gotBytes, err := os.ReadFile(wantOut)
	if err != nil || !bytes.Equal(gotBytes, srcBytes) {
		t.Fatalf("exported file mismatch: err=%v len=%d want=%d", err, len(gotBytes), len(srcBytes))
	}

	// Exporting onto the managed blob itself is rejected.
	h.mustRunErr(cwd, controlwire.ExitInvalidArgs, controlwire.CodeExportTargetInvalid, "asset", "export", imported.ID, "--out", imported.FilePath)

	// Text assets have no managed media file to export.
	txtAsset, err := h.services.Assets.CreateText(ctx, proj.ID, "text cannot export")
	if err != nil {
		t.Fatalf("CreateText: %v", err)
	}
	h.mustRunErr(cwd, controlwire.ExitFailed, controlwire.CodeExportSourceMissing, "asset", "export", txtAsset.ID, "--out", filepath.Join("out", "text.txt"))
}

func TestCLIAssetDeleteTwoTierProtection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	h := newCLIHarness(t)

	proj, err := h.services.Projects.CreateProject(ctx, "素材删除保护")
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	cwd := t.TempDir()
	srcImg := testkit.WritePNG(t, cwd, "ref.png", 4, 4)
	outImg1 := testkit.WritePNG(t, cwd, "out1.png", 4, 4)
	outImg2 := testkit.WritePNG(t, cwd, "out2.png", 4, 4)

	// Clean asset: dry_run leaves it intact; --apply deletes it.
	var clean struct {
		ID string `json:"id"`
	}
	h.mustRunOK(cwd, &clean, "asset", "import", "--project", proj.ID, "--file", srcImg)
	var dryClean struct {
		AssetID   string `json:"asset_id"`
		DryRun    bool   `json:"dry_run"`
		Deleted   bool   `json:"deleted"`
		CanDelete bool   `json:"can_delete"`
		Tier      int    `json:"blocked_tier"`
	}
	h.mustRunOK(cwd, &dryClean, "asset", "delete", clean.ID)
	if dryClean.AssetID != clean.ID || !dryClean.DryRun || dryClean.Deleted || !dryClean.CanDelete || dryClean.Tier != 0 {
		t.Fatalf("unexpected clean dry-run: %+v", dryClean)
	}
	if _, err := h.services.Assets.GetAsset(ctx, clean.ID); err != nil {
		t.Fatalf("dry-run deleted clean asset: %v", err)
	}
	// --force must not exist.
	h.mustRunErr(cwd, controlwire.ExitInvalidArgs, controlwire.CodeInvalidArgs, "asset", "delete", clean.ID, "--apply", "--force")

	var delClean struct {
		DryRun  bool `json:"dry_run"`
		Deleted bool `json:"deleted"`
	}
	h.mustRunOK(cwd, &delClean, "asset", "delete", clean.ID, "--apply")
	if delClean.DryRun || !delClean.Deleted {
		t.Fatalf("unexpected clean delete: %+v", delClean)
	}
	h.mustRunErr(cwd, controlwire.ExitFailed, controlwire.CodeAssetNotFound, "asset", "get", clean.ID)

	// Tier 1 + Tier 2 asset.
	inputAsset, err := h.services.Assets.ImportMediaFile(ctx, proj.ID, srcImg)
	if err != nil {
		t.Fatalf("ImportMediaFile input: %v", err)
	}
	outputAsset1, err := h.services.Assets.ImportMediaFile(ctx, proj.ID, outImg1)
	if err != nil {
		t.Fatalf("ImportMediaFile out1: %v", err)
	}
	outputAsset2, err := h.services.Assets.ImportMediaFile(ctx, proj.ID, outImg2)
	if err != nil {
		t.Fatalf("ImportMediaFile out2: %v", err)
	}
	for _, outAsset := range []asset.Asset{outputAsset1, outputAsset2} {
		if err := h.services.Assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
			AssetID:    outAsset.ID,
			ProjectID:  proj.ID,
			ProviderID: "prov_1",
			ModelID:    "model_1",
			InputMode:  "reference",
			Prompt:     []asset.ArchivedPromptToken{asset.NewArchivedTextToken("use "), asset.NewArchivedRefToken(0, "ref")},
			ParamsJSON: `{"aspect_ratio":"1:1"}`,
			Inputs: []asset.AssetMetadataInput{{
				SlotIndex: 0, Role: "reference", Kind: "image", Name: inputAsset.Name,
				InputAssetID: inputAsset.ID, InputBlobID: inputAsset.BlobID,
			}},
		}); err != nil {
			t.Fatalf("RecordAssetMetadata: %v", err)
		}
	}
	// Verify asset get includes metadata provenance summary.
	var outDetail struct {
		HasMetadata bool `json:"has_metadata"`
		Metadata    *struct {
			ModelID    string `json:"model_id"`
			InputMode  string `json:"input_mode"`
			InputCount int    `json:"input_count"`
			Prompt     string `json:"prompt"`
		} `json:"metadata"`
	}
	h.mustRunOK(cwd, &outDetail, "asset", "get", outputAsset1.ID)
	if !outDetail.HasMetadata || outDetail.Metadata == nil || outDetail.Metadata.ModelID != "model_1" || outDetail.Metadata.InputCount != 1 {
		t.Fatalf("unexpected asset metadata summary: %+v", outDetail)
	}

	// Mount inputAsset onto a canvas node to create Tier 1 blocking usage.
	canvasNode, err := h.services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, inputAsset.ID, 0, 0)
	if err != nil {
		t.Fatalf("CreateCanvasNodeFromAsset: %v", err)
	}

	// Dry-run must list BOTH Tier 1 and Tier 2 usages.
	var bothDry struct {
		DryRun            bool     `json:"dry_run"`
		Deleted           bool     `json:"deleted"`
		BlockedTier       int      `json:"blocked_tier"`
		CanDelete         bool     `json:"can_delete"`
		AffectedOutputIDs []string `json:"affected_output_ids"`
		Usages            []struct {
			Tier          int    `json:"tier"`
			NodeID        string `json:"node_id"`
			OutputAssetID string `json:"output_asset_id"`
		} `json:"usages"`
	}
	h.mustRunOK(cwd, &bothDry, "asset", "delete", inputAsset.ID)
	if !bothDry.DryRun || bothDry.Deleted || bothDry.BlockedTier != 1 || bothDry.CanDelete {
		t.Fatalf("unexpected Tier 1+2 dry-run: %+v", bothDry)
	}
	var sawTier1, sawTier2 bool
	for _, u := range bothDry.Usages {
		if u.Tier == 1 && u.NodeID == canvasNode.Node.ID {
			sawTier1 = true
		}
		if u.Tier == 2 && u.OutputAssetID == outputAsset1.ID {
			sawTier2 = true
		}
	}
	if !sawTier1 || !sawTier2 || len(bothDry.AffectedOutputIDs) != 2 {
		t.Fatalf("dry-run must report both tiers: %+v", bothDry)
	}

	// --apply under Tier 1 hard-rejects with exit 1.
	tier1Err := h.mustRunErr(cwd, controlwire.ExitFailed, controlwire.CodeAssetInUse, "asset", "delete", inputAsset.ID, "--apply")
	if len(tier1Err.Issues) == 0 {
		t.Fatalf("expected Tier 1 blocking usage issues, got %+v", tier1Err)
	}
	// Remove Tier 1 usage by deleting the canvas node; now only Tier 2 remains.
	if _, _, err := h.services.Projects.DeleteCreatedCanvasNode(ctx, proj.ID, canvasNode.Node.ID); err != nil {
		t.Fatalf("DeleteCreatedCanvasNode: %v", err)
	}

	// Missing --detach-outputs rejects with exit 2.
	h.mustRunErr(cwd, controlwire.ExitInvalidArgs, controlwire.CodeAssetDetachOutputsRequired, "asset", "delete", inputAsset.ID, "--apply")

	// Partial --detach-outputs (scope expanded) rejects with exit 2.
	expErr := h.mustRunErr(cwd, controlwire.ExitInvalidArgs, controlwire.CodeAssetDetachScopeExpanded, "asset", "delete", inputAsset.ID, "--apply", "--detach-outputs", outputAsset1.ID)
	if !strings.Contains(expErr.Params["unconfirmed_output_ids"], outputAsset2.ID) {
		t.Fatalf("expected unconfirmed output %s in params: %+v", outputAsset2.ID, expErr.Params)
	}

	// Shrinking scope (confirmed set is a superset of current affected outputs) succeeds with exit 0.
	var delConfirmed struct {
		DryRun  bool `json:"dry_run"`
		Deleted bool `json:"deleted"`
	}
	h.mustRunOK(cwd, &delConfirmed, "asset", "delete", inputAsset.ID, "--apply", "--detach-outputs", outputAsset1.ID+","+outputAsset2.ID+",obsolete_output_id")
	if delConfirmed.DryRun || !delConfirmed.Deleted {
		t.Fatalf("expected Tier 2 superset delete to succeed: %+v", delConfirmed)
	}
	h.mustRunErr(cwd, controlwire.ExitFailed, controlwire.CodeAssetNotFound, "asset", "get", inputAsset.ID)
}

func TestCLILibrarySaveAndList(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	h := newCLIHarness(t)

	proj, err := h.services.Projects.CreateProject(ctx, "资源库测试")
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	cwd := t.TempDir()
	imgPath := testkit.WritePNG(t, cwd, "hero.png", 6, 6)
	srcAsset, err := h.services.Assets.ImportMediaFile(ctx, proj.ID, imgPath)
	if err != nil {
		t.Fatalf("ImportMediaFile: %v", err)
	}
	// Save a prompt through the real service so library list covers both asset items and saved prompts.
	canvasNode, err := h.services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 0, 0)
	if err != nil {
		t.Fatalf("CreateCanvasNodeFromAsset: %v", err)
	}
	if err := h.services.Assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: srcAsset.ID, ProjectID: proj.ID, ProviderID: "prov_1", ModelID: "model_1", InputMode: "text_to_image",
		Prompt:     []asset.ArchivedPromptToken{asset.NewArchivedTextToken("cinematic hero portrait")},
		ParamsJSON: `{}`,
	}); err != nil {
		t.Fatalf("RecordAssetMetadata: %v", err)
	}
	savedPrompt, err := h.services.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: proj.ID,
		SourceNodeID: canvasNode.Node.ID, SourceAssetID: srcAsset.ID,
		Name: "Hero Prompt", NodeKind: "image",
	})
	if err != nil {
		t.Fatalf("SavePromptFromAsset: %v", err)
	}

	// Save project asset into project library (inferred scope=project from --project).
	var savedProjItem struct {
		ID        string `json:"id"`
		Scope     string `json:"scope"`
		ProjectID string `json:"project_id"`
		Kind      string `json:"kind"`
		Name      string `json:"name"`
	}
	raw := h.mustRunOK(cwd, &savedProjItem, "library", "save", "--asset", srcAsset.ID, "--project", proj.ID, "--name", "Hero Asset")
	if savedProjItem.ID == "" || savedProjItem.Scope != library.ScopeProject || savedProjItem.ProjectID != proj.ID || savedProjItem.Name != "Hero Asset" {
		t.Fatalf("unexpected project library save: %+v", savedProjItem)
	}
	if strings.Contains(raw, "media_url") || strings.Contains(raw, "thumbnail_url") {
		t.Fatalf("library save leaked temporary URL: %s", raw)
	}

	// Save into global library (default scope=global when --project omitted).
	var savedGlobalItem struct {
		ID    string `json:"id"`
		Scope string `json:"scope"`
	}
	h.mustRunOK(cwd, &savedGlobalItem, "library", "save", "--asset", srcAsset.ID, "--name", "Global Hero")
	if savedGlobalItem.ID == "" || savedGlobalItem.Scope != library.ScopeGlobal {
		t.Fatalf("unexpected global library save: %+v", savedGlobalItem)
	}

	// Scope mismatch rejected with exit 2.
	h.mustRunErr(cwd, controlwire.ExitInvalidArgs, controlwire.CodeLibraryScopeMismatch, "library", "list", "--scope", "global", "--project", proj.ID)
	h.mustRunErr(cwd, controlwire.ExitInvalidArgs, controlwire.CodeProjectIDRequired, "library", "list", "--scope", "project")

	// Paginated project library list covers both asset item and saved prompt without temporary URLs.
	var page struct {
		Items []struct {
			EntryType       string `json:"entry_type"`
			ID              string `json:"id"`
			Name            string `json:"name"`
			PromptPreview   string `json:"prompt_preview"`
			AttachmentCount int    `json:"attachment_count"`
		} `json:"items"`
		Total   int  `json:"total"`
		Limit   int  `json:"limit"`
		Offset  int  `json:"offset"`
		HasMore bool `json:"has_more"`
	}
	raw = h.mustRunOK(cwd, &page, "library", "list", "--project", proj.ID, "--limit", "1", "--offset", "0")
	if page.Total != 2 || len(page.Items) != 1 || page.Limit != 1 || !page.HasMore {
		t.Fatalf("unexpected paginated library list: %+v", page)
	}
	if strings.Contains(raw, "media_url") || strings.Contains(raw, "thumbnail_url") {
		t.Fatalf("library list leaked temporary URL: %s", raw)
	}

	var all struct {
		Items []struct {
			EntryType     string `json:"entry_type"`
			ID            string `json:"id"`
			PromptPreview string `json:"prompt_preview"`
		} `json:"items"`
		Total   int  `json:"total"`
		HasMore bool `json:"has_more"`
	}
	h.mustRunOK(cwd, &all, "library", "list", "--project", proj.ID)
	var sawAsset, sawPrompt bool
	for _, it := range all.Items {
		if it.EntryType == "asset" && it.ID == savedProjItem.ID {
			sawAsset = true
		}
		if it.EntryType == "saved_prompt" && it.ID == savedPrompt.ID && strings.Contains(it.PromptPreview, "cinematic hero portrait") {
			sawPrompt = true
		}
	}
	if !sawAsset || !sawPrompt || all.HasMore {
		t.Fatalf("library list missing asset or saved_prompt: %+v", all)
	}

	// Kind filter returns only saved prompts.
	var onlyPrompts struct {
		Items []struct {
			EntryType string `json:"entry_type"`
			ID        string `json:"id"`
		} `json:"items"`
		Total int `json:"total"`
	}
	h.mustRunOK(cwd, &onlyPrompts, "library", "list", "--project", proj.ID, "--kind", "saved_prompt")
	if onlyPrompts.Total != 1 || onlyPrompts.Items[0].ID != savedPrompt.ID {
		t.Fatalf("unexpected saved_prompt filter: %+v", onlyPrompts)
	}
}

func TestCLILibraryDesignSheetCRUDAndDeletePreview(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	h := newCLIHarness(t)

	proj, err := h.services.Projects.CreateProject(ctx, "设定卡测试")
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	cwd := t.TempDir()
	localImg := testkit.WritePNG(t, cwd, "sheet_local.png", 5, 5)
	assetImg := testkit.WritePNG(t, cwd, "sheet_asset.png", 7, 3)
	localBytes, err := os.ReadFile(localImg)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	projAsset, err := h.services.Assets.ImportMediaFile(ctx, proj.ID, assetImg)
	if err != nil {
		t.Fatalf("ImportMediaFile: %v", err)
	}

	type sheetItem struct {
		ID       string `json:"id"`
		Kind     string `json:"kind"`
		BlobID   string `json:"blob_id"`
		FilePath string `json:"file_path"`
		ReadOnly bool   `json:"read_only"`
	}
	type sheetDetail struct {
		ID          string      `json:"id"`
		Scope       string      `json:"scope"`
		ProjectID   string      `json:"project_id"`
		Name        string      `json:"name"`
		Description string      `json:"description"`
		Items       []sheetItem `json:"items"`
	}

	// Create project design sheet using relative --file plus --asset.
	var createdProj sheetDetail
	raw := h.mustRunOK(cwd, &createdProj, "library", "design-sheet", "create",
		"--project", proj.ID, "--name", "Protagonist", "--description", "Blue coat",
		"--asset", projAsset.ID, "--file", "sheet_local.png")
	if createdProj.ID == "" || createdProj.Scope != library.ScopeProject || createdProj.ProjectID != proj.ID || len(createdProj.Items) != 2 {
		t.Fatalf("unexpected created design sheet: %+v", createdProj)
	}
	if strings.Contains(raw, "media_url") || strings.Contains(raw, "thumbnail_url") {
		t.Fatalf("design-sheet create leaked temporary URL: %s", raw)
	}

	// Create global design sheet (default scope=global).
	var createdGlobal sheetDetail
	h.mustRunOK(cwd, &createdGlobal, "library", "design-sheet", "create",
		"--name", "Global Prop", "--description", "Lantern")
	if createdGlobal.Scope != library.ScopeGlobal || createdGlobal.Description != "Lantern" || len(createdGlobal.Items) != 0 {
		t.Fatalf("unexpected global design sheet: %+v", createdGlobal)
	}

	// Empty design sheet rejected with exit 2.
	h.mustRunErr(cwd, controlwire.ExitInvalidArgs, controlwire.CodeDesignSheetEmpty, "library", "design-sheet", "create", "--name", "Empty")

	// Missing local file rejected cleanly with exit 2.
	h.mustRunErr(cwd, controlwire.ExitInvalidArgs, controlwire.CodeSourceFileNotFound, "library", "design-sheet", "create", "--name", "BadFile", "--file", "nope.png")

	// List visible to project (project + global) with pagination; strictly project-scoped with --scope project.
	var listVisible struct {
		Items []struct {
			ID        string `json:"id"`
			ItemCount int    `json:"item_count"`
		} `json:"items"`
		Total   int  `json:"total"`
		HasMore bool `json:"has_more"`
	}
	h.mustRunOK(cwd, &listVisible, "library", "design-sheet", "list", "--project", proj.ID, "--limit", "1", "--offset", "0")
	if listVisible.Total != 2 || len(listVisible.Items) != 1 || !listVisible.HasMore {
		t.Fatalf("unexpected visible design-sheet list: %+v", listVisible)
	}
	var listProjOnly struct {
		Items []struct {
			ID string `json:"id"`
		} `json:"items"`
		Total int `json:"total"`
	}
	h.mustRunOK(cwd, &listProjOnly, "library", "design-sheet", "list", "--scope", "project", "--project", proj.ID)
	if listProjOnly.Total != 1 || listProjOnly.Items[0].ID != createdProj.ID {
		t.Fatalf("unexpected project-only design-sheet list: %+v", listProjOnly)
	}

	// Get returns real read-only disk file_path + read_only: true for each item (never thumbnail path or URL).
	var fetched sheetDetail
	raw = h.mustRunOK(cwd, &fetched, "library", "design-sheet", "get", createdProj.ID)
	if len(fetched.Items) != 2 {
		t.Fatalf("expected 2 items, got %+v", fetched)
	}
	if strings.Contains(raw, "media_url") || strings.Contains(raw, "thumbnail_url") {
		t.Fatalf("design-sheet get leaked temporary URL: %s", raw)
	}
	foundLocal := false
	for _, it := range fetched.Items {
		if !it.ReadOnly || !filepath.IsAbs(it.FilePath) || strings.Contains(it.FilePath, ".thumb.") {
			t.Fatalf("invalid design sheet item path: %+v", it)
		}
		b, err := os.ReadFile(it.FilePath)
		if err != nil {
			t.Fatalf("item file_path unreadable: %v", err)
		}
		if bytes.Equal(b, localBytes) {
			foundLocal = true
		}
	}
	if !foundLocal {
		t.Fatalf("did not find local image bytes among design sheet items: %+v", fetched.Items)
	}

	// Partial update preserves existing items when item flags are omitted.
	var renamed sheetDetail
	h.mustRunOK(cwd, &renamed, "library", "design-sheet", "update", createdProj.ID, "--name", "Protagonist v2")
	if renamed.Name != "Protagonist v2" || renamed.Description != "Blue coat" || len(renamed.Items) != 2 {
		t.Fatalf("partial update did not preserve description/items: %+v", renamed)
	}

	// Replace items via --clear-items succeeds while description is non-empty; conflicts with item flags.
	h.mustRunErr(cwd, controlwire.ExitInvalidArgs, controlwire.CodeInvalidArgs, "library", "design-sheet", "update", createdProj.ID, "--clear-items", "--asset", projAsset.ID)
	var cleared sheetDetail
	h.mustRunOK(cwd, &cleared, "library", "design-sheet", "update", createdProj.ID, "--clear-items")
	if len(cleared.Items) != 0 || cleared.Description != "Blue coat" {
		t.Fatalf("expected cleared items keeping description: %+v", cleared)
	}

	// Delete defaults to dry-run; --apply actually deletes.
	var dryDel struct {
		DesignSheetID string `json:"design_sheet_id"`
		DryRun        bool   `json:"dry_run"`
		Deleted       bool   `json:"deleted"`
	}
	h.mustRunOK(cwd, &dryDel, "library", "design-sheet", "delete", createdProj.ID)
	if dryDel.DesignSheetID != createdProj.ID || !dryDel.DryRun || dryDel.Deleted {
		t.Fatalf("unexpected design-sheet dry-run delete: %+v", dryDel)
	}
	if _, err := h.services.Libraries.GetDesignSheet(ctx, createdProj.ID); err != nil {
		t.Fatalf("dry-run deleted design sheet: %v", err)
	}

	var appliedDel struct {
		DryRun  bool `json:"dry_run"`
		Deleted bool `json:"deleted"`
	}
	h.mustRunOK(cwd, &appliedDel, "library", "design-sheet", "delete", createdProj.ID, "--apply")
	if appliedDel.DryRun || !appliedDel.Deleted {
		t.Fatalf("unexpected design-sheet apply delete: %+v", appliedDel)
	}
	h.mustRunErr(cwd, controlwire.ExitFailed, controlwire.CodeDesignSheetNotFound, "library", "design-sheet", "get", createdProj.ID)
}
