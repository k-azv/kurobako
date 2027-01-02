package cliinstall_test

import (
	"testing"

	"github.com/k-azv/kurobako/internal/cliinstall"
)

func TestDisableReason(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name  string
		goos  string
		exe   string
		isDev bool
		want  string
	}{
		{"dev build linux", "linux", "/opt/kurobako/kurobako", true, cliinstall.DisabledDev},
		{"dev build darwin", "darwin", "/Applications/Kurobako.app/Contents/MacOS/Kurobako", true, cliinstall.DisabledDev},
		{"dev build windows", "windows", `C:\Program Files\Kurobako\Kurobako.exe`, true, cliinstall.DisabledDev},
		{"darwin translocation", "darwin", "/private/var/folders/ab/cd/T/AppTranslocation/1234/d/Kurobako.app/Contents/MacOS/Kurobako", false, cliinstall.DisabledTranslocated},
		{"darwin applications", "darwin", "/Applications/Kurobako.app/Contents/MacOS/Kurobako", false, ""},
		{"linux packaged", "linux", "/opt/kurobako/kurobako", false, ""},
		{"windows packaged", "windows", `C:\Users\u\AppData\Local\Programs\Kurobako\Kurobako.exe`, false, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := cliinstall.DisableReason(tc.goos, tc.exe, tc.isDev); got != tc.want {
				t.Fatalf("DisableReason(%q, %q, %v) = %q, want %q", tc.goos, tc.exe, tc.isDev, got, tc.want)
			}
		})
	}
}
