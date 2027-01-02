package main

import (
	"context"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestNodesAPIAddPickerNodeReferenceReturnsResultAndWireErrors(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	services := openDesktopServices(t)
	projAPI := projectsAPI{service: services.Projects, undo: services.Undo}
	nodeAPIWithUndo := nodesAPI{service: services.Nodes, undo: services.Undo}
	nodeAPIDirect := nodesAPI{service: services.Nodes}

	proj := must(projAPI.CreateProject(ctx, "原子建连绑定"))(t)
	prov := createDesktopMediaProvider(t, services, "原子建连账号", "http://127.0.0.1:1")
	src1 := must(projAPI.CreateCanvasNode(ctx, proj.ID, "text", 0, 0))(t)
	must(nodeAPIWithUndo.UpdateTextNodeBody(ctx, src1.Node.ID, "剧本参考一"))(t)
	src2 := must(projAPI.CreateCanvasNode(ctx, proj.ID, "text", 0, 120))(t)
	must(nodeAPIWithUndo.UpdateTextNodeBody(ctx, src2.Node.ID, "剧本参考二"))(t)
	emptySrc := must(projAPI.CreateCanvasNode(ctx, proj.ID, "image", 0, 240))(t)
	dst := must(projAPI.CreateCanvasNode(ctx, proj.ID, "video", 200, 0))(t)
	saveDesktopConfig(t, services, dst.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "omni-reference", "基础提示词", nil)
	beforeCfg := must(nodeAPIWithUndo.GetNodeConfig(ctx, dst.Node.ID))(t)

	// 经撤销层绑定返回最新 Config 与持久化 SlotID，并入栈 add_reference
	res1 := must(nodeAPIWithUndo.AddPickerNodeReference(ctx, src1.Node.ID, dst.Node.ID))(t)
	if res1.SlotID == "" || res1.Config.Revision != beforeCfg.Revision+1 ||
		len(res1.Config.References) != 1 || res1.Config.References[0].ID != res1.SlotID ||
		res1.Config.References[0].SourceNodeID != src1.Node.ID {
		t.Fatalf("nodeAPIWithUndo.AddPickerNodeReference = %#v", res1)
	}
	if st := must(services.Undo.State(ctx, proj.ID))(t); st.NextKind != undo.KindAddReference {
		t.Fatalf("undo state after picker binding = %#v", st)
	}

	// 重复连线与空源错误均以结构化 kurobako_err: 编码返回
	_, dupErr := nodeAPIWithUndo.AddPickerNodeReference(ctx, src1.Node.ID, dst.Node.ID)
	if dupErr == nil || !strings.HasPrefix(dupErr.Error(), platform.AppErrorPrefix) ||
		!strings.Contains(dupErr.Error(), `"code":"node_already_referenced"`) {
		t.Fatalf("duplicate picker binding err = %v", dupErr)
	}
	_, emptyErr := nodeAPIDirect.AddPickerNodeReference(ctx, emptySrc.Node.ID, dst.Node.ID)
	if emptyErr == nil || !strings.HasPrefix(emptyErr.Error(), platform.AppErrorPrefix) ||
		!strings.Contains(emptyErr.Error(), `"code":"source_node_empty"`) {
		t.Fatalf("empty source picker binding err = %v", emptyErr)
	}

	// 直连服务绑定同样返回原子结果
	res2 := must(nodeAPIDirect.AddPickerNodeReference(ctx, src2.Node.ID, dst.Node.ID))(t)
	if res2.SlotID == "" || res2.SlotID == res1.SlotID ||
		res2.Config.Revision != res1.Config.Revision+1 || len(res2.Config.References) != 2 {
		t.Fatalf("nodeAPIDirect.AddPickerNodeReference = %#v", res2)
	}
}
