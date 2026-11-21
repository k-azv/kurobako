package main

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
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

func entryNames(entries []os.DirEntry) string {
	names := make([]string, len(entries))
	for index, entry := range entries {
		names[index] = entry.Name()
	}
	return strings.Join(names, ", ")
}
