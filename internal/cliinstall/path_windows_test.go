//go:build windows

package cliinstall_test

import (
	"crypto/rand"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/cliinstall"
	"golang.org/x/sys/windows/registry"
)

func TestWindowsRegistryPathPreservesExpandSZ(t *testing.T) {
	t.Parallel()
	subKey := `Software\KurobakoTest-` + rand.Text()
	key, _, err := registry.CreateKey(registry.CURRENT_USER, subKey, registry.ALL_ACCESS)
	if err != nil {
		t.Fatalf("CreateKey: %v", err)
	}
	t.Cleanup(func() {
		_ = key.Close()
		_ = registry.DeleteKey(registry.CURRENT_USER, subKey)
	})

	target := `C:\Users\Dev\AppData\Local\Programs\Kurobako\bin`
	seed := `%USERPROFILE%\bin;` + strings.Repeat(`C:\LongDir\Segment_0123456789abcdef;`, 32) + target + `2`
	if err := key.SetExpandStringValue("Path", seed); err != nil {
		t.Fatalf("seed REG_EXPAND_SZ: %v", err)
	}

	changed, err := cliinstall.RegisterPathInKey(registry.CURRENT_USER, subKey, "Path", target, true)
	if err != nil || !changed {
		t.Fatalf("RegisterPathInKey(add) = (%v, %v), want (true, nil)", changed, err)
	}
	got, valType, err := key.GetStringValue("Path")
	if err != nil {
		t.Fatalf("GetStringValue after add: %v", err)
	}
	if valType != registry.EXPAND_SZ {
		t.Fatalf("valType after add = %d, want REG_EXPAND_SZ (%d)", valType, registry.EXPAND_SZ)
	}
	if len(got) <= 1024 || !strings.HasPrefix(got, `%USERPROFILE%\bin;`) || !strings.HasSuffix(got, ";"+target) {
		t.Fatalf("unexpected PATH after add (len=%d): %q", len(got), got)
	}

	// Duplicate case-insensitive add with trailing slash must be a no-op.
	changed, err = cliinstall.RegisterPathInKey(registry.CURRENT_USER, subKey, "Path", strings.ToLower(target)+`\`, true)
	if err != nil || changed {
		t.Fatalf("RegisterPathInKey(dup) = (%v, %v), want (false, nil)", changed, err)
	}

	// Remove must preserve prefix sibling (`...bin2`) and REG_EXPAND_SZ type.
	changed, err = cliinstall.RegisterPathInKey(registry.CURRENT_USER, subKey, "Path", target, false)
	if err != nil || !changed {
		t.Fatalf("RegisterPathInKey(remove) = (%v, %v), want (true, nil)", changed, err)
	}
	got, valType, err = key.GetStringValue("Path")
	if err != nil {
		t.Fatalf("GetStringValue after remove: %v", err)
	}
	if valType != registry.EXPAND_SZ {
		t.Fatalf("valType after remove = %d, want REG_EXPAND_SZ (%d)", valType, registry.EXPAND_SZ)
	}
	if got != seed {
		t.Fatalf("PATH after remove mismatch:\ngot:  %q\nwant: %q", got, seed)
	}
}

func TestUpdatePathValue(t *testing.T) {
	t.Parallel()

	longPrefix := `%USERPROFILE%\bin;` + strings.Repeat(`C:\Tools\VeryLongDirectoryName_0123456789abcdef;`, 30)
	target := `C:\Users\Dev\AppData\Local\Programs\Kurobako\bin`

	added, changed := cliinstall.UpdatePathValue(longPrefix, target, true)
	if !changed {
		t.Fatal("expected changed=true when appending missing target")
	}
	if len(added) <= 1024 {
		t.Fatalf("expected long PATH > 1024 chars, got %d", len(added))
	}
	if !strings.HasPrefix(added, `%USERPROFILE%\bin;`) {
		t.Fatalf("expected %%USERPROFILE%% preserved, got %q", added[:40])
	}
	if !strings.HasSuffix(added, ";"+target) {
		t.Fatalf("expected target appended, got suffix %q", added[len(added)-len(target)-10:])
	}

	dupCheck, changed := cliinstall.UpdatePathValue(added, `c:/users/dev/appdata/local/programs/kurobako/bin\`, true)
	if changed || dupCheck != added {
		t.Fatalf("expected idempotent add, changed=%v", changed)
	}

	withDups := `C:\A;c:\users\dev\appdata\local\programs\kurobako\bin\;C:\B;C:\Users\Dev\AppData\Local\Programs\Kurobako\bin`
	deduped, changed := cliinstall.UpdatePathValue(withDups, target, true)
	if !changed {
		t.Fatal("expected changed=true when collapsing duplicate target entries")
	}
	wantDeduped := `C:\A;c:\users\dev\appdata\local\programs\kurobako\bin\;C:\B`
	if deduped != wantDeduped {
		t.Fatalf("deduped = %q, want %q", deduped, wantDeduped)
	}

	withSiblings := `%SystemRoot%\system32;` + target + `;` + target + `2;` + target + `-dev;` + target + `\sub;` + strings.ToUpper(target) + `\`
	removed, changed := cliinstall.UpdatePathValue(withSiblings, target, false)
	if !changed {
		t.Fatal("expected changed=true when removing matching entries")
	}
	wantRemoved := `%SystemRoot%\system32;` + target + `2;` + target + `-dev;` + target + `\sub`
	if removed != wantRemoved {
		t.Fatalf("removed = %q, want %q", removed, wantRemoved)
	}

	unchanged, changed := cliinstall.UpdatePathValue(wantRemoved, target, false)
	if changed || unchanged != wantRemoved {
		t.Fatalf("remove absent = (%q, %v), want (%q, false)", unchanged, changed, wantRemoved)
	}
}

func TestWindowsCLIDirFromExe(t *testing.T) {
	t.Parallel()
	cases := []struct {
		exe  string
		want string
	}{
		{`C:\Users\u\AppData\Local\Programs\Kurobako\Kurobako.exe`, `C:\Users\u\AppData\Local\Programs\Kurobako\bin`},
		{`C:\Users\u\AppData\Local\Programs\Kurobako\bin\kurobako.exe`, `C:\Users\u\AppData\Local\Programs\Kurobako\bin`},
		{`D:\Apps\Kurobako\BIN\KUROBAKO.EXE`, `D:\Apps\Kurobako\BIN`},
	}
	for _, tc := range cases {
		if got := cliinstall.WindowsCLIDirFromExe(tc.exe); got != tc.want {
			t.Fatalf("WindowsCLIDirFromExe(%q) = %q, want %q", tc.exe, got, tc.want)
		}
	}
}
