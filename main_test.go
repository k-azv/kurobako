package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/testkit"
)

// serial: 修改环境变量，不启用 t.Parallel()
func TestGenerateClientWithoutPackagedResources(t *testing.T) {
	root := must(os.Getwd())(t)
	binDir := t.TempDir()
	binary := filepath.Join(binDir, "kurobako")
	// mygo dev 注入 packageIdentifier 使 IsPackaged 返回 true
	build := exec.Command("go", "build", "-ldflags", "-X github.com/egoist/mygo.packageIdentifier=com.example.kurobako.dev", "-o", binary, ".")
	build.Dir = root
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build app: %v\n%s", err, out)
	}
	if entries := must(os.ReadDir(binDir))(t); len(entries) != 1 || entries[0].Name() != "kurobako" {
		t.Fatalf("build directory entries = %v", entries)
	}

	configHome := t.TempDir()
	clientPath := filepath.Join(t.TempDir(), "mygo.ts")
	t.Setenv("XDG_CONFIG_HOME", configHome)
	t.Setenv("MYGO_NATIVE_SQLITECORE", "")
	run := exec.Command(binary)
	run.Dir = root
	run.Env = append(os.Environ(), "MYGO_GENERATE="+clientPath)
	if out, err := run.CombinedOutput(); err != nil {
		t.Fatalf("generate client: %v\n%s", err, out)
	}
	generated := must(os.ReadFile(clientPath))(t)
	want := must(os.ReadFile(filepath.Join(root, "src", "mygo.ts")))(t)
	if !bytes.Equal(generated, want) {
		t.Errorf("generated client differs from src/mygo.ts:\n%s", generated)
	}
	for _, name := range []string{"kurobako.db", "providers.json", "provider_options.json", "media"} {
		if _, err := os.Stat(filepath.Join(configHome, "Kurobako", name)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("generation unexpectedly created %s: %v", name, err)
		}
	}
}

func TestInternalAppNavigationOnlyAllowsFrontendOrigins(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, current, target string
		want                  bool
	}{
		{"packaged root", "mygo://localhost/", "mygo://localhost/projects", true},
		{"dev same origin", "http://127.0.0.1:5173/", "http://127.0.0.1:5173/canvas", true},
		{"file drop", "mygo://localhost/", "file:///home/user/image.png", false},
		{"external page", "mygo://localhost/", "https://example.com/", false},
		{"different dev origin", "http://127.0.0.1:5173/", "http://127.0.0.1:9000/", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := isInternalAppURL(tc.target, tc.current); got != tc.want {
				t.Fatalf("isInternalAppURL(%q, %q) = %v, want %v", tc.target, tc.current, got, tc.want)
			}
		})
	}
}

func TestClipboardMediaPathAcceptsMediaExtensions(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		path string
		want bool
	}{
		{"frame.PNG", true}, {"/tmp/clip.mp4", true}, {"track.wav", true}, {"voice.flac", true},
		{"notes.txt", false}, {"archive.zip", false}, {"README", false},
	} {
		if got := isClipboardMediaPath(tc.path); got != tc.want {
			t.Errorf("isClipboardMediaPath(%q) = %v, want %v", tc.path, got, tc.want)
		}
	}
}

func TestSavedPromptAdapterEnforcesScopeAndMapsRecipe(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := testkit.OpenStore(t, append(asset.Migrations(), library.Migrations()...)...)
	globalPromptJSON := must(asset.EncodeArchivedPromptTokens(asset.ArchivedPromptTokensFromText("全局正文")))(t)
	projectPromptJSON := must(asset.EncodeArchivedPromptTokens(asset.ArchivedPromptTokensFromText("项目正文")))(t)
	mustExec(t, store,
		sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('blob','image','image/png','shared.png',12,1)`},
		sqlite.Statement{SQL: `INSERT INTO saved_prompts(id,scope,name,node_kind,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at) VALUES('global-prompt','global','全局提示词','image','provider','model','reference',?,'{"seed":"1"}',1,1)`, Args: []any{globalPromptJSON}},
		sqlite.Statement{SQL: `INSERT INTO saved_prompt_attachments(id,saved_prompt_id,slot_index,role,kind,name,blob_id) VALUES('global-attachment','global-prompt',0,'first_frame','image','首帧','blob')`},
		sqlite.Statement{SQL: `INSERT INTO saved_prompts(id,scope,project_id,name,node_kind,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at) VALUES('project-prompt','project','project-a','项目提示词','image','provider','model','reference',?,'{}',1,1)`, Args: []any{projectPromptJSON}},
	)
	changes := testkit.NewChanges(t)
	adapter := savedPromptAdapter{library: library.New(store, asset.New(store, changes, testkit.NewMediaServer(t)), changes)}

	recipe := must(adapter.GetSavedPromptRecipe(ctx, "global-prompt", "project-b"))(t)
	if recipe.Scope != library.ScopeGlobal || asset.ArchivedPromptTokensPlainText(recipe.Prompt) != "全局正文" || len(recipe.Attachments) != 1 || recipe.Attachments[0].BlobID != "blob" {
		t.Fatalf("global recipe = %#v", recipe)
	}
	must(adapter.GetSavedPromptRecipe(ctx, "project-prompt", "project-a"))(t)
	if _, err := adapter.GetSavedPromptRecipe(ctx, "project-prompt", "project-b"); !errors.Is(err, library.ErrScopeMismatch) {
		t.Fatalf("cross-project prompt = %v", err)
	}
	if _, err := adapter.GetSavedPromptRecipe(ctx, "missing", "project-a"); !errors.Is(err, library.ErrPromptNotFound) {
		t.Fatalf("missing prompt = %v", err)
	}
}
