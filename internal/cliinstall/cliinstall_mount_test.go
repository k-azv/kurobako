package cliinstall

import "testing"

func TestDisableReasonDarwinVolumeMountFlags(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name     string
		exe      string
		readOnly bool
		want     string
	}{
		{"read-only dmg volume", "/Volumes/Kurobako/Kurobako.app/Contents/MacOS/Kurobako", true, DisabledReadOnlyVolume},
		{"writable external volume", "/Volumes/ExternalSSD/Applications/Kurobako.app/Contents/MacOS/Kurobako", false, ""},
		{"translocated takes precedence", "/private/var/folders/ab/cd/T/AppTranslocation/1234/d/Kurobako.app/Contents/MacOS/Kurobako", false, DisabledTranslocated},
		{"applications dir ignores mount flag", "/Applications/Kurobako.app/Contents/MacOS/Kurobako", true, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := disableReasonWithMountCheck("darwin", tc.exe, false, func(string) bool {
				return tc.readOnly
			})
			if got != tc.want {
				t.Fatalf("disableReasonWithMountCheck(%q, readOnly=%v) = %q, want %q", tc.exe, tc.readOnly, got, tc.want)
			}
		})
	}
}
