package main

import (
	"context"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestNodesAPIRewireNodeReferencesIPCAndUndo(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	services := openDesktopServices(t)
	projAPI := projectsAPI{service: services.Projects, undo: services.Undo}
	nodeAPIWithUndo := nodesAPI{service: services.Nodes, undo: services.Undo}
	nodeAPIDirect := nodesAPI{service: services.Nodes}
	undoBinding := undoAPI{service: services.Undo}

	proj1 := must(projAPI.CreateProject(ctx, "改接绑定主项目"))(t)
	proj2 := must(projAPI.CreateProject(ctx, "改接绑定副项目"))(t)
	srcA := must(projAPI.CreateCanvasNode(ctx, proj1.ID, "image", 0, 0))(t)
	srcB := must(projAPI.CreateCanvasNode(ctx, proj1.ID, "image", 0, 120))(t)
	srcC := must(projAPI.CreateCanvasNode(ctx, proj1.ID, "image", 0, 240))(t)
	otherProjNode := must(projAPI.CreateCanvasNode(ctx, proj2.ID, "image", 0, 0))(t)
	dst := must(projAPI.CreateCanvasNode(ctx, proj1.ID, "image", 200, 0))(t)
	if err := services.Nodes.AddNodeReference(ctx, srcA.Node.ID, dst.Node.ID); err != nil {
		t.Fatal(err)
	}
	if err := services.Undo.ClearProject(ctx, proj1.ID); err != nil {
		t.Fatal(err)
	}

	// 只读预览直通 node 服务
	preview := must(nodeAPIWithUndo.PreviewRewireNodeReferences(ctx, srcA.Node.ID))(t)
	if preview.FromSourceID != srcA.Node.ID || preview.FromSourceType != "image" ||
		len(preview.OutgoingTargetIDs) != 1 || preview.OutgoingTargetIDs[0] != dst.Node.ID ||
		len(preview.CompatibleTargetIDsByKind["image"]) != 1 {
		t.Fatalf("PreviewRewireNodeReferences = %#v", preview)
	}

	// 结构化 wire error：缺失节点与跨项目
	_, missingErr := nodeAPIWithUndo.PreviewRewireNodeReferences(ctx, "missing-node")
	if missingErr == nil || !strings.HasPrefix(missingErr.Error(), platform.AppErrorPrefix) ||
		!strings.Contains(missingErr.Error(), `"code":"node_not_found"`) {
		t.Fatalf("missing preview err = %v", missingErr)
	}
	_, crossErr := nodeAPIWithUndo.RewireNodeReferences(ctx, srcA.Node.ID, otherProjNode.Node.ID)
	if crossErr == nil || !strings.HasPrefix(crossErr.Error(), platform.AppErrorPrefix) ||
		!strings.Contains(crossErr.Error(), `"code":"incompatible_node_reference"`) {
		t.Fatalf("cross project rewire err = %v", crossErr)
	}

	// 经撤销层绑定执行改接并入栈 rewire_references
	rewired := must(nodeAPIWithUndo.RewireNodeReferences(ctx, srcA.Node.ID, srcB.Node.ID))(t)
	if len(rewired.RewiredTargetIDs) != 1 || rewired.RewiredTargetIDs[0] != dst.Node.ID ||
		rewired.SkippedTargets == nil || len(rewired.SkippedTargets) != 0 {
		t.Fatalf("nodeAPIWithUndo.RewireNodeReferences = %#v", rewired)
	}
	if st := must(undoBinding.State(ctx, proj1.ID))(t); !st.CanUndo || st.NextKind != undo.KindRewireReferences {
		t.Fatalf("undo state after rewire = %#v", st)
	}
	undone := must(undoBinding.Undo(ctx, proj1.ID))(t)
	if !undone.Applied || undone.Kind != undo.KindRewireReferences || undone.TargetNodeID != srcA.Node.ID || undone.OpensConfig {
		t.Fatalf("undo rewire IPC = %#v", undone)
	}
	redone := must(undoBinding.Redo(ctx, proj1.ID))(t)
	if !redone.Applied || redone.Kind != undo.KindRewireReferences || redone.TargetNodeID != srcB.Node.ID || redone.OpensConfig {
		t.Fatalf("redo rewire IPC = %#v", redone)
	}

	// 无撤销服务时直通 node 服务
	direct := must(nodeAPIDirect.RewireNodeReferences(ctx, srcB.Node.ID, srcC.Node.ID))(t)
	if len(direct.RewiredTargetIDs) != 1 || direct.RewiredTargetIDs[0] != dst.Node.ID {
		t.Fatalf("nodeAPIDirect.RewireNodeReferences = %#v", direct)
	}
}
