package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image/png"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestDerivedImageNodeAnnotateUploadLifecycleUndoAndDeletion(t *testing.T) {
	t.Parallel()
	services := openAppServices(t)
	ctx := context.Background()
	origin := "http://localhost:5173"
	createMediaProvider(t, services, "MiniMax")

	proj := must(services.Projects.CreateProject(ctx, "批注衍生"))(t)
	srcAsset := must(services.Assets.ImportImageFile(ctx, proj.ID, testkit.WritePNG(t, "", "source.png", 10, 8)))(t)
	srcCanvas := must(services.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, srcAsset.ID, 10, 20))(t)
	srcBefore := must(services.Nodes.GetNode(ctx, srcCanvas.Node.ID))(t)

	downstream := must(services.Undo.CreateCanvasNode(ctx, proj.ID, "image", 600, 20))(t)
	mustOK(t, services.Undo.AddNodeReference(ctx, srcCanvas.Node.ID, downstream.Node.ID))
	downstreamBefore := must(services.Nodes.GetNode(ctx, downstream.Node.ID))(t)

	rawParams := `{"tools_used":["text","rect","brush"],"annotation_count":3,"source_height":8,"source_width":10}`
	const wantCanonical = `{"source_width":10,"source_height":8,"annotation_count":3,"tools_used":["brush","rect","text"]}`
	recorder := testkit.NewChangeRecorder(t, services.Changes)
	status, body := uploadDerived(t, services, origin, "image/png", map[string]string{
		"project_id":      proj.ID,
		"source_node_id":  srcCanvas.Node.ID,
		"source_asset_id": srcAsset.ID,
		"operation":       node.DerivationOpImageAnnotate,
		"x":               "270",
		"y":               "20",
		"name":            "annotate.png",
		"params":          rawParams,
	}, alphaPNGBytes(t, 10, 8))
	if status != http.StatusOK {
		t.Fatalf("png annotate status = %d, body = %s", status, body)
	}
	var result project.CreateDerivedImageNodeResult
	mustOK(t, json.Unmarshal(body, &result))
	created := result.Node
	if result.SourceNodeID != srcCanvas.Node.ID ||
		created.X != 270 || created.Y != 20 || created.ZIndex <= max(srcCanvas.ZIndex, downstream.ZIndex) ||
		created.Node.Type != "image" || !created.Node.TypeLocked || !created.Node.NameIsAuto ||
		created.Node.SelectedVersionID != "" || created.Node.NextVersionNumber != 1 ||
		created.Node.Media == nil || !created.Node.Media.HasDerivation || created.Node.Media.HasMetadata ||
		!strings.HasSuffix(created.Node.Media.Name, "-annotate.png") {
		t.Fatalf("png annotate result = %#v", result)
	}
	if created.Node.Config == nil || len(created.Node.Config.References) != 1 ||
		created.Node.Config.References[0].Kind != "node_reference" ||
		created.Node.Config.References[0].SourceNodeID != srcCanvas.Node.ID {
		t.Fatalf("png annotate config = %#v", created.Node.Config)
	}
	if got := testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM generation_tasks WHERE project_id=?", proj.ID); got != 0 {
		t.Fatalf("annotate unexpectedly created %d generation_tasks rows", got)
	}

	// 确认透明通道像素原样保留
	resp, err := http.Get(created.Node.Media.MediaURL)
	mustOK(t, err)
	decoded, err := png.Decode(resp.Body)
	resp.Body.Close()
	mustOK(t, err)
	if _, _, _, a0 := decoded.At(0, 0).RGBA(); a0 != 0 {
		t.Fatalf("alpha at (0,0) = %d, want 0", a0)
	}
	if _, _, _, a5 := decoded.At(5, 0).RGBA(); a5 == 0 || a5 == 0xffff {
		t.Fatalf("alpha at (5,0) = %d, want semi-transparent", a5)
	}

	storedAsset := must(services.Assets.GetAsset(ctx, created.Node.CurrentAssetID))(t)
	if storedAsset.HasMetadata || !storedAsset.HasDerivation {
		t.Fatalf("stored asset flags = meta:%v deriv:%v", storedAsset.HasMetadata, storedAsset.HasDerivation)
	}
	if _, err := services.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope:         library.ScopeProject,
		ProjectID:     proj.ID,
		SourceNodeID:  created.Node.ID,
		SourceAssetID: storedAsset.ID,
		Name:          "should fail",
		NodeKind:      "image",
	}); !errors.Is(err, library.ErrNoAssetMetadata) {
		t.Fatalf("SavePromptFromAsset err = %v, want ErrNoAssetMetadata", err)
	}
	deriv := must(services.Assets.GetAssetDerivation(ctx, storedAsset.ID))(t)
	if deriv == nil || deriv.Operation != node.DerivationOpImageAnnotate || deriv.ParamsJSON != wantCanonical ||
		len(deriv.Inputs) != 1 || deriv.Inputs[0].InputAssetID != srcAsset.ID ||
		deriv.Inputs[0].Role != "source" || deriv.Inputs[0].Removed {
		t.Fatalf("derivation = %#v, want canonical %s", deriv, wantCanonical)
	}

	changes := recorder.Snapshot()
	var sawAsset, sawCanvas, sawNewNode, sawUndo bool
	for _, ev := range changes {
		if ev.Resource == platform.NodeResource && ev.ID == srcCanvas.Node.ID {
			t.Fatalf("source node received unexpected change event: %#v", ev)
		}
		if ev.Resource == platform.AssetResource && ev.ID == storedAsset.ID && ev.Kind == "created" {
			sawAsset = true
		}
		if ev.Resource == platform.ProjectResource && ev.ID == proj.ID && ev.Kind == "canvas-updated" {
			sawCanvas = true
		}
		if ev.Resource == platform.NodeResource && ev.ID == created.Node.ID && ev.Kind == "created" {
			sawNewNode = true
		}
		if ev.Resource == platform.UndoResource && ev.ID == proj.ID && ev.Kind == "updated" {
			sawUndo = true
		}
	}
	if !sawAsset || !sawCanvas || !sawNewNode || !sawUndo {
		t.Fatalf("missing events in %#v", changes)
	}
	if !reflect.DeepEqual(srcBefore, must(services.Nodes.GetNode(ctx, srcCanvas.Node.ID))(t)) ||
		!reflect.DeepEqual(downstreamBefore, must(services.Nodes.GetNode(ctx, downstream.Node.ID))(t)) {
		t.Fatal("source node or existing downstream edge mutated")
	}

	// 单步撤销与重做（复用 create_node 双向闭环）
	full := must(services.Nodes.GetNode(ctx, created.Node.ID))(t)
	origSlotID := full.Config.References[0].ID
	undone := must(services.Undo.Undo(ctx, proj.ID))(t)
	if !undone.Applied || undone.Kind != undo.KindCreateNode {
		t.Fatalf("undo = %#v", undone)
	}
	if _, err := services.Nodes.GetNode(ctx, created.Node.ID); err == nil {
		t.Fatal("annotated node survived undo")
	}
	if testkit.RowCount(t, services.Store, "SELECT COUNT(*) FROM node_references WHERE target_node_id=?", created.Node.ID) != 0 {
		t.Fatal("auto reference edge survived undo")
	}
	if _, err := services.Assets.GetAsset(ctx, storedAsset.ID); err != nil {
		t.Fatalf("annotated asset lost on undo: %v", err)
	}
	redone := must(services.Undo.Redo(ctx, proj.ID))(t)
	if !redone.Applied || redone.Kind != undo.KindCreateNode || redone.TargetNodeID != created.Node.ID || redone.NoticeCode != "" {
		t.Fatalf("redo = %#v", redone)
	}
	restored := must(services.Nodes.GetNode(ctx, created.Node.ID))(t)
	if restored.ID != full.ID || restored.Name != full.Name || restored.NameIsAuto != full.NameIsAuto ||
		restored.CurrentAssetID != full.CurrentAssetID || !restored.TypeLocked ||
		restored.Config == nil || len(restored.Config.References) != 1 ||
		restored.Config.References[0].ID != origSlotID ||
		restored.Config.References[0].SourceNodeID != srcCanvas.Node.ID {
		t.Fatalf("restored = %#v, want slot %s", restored, origSlotID)
	}

	// 项目克隆完整复制 image_annotate 衍生来源并重映射输入素材 ID
	clonedProj := must(services.Projects.DuplicateProject(ctx, proj.ID, "Copy"))(t)
	clonedCanvas := must(services.Projects.GetCanvas(ctx, clonedProj.ID))(t)
	var clonedAnnotateAssetID, clonedSrcAssetID string
	for _, item := range clonedCanvas.Nodes {
		if item.Node.Media != nil && item.Node.Media.HasDerivation {
			clonedAnnotateAssetID = item.Node.CurrentAssetID
		} else if item.Node.CurrentAssetID != "" {
			clonedSrcAssetID = item.Node.CurrentAssetID
		}
	}
	if clonedAnnotateAssetID == "" || clonedSrcAssetID == "" || clonedSrcAssetID == srcAsset.ID {
		t.Fatalf("cloned assets missing or unremapped: annotate=%q src=%q", clonedAnnotateAssetID, clonedSrcAssetID)
	}
	clonedAsset := must(services.Assets.GetAsset(ctx, clonedAnnotateAssetID))(t)
	clonedDeriv := must(services.Assets.GetAssetDerivation(ctx, clonedAnnotateAssetID))(t)
	if clonedAsset.HasMetadata || !clonedAsset.HasDerivation || clonedDeriv == nil ||
		clonedDeriv.Operation != node.DerivationOpImageAnnotate || clonedDeriv.ParamsJSON != wantCanonical ||
		len(clonedDeriv.Inputs) != 1 || clonedDeriv.Inputs[0].InputAssetID != clonedSrcAssetID || clonedDeriv.Inputs[0].Removed {
		t.Fatalf("cloned annotate derivation = asset(%v,%v) deriv(%#v)", clonedAsset.HasMetadata, clonedAsset.HasDerivation, clonedDeriv)
	}

	// 非法 image_annotate 请求零数据库/文件/撤销栈残留
	dbBefore := snapshotDB(t, services.Store)
	filesBefore := managedFiles(t, services.Media.Root())
	for _, tc := range []struct {
		name     string
		params   string
		mime     string
		body     []byte
		wantCode string
	}{
		{"duplicate tool", `{"source_width":10,"source_height":8,"annotation_count":2,"tools_used":["brush","brush"]}`, "image/png", testkit.PNG(10, 8), "invalid_derivation_params"},
		{"unknown tool", `{"source_width":10,"source_height":8,"annotation_count":1,"tools_used":["highlighter"]}`, "image/png", testkit.PNG(10, 8), "invalid_derivation_params"},
		{"tools exceed count", `{"source_width":10,"source_height":8,"annotation_count":1,"tools_used":["brush","text"]}`, "image/png", testkit.PNG(10, 8), "invalid_derivation_params"},
		{"zero count", `{"source_width":10,"source_height":8,"annotation_count":0,"tools_used":["brush"]}`, "image/png", testkit.PNG(10, 8), "invalid_derivation_params"},
		{"unknown field", `{"source_width":10,"source_height":8,"annotation_count":1,"tools_used":["brush"],"extra":1}`, "image/png", testkit.PNG(10, 8), "invalid_derivation_params"},
		{"output size mismatch", `{"source_width":10,"source_height":8,"annotation_count":1,"tools_used":["brush"]}`, "image/png", testkit.PNG(9, 8), "invalid_derivation_params"},
		{"format mismatch", `{"source_width":10,"source_height":8,"annotation_count":1,"tools_used":["brush"]}`, "image/jpeg", jpegBytes(t, 10, 8), "derivation_output_format_mismatch"},
	} {
		badStatus, badBody := uploadDerived(t, services, origin, tc.mime, map[string]string{
			"project_id":      proj.ID,
			"source_node_id":  srcCanvas.Node.ID,
			"source_asset_id": srcAsset.ID,
			"operation":       node.DerivationOpImageAnnotate,
			"x":               "270",
			"y":               "220",
			"name":            "bad.png",
			"params":          tc.params,
		}, tc.body)
		if badStatus != http.StatusBadRequest {
			t.Fatalf("%s: status = %d, body = %s", tc.name, badStatus, badBody)
		}
		assertErrorCodePayload(t, tc.name, badBody, tc.wantCode)
	}
	if !reflect.DeepEqual(dbBefore, snapshotDB(t, services.Store)) {
		t.Fatal("rejected annotate requests left DB residue")
	}
	if !reflect.DeepEqual(filesBefore, managedFiles(t, services.Media.Root())) {
		t.Fatal("rejected annotate requests left managed files")
	}

	// Tier 2 衍生来源删除保护与断链（先删源节点解除 Tier 1 节点内容占用）
	mustOK(t, services.Projects.DeleteCanvasNodes(ctx, proj.ID, []string{srcCanvas.Node.ID}))
	unconfirmed := must(services.Assets.DeleteProjectAsset(ctx, srcAsset.ID, nil, false))(t)
	if unconfirmed.Deleted || unconfirmed.BlockedTier != asset.UsageTierDetachable || len(unconfirmed.Usages) != 1 ||
		unconfirmed.Usages[0].Kind != "derivation_input" || unconfirmed.Usages[0].OutputAssetID != storedAsset.ID ||
		unconfirmed.Usages[0].Location != "derivation_input:0:source" {
		t.Fatalf("unconfirmed Tier 2 delete = %#v", unconfirmed)
	}
	confirmed := must(services.Assets.DeleteProjectAsset(ctx, srcAsset.ID, []string{storedAsset.ID}, true))(t)
	if !confirmed.Deleted {
		t.Fatalf("confirmed Tier 2 delete failed: %#v", confirmed)
	}
	detached := must(services.Assets.GetAssetDerivation(ctx, storedAsset.ID))(t)
	if detached == nil || len(detached.Inputs) != 1 || !detached.Inputs[0].Removed ||
		detached.Inputs[0].InputAssetID != "" || detached.Inputs[0].InputBlobID != "" {
		t.Fatalf("detached derivation = %#v", detached)
	}

	// JPEG->JPEG、GIF->PNG 契约
	jpgPrepared := must(services.Assets.PrepareMedia(ctx, proj.ID, "photo.jpg", "image/jpeg", bytes.NewReader(jpegBytes(t, 12, 10)), "image"))(t)
	defer jpgPrepared.Release()
	mustExec(t, services.Store, jpgPrepared.Statements...)
	jpgPrepared.Commit()
	jpgNode := must(services.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, jpgPrepared.Asset.ID, 10, 220))(t)
	jpgStatus, jpgBody := uploadDerived(t, services, origin, "image/jpeg", map[string]string{
		"project_id":      proj.ID,
		"source_node_id":  jpgNode.Node.ID,
		"source_asset_id": jpgPrepared.Asset.ID,
		"operation":       node.DerivationOpImageAnnotate,
		"x":               "270",
		"y":               "220",
		"name":            "annotate.jpg",
		"params":          `{"source_width":12,"source_height":10,"annotation_count":1,"tools_used":["ellipse"]}`,
	}, jpegBytes(t, 12, 10))
	if jpgStatus != http.StatusOK {
		t.Fatalf("jpeg annotate status = %d, body = %s", jpgStatus, jpgBody)
	}
	var jpgRes project.CreateDerivedImageNodeResult
	mustOK(t, json.Unmarshal(jpgBody, &jpgRes))
	if jpgRes.Node.Node.Media == nil || jpgRes.Node.Node.Media.MIMEType != "image/jpeg" ||
		!strings.HasSuffix(jpgRes.Node.Node.Media.Name, "-annotate.jpg") {
		t.Fatalf("jpeg annotate media = %#v", jpgRes.Node.Node.Media)
	}

	// 任务锁定源节点与历史非选用版本 source_asset_id 放行，且不改变源节点当前版本
	histAsset := mustImportPNG(t, services, proj.ID, "hist.png", 10, 10, 40)
	curAsset := mustImportPNG(t, services, proj.ID, "cur.png", 14, 14, 90)
	histNode := must(services.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, histAsset.ID, 10, 420))(t)
	insertImageVersion(t, services.Store, proj.ID, histNode.Node.ID, "ann-ver-cur", "ann-task-cur", curAsset.ID, 1)
	mustExec(t, services.Store, sqlite.Statement{
		SQL:  "UPDATE nodes SET current_asset_id=?,selected_version_id='ann-ver-cur',next_version_number=2 WHERE id=?",
		Args: []any{curAsset.ID, histNode.Node.ID},
	})
	insertTaskRow(t, services.Store, proj.ID, histNode.Node.ID, "image", "ann-active-lock", "running")
	if err := generation.EnsureNodeWritable(ctx, services.Store, histNode.Node.ID); !errors.Is(err, generation.ErrNodeLocked) {
		t.Fatalf("expected source node locked, got %v", err)
	}
	histStatus, histBody := uploadDerived(t, services, origin, "image/png", map[string]string{
		"project_id":      proj.ID,
		"source_node_id":  histNode.Node.ID,
		"source_asset_id": histAsset.ID,
		"operation":       node.DerivationOpImageAnnotate,
		"x":               "270",
		"y":               "420",
		"name":            "hist-ann.png",
		"params":          `{"source_width":10,"source_height":10,"annotation_count":1,"tools_used":["arrow"]}`,
	}, testkit.PNG(10, 10))
	if histStatus != http.StatusOK {
		t.Fatalf("locked historical annotate status = %d, body = %s", histStatus, histBody)
	}
	var histRes project.CreateDerivedImageNodeResult
	mustOK(t, json.Unmarshal(histBody, &histRes))
	histDeriv := must(services.Assets.GetAssetDerivation(ctx, histRes.Node.Node.CurrentAssetID))(t)
	if histDeriv == nil || len(histDeriv.Inputs) != 1 || histDeriv.Inputs[0].InputAssetID != histAsset.ID {
		t.Fatalf("histDeriv = %#v, want input %s", histDeriv, histAsset.ID)
	}
	histSrcAfter := must(services.Nodes.GetNode(ctx, histNode.Node.ID))(t)
	if histSrcAfter.CurrentAssetID != curAsset.ID || histSrcAfter.SelectedVersionID != "ann-ver-cur" {
		t.Fatalf("source node mutated by historical annotate: %#v", histSrcAfter)
	}

	// 成果守卫与主素材缺失守卫
	insertTaskRow(t, services.Store, proj.ID, histRes.Node.Node.ID, "image", "ann-output-guard", "succeeded")
	guarded := must(services.Undo.Undo(ctx, proj.ID))(t)
	if guarded.Applied || guarded.Kind != undo.KindCreateNode || guarded.NoticeCode != undo.NoticeCreateSkippedHasOutputs {
		t.Fatalf("guarded undo = %#v", guarded)
	}
	gifPrepared := must(services.Assets.PrepareMedia(ctx, proj.ID, "anim.gif", "image/gif", bytes.NewReader(gifBytes(t, 8, 8)), "image"))(t)
	defer gifPrepared.Release()
	mustExec(t, services.Store, gifPrepared.Statements...)
	gifPrepared.Commit()
	gifNode := must(services.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, gifPrepared.Asset.ID, 10, 620))(t)
	gifStatus, gifBody := uploadDerived(t, services, origin, "image/png", map[string]string{
		"project_id":      proj.ID,
		"source_node_id":  gifNode.Node.ID,
		"source_asset_id": gifPrepared.Asset.ID,
		"operation":       node.DerivationOpImageAnnotate,
		"x":               "270",
		"y":               "620",
		"name":            "gif-ann.png",
		"params":          `{"source_width":8,"source_height":8,"annotation_count":1,"tools_used":["brush"]}`,
	}, testkit.PNG(8, 8))
	if gifStatus != http.StatusOK {
		t.Fatalf("gif->png annotate status = %d, body = %s", gifStatus, gifBody)
	}
	var gifRes project.CreateDerivedImageNodeResult
	mustOK(t, json.Unmarshal(gifBody, &gifRes))
	must(services.Undo.Undo(ctx, proj.ID))(t)
	delRes := must(services.Assets.DeleteProjectAsset(ctx, gifRes.Node.Node.CurrentAssetID, nil, false))(t)
	if !delRes.Deleted {
		t.Fatalf("expected annotated asset deleted, got %#v", delRes)
	}
	if _, err := services.Undo.Redo(ctx, proj.ID); !errors.Is(err, node.ErrRestoreMediaDeleted) {
		t.Fatalf("redo after deleted annotated asset err = %v, want ErrRestoreMediaDeleted", err)
	}
}
