//go:build !windows

package cliinstall_test

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/cliinstall"
)

func TestInstallSymlinkLifecycleAndConflictProtection(t *testing.T) {
	t.Parallel()

	base := t.TempDir()
	targetA := filepath.Join(base, "appA", "kurobako")
	targetB := filepath.Join(base, "appB", "kurobako")
	if err := os.MkdirAll(filepath.Dir(targetA), 0o755); err != nil {
		t.Fatalf("mkdir targetA: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(targetB), 0o755); err != nil {
		t.Fatalf("mkdir targetB: %v", err)
	}
	if err := os.WriteFile(targetA, []byte("a"), 0o755); err != nil {
		t.Fatalf("write targetA: %v", err)
	}
	if err := os.WriteFile(targetB, []byte("b"), 0o755); err != nil {
		t.Fatalf("write targetB: %v", err)
	}

	linkPath := filepath.Join(base, "bin", "kurobako")

	// 1. Fresh install creates parent directory and symlink.
	if err := cliinstall.InstallSymlink(linkPath, targetA); err != nil {
		t.Fatalf("fresh InstallSymlink: %v", err)
	}
	got, err := os.Readlink(linkPath)
	if err != nil || got != targetA {
		t.Fatalf("Readlink = (%q, %v), want %q", got, err, targetA)
	}

	// 2. Reinstalling the same target is idempotent.
	if err := cliinstall.InstallSymlink(linkPath, targetA); err != nil {
		t.Fatalf("idempotent InstallSymlink: %v", err)
	}

	// 3. Reinstalling after app move atomically updates symlink to new target.
	if err := cliinstall.InstallSymlink(linkPath, targetB); err != nil {
		t.Fatalf("re-target InstallSymlink: %v", err)
	}
	got, err = os.Readlink(linkPath)
	if err != nil || got != targetB {
		t.Fatalf("re-targeted Readlink = (%q, %v), want %q", got, err, targetB)
	}

	// 4. Broken symlink is repaired without error.
	brokenLink := filepath.Join(base, "broken", "kurobako")
	if err := os.MkdirAll(filepath.Dir(brokenLink), 0o755); err != nil {
		t.Fatalf("mkdir brokenLink: %v", err)
	}
	if err := os.Symlink(filepath.Join(base, "missing", "kurobako"), brokenLink); err != nil {
		t.Fatalf("seed broken symlink: %v", err)
	}
	if err := cliinstall.InstallSymlink(brokenLink, targetA); err != nil {
		t.Fatalf("repair broken symlink: %v", err)
	}
	got, err = os.Readlink(brokenLink)
	if err != nil || got != targetA {
		t.Fatalf("repaired Readlink = (%q, %v), want %q", got, err, targetA)
	}

	// 5. External non-symlink regular file is never overwritten.
	regularPath := filepath.Join(base, "conflict", "kurobako")
	if err := os.MkdirAll(filepath.Dir(regularPath), 0o755); err != nil {
		t.Fatalf("mkdir regularPath: %v", err)
	}
	if err := os.WriteFile(regularPath, []byte("external-tool"), 0o755); err != nil {
		t.Fatalf("write regularPath: %v", err)
	}
	err = cliinstall.InstallSymlink(regularPath, targetA)
	var installErr *cliinstall.Error
	if !errors.As(err, &installErr) || installErr.Code != cliinstall.CodeConflict {
		t.Fatalf("InstallSymlink over regular file = %v, want CodeConflict", err)
	}
	data, readErr := os.ReadFile(regularPath)
	if readErr != nil || string(data) != "external-tool" {
		t.Fatalf("external regular file modified: (%q, %v)", string(data), readErr)
	}

	// 6. Status detection reports valid symlink, ignores broken symlink and regular files.
	st := cliinstall.DetectUnixStatus("linux", []string{regularPath, brokenLink, linkPath}, targetB, false)
	if !st.Installed || st.Path != linkPath || st.Disabled {
		t.Fatalf("DetectUnixStatus valid = %+v, want installed at %q", st, linkPath)
	}
	danglingOnly := filepath.Join(base, "dangling-only", "kurobako")
	if err := os.MkdirAll(filepath.Dir(danglingOnly), 0o755); err != nil {
		t.Fatalf("mkdir danglingOnly: %v", err)
	}
	if err := os.Symlink(filepath.Join(base, "nowhere"), danglingOnly); err != nil {
		t.Fatalf("seed danglingOnly: %v", err)
	}
	st = cliinstall.DetectUnixStatus("linux", []string{regularPath, danglingOnly}, targetA, false)
	if st.Installed || st.Path != "" {
		t.Fatalf("DetectUnixStatus dangling/regular = %+v, want not installed", st)
	}
}
