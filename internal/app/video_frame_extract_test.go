package app

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/project"
)

func writeAppTwoFrameVideo(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "two-frames.mp4")
	command := exec.Command("ffmpeg", "-v", "error", "-y",
		"-f", "lavfi", "-i", "color=c=red:s=64x48:r=2:d=0.5",
		"-f", "lavfi", "-i", "color=c=blue:s=64x48:r=2:d=0.5",
		"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
		"-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", path)
	if out, err := command.CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg: %v %s", err, out)
	}
	return path
}

func TestVideoFrameExtractCrossModuleLifecycle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	services := openAppServices(t)

	proj := must(services.Projects.CreateProject(ctx, "视频抽帧集成"))(t)
	video := must(services.Assets.ImportMediaFile(ctx, proj.ID, writeAppTwoFrameVideo(t)))(t)
	source := must(services.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, video.ID, 10, 20))(t)
	sourceNodeID := source.Node.ID
	if _, err := services.Nodes.RenameNode(ctx, sourceNodeID, "Clip:01/Shot"); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		mode        string
		timestampMS int64
		x           float64
	}{
		{"first", 0, 100},
		{"current", 250, 400},
		{"last", 0, 700},
	}
	fullNodes := make([]node.Node, 0, len(cases))
	storedAssets := make([]asset.Asset, 0, len(cases))
	for _, tc := range cases {
		result := must(services.Projects.ExtractVideoFrameNode(ctx, project.ExtractVideoFrameNodeRequest{
			ProjectID: proj.ID, SourceNodeID: sourceNodeID, SourceAssetID: video.ID,
			Mode: tc.mode, TimestampMS: tc.timestampMS, PositionX: tc.x, PositionY: 60,
		}))(t)
		full := must(services.Nodes.GetNode(ctx, result.Node.Node.ID))(t)
		stored := must(services.Assets.GetAsset(ctx, full.CurrentAssetID))(t)
		if _, err := services.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
			Scope: library.ScopeProject, ProjectID: proj.ID, SourceNodeID: full.ID,
			SourceAssetID: stored.ID, Name: "reject frame", NodeKind: "image",
		}); !errors.Is(err, library.ErrNoAssetMetadata) {
			t.Fatalf("%s SavePromptFromAsset err = %v, want ErrNoAssetMetadata", tc.mode, err)
		}
		fullNodes = append(fullNodes, full)
		storedAssets = append(storedAssets, stored)
	}

	// 项目克隆重映射视频衍生来源及节点引用
	cloned := must(services.Projects.DuplicateProject(ctx, proj.ID, "Copy"))(t)
	clonedCanvas := must(services.Projects.GetCanvas(ctx, cloned.ID))(t)
	var clonedVideoNode node.Node
	clonedDerived := map[string]node.Node{}
	for _, item := range clonedCanvas.Nodes {
		full := must(services.Nodes.GetNode(ctx, item.Node.ID))(t)
		if full.Type == "video" {
			clonedVideoNode = full
		} else if full.Media != nil && full.Media.HasDerivation {
			clonedDerived[full.Name] = full
		}
	}
	if clonedVideoNode.ID == "" || clonedVideoNode.CurrentAssetID == video.ID || len(clonedDerived) != len(cases) {
		t.Fatalf("cloned nodes video=%#v derived=%#v", clonedVideoNode, clonedDerived)
	}
	clonedVideoAsset := must(services.Assets.GetAsset(ctx, clonedVideoNode.CurrentAssetID))(t)
	if clonedVideoAsset.Kind != "video" || clonedVideoAsset.ID == video.ID {
		t.Fatalf("cloned video asset = %#v", clonedVideoAsset)
	}
	for index, tc := range cases {
		origNode := fullNodes[index]
		clonedNode, ok := clonedDerived[origNode.Name]
		if !ok || clonedNode.ID == origNode.ID {
			t.Fatalf("cloned derived node for %s missing: %#v", tc.mode, clonedDerived)
		}
		if len(clonedNode.NodeReferences) != 1 ||
			clonedNode.NodeReferences[0].SourceNodeID != clonedVideoNode.ID ||
			clonedNode.NodeReferences[0].CurrentAssetID != clonedVideoNode.CurrentAssetID {
			t.Fatalf("cloned %s references = %#v", tc.mode, clonedNode.NodeReferences)
		}
		clonedAsset := must(services.Assets.GetAsset(ctx, clonedNode.CurrentAssetID))(t)
		if clonedAsset.ID == storedAssets[index].ID || clonedAsset.ProjectID != cloned.ID {
			t.Fatalf("cloned %s asset not remapped: %#v", tc.mode, clonedAsset)
		}
		origDeriv := must(services.Assets.GetAssetDerivation(ctx, storedAssets[index].ID))(t)
		clonedDeriv := must(services.Assets.GetAssetDerivation(ctx, clonedAsset.ID))(t)
		if clonedDeriv == nil || clonedDeriv.Operation != node.DerivationOpVideoExtractFrame ||
			clonedDeriv.ParamsJSON != origDeriv.ParamsJSON ||
			len(clonedDeriv.Inputs) != 1 || clonedDeriv.Inputs[0].Kind != "video" ||
			clonedDeriv.Inputs[0].Role != "source" ||
			clonedDeriv.Inputs[0].InputAssetID != clonedVideoAsset.ID ||
			clonedDeriv.Inputs[0].InputBlobID != clonedVideoAsset.BlobID || clonedDeriv.Inputs[0].Removed {
			t.Fatalf("cloned %s derivation = %#v", tc.mode, clonedDeriv)
		}
	}

	// 删除源节点后，原视频删除触发 Tier 2 衍生来源保护并确认断链
	must(services.Projects.DeleteCanvasSelection(ctx, proj.ID, []string{sourceNodeID}, nil))(t)
	outputIDs := make([]string, 0, len(storedAssets))
	for _, stored := range storedAssets {
		outputIDs = append(outputIDs, stored.ID)
	}
	unconfirmed := must(services.Assets.DeleteProjectAsset(ctx, video.ID, nil, false))(t)
	if unconfirmed.Deleted || unconfirmed.BlockedTier != asset.UsageTierDetachable || len(unconfirmed.Usages) != len(cases) {
		t.Fatalf("unconfirmed video delete = %#v", unconfirmed)
	}
	seenOutputs := map[string]bool{}
	for _, usage := range unconfirmed.Usages {
		if usage.Kind != "derivation_input" || usage.Location != "derivation_input:0:source" ||
			usage.OutputAssetID == "" {
			t.Fatalf("unexpected Tier 2 usage = %#v", usage)
		}
		seenOutputs[usage.OutputAssetID] = true
	}
	for _, outputID := range outputIDs {
		if !seenOutputs[outputID] {
			t.Fatalf("Tier 2 usages missing output %s: %#v", outputID, unconfirmed.Usages)
		}
	}
	confirmed := must(services.Assets.DeleteProjectAsset(ctx, video.ID, outputIDs, true))(t)
	if !confirmed.Deleted {
		t.Fatalf("confirmed video delete = %#v", confirmed)
	}
	for index, outputID := range outputIDs {
		detached := must(services.Assets.GetAssetDerivation(ctx, outputID))(t)
		if detached == nil || len(detached.Inputs) != 1 || !detached.Inputs[0].Removed ||
			detached.Inputs[0].InputAssetID != "" || detached.Inputs[0].InputBlobID != "" {
			t.Fatalf("%s detached derivation = %#v", cases[index].mode, detached)
		}
	}
}
