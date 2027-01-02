package cli_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"iter"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/app"
	"github.com/k-azv/kurobako/internal/cli"
	"github.com/k-azv/kurobako/internal/control"
	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/testkit"
)

type testEnv struct {
	dataDir  string
	services *app.Services
	server   *control.Server
}

func startTestEnv(t *testing.T, register func(*generation.Registry) error) *testEnv {
	t.Helper()
	dataDir := t.TempDir()
	services, err := app.Assemble(context.Background(), app.Options{
		DataDir:          dataDir,
		DBPath:           filepath.Join(dataDir, "kurobako.db"),
		RegisterRegistry: register,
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

	return &testEnv{dataDir: dataDir, services: services, server: srv}
}

func (e *testEnv) run(t *testing.T, cwd string, args ...string) (int, string, string) {
	t.Helper()
	fullArgs := append([]string{"--data-dir", e.dataDir}, args...)
	var stdout, stderr bytes.Buffer
	code := cli.Run(context.Background(), fullArgs, cli.Options{
		Version: "0.1.0-test",
		Cwd:     cwd,
		Stdout:  &stdout,
		Stderr:  &stderr,
	})
	return code, stdout.String(), stderr.String()
}

func mustDecodeOK[T any](t *testing.T, code int, stdout, stderr string) T {
	t.Helper()
	if code != controlwire.ExitOK || stderr != "" {
		t.Fatalf("expected exit 0 & empty stderr, got code=%d stderr=%q stdout=%q", code, stderr, stdout)
	}
	if strings.Count(strings.TrimSuffix(stdout, "\n"), "\n") != 0 {
		t.Fatalf("expected single-line JSON stdout, got %q", stdout)
	}
	var env controlwire.Envelope[T]
	if err := json.Unmarshal([]byte(stdout), &env); err != nil {
		t.Fatalf("unmarshal envelope: %v (stdout=%q)", err, stdout)
	}
	if !env.OK || env.Schema != controlwire.EnvelopeSchema || env.Data == nil {
		t.Fatalf("unexpected envelope: %q", stdout)
	}
	return *env.Data
}

func mustDecodeErr(t *testing.T, wantExit int, wantCode string, code int, stdout, stderr string) controlwire.APIError {
	t.Helper()
	if code != wantExit || stderr != "" {
		t.Fatalf("expected exit %d & empty stderr, got code=%d stderr=%q stdout=%q", wantExit, code, stderr, stdout)
	}
	var env controlwire.ErrorEnvelope
	if err := json.Unmarshal([]byte(stdout), &env); err != nil {
		t.Fatalf("unmarshal error envelope: %v (stdout=%q)", err, stdout)
	}
	if env.OK || env.Schema != controlwire.EnvelopeSchema || env.Error == nil {
		t.Fatalf("unexpected error envelope: %q", stdout)
	}
	if wantCode != "" && env.Error.Code != wantCode {
		t.Fatalf("error code = %q, want %q (stdout=%q)", env.Error.Code, wantCode, stdout)
	}
	return *env.Error
}

func TestProjectLifecycleAndPagination(t *testing.T) {
	t.Parallel()
	env := startTestEnv(t, nil)

	// Create 22 projects to test default limit (20) and offset pagination.
	var firstID string
	for i := 1; i <= 22; i++ {
		code, out, errOut := env.run(t, "", "project", "create", "--name", "Proj")
		created := mustDecodeOK[controlwire.ProjectSummary](t, code, out, errOut)
		if created.ID == "" || created.Name != "Proj" {
			t.Fatalf("unexpected created project: %+v", created)
		}
		if strings.Contains(out, "cover_media_url") || strings.Contains(out, "cover_thumbnail_url") {
			t.Fatalf("project create leaked loopback URL fields: %s", out)
		}
		if i == 1 {
			firstID = created.ID
		}
	}

	// Default pagination: limit=20, offset=0, total=22, has_more=true.
	code, out, errOut := env.run(t, "", "project", "list")
	page1 := mustDecodeOK[controlwire.ProjectListResult](t, code, out, errOut)
	if page1.Total != 22 || page1.Limit != 20 || page1.Offset != 0 || !page1.HasMore || len(page1.Items) != 20 {
		t.Fatalf("unexpected default page: %+v", page1)
	}
	if strings.Contains(out, "cover_media_url") || strings.Contains(out, "cover_thumbnail_url") {
		t.Fatalf("project list leaked loopback URL fields: %s", out)
	}

	// Second page: offset=20 -> 2 items, has_more=false.
	code, out, errOut = env.run(t, "", "project", "list", "--offset", "20")
	page2 := mustDecodeOK[controlwire.ProjectListResult](t, code, out, errOut)
	if page2.Total != 22 || page2.Limit != 20 || page2.Offset != 20 || page2.HasMore || len(page2.Items) != 2 {
		t.Fatalf("unexpected second page: %+v", page2)
	}

	// Invalid pagination boundaries exit with code 2.
	for _, args := range [][]string{
		{"project", "list", "--limit", "0"},
		{"project", "list", "--limit", "101"},
		{"project", "list", "--offset", "-1"},
	} {
		code, out, errOut = env.run(t, "", args...)
		mustDecodeErr(t, controlwire.ExitInvalidArgs, controlwire.CodeInvalidArgs, code, out, errOut)
	}

	// Get, update (rename), duplicate.
	code, out, errOut = env.run(t, "", "project", "get", firstID)
	got := mustDecodeOK[controlwire.ProjectSummary](t, code, out, errOut)
	if got.ID != firstID || got.Name != "Proj" {
		t.Fatalf("unexpected project get: %+v", got)
	}
	if strings.Contains(out, "cover_media_url") || strings.Contains(out, "cover_thumbnail_url") {
		t.Fatalf("project get leaked loopback URL fields: %s", out)
	}

	code, out, errOut = env.run(t, "", "project", "update", firstID, "--name", "Renamed")
	updated := mustDecodeOK[controlwire.ProjectSummary](t, code, out, errOut)
	if updated.ID != firstID || updated.Name != "Renamed" {
		t.Fatalf("unexpected project update: %+v", updated)
	}

	code, out, errOut = env.run(t, "", "project", "duplicate", firstID)
	dup := mustDecodeOK[controlwire.ProjectSummary](t, code, out, errOut)
	if dup.ID == "" || dup.ID == firstID || !strings.HasPrefix(dup.Name, "Renamed") {
		t.Fatalf("unexpected project duplicate: %+v", dup)
	}

	// Missing project returns structured project_not_found error.
	code, out, errOut = env.run(t, "", "project", "get", "missing-project")
	mustDecodeErr(t, controlwire.ExitFailed, "project_not_found", code, out, errOut)
}

func TestProjectExportRelativePath(t *testing.T) {
	t.Parallel()
	env := startTestEnv(t, nil)
	ctx := context.Background()

	code, out, errOut := env.run(t, "", "project", "create", "--name", "Export Demo")
	proj := mustDecodeOK[controlwire.ProjectSummary](t, code, out, errOut)
	code, out, errOut = env.run(t, "", "project", "create", "--name", "Empty Demo")
	emptyProj := mustDecodeOK[controlwire.ProjectSummary](t, code, out, errOut)

	srcPNG := filepath.Join(t.TempDir(), "sample.png")
	if err := os.WriteFile(srcPNG, testkit.PNGShade(16, 16, 120), 0o600); err != nil {
		t.Fatalf("write png: %v", err)
	}
	imported, err := env.services.Assets.ImportImageFile(ctx, proj.ID, srcPNG)
	if err != nil {
		t.Fatalf("ImportImageFile: %v", err)
	}
	if _, err := env.services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, imported.ID, 0, 0); err != nil {
		t.Fatalf("CreateCanvasNodeFromAsset: %v", err)
	}

	cwd := t.TempDir()
	relCanvasOut := filepath.Join("exports", "canvas")
	absCanvasOut := filepath.Join(cwd, relCanvasOut)
	relAssetsOut := filepath.Join("exports", "assets")
	absAssetsOut := filepath.Join(cwd, relAssetsOut)
	for _, dir := range []string{absCanvasOut, absAssetsOut} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}

	// Default source is canvas_nodes and relative --out resolves against CLI cwd.
	code, out, errOut = env.run(t, cwd, "project", "export", proj.ID, "--out", relCanvasOut)
	canvasRes := mustDecodeOK[controlwire.ProjectExportResult](t, code, out, errOut)
	wantResolvedCanvasOut := absCanvasOut
	if resolved, err := filepath.EvalSymlinks(absCanvasOut); err == nil {
		wantResolvedCanvasOut = resolved
	}
	if canvasRes.TargetDir != absCanvasOut || canvasRes.TotalSelected != 1 || canvasRes.ExportedCount != 1 || canvasRes.FailedCount != 0 {
		t.Fatalf("unexpected canvas export result: %+v", canvasRes)
	}
	if len(canvasRes.Items) != 1 || canvasRes.Items[0].Status != "exported" || filepath.Dir(canvasRes.Items[0].FilePath) != wantResolvedCanvasOut {
		t.Fatalf("unexpected canvas export items: %+v (want dir %q)", canvasRes.Items, wantResolvedCanvasOut)
	}
	if _, err := os.Stat(canvasRes.Items[0].FilePath); err != nil {
		t.Fatalf("exported file missing: %v", err)
	}

	// Explicit --source project_assets with --ids.
	code, out, errOut = env.run(t, cwd, "project", "export", proj.ID, "--source", "project_assets", "--ids", imported.ID, "--out", relAssetsOut)
	assetRes := mustDecodeOK[controlwire.ProjectExportResult](t, code, out, errOut)
	if assetRes.TargetDir != absAssetsOut || assetRes.ExportedCount != 1 || len(assetRes.Items) != 1 || assetRes.Items[0].ID != imported.ID {
		t.Fatalf("unexpected asset export result: %+v", assetRes)
	}

	// Empty project without --ids returns zero-item result cleanly.
	code, out, errOut = env.run(t, cwd, "project", "export", emptyProj.ID, "--out", relCanvasOut)
	emptyRes := mustDecodeOK[controlwire.ProjectExportResult](t, code, out, errOut)
	if emptyRes.TotalSelected != 0 || emptyRes.ExportedCount != 0 || len(emptyRes.Items) != 0 {
		t.Fatalf("unexpected empty export result: %+v", emptyRes)
	}

	// Non-existent target dir returns export_target_not_found.
	code, out, errOut = env.run(t, cwd, "project", "export", proj.ID, "--out", filepath.Join("exports", "missing"))
	mustDecodeErr(t, controlwire.ExitFailed, "export_target_not_found", code, out, errOut)
}

func TestProjectDeleteDryRunAndUndoCleanup(t *testing.T) {
	t.Parallel()
	env := startTestEnv(t, nil)
	ctx := context.Background()

	code, out, errOut := env.run(t, "", "project", "create", "--name", "Delete Me")
	proj := mustDecodeOK[controlwire.ProjectSummary](t, code, out, errOut)
	if _, err := env.services.Undo.CreateCanvasNode(ctx, proj.ID, "text", 0, 0); err != nil {
		t.Fatalf("CreateCanvasNode via undo: %v", err)
	}
	if state, err := env.services.Undo.State(ctx, proj.ID); err != nil || !state.CanUndo {
		t.Fatalf("expected undo stack non-empty before delete: state=%+v err=%v", state, err)
	}

	// Default delete is dry-run: leaves project and undo stack intact.
	code, out, errOut = env.run(t, "", "project", "delete", proj.ID)
	dry := mustDecodeOK[controlwire.ProjectDeleteResult](t, code, out, errOut)
	if !dry.DryRun || dry.Deleted || dry.ProjectID != proj.ID || dry.NodeCount != 1 || dry.HasActiveTasks || !dry.CanDelete || dry.UndoCleared {
		t.Fatalf("unexpected dry-run result: %+v", dry)
	}
	if state, err := env.services.Undo.State(ctx, proj.ID); err != nil || !state.CanUndo {
		t.Fatalf("dry-run unexpectedly mutated undo stack: state=%+v err=%v", state, err)
	}

	// --apply deletes project and clears undo stack.
	code, out, errOut = env.run(t, "", "project", "delete", proj.ID, "--apply")
	applied := mustDecodeOK[controlwire.ProjectDeleteResult](t, code, out, errOut)
	if applied.DryRun || !applied.Deleted || applied.ProjectID != proj.ID || !applied.UndoCleared {
		t.Fatalf("unexpected apply result: %+v", applied)
	}
	if state, err := env.services.Undo.State(ctx, proj.ID); err != nil || state.CanUndo || state.CanRedo {
		t.Fatalf("undo stack was not cleared on apply: state=%+v err=%v", state, err)
	}
	code, out, errOut = env.run(t, "", "project", "get", proj.ID)
	mustDecodeErr(t, controlwire.ExitFailed, "project_not_found", code, out, errOut)

	// Project with non-terminal task reports can_delete=false in dry-run and rejects --apply.
	code, out, errOut = env.run(t, "", "project", "create", "--name", "Busy")
	busy := mustDecodeOK[controlwire.ProjectSummary](t, code, out, errOut)
	createdNode, err := env.services.Undo.CreateCanvasNode(ctx, busy.ID, "text", 0, 0)
	if err != nil {
		t.Fatalf("CreateCanvasNode busy: %v", err)
	}
	if _, err := env.services.Store.Transaction(ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO generation_tasks(id, project_id, node_id, node_kind, status, created_at, updated_at) VALUES (?, ?, ?, 'text', 'queued', 1, 1)`,
		Args: []any{"task-active-1", busy.ID, createdNode.Node.ID},
	}}); err != nil {
		t.Fatalf("insert active task: %v", err)
	}
	code, out, errOut = env.run(t, "", "project", "delete", busy.ID)
	busyDry := mustDecodeOK[controlwire.ProjectDeleteResult](t, code, out, errOut)
	if !busyDry.DryRun || busyDry.Deleted || !busyDry.HasActiveTasks || busyDry.CanDelete {
		t.Fatalf("unexpected busy dry-run result: %+v", busyDry)
	}
	code, out, errOut = env.run(t, "", "project", "delete", busy.ID, "--apply")
	mustDecodeErr(t, controlwire.ExitFailed, "project_has_active_tasks", code, out, errOut)
	if state, err := env.services.Undo.State(ctx, busy.ID); err != nil || !state.CanUndo {
		t.Fatalf("rejected delete cleared undo stack: state=%+v err=%v", state, err)
	}
}

type fakeAudioProtocol struct {
	calls atomic.Int64
}

func fakeStaticOptions(prefix string, count int) []generation.ParamOption {
	opts := make([]generation.ParamOption, count)
	for i := range count {
		opts[i] = generation.ParamOption{
			Value:         fmt.Sprintf("%s-%02d", prefix, i+1),
			Label:         fmt.Sprintf("%s Label %02d", prefix, i+1),
			FallbackLabel: fmt.Sprintf("%s Fallback %02d", prefix, i+1),
			Labels:        map[string]string{"en": fmt.Sprintf("%s EN %02d", prefix, i+1), "zh-Hans": fmt.Sprintf("%s 中文 %02d", prefix, i+1)},
		}
	}
	return opts
}

func (p *fakeAudioProtocol) Spec() generation.MediaProtocolSpec {
	return generation.MediaProtocolSpec{
		Namespace:     "fake",
		NamespaceName: "Fake",
		ProtocolID:    "tts",
		DisplayName:   "Fake TTS",
		NodeKind:      generation.NodeKindAudio,
		CommonCapabilities: generation.Capabilities{
			Modes: []generation.ModeSpec{
				{
					ID:    "tts",
					Roles: map[string][]string{"reference": {"text"}},
				},
			},
			Parameters: []generation.ParamSpec{
				{
					Key:              "voice_id",
					Kind:             generation.ParamKindSearchableSelect,
					Placement:        generation.ParamPlacementPrimary,
					Group:            "expression",
					FallbackLabel:    "Voice",
					Labels:           map[string]string{"en": "Voice", "zh-Hans": "音色"},
					Default:          "builtin-voice-01",
					Options:          fakeStaticOptions("builtin-voice", 3),
					DynamicOptions:   true,
					AllowCustomValue: true,
				},
				{
					Key:           "style",
					Kind:          generation.ParamKindSelect,
					Placement:     generation.ParamPlacementPopover,
					Group:         "expression",
					FallbackLabel: "Style",
					Labels:        map[string]string{"en": "Style", "zh-Hans": "风格"},
					Default:       "style-01",
					Options:       fakeStaticOptions("style", 25),
				},
			},
			Constraints: []generation.ParamConstraint{
				{
					ModeIDs:       []string{"tts"},
					WhenParam:     "style",
					WhenValues:    []string{"style-01"},
					TargetParam:   "voice_id",
					AllowedValues: []string{"builtin-voice-01", "builtin-voice-02"},
					Code:          "voice_restricted",
				},
			},
		},
	}
}

func (p *fakeAudioProtocol) Submit(context.Context, generation.Connection, generation.SubmitRequest) (generation.SubmitOutcome, error) {
	return generation.SubmitOutcome{}, fmt.Errorf("unused in test")
}

func (p *fakeAudioProtocol) ListOptions(context.Context, generation.Connection, string, string) ([]generation.ParamOption, error) {
	p.calls.Add(1)
	return fakeStaticOptions("remote-voice", 25), nil
}

type fakeLLMProtocol struct{}

func (fakeLLMProtocol) Spec() generation.LLMProtocolSpec {
	return generation.LLMProtocolSpec{ProtocolID: "openai_chat", DisplayName: "OpenAI Chat"}
}

func (fakeLLMProtocol) Stream(context.Context, generation.Connection, generation.LLMRequest) iter.Seq2[generation.StreamEvent, error] {
	return func(func(generation.StreamEvent, error) bool) {}
}

func registerFakeModels(audio *fakeAudioProtocol) func(*generation.Registry) error {
	return func(reg *generation.Registry) error {
		if err := reg.RegisterMediaProtocol(audio); err != nil {
			return err
		}
		if err := reg.RegisterLLMProtocol(fakeLLMProtocol{}); err != nil {
			return err
		}
		return nil
	}
}

func seedFakeProviders(t *testing.T, env *testEnv) (provA, provB generation.ProviderSummary) {
	t.Helper()
	ctx := context.Background()
	var err error
	provA, err = env.services.Catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name:    "Provider Alpha",
		BaseURL: "http://127.0.0.1:19999/secret-path-a",
		APIKey:  "sk-secret-alpha-12345",
		Models: []generation.ProviderModelInput{
			{ModelID: "audio-enabled", NodeKind: generation.NodeKindAudio, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/fake/tts"},
			{ModelID: "audio-disabled", NodeKind: generation.NodeKindAudio, Source: generation.ModelSourceManual, Enabled: false, Binding: "protocol/fake/tts"},
			{ModelID: "text-enabled", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual, Enabled: true, Binding: "llm/openai_chat"},
		},
	})
	if err != nil {
		t.Fatalf("CreateProvider A: %v", err)
	}
	provB, err = env.services.Catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name:    "Provider Beta",
		BaseURL: "http://127.0.0.1:19999/secret-path-b",
		APIKey:  "sk-secret-beta-67890",
		Models: []generation.ProviderModelInput{
			{ModelID: "audio-b", NodeKind: generation.NodeKindAudio, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/fake/tts"},
		},
	})
	if err != nil {
		t.Fatalf("CreateProvider B: %v", err)
	}
	return provA, provB
}

func TestModelListEnabledOnlyAndNoCredentials(t *testing.T) {
	t.Parallel()
	audioProto := &fakeAudioProtocol{}
	env := startTestEnv(t, registerFakeModels(audioProto))
	provA, provB := seedFakeProviders(t, env)

	code, out, errOut := env.run(t, "", "model", "list")
	res := mustDecodeOK[controlwire.ModelListResult](t, code, out, errOut)
	if res.Total != 3 || len(res.Items) != 3 || res.ProtectedMode {
		t.Fatalf("unexpected model list: %+v", res)
	}
	if strings.Contains(out, "has_more") || strings.Contains(out, `"limit"`) || strings.Contains(out, `"offset"`) {
		t.Fatalf("model list must be unpaginated: %s", out)
	}
	for _, forbidden := range []string{"sk-secret-alpha-12345", "sk-secret-beta-67890", "api_key", "base_url", "secret-path", "providers.json", "audio-disabled"} {
		if strings.Contains(out, forbidden) {
			t.Fatalf("model list leaked %q: %s", forbidden, out)
		}
	}
	byID := map[string]controlwire.ModelListItem{}
	for _, item := range res.Items {
		byID[item.ModelID] = item
	}
	if !byID["audio-enabled"].HasDynamicOptions || len(byID["audio-enabled"].InputModes) != 1 || byID["audio-enabled"].InputModes[0] != "tts" {
		t.Fatalf("unexpected audio-enabled item: %+v", byID["audio-enabled"])
	}
	if byID["text-enabled"].HasDynamicOptions || len(byID["text-enabled"].InputModes) != 1 || byID["text-enabled"].InputModes[0] != "script" {
		t.Fatalf("unexpected text-enabled item: %+v", byID["text-enabled"])
	}

	code, out, errOut = env.run(t, "", "model", "list", "--kind", "audio")
	audioOnly := mustDecodeOK[controlwire.ModelListResult](t, code, out, errOut)
	if audioOnly.Total != 2 || len(audioOnly.Items) != 2 {
		t.Fatalf("unexpected audio filter result: %+v", audioOnly)
	}

	code, out, errOut = env.run(t, "", "model", "list", "--provider", provA.ID)
	provAOnly := mustDecodeOK[controlwire.ModelListResult](t, code, out, errOut)
	if provAOnly.Total != 2 || len(provAOnly.Items) != 2 {
		t.Fatalf("unexpected provider filter result: %+v", provAOnly)
	}

	code, out, errOut = env.run(t, "", "model", "list", "--kind", "audio", "--provider", provB.ID)
	both := mustDecodeOK[controlwire.ModelListResult](t, code, out, errOut)
	if both.Total != 1 || both.Items[0].ModelID != "audio-b" {
		t.Fatalf("unexpected combined filter result: %+v", both)
	}

	code, out, errOut = env.run(t, "", "model", "list", "--kind", "bogus")
	mustDecodeErr(t, controlwire.ExitInvalidArgs, controlwire.CodeInvalidArgs, code, out, errOut)
	if audioProto.calls.Load() != 0 {
		t.Fatalf("model list unexpectedly triggered remote option calls: %d", audioProto.calls.Load())
	}
}

func TestModelGetStaticSchemaAndLazyDynamicOptions(t *testing.T) {
	t.Parallel()
	audioProto := &fakeAudioProtocol{}
	env := startTestEnv(t, registerFakeModels(audioProto))
	provA, _ := seedFakeProviders(t, env)

	// 1. Default model get returns static schema only, zero remote calls, UI labels stripped, >20 truncated.
	code, out, errOut := env.run(t, "", "model", "get", "--provider", provA.ID, "--model", "audio-enabled")
	detail := mustDecodeOK[controlwire.ModelDetail](t, code, out, errOut)
	if audioProto.calls.Load() != 0 {
		t.Fatalf("static model get triggered %d remote calls", audioProto.calls.Load())
	}
	if detail.DynamicOptions != nil || detail.ActiveMode != "tts" || detail.Status != "available" || detail.NodeKind != "audio" {
		t.Fatalf("unexpected static model detail: %+v", detail)
	}
	for _, forbidden := range []string{`"label"`, `"fallback_label"`, `"labels"`, `"placement"`, `"group"`, `"lock_source_fallback_label"`, `"summary_items"`, "sk-secret-alpha-12345", "base_url", "secret-path", "providers.json"} {
		if strings.Contains(out, forbidden) {
			t.Fatalf("static model get leaked %s: %s", forbidden, out)
		}
	}
	params := map[string]controlwire.ModelParamSchema{}
	for _, p := range detail.Parameters {
		params[p.Key] = p
	}
	styleParam := params["style"]
	if len(styleParam.Options) != 20 || styleParam.OptionsTotal != 25 || !styleParam.OptionsTruncated {
		t.Fatalf("expected style options truncated to 20/25, got len=%d total=%d trunc=%v", len(styleParam.Options), styleParam.OptionsTotal, styleParam.OptionsTruncated)
	}
	voiceParam := params["voice_id"]
	if !voiceParam.DynamicOptions || !voiceParam.AllowCustomValue || len(voiceParam.Options) != 3 {
		t.Fatalf("unexpected voice_id schema: %+v", voiceParam)
	}
	if !voiceParam.Options[2].Disabled || voiceParam.Options[2].DisabledReasonCode != "voice_restricted" {
		t.Fatalf("expected default constraint disabling voice-03, got %+v", voiceParam.Options[2])
	}

	// 2. --all-options expands static options without remote calls.
	code, out, errOut = env.run(t, "", "model", "get", "--provider", provA.ID, "--model", "audio-enabled", "--all-options")
	allStatic := mustDecodeOK[controlwire.ModelDetail](t, code, out, errOut)
	if audioProto.calls.Load() != 0 {
		t.Fatalf("static --all-options triggered remote call")
	}
	for _, p := range allStatic.Parameters {
		if p.Key == "style" && (len(p.Options) != 25 || p.OptionsTotal != 25 || p.OptionsTruncated) {
			t.Fatalf("expected all 25 style options, got len=%d total=%d trunc=%v", len(p.Options), p.OptionsTotal, p.OptionsTruncated)
		}
	}

	// 3. --options without --refresh uses builtin/cache with zero remote calls.
	code, out, errOut = env.run(t, "", "model", "get", "--provider", provA.ID, "--model", "audio-enabled", "--options", "voice_id")
	builtinOpts := mustDecodeOK[controlwire.ModelDetail](t, code, out, errOut)
	if audioProto.calls.Load() != 0 || builtinOpts.DynamicOptions == nil || builtinOpts.DynamicOptions.Source != "builtin" || builtinOpts.DynamicOptions.OptionsTotal != 3 {
		t.Fatalf("unexpected builtin dynamic options: calls=%d opts=%+v", audioProto.calls.Load(), builtinOpts.DynamicOptions)
	}

	// 4. --options --refresh fetches remote options (25) and truncates to 20 by default.
	code, out, errOut = env.run(t, "", "model", "get", "--provider", provA.ID, "--model", "audio-enabled", "--options", "voice_id", "--refresh")
	remoteOpts := mustDecodeOK[controlwire.ModelDetail](t, code, out, errOut)
	if audioProto.calls.Load() != 1 || remoteOpts.DynamicOptions == nil {
		t.Fatalf("expected 1 remote call, got calls=%d opts=%+v", audioProto.calls.Load(), remoteOpts.DynamicOptions)
	}
	dyn := remoteOpts.DynamicOptions
	if dyn.Source != "remote" || dyn.CachedAt <= 0 || len(dyn.Options) != 20 || dyn.OptionsTotal != 25 || !dyn.OptionsTruncated || dyn.Options[0].Label != "remote-voice Label 01" {
		t.Fatalf("unexpected remote dynamic options: %+v", dyn)
	}

	// 5. --search filters cached options before truncation without extra remote call.
	code, out, errOut = env.run(t, "", "model", "get", "--provider", provA.ID, "--model", "audio-enabled", "--options", "voice_id", "--search", "25")
	searched := mustDecodeOK[controlwire.ModelDetail](t, code, out, errOut)
	if audioProto.calls.Load() != 1 || searched.DynamicOptions == nil || searched.DynamicOptions.Source != "cache" {
		t.Fatalf("expected cached search without remote call, got calls=%d opts=%+v", audioProto.calls.Load(), searched.DynamicOptions)
	}
	if len(searched.DynamicOptions.Options) != 1 || searched.DynamicOptions.Options[0].Value != "remote-voice-25" || searched.DynamicOptions.OptionsTruncated {
		t.Fatalf("unexpected searched options: %+v", searched.DynamicOptions)
	}

	// 6. --all-options expands cached dynamic options.
	code, out, errOut = env.run(t, "", "model", "get", "--provider", provA.ID, "--model", "audio-enabled", "--options", "voice_id", "--all-options")
	expanded := mustDecodeOK[controlwire.ModelDetail](t, code, out, errOut)
	if audioProto.calls.Load() != 1 || expanded.DynamicOptions == nil || len(expanded.DynamicOptions.Options) != 25 || expanded.DynamicOptions.OptionsTruncated {
		t.Fatalf("unexpected expanded dynamic options: calls=%d opts=%+v", audioProto.calls.Load(), expanded.DynamicOptions)
	}

	// 7. Validation and lookup errors.
	for _, tc := range []struct {
		name     string
		args     []string
		wantExit int
		wantCode string
	}{
		{"refresh without options", []string{"model", "get", "--provider", provA.ID, "--model", "audio-enabled", "--refresh"}, controlwire.ExitInvalidArgs, controlwire.CodeInvalidArgs},
		{"search without options", []string{"model", "get", "--provider", provA.ID, "--model", "audio-enabled", "--search", "x"}, controlwire.ExitInvalidArgs, controlwire.CodeInvalidArgs},
		{"invalid mode", []string{"model", "get", "--provider", provA.ID, "--model", "audio-enabled", "--mode", "bogus"}, controlwire.ExitInvalidArgs, "input_mode_invalid"},
		{"missing provider", []string{"model", "get", "--provider", "no-such", "--model", "audio-enabled"}, controlwire.ExitFailed, "provider_not_found"},
		{"missing model", []string{"model", "get", "--provider", provA.ID, "--model", "no-such"}, controlwire.ExitFailed, "model_not_found"},
		{"non-dynamic options param", []string{"model", "get", "--provider", provA.ID, "--model", "audio-enabled", "--options", "style"}, controlwire.ExitFailed, "provider_dynamic_options_unsupported"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, out, errOut := env.run(t, "", tc.args...)
			mustDecodeErr(t, tc.wantExit, tc.wantCode, code, out, errOut)
		})
	}
}
