package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"
)

var (
	devBinaryOnce sync.Once
	devBinaryDir  string
	devBinaryPath string
	devBinaryErr  error
)

func TestMain(m *testing.M) {
	code := m.Run()
	if devBinaryDir != "" {
		_ = os.RemoveAll(devBinaryDir)
	}
	os.Exit(code)
}

func cachedDevBinary(t *testing.T, root string) string {
	t.Helper()
	devBinaryOnce.Do(func() {
		binDir, err := os.MkdirTemp("", "kurobako-dev-bin-*")
		if err != nil {
			devBinaryErr = err
			return
		}
		devBinaryDir = binDir
		binName := "kurobako"
		if runtime.GOOS == "windows" {
			binName += ".exe"
		}
		binary := filepath.Join(binDir, binName)
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		// mygo dev 注入 packageIdentifier 使 IsPackaged 返回 true
		build := exec.CommandContext(ctx, "go", "build", "-ldflags", "-X github.com/egoist/mygo.packageIdentifier=com.example.kurobako.dev", "-o", binary, ".")
		build.Dir = root
		build.Env = append(os.Environ(), "CGO_ENABLED=0")
		if out, err := build.CombinedOutput(); err != nil {
			devBinaryErr = fmt.Errorf("build app: %w\n%s", err, out)
			return
		}
		entries, err := os.ReadDir(binDir)
		if err != nil {
			devBinaryErr = err
			return
		}
		if len(entries) != 1 || entries[0].Name() != binName {
			devBinaryErr = fmt.Errorf("build directory entries = %v", entries)
			return
		}
		devBinaryPath = binary
	})
	if devBinaryErr != nil {
		t.Fatalf("%v", devBinaryErr)
	}
	return devBinaryPath
}

// serial: 修改环境变量，不启用 t.Parallel()
func TestGenerateClientWithoutPackagedResources(t *testing.T) {
	root := must(os.Getwd())(t)
	binary := cachedDevBinary(t, root)

	configHome := t.TempDir()
	clientPath := filepath.Join(t.TempDir(), "mygo.ts")
	t.Setenv("XDG_CONFIG_HOME", configHome)
	t.Setenv("KUROBAKO_USER_DATA_DIR", filepath.Join(configHome, "Kurobako"))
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
	for _, name := range []string{"kurobako.db", "providers.json", "provider_cache.json", "media"} {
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
