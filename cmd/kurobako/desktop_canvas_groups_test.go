package main

import (
	"context"
	"testing"

	"github.com/k-azv/kurobako/internal/project"
)

// serial: 修改进程级 MYGO_LOCALE，验证编组 IPC 绑定按当前界面语言透传默认前缀与副本后缀
func TestProjectsAPICanvasGroupsUseActiveLocale(t *testing.T) {
	ctx := context.Background()
	s := openDesktopServices(t)
	fake := &fakeClipboardBackend{}
	api := projectsAPI{service: s.Projects, undo: s.Undo, files: &desktopFiles{clipboard: fake}}

	for _, tc := range []struct {
		locale     string
		wantPrefix string
		wantSuffix string
	}{
		{locale: "en", wantPrefix: "Group", wantSuffix: "Copy"},
		{locale: "zh-Hans", wantPrefix: "编组", wantSuffix: "副本"},
	} {
		t.Run(tc.locale, func(t *testing.T) {
			t.Setenv("MYGO_LOCALE", tc.locale)
			proj := must(api.CreateProject(ctx, "编组语言绑定-"+tc.locale))(t)
			n1 := must(api.CreateCanvasNode(ctx, proj.ID, "image", 10, 20))(t)
			n2 := must(api.CreateCanvasNode(ctx, proj.ID, "image", 270, 20))(t)

			created := must(api.CreateCanvasGroup(ctx, proj.ID, []string{n1.Node.ID, n2.Node.ID}))(t)
			wantAuto := tc.wantPrefix + " 1"
			if created.Group.Name != wantAuto || !created.Group.NameIsAuto {
				t.Fatalf("CreateCanvasGroup = %+v, want auto name %q", created.Group, wantAuto)
			}

			custom := must(api.RenameCanvasGroup(ctx, proj.ID, created.Group.ID, "Scene"))(t)
			if custom.Name != "Scene" || custom.NameIsAuto {
				t.Fatalf("RenameCanvasGroup custom = %+v", custom)
			}
			resetAuto := must(api.RenameCanvasGroup(ctx, proj.ID, created.Group.ID, "   "))(t)
			if resetAuto.Name != wantAuto || !resetAuto.NameIsAuto {
				t.Fatalf("RenameCanvasGroup empty = %+v, want auto name %q", resetAuto, wantAuto)
			}

			must(api.RenameCanvasGroup(ctx, proj.ID, created.Group.ID, "Hero"))(t)
			copied := must(api.CopyCanvasSelection(ctx, proj.ID, []string{n1.Node.ID, n2.Node.ID}))(t)
			pasted := must(api.PasteCanvasClipboard(ctx, proj.ID, copied.Token, project.CanvasPastePlacement{
				Mode: project.CanvasPastePlacementOffset, OffsetX: 36, OffsetY: 36,
			}))(t)
			wantCopy := "Hero " + tc.wantSuffix
			if len(pasted.Groups) != 1 || pasted.Groups[0].Name != wantCopy {
				t.Fatalf("PasteCanvasClipboard groups = %+v, want %q", pasted.Groups, wantCopy)
			}

			duped := must(api.DuplicateCanvasSelection(ctx, proj.ID, []string{n1.Node.ID, n2.Node.ID}, 72, 72))(t)
			if len(duped.Groups) != 1 || duped.Groups[0].Name != wantCopy+" 2" {
				t.Fatalf("DuplicateCanvasSelection groups = %+v, want %q", duped.Groups, wantCopy+" 2")
			}
		})
	}
}
