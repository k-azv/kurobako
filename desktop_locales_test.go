package main

import (
	"slices"
	"testing"

	"github.com/egoist/mygo"
	"github.com/k-azv/kurobako/locales"
)

func menuLabels(items []*mygo.MenuItem) []string {
	labels := make([]string, 0, len(items))
	for _, item := range items {
		if item.Label != "" {
			labels = append(labels, item.Label)
		}
	}
	return labels
}

func findSubmenu(items []*mygo.MenuItem, label string) []*mygo.MenuItem {
	for _, item := range items {
		if item.Label == label {
			return item.Submenu
		}
	}
	return nil
}

func TestAppMenuLabelsFollowLocale(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		tag, file, showWindow, quit string
	}{
		{tag: "en", file: "File", showWindow: "Show Window", quit: "Quit Kurobako"},
		{tag: "zh-Hans", file: "文件", showWindow: "显示窗口", quit: "退出 Kurobako"},
	} {
		t.Run(tc.tag, func(t *testing.T) {
			t.Parallel()
			items := appMenuItems(locales.In(tc.tag), &desktop{})
			submenu := findSubmenu(items, tc.file)
			if submenu == nil {
				t.Fatalf("application menu has no %q item; labels = %q", tc.file, menuLabels(items))
			}
			if got, want := menuLabels(submenu), []string{tc.showWindow, tc.quit}; !slices.Equal(got, want) {
				t.Fatalf("file submenu labels = %q, want %q", got, want)
			}
		})
	}
}

func TestTrayMenuLabelsFollowLocale(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		tag, showApp, quit string
	}{
		{tag: "en", showApp: "Show Kurobako", quit: "Quit Kurobako"},
		{tag: "zh-Hans", showApp: "显示 Kurobako", quit: "退出 Kurobako"},
	} {
		t.Run(tc.tag, func(t *testing.T) {
			t.Parallel()
			items := trayMenuItems(locales.In(tc.tag), &desktop{})
			if got, want := menuLabels(items), []string{tc.showApp, tc.quit}; !slices.Equal(got, want) {
				t.Fatalf("tray menu labels = %q, want %q", got, want)
			}
		})
	}
}

func TestGeneratedCatalogResolvesLocaleTags(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		tag, want string
	}{
		{tag: "zh-CN", want: "文件"},
		{tag: "zh-Hans", want: "文件"},
		{tag: "zh", want: "文件"},
		{tag: "en-US", want: "File"},
		{tag: "zh-TW", want: "File"},
		{tag: "fr", want: "File"},
	} {
		if got := locales.In(tc.tag).ShellMenuFile(); got != tc.want {
			t.Errorf("locales.In(%q).ShellMenuFile() = %q, want %q", tc.tag, got, tc.want)
		}
	}
}

func TestGeneratedCatalogResolvesDuplicateSuffix(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		tag, want string
	}{
		{tag: "en", want: "Copy"},
		{tag: "en-US", want: "Copy"},
		{tag: "zh-Hans", want: "副本"},
		{tag: "zh-CN", want: "副本"},
		{tag: "zh", want: "副本"},
		{tag: "fr", want: "Copy"},
	} {
		if got := locales.In(tc.tag).ProjectsDuplicateSuffix(); got != tc.want {
			t.Errorf("locales.In(%q).ProjectsDuplicateSuffix() = %q, want %q", tc.tag, got, tc.want)
		}
	}
}
