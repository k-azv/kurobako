package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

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

func TestSingleInstanceDesktopProcesses(test *testing.T) {
	if runtime.GOOS != "linux" {
		test.Skip("single-instance desktop E2E uses headless mutter on Linux")
	}
	for _, command := range []string{"mutter", "dbus-daemon", "python3"} {
		if _, err := exec.LookPath(command); err != nil {
			test.Skipf("single-instance desktop E2E requires %s", command)
		}
	}
	if err := exec.Command("python3", "-c", "import dbus, gi").Run(); err != nil {
		test.Skip("single-instance desktop E2E requires Python dbus and gi")
	}
	root, err := os.Getwd()
	if err != nil {
		test.Fatal(err)
	}
	output := filepath.Join(test.TempDir(), "build")
	build := exec.Command(
		filepath.Join(root, "node_modules", ".bin", "mygo"),
		"build",
		"-debug",
		"-skip-installer",
		"-o",
		output,
	)
	build.Dir = root
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if result, err := build.CombinedOutput(); err != nil {
		test.Fatalf("build desktop app: %v\n%s", err, result)
	}
	app := filepath.Join(output, "linux-"+runtime.GOARCH, "kurobako")
	if _, err := os.Stat(app); err != nil {
		test.Fatalf("desktop binary: %v", err)
	}
	script := filepath.Join(root, "scripts", "e2e-single-instance.py")
	run := exec.Command("python3", script, app)
	run.Dir = root
	if result, err := run.CombinedOutput(); err != nil {
		test.Fatalf("single-instance E2E: %v\n%s", err, result)
	}
}

func TestSecondInstanceBinaryExitsBeforeOpeningDatabase(test *testing.T) {
	if runtime.GOOS != "linux" {
		test.Skip("XDG_CONFIG_HOME data directory override targets Linux")
	}
	root, err := os.Getwd()
	if err != nil {
		test.Fatal(err)
	}
	binary := filepath.Join(test.TempDir(), "kurobako")
	ldflags := "-X github.com/egoist/mygo.packageIdentifier=com.example.kurobako.dev"
	build := exec.Command("go", "build", "-ldflags", ldflags, "-o", binary, ".")
	build.Dir = root
	if output, err := build.CombinedOutput(); err != nil {
		test.Fatalf("build app: %v\n%s", err, output)
	}

	configHome := test.TempDir()
	dataDir := filepath.Join(configHome, "Kurobako")
	activated := make(chan struct{}, 1)
	instance, acquired, err := platform.AcquireSingleInstance(dataDir, func() {
		select {
		case activated <- struct{}{}:
		default:
		}
	})
	if err != nil {
		test.Fatal(err)
	}
	if !acquired {
		test.Fatal("expected initial instance lock acquisition")
	}
	defer func() {
		if err := instance.Close(); err != nil {
			test.Fatalf("close instance lock: %v", err)
		}
	}()

	test.Setenv("XDG_CONFIG_HOME", configHome)
	test.Setenv("MYGO_NATIVE_SQLITECORE", "")
	run := exec.Command(binary)
	run.Dir = root
	if output, err := run.CombinedOutput(); err != nil {
		test.Fatalf("second instance exited with error: %v\n%s", err, output)
	}

	select {
	case <-activated:
	case <-time.After(3 * time.Second):
		test.Fatal("timed out waiting for second-instance activation")
	}

	dbPath := filepath.Join(dataDir, "kurobako.db")
	if _, err := os.Stat(dbPath); !errors.Is(err, os.ErrNotExist) {
		test.Fatalf("second instance touched database %s: err=%v", dbPath, err)
	}
}
