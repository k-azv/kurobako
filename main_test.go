package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestGenerateClientWithoutPackagedResources(t *testing.T) {
	root, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}

	binDir := t.TempDir()
	binary := filepath.Join(binDir, "kurobako")
	// mygo dev links packageIdentifier, which makes IsPackaged true.
	ldflags := "-X github.com/egoist/mygo.packageIdentifier=com.example.kurobako.dev"
	build := exec.Command("go", "build", "-ldflags", ldflags, "-o", binary, ".")
	build.Dir = root
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build app: %v\n%s", err, output)
	}
	entries, err := os.ReadDir(binDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "kurobako" {
		t.Fatalf("build directory contains %v, expected only the app binary", entryNames(entries))
	}

	configHome := t.TempDir()
	clientPath := filepath.Join(t.TempDir(), "mygo.ts")
	t.Setenv("XDG_CONFIG_HOME", configHome)
	t.Setenv("MYGO_NATIVE_SQLITECORE", "")
	run := exec.Command(binary)
	run.Dir = root
	run.Env = append(os.Environ(), "MYGO_GENERATE="+clientPath)
	if output, err := run.CombinedOutput(); err != nil {
		t.Fatalf("generate client: %v\n%s", err, output)
	}

	generated, err := os.ReadFile(clientPath)
	if err != nil {
		t.Fatal(err)
	}
	want, err := os.ReadFile(filepath.Join(root, "src", "mygo.ts"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(generated, want) {
		t.Errorf("generated client differs from src/mygo.ts:\n%s", generated)
	}
	dbPath := filepath.Join(configHome, "Kurobako", "kurobako.db")
	if _, err := os.Stat(dbPath); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("generation created %s", dbPath)
	}
	for _, path := range []string{
		filepath.Join(configHome, "Kurobako", "providers.json"),
		filepath.Join(configHome, "Kurobako", "provider_options.json"),
		filepath.Join(configHome, "Kurobako", "media"),
	} {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("generation created %s", path)
		}
	}
}

func TestInternalAppNavigationOnlyAllowsFrontendOrigins(t *testing.T) {
	tests := []struct {
		name    string
		current string
		target  string
		want    bool
	}{
		{"packaged root", "mygo://localhost/", "mygo://localhost/projects", true},
		{"dev same origin", "http://127.0.0.1:5173/", "http://127.0.0.1:5173/canvas", true},
		{"file drop", "mygo://localhost/", "file:///home/user/image.png", false},
		{"external page", "mygo://localhost/", "https://example.com/", false},
		{"different dev origin", "http://127.0.0.1:5173/", "http://127.0.0.1:9000/", false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := isInternalAppURL(test.target, test.current); got != test.want {
				t.Fatalf("isInternalAppURL(%q, %q) = %v, want %v", test.target, test.current, got, test.want)
			}
		})
	}
}

func TestClipboardMediaPathAcceptsMediaExtensions(t *testing.T) {
	for _, path := range []string{
		"frame.PNG",
		"/tmp/clip.mp4",
		"track.wav",
		"voice.flac",
	} {
		if !isClipboardMediaPath(path) {
			t.Errorf("isClipboardMediaPath(%q) = false", path)
		}
	}
	for _, path := range []string{"notes.txt", "archive.zip", "README"} {
		if isClipboardMediaPath(path) {
			t.Errorf("isClipboardMediaPath(%q) = true", path)
		}
	}
}

func entryNames(entries []os.DirEntry) string {
	names := make([]string, len(entries))
	for index, entry := range entries {
		names[index] = entry.Name()
	}
	return strings.Join(names, ", ")
}
func TestSavedPromptAdapterEnforcesScopeAndMapsRecipe(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "saved-prompts.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	if err := store.Migrate(ctx, append(asset.Migrations(), library.Migrations()...)...); err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at)
			VALUES('blob','image','image/png','shared.png',12,1)`},
		{SQL: `INSERT INTO saved_prompts(
			id,scope,name,node_kind,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at
		) VALUES('global-prompt','global','全局提示词','image','provider','model','reference','全局正文','{"seed":"1"}',1,1)`},
		{SQL: `INSERT INTO saved_prompt_attachments(id,saved_prompt_id,slot_index,role,kind,name,blob_id)
			VALUES('global-attachment','global-prompt',0,'first_frame','image','首帧','blob')`},
		{SQL: `INSERT INTO saved_prompts(
			id,scope,project_id,name,node_kind,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at
		) VALUES('project-prompt','project','project-a','项目提示词','image','provider','model','reference','项目正文','{}',1,1)`},
	}); err != nil {
		test.Fatal(err)
	}
	changes := platform.NewChanges()
	assets := asset.New(store, changes, mustMediaServer(test))
	adapter := savedPromptAdapter{library: library.New(store, assets, changes)}

	recipe, err := adapter.GetSavedPromptRecipe(ctx, "global-prompt", "project-b")
	if err != nil {
		test.Fatal(err)
	}
	if recipe.Scope != library.ScopeGlobal || recipe.NodeKind != "image" ||
		recipe.ProviderID != "provider" || recipe.ModelID != "model" ||
		recipe.InputMode != "reference" || recipe.Prompt != "全局正文" ||
		recipe.ParamsJSON != `{"seed":"1"}` || len(recipe.Attachments) != 1 ||
		recipe.Attachments[0].SlotIndex != 0 || recipe.Attachments[0].Role != "first_frame" ||
		recipe.Attachments[0].Kind != "image" || recipe.Attachments[0].Name != "首帧" ||
		recipe.Attachments[0].BlobID != "blob" {
		test.Fatalf("global recipe = %#v", recipe)
	}
	if _, err := adapter.GetSavedPromptRecipe(ctx, "project-prompt", "project-a"); err != nil {
		test.Fatalf("same-project prompt = %v", err)
	}
	if _, err := adapter.GetSavedPromptRecipe(ctx, "project-prompt", "project-b"); !errors.Is(err, library.ErrScopeMismatch) {
		test.Fatalf("cross-project prompt = %v", err)
	}
	if _, err := adapter.GetSavedPromptRecipe(ctx, "missing", "project-a"); !errors.Is(err, library.ErrPromptNotFound) {
		test.Fatalf("missing prompt = %v", err)
	}
}

func mustMediaServer(test *testing.T) *platform.MediaServer {
	test.Helper()
	media, err := platform.NewMediaServer(test.TempDir())
	if err != nil {
		test.Fatal(err)
	}
	test.Cleanup(func() { _ = media.Close() })
	return media
}
