package control_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/app"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/cli"
	"github.com/k-azv/kurobako/internal/control"
	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func openControlFixture(t *testing.T, opts ...func(*app.Options)) (*app.Services, string, func(cwd string, args ...string) (int, string, string)) {
	t.Helper()
	dataDir := t.TempDir()
	cfg := app.Options{
		DataDir: dataDir,
		DBPath:  filepath.Join(dataDir, "kurobako.db"),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(&cfg)
		}
	}
	services, err := app.Assemble(context.Background(), cfg)
	if err != nil {
		t.Fatalf("app.Assemble: %v", err)
	}
	t.Cleanup(func() { _ = services.Close() })

	srv, err := control.Start(control.Options{
		Services: services,
		DataDir:  dataDir,
		Version:  "0.1.0",
	})
	if err != nil {
		t.Fatalf("control.Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.CloseForQuit(context.Background()) })

	run := func(cwd string, args ...string) (int, string, string) {
		t.Helper()
		var stdout, stderr bytes.Buffer
		fullArgs := append([]string{"--data-dir", dataDir}, args...)
		code := cli.Run(context.Background(), fullArgs, cli.Options{
			Version: "0.1.0",
			Cwd:     cwd,
			Stdout:  &stdout,
			Stderr:  &stderr,
		})
		return code, stdout.String(), stderr.String()
	}
	return services, dataDir, run
}

func assertOKEnvelope[T any](t *testing.T, code int, out, errOut string) controlwire.Envelope[T] {
	t.Helper()
	if code != controlwire.ExitOK || errOut != "" {
		t.Fatalf("CLI failed: code=%d stderr=%q stdout=%q", code, errOut, out)
	}
	if strings.Count(strings.TrimSuffix(out, "\n"), "\n") != 0 {
		t.Fatalf("default JSON output must be single-line: %q", out)
	}
	var env controlwire.Envelope[T]
	if err := json.Unmarshal([]byte(out), &env); err != nil || !env.OK || env.Schema != controlwire.EnvelopeSchema || env.Data == nil {
		t.Fatalf("unexpected envelope: %q (err=%v)", out, err)
	}
	return env
}

func TestControlCanvasGetWhitelistAndFilters(t *testing.T) {
	t.Parallel()
	services, _, run := openControlFixture(t)
	ctx := context.Background()

	proj, err := services.Projects.CreateProject(ctx, "分镜项目")
	if err != nil {
		t.Fatal(err)
	}
	longBody := strings.Repeat("镜", 200)
	textNode, err := services.Projects.CreateCanvasNodeWithText(ctx, proj.ID, longBody, 10, 20)
	if err != nil {
		t.Fatal(err)
	}
	imgPath := testkit.WritePNG(t, t.TempDir(), "shot.png", 64, 48)
	imgNode, err := services.Projects.CreateCanvasNodeFromMediaFile(ctx, proj.ID, imgPath, 300, 20)
	if err != nil {
		t.Fatal(err)
	}
	if err := services.Nodes.AddNodeReference(ctx, textNode.Node.ID, imgNode.Node.ID); err != nil {
		t.Fatal(err)
	}
	grp, err := services.Projects.CreateCanvasGroupWithOptions(ctx, proj.ID, []string{textNode.Node.ID}, "开场", "amber", "Group")
	if err != nil {
		t.Fatal(err)
	}

	code, out, errOut := run("", "canvas", "get", proj.ID)
	env := assertOKEnvelope[controlwire.CanvasGetResult](t, code, out, errOut)

	for _, forbidden := range []string{
		"media_url", "thumbnail_url", "version_previews", "source_media",
		"file_path", "text_body", "evaluated", "fallback_label", "role_meta",
	} {
		if strings.Contains(out, `"`+forbidden+`"`) {
			t.Fatalf("canvas get leaked forbidden key %q: %s", forbidden, out)
		}
	}
	if env.Data.Project.ID != proj.ID || env.Data.Summary.NodeCount != 2 || env.Data.Summary.GroupCount != 1 || env.Data.Summary.EdgeCount != 1 {
		t.Fatalf("unexpected canvas summary: %+v", env.Data)
	}
	if len(env.Data.Edges) != 1 || env.Data.Edges[0].SourceNodeID != textNode.Node.ID || env.Data.Edges[0].TargetNodeID != imgNode.Node.ID || env.Data.Edges[0].SlotID == "" {
		t.Fatalf("unexpected edges: %+v", env.Data.Edges)
	}
	var gotText, gotImg *controlwire.CanvasNodeSummary
	for i := range env.Data.Nodes {
		switch env.Data.Nodes[i].ID {
		case textNode.Node.ID:
			gotText = &env.Data.Nodes[i]
		case imgNode.Node.ID:
			gotImg = &env.Data.Nodes[i]
		}
	}
	if gotText == nil || gotText.TextPreview == nil || len([]rune(*gotText.TextPreview)) != 160 || gotText.TextTruncated == nil || !*gotText.TextTruncated || gotText.TextLength == nil || *gotText.TextLength != 200 || gotText.GroupID != grp.Group.ID {
		t.Fatalf("unexpected text summary: %+v", gotText)
	}
	if gotImg == nil || gotImg.Media == nil || gotImg.Media.Width != 64 || gotImg.Media.Height != 48 || gotImg.CurrentAssetID == "" || gotImg.LatestTask != nil {
		t.Fatalf("unexpected image summary: %+v", gotImg)
	}

	code, out, errOut = run("", "canvas", "get", proj.ID, "--group", grp.Group.ID)
	filtered := assertOKEnvelope[controlwire.CanvasGetResult](t, code, out, errOut)
	if len(filtered.Data.Nodes) != 1 || filtered.Data.Nodes[0].ID != textNode.Node.ID || len(filtered.Data.Groups) != 1 {
		t.Fatalf("--group filter failed: %+v", filtered.Data)
	}

	code, out, errOut = run("", "canvas", "get", proj.ID, "--type", "image")
	filtered = assertOKEnvelope[controlwire.CanvasGetResult](t, code, out, errOut)
	if len(filtered.Data.Nodes) != 1 || filtered.Data.Nodes[0].ID != imgNode.Node.ID {
		t.Fatalf("--type filter failed: %+v", filtered.Data)
	}

	code, out, errOut = run("", "canvas", "get", proj.ID, "--search", "镜镜")
	filtered = assertOKEnvelope[controlwire.CanvasGetResult](t, code, out, errOut)
	if len(filtered.Data.Nodes) != 1 || filtered.Data.Nodes[0].ID != textNode.Node.ID {
		t.Fatalf("--search filter failed: %+v", filtered.Data)
	}
}

func TestControlCanvasGroupCommandsAndUndoIsolation(t *testing.T) {
	t.Parallel()
	services, _, run := openControlFixture(t)
	ctx := context.Background()

	proj, err := services.Projects.CreateProject(ctx, "编组命令测试")
	if err != nil {
		t.Fatal(err)
	}
	n1, err := services.Undo.CreateCanvasNode(ctx, proj.ID, "text", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	n2, err := services.Projects.CreateCanvasNode(ctx, proj.ID, "image", 300, 0)
	if err != nil {
		t.Fatal(err)
	}
	n3, err := services.Projects.CreateCanvasNode(ctx, proj.ID, "video", 600, 0)
	if err != nil {
		t.Fatal(err)
	}
	undoBefore, err := services.Undo.State(ctx, proj.ID)
	if err != nil || !undoBefore.CanUndo {
		t.Fatalf("expected seeded undo state, got %+v err=%v", undoBefore, err)
	}

	// Create group via CLI.
	code, out, errOut := run("", "canvas", "group", "create", "--project", proj.ID, "--nodes", n1.Node.ID+","+n2.Node.ID, "--name", "Scene 1", "--color", "sage")
	created := assertOKEnvelope[controlwire.CanvasGroupResult](t, code, out, errOut)
	if created.Data.Name != "Scene 1" || created.Data.Color != "sage" || len(created.Data.MemberNodeIDs) != 2 {
		t.Fatalf("group create = %+v", created.Data)
	}
	groupID := created.Data.ID

	// Partial invalid update rolls back completely (exit 2).
	code, out, errOut = run("", "canvas", "group", "update", groupID, "--name", "Bad Update", "--color", "invalid_color", "--add-nodes", n3.Node.ID)
	if code != controlwire.ExitInvalidArgs || errOut != "" {
		t.Fatalf("invalid group update = (%d, %q, %q)", code, errOut, out)
	}
	var errEnv controlwire.ErrorEnvelope
	if err := json.Unmarshal([]byte(out), &errEnv); err != nil || errEnv.Error == nil || errEnv.Error.Code != "invalid_canvas_group_color" {
		t.Fatalf("want invalid_canvas_group_color, got %q", out)
	}

	// Valid single-transaction atomic update: rename + recolor + add n3 + remove n1.
	code, out, errOut = run("", "canvas", "group", "update", groupID, "--name", "Scene 2", "--color", "amber", "--add-nodes", n3.Node.ID, "--remove-nodes", n1.Node.ID)
	updated := assertOKEnvelope[controlwire.CanvasGroupResult](t, code, out, errOut)
	if updated.Data.Name != "Scene 2" || updated.Data.Color != "amber" || len(updated.Data.MemberNodeIDs) != 2 {
		t.Fatalf("group update = %+v", updated.Data)
	}

	// Verify rollback didn't touch n1/n3 and valid update persisted cleanly.
	code, out, errOut = run("", "canvas", "get", proj.ID, "--group", groupID)
	snap := assertOKEnvelope[controlwire.CanvasGetResult](t, code, out, errOut)
	if len(snap.Data.Nodes) != 2 || len(snap.Data.Groups) != 1 || snap.Data.Groups[0].Name != "Scene 2" {
		t.Fatalf("canvas after group update = %+v", snap.Data)
	}

	// Ungroup via CLI.
	code, out, errOut = run("", "canvas", "group", "ungroup", groupID)
	ungrouped := assertOKEnvelope[controlwire.CanvasGroupUngroupResult](t, code, out, errOut)
	if !ungrouped.Data.Ungrouped || ungrouped.Data.ID != groupID || len(ungrouped.Data.MemberNodeIDs) != 2 {
		t.Fatalf("ungroup = %+v", ungrouped.Data)
	}

	// Undo stack must remain completely untouched across all CLI group writes.
	undoAfter, err := services.Undo.State(ctx, proj.ID)
	if err != nil || undoAfter != undoBefore {
		t.Fatalf("undo stack polluted: before=%+v after=%+v err=%v", undoBefore, undoAfter, err)
	}
}

type fakeImageProtocol struct {
	spec generation.MediaProtocolSpec
}

func (p fakeImageProtocol) Spec() generation.MediaProtocolSpec { return p.spec }
func (p fakeImageProtocol) Submit(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
	return generation.SubmitOutcome{}, nil
}

func withFake25OptionImageModel(opts *app.Options) {
	options := make([]generation.ParamOption, 25)
	for i := range options {
		options[i] = generation.ParamOption{
			Value:         fmt.Sprintf("opt-%02d", i+1),
			Label:         fmt.Sprintf("UI Label %02d", i+1),
			FallbackLabel: fmt.Sprintf("Fallback %02d", i+1),
		}
	}
	caps := generation.Capabilities{
		Modes: []generation.ModeSpec{
			{
				ID:            "reference",
				Roles:         map[string][]string{"reference": {"image", "text"}},
				RoleRules:     map[string]generation.RoleRule{"reference": {Kinds: []string{"image", "text"}, Max: 4}},
				RoleMeta:      map[string]generation.RoleMetadata{"reference": {Fixed: false}},
				Limits:        map[string]int{"image": 4, "text": 2},
				MaxTotalMedia: 4,
			},
		},
		Parameters: []generation.ParamSpec{
			{
				Key:           "style",
				Kind:          generation.ParamKindSelect,
				Placement:     generation.ParamPlacementPopover,
				Group:         "expression",
				FallbackLabel: "Style UI Label",
				Default:       "opt-01",
				Options:       options,
			},
		},
	}
	opts.RegisterRegistry = func(reg *generation.Registry) error {
		if err := reg.RegisterMediaProtocol(fakeImageProtocol{
			spec: generation.MediaProtocolSpec{
				Namespace:          "fake",
				NamespaceName:      "Fake",
				ProtocolID:         "img",
				DisplayName:        "Fake Image",
				EndpointPath:       "/images",
				NodeKind:           generation.NodeKindImage,
				CommonCapabilities: caps,
			},
		}); err != nil {
			return err
		}
		return reg.RegisterBuiltinMediaModel(generation.BuiltinMediaModel{
			Namespace:       "fake",
			NamespaceName:   "Fake",
			ModelID:         "fake-img",
			DisplayName:     "Fake Image Model",
			NodeKind:        generation.NodeKindImage,
			ProtocolBinding: "protocol/fake/img",
			Capabilities:    caps,
		})
	}
}

func TestControlNodeGetSchemaAndTruncation(t *testing.T) {
	t.Parallel()
	services, dataDir, run := openControlFixture(t, withFake25OptionImageModel)
	ctx := context.Background()

	provider, err := services.Catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name:    "Fake Provider",
		BaseURL: "https://example.invalid",
		APIKey:  "secret-key-should-never-leak",
		Models: []generation.ProviderModelInput{
			{ModelID: "fake-img", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Binding: "protocol/fake/img", Enabled: true},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	proj, err := services.Projects.CreateProject(ctx, "节点详情测试")
	if err != nil {
		t.Fatal(err)
	}
	imgPath := testkit.WritePNG(t, t.TempDir(), "ref.png", 64, 48)
	refImg, err := services.Projects.CreateCanvasNodeFromMediaFile(ctx, proj.ID, imgPath, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	target, err := services.Projects.CreateCanvasNode(ctx, proj.ID, "image", 300, 0)
	if err != nil {
		t.Fatal(err)
	}
	added, err := services.Nodes.AddPickerNodeReference(ctx, refImg.Node.ID, target.Node.ID)
	if err != nil {
		t.Fatal(err)
	}
	slotID := added.SlotID

	// Save a design sheet and bind it to target node to confirm compact {id, name, missing, item_count} summary.
	sheet, err := services.Libraries.CreateDesignSheet(ctx, library.CreateDesignSheetInput{
		Scope:       "project",
		ProjectID:   proj.ID,
		Name:        "Hero",
		Description: "brave hero",
	})
	if err != nil {
		t.Fatal(err)
	}
	sheetAdded, err := services.Nodes.AddConfigDesignSheetReference(ctx, target.Node.ID, sheet.ID, added.Config.Revision)
	if err != nil {
		t.Fatal(err)
	}

	// Update config with prompt mixing ref slot and literal @{escape}.
	cfg := sheetAdded.Config
	cfg.ExpectedRevision = cfg.Revision
	cfg.ProviderID = provider.ID
	cfg.ModelID = "fake-img"
	cfg.InputMode = "reference"
	cfg.Prompt = []generation.PromptToken{
		{Type: generation.PromptTokenTypeText, Text: "use "},
		{Type: generation.PromptTokenTypeRef, SlotID: slotID},
		{Type: generation.PromptTokenTypeText, Text: " literal @{keep}"},
	}
	if _, err := services.Nodes.SaveNodeConfig(ctx, target.Node.ID, cfg); err != nil {
		t.Fatal(err)
	}

	// Also verify media node exposes real read-only disk file_path.
	code, out, errOut := run("", "node", "get", refImg.Node.ID)
	mediaEnv := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut)
	if mediaEnv.Data.Media == nil || !mediaEnv.Data.Media.ReadOnly || mediaEnv.Data.Media.FilePath == "" {
		t.Fatalf("unexpected media detail: %+v", mediaEnv.Data.Media)
	}
	if !strings.HasPrefix(mediaEnv.Data.Media.FilePath, filepath.Join(dataDir, "media")) || strings.Contains(mediaEnv.Data.Media.FilePath, ".thumb") {
		t.Fatalf("unexpected media file_path: %q", mediaEnv.Data.Media.FilePath)
	}
	if _, err := os.Stat(mediaEnv.Data.Media.FilePath); err != nil {
		t.Fatalf("media file_path not on disk: %v", err)
	}

	// Default node get (without --schema).
	code, out, errOut = run("", "node", "get", target.Node.ID)
	defaultEnv := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut)
	if defaultEnv.Data.Schema != nil {
		t.Fatalf("default node get must omit data.schema, got %+v", defaultEnv.Data.Schema)
	}
	for _, forbidden := range []string{"media_url", "thumbnail_url", "secret-key-should-never-leak", `"prompt_tokens"`} {
		if strings.Contains(out, forbidden) {
			t.Fatalf("node get leaked forbidden %q: %s", forbidden, out)
		}
	}
	if defaultEnv.Data.Config == nil || defaultEnv.Data.Config.Prompt != `use @{`+slotID+`} literal \@{keep}` {
		t.Fatalf("unexpected formatted prompt: %+v", defaultEnv.Data.Config)
	}
	if !defaultEnv.Data.Config.Validation.CanSubmit || defaultEnv.Data.Config.Validation.ModelStatus != node.ModelStatusAvailable {
		t.Fatalf("unexpected validation: %+v", defaultEnv.Data.Config.Validation)
	}
	var sawMediaRef, sawSheetRef bool
	for _, ref := range defaultEnv.Data.Config.References {
		if ref.SlotID == slotID && ref.Media != nil && ref.Media.ReadOnly && ref.Media.FilePath != "" {
			sawMediaRef = true
		}
		if ref.DesignSheetID == sheet.ID && ref.DesignSheet != nil && ref.DesignSheet.ID == sheet.ID && ref.DesignSheet.Name == "Hero" && !ref.DesignSheet.Missing && ref.DesignSheet.ItemCount == 0 {
			sawSheetRef = true
		}
	}
	if !sawMediaRef || !sawSheetRef {
		t.Fatalf("missing expected refs: %+v", defaultEnv.Data.Config.References)
	}

	// node get --schema truncates 25 options to 20 and strips UI label fields.
	code, out, errOut = run("", "node", "get", target.Node.ID, "--schema")
	schemaEnv := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut)
	for _, uiKey := range []string{`"label"`, `"fallback_label"`, `"placement"`, `"group"`, `"lock_source_fallback_label"`, `"summary_items"`, `"role_meta"`} {
		if strings.Contains(out, uiKey) {
			t.Fatalf("node get --schema leaked UI key %s: %s", uiKey, out)
		}
	}
	if schemaEnv.Data.Schema == nil || len(schemaEnv.Data.Schema.Parameters) != 1 {
		t.Fatalf("unexpected schema: %+v", schemaEnv.Data.Schema)
	}
	p := schemaEnv.Data.Schema.Parameters[0]
	if len(p.Options) != 20 || p.OptionsTotal != 25 || !p.OptionsTruncated {
		t.Fatalf("expected 20/25 truncated options, got len=%d total=%d trunc=%v", len(p.Options), p.OptionsTotal, p.OptionsTruncated)
	}

	// node get --schema --all-options returns all 25 options.
	code, out, errOut = run("", "node", "get", target.Node.ID, "--schema", "--all-options")
	allEnv := assertOKEnvelope[controlwire.NodeGetResult](t, code, out, errOut)
	p = allEnv.Data.Schema.Parameters[0]
	if len(p.Options) != 25 || p.OptionsTotal != 25 || p.OptionsTruncated {
		t.Fatalf("expected 25/25 untruncated options, got len=%d total=%d trunc=%v", len(p.Options), p.OptionsTotal, p.OptionsTruncated)
	}
}

func TestControlNodeCreateAutoPlacementSourcesDeleteDryRunAndUndoIsolation(t *testing.T) {
	t.Parallel()
	services, _, run := openControlFixture(t)
	ctx := context.Background()

	proj, err := services.Projects.CreateProject(ctx, "节点创建删除测试")
	if err != nil {
		t.Fatal(err)
	}

	// Reject --x and --y on node create (exit 2).
	for _, flag := range []string{"--x", "--y"} {
		code, out, errOut := run("", "node", "create", "--project", proj.ID, "--type", "image", flag, "10")
		if code != controlwire.ExitInvalidArgs || errOut != "" {
			t.Fatalf("node create %s should fail with exit 2, got (%d, %q, %q)", flag, code, errOut, out)
		}
	}

	// Empty canvas -> (0, 0).
	code, out, errOut := run("", "node", "create", "--project", proj.ID, "--type", "image")
	first := assertOKEnvelope[controlwire.NodeCreateResult](t, code, out, errOut)
	if first.Data.X != 0 || first.Data.Y != 0 || first.Data.Width != 224 || first.Data.Height != 126 {
		t.Fatalf("first auto node = %+v", first.Data)
	}

	// Seed user undo history entry so we verify CLI node create/delete bypass undo stack.
	if _, err := services.Undo.RenameNode(ctx, first.Data.ID, "User Named"); err != nil {
		t.Fatal(err)
	}
	undoBefore, err := services.Undo.State(ctx, proj.ID)
	if err != nil || !undoBefore.CanUndo {
		t.Fatalf("expected CanUndo=true, got %+v err=%v", undoBefore, err)
	}

	// --text with --near places to the right of first node (224 + 36 = 260, 0).
	code, out, errOut = run("", "node", "create", "--project", proj.ID, "--text", "script body", "--near", first.Data.ID)
	textNode := assertOKEnvelope[controlwire.NodeCreateResult](t, code, out, errOut)
	if textNode.Data.Type != "text" || textNode.Data.X != 260 || textNode.Data.Y != 0 {
		t.Fatalf("near text node = %+v", textNode.Data)
	}

	// Relative --file path resolves against CLI CWD.
	cwd := t.TempDir()
	subDir := filepath.Join(cwd, "nested")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	testkit.WritePNG(t, subDir, "rel.png", 64, 48)
	code, out, errOut = run(cwd, "node", "create", "--project", proj.ID, "--file", filepath.Join("nested", "rel.png"))
	fileNode := assertOKEnvelope[controlwire.NodeCreateResult](t, code, out, errOut)
	if fileNode.Data.Type != "image" || fileNode.Data.CurrentAssetID == "" || fileNode.Data.X <= 260 {
		t.Fatalf("relative file node = %+v", fileNode.Data)
	}

	// --asset creates node from existing project asset.
	code, out, errOut = run("", "node", "create", "--project", proj.ID, "--asset", fileNode.Data.CurrentAssetID)
	assetNode := assertOKEnvelope[controlwire.NodeCreateResult](t, code, out, errOut)
	if assetNode.Data.CurrentAssetID != fileNode.Data.CurrentAssetID {
		t.Fatalf("asset node = %+v", assetNode.Data)
	}

	// --library-item supports both media and text items.
	mediaItem, err := services.Libraries.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{
		Scope: "project", ProjectID: proj.ID, AssetID: fileNode.Data.CurrentAssetID, Name: "LibImg",
	})
	if err != nil {
		t.Fatal(err)
	}
	code, out, errOut = run("", "node", "create", "--project", proj.ID, "--library-item", mediaItem.ID)
	libMediaNode := assertOKEnvelope[controlwire.NodeCreateResult](t, code, out, errOut)
	if libMediaNode.Data.Type != "image" {
		t.Fatalf("lib media node = %+v", libMediaNode.Data)
	}
	textItem, err := services.Libraries.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{
		Scope: "project", ProjectID: proj.ID, Name: "LibText", TextBody: "saved line",
	})
	if err != nil {
		t.Fatal(err)
	}
	code, out, errOut = run("", "node", "create", "--project", proj.ID, "--library-item", textItem.ID)
	libTextNode := assertOKEnvelope[controlwire.NodeCreateResult](t, code, out, errOut)
	if libTextNode.Data.Type != "text" {
		t.Fatalf("lib text node = %+v", libTextNode.Data)
	}

	// --saved-prompt creates node from saved prompt.
	if err := services.Assets.RecordAssetMetadata(ctx, asset.AssetMetadata{
		AssetID: fileNode.Data.CurrentAssetID, ProjectID: proj.ID, ModelID: "fake-img", InputMode: "reference",
	}); err != nil {
		t.Fatal(err)
	}
	savedPrompt, err := services.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: "project", ProjectID: proj.ID, SourceNodeID: fileNode.Data.ID, SourceAssetID: fileNode.Data.CurrentAssetID, Name: "PromptA", NodeKind: "image",
	})
	if err != nil {
		t.Fatal(err)
	}
	code, out, errOut = run("", "node", "create", "--project", proj.ID, "--saved-prompt", savedPrompt.ID)
	spNode := assertOKEnvelope[controlwire.NodeCreateResult](t, code, out, errOut)
	if spNode.Data.Type != "image" {
		t.Fatalf("saved prompt node = %+v", spNode.Data)
	}

	// --source-node creates wired node with references.
	code, out, errOut = run("", "node", "create", "--project", proj.ID, "--type", "video", "--source-node", first.Data.ID+","+textNode.Data.ID)
	wired := assertOKEnvelope[controlwire.NodeCreateResult](t, code, out, errOut)
	if wired.Data.Type != "video" || len(wired.Data.ConnectedSourceIDs) != 2 {
		t.Fatalf("wired node = %+v", wired.Data)
	}

	// Put first node alone in a group so delete dry-run reports empty_group_ids and affected_edges.
	soloGrp, err := services.Projects.CreateCanvasGroup(ctx, proj.ID, []string{first.Data.ID}, "Group")
	if err != nil {
		t.Fatal(err)
	}

	// Dry-run delete leaves node and group intact.
	code, out, errOut = run("", "node", "delete", first.Data.ID)
	dry := assertOKEnvelope[controlwire.NodeDeleteResult](t, code, out, errOut)
	if !dry.Data.DryRun || dry.Data.Deleted || len(dry.Data.Nodes) != 1 || len(dry.Data.AffectedEdges) != 1 || len(dry.Data.EmptyGroupIDs) != 1 || dry.Data.EmptyGroupIDs[0] != soloGrp.Group.ID {
		t.Fatalf("dry-run delete = %+v", dry.Data)
	}
	if _, err := services.Nodes.GetNode(ctx, first.Data.ID); err != nil {
		t.Fatalf("dry-run deleted node: %v", err)
	}

	// --apply actually deletes node and prunes empty group.
	code, out, errOut = run("", "node", "delete", first.Data.ID, "--apply")
	applied := assertOKEnvelope[controlwire.NodeDeleteResult](t, code, out, errOut)
	if applied.Data.DryRun || !applied.Data.Deleted || len(applied.Data.EmptyGroupIDs) != 1 || applied.Data.EmptyGroupIDs[0] != soloGrp.Group.ID {
		t.Fatalf("apply delete = %+v", applied.Data)
	}
	if _, err := services.Nodes.GetNode(ctx, first.Data.ID); err == nil {
		t.Fatal("expected deleted node to be missing")
	}

	// Undo stack must remain untouched.
	undoAfter, err := services.Undo.State(ctx, proj.ID)
	if err != nil || undoAfter != undoBefore {
		t.Fatalf("undo stack polluted: before=%+v after=%+v err=%v", undoBefore, undoAfter, err)
	}
}
