//go:build darwin

package cliinstall_test

import (
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/cliinstall"
)

func TestMacOSInstallScriptSyntax(t *testing.T) {
	t.Parallel()
	out := filepath.Join(t.TempDir(), "install.scpt")
	cmd := exec.Command("osacompile", "-o", out, "-")
	cmd.Stdin = strings.NewReader(cliinstall.MacOSInstallScript)
	if combined, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("osacompile failed: %v\n%s", err, combined)
	}
}
