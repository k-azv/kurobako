package main

import (
	"context"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestProjectsAPICreateCanvasNodeWithReferencesIPC(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openDesktopServices(t)
	projAPI := projectsAPI{service: s.Projects, undo: s.Undo}
	undoBinding := undoAPI{service: s.Undo}
	proj := must(projAPI.CreateProject(ctx, "拖线建连绑定"))(t)
	src := must(projAPI.CreateCanvasNode(ctx, proj.ID, "image", 10, 20))(t)

	_, missingErr := projAPI.CreateCanvasNodeWithReferences(ctx, proj.ID, "video", 260, 40, []string{"missing-src"})
	if missingErr == nil || !strings.HasPrefix(missingErr.Error(), platform.AppErrorPrefix) {
		t.Fatalf("missing source err = %v, want structured wire error", missingErr)
	}
	if appErr, ok := platform.AsAppError(missingErr); !ok || appErr.Code != "source_node_not_found" {
		t.Fatalf("missing source code = %v, want source_node_not_found", missingErr)
	}

	res := must(projAPI.CreateCanvasNodeWithReferences(ctx, proj.ID, "video", 260, 40, []string{src.Node.ID}))(t)
	if len(res.ConnectedSourceIDs) != 1 || res.ConnectedSourceIDs[0] != src.Node.ID ||
		res.Node.Node.Config == nil || res.Node.Node.Config.Revision != 1 {
		t.Fatalf("CreateCanvasNodeWithReferences binding result = %#v", res)
	}
	if st := must(undoBinding.State(ctx, proj.ID))(t); !st.CanUndo || st.NextKind != undo.KindCreateNode || st.Depth != 2 {
		t.Fatalf("undo state after wired create = %#v", st)
	}
	undone := must(undoBinding.Undo(ctx, proj.ID))(t)
	if !undone.Applied || undone.Kind != undo.KindCreateNode || undone.OpensConfig {
		t.Fatalf("undo wired create = %#v", undone)
	}
	if _, err := s.Nodes.GetNode(ctx, res.Node.Node.ID); err == nil {
		t.Fatal("wired node survived undo")
	}
	redone := must(undoBinding.Redo(ctx, proj.ID))(t)
	if !redone.Applied || redone.Kind != undo.KindCreateNode ||
		redone.TargetNodeID != res.Node.Node.ID || redone.OpensConfig {
		t.Fatalf("redo wired create = %#v", redone)
	}
	restored := must(s.Nodes.GetNode(ctx, res.Node.Node.ID))(t)
	if len(restored.NodeReferences) != 1 || restored.NodeReferences[0].SourceNodeID != src.Node.ID {
		t.Fatalf("restored refs = %#v", restored.NodeReferences)
	}
}
