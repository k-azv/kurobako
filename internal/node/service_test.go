package node_test

import (
	"context"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestTextOwnership(test *testing.T) {
	ctx := context.Background()
	store, operationErr := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "test.db"))
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	defer store.Close()
	migrations := append(asset.Migrations(), generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	if operationErr = store.Migrate(ctx, migrations...); operationErr != nil {
		test.Fatal(operationErr)
	}
	assetRecord := asset.New(store, platform.NewChanges(), testMediaServer(test))
	nodeRecord := node.New(store, assetRecord, platform.NewChanges(), newTestGeneration(test))
	assetRecord.RegisterUsageChecker(nodeRecord)
	value, operationErr := nodeRecord.CreateNode(ctx, "p", "text")
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	value, operationErr = nodeRecord.UpdateTextNodeBody(ctx, value.ID, "初稿")
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	id := value.CurrentAssetID
	value, operationErr = nodeRecord.UpdateTextNodeBody(ctx, value.ID, "修订")
	if operationErr != nil || value.CurrentAssetID != id {
		test.Fatal(value, operationErr)
	}
	other, operationErr := nodeRecord.CreateNode(ctx, "p", "text")
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	if _, operationErr = nodeRecord.SetNodeContent(ctx, other.ID, id); operationErr != nil {
		test.Fatal(operationErr)
	}
	value, operationErr = nodeRecord.UpdateTextNodeBody(ctx, value.ID, "分离")
	if operationErr != nil || value.CurrentAssetID == id {
		test.Fatal(value, operationErr)
	}
	old, operationErr := assetRecord.GetAsset(ctx, id)
	if operationErr != nil || old.TextBody != "修订" {
		test.Fatal(old, operationErr)
	}
	otherNode, operationErr := nodeRecord.GetNode(ctx, other.ID)
	if operationErr != nil || otherNode.CurrentAssetID != id || otherNode.TextBody != "修订" {
		test.Fatal(otherNode, operationErr)
	}
	if _, operationErr = nodeRecord.ChangeNodeType(ctx, value.ID, "image"); operationErr == nil {
		test.Fatal("locked type changed")
	}
	if operationErr = assetRecord.DeleteAsset(ctx, id); operationErr == nil {
		test.Fatal("referenced asset deleted")
	}
}

func TestNodeKindsAndDraftUsage(test *testing.T) {
	ctx := context.Background()
	store, operationErr := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "db"))
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	defer store.Close()
	migrations := append(asset.Migrations(), generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	if operationErr = store.Migrate(ctx, migrations...); operationErr != nil {
		test.Fatal(operationErr)
	}
	assetRecord := asset.New(store, platform.NewChanges(), testMediaServer(test))
	nodeRecord := node.New(store, assetRecord, platform.NewChanges(), newTestGeneration(test))
	assetRecord.RegisterUsageChecker(nodeRecord)
	contents := map[string]asset.Asset{}
	contents["text"], operationErr = assetRecord.CreateText(ctx, "p", "")
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	imagePath := filepath.Join(test.TempDir(), "node.png")
	if operationErr = os.WriteFile(imagePath, testPNG(test, 4, 3), 0o600); operationErr != nil {
		test.Fatal(operationErr)
	}
	contents["image"], operationErr = assetRecord.ImportImageFile(ctx, "p", imagePath)
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	videoPath := filepath.Join(test.TempDir(), "node.mp4")
	if output, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=64x36:rate=10", "-t", "0.2", "-c:v", "mpeg4", videoPath).CombinedOutput(); err != nil {
		test.Fatalf("sample video: %v %s", err, output)
	}
	contents["video"], operationErr = assetRecord.ImportMediaFile(ctx, "p", videoPath)
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	audioPath := filepath.Join(test.TempDir(), "node.wav")
	if output, err := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "0.2", audioPath).CombinedOutput(); err != nil {
		test.Fatalf("sample audio: %v %s", err, output)
	}
	contents["audio"], operationErr = assetRecord.ImportMediaFile(ctx, "p", audioPath)
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	wrongKinds := map[string]string{"text": "image", "image": "text", "video": "audio", "audio": "video"}
	for _, kind := range []string{"text", "image", "video", "audio"} {
		value, operationErr := nodeRecord.CreateNode(ctx, "p", kind)
		if operationErr != nil {
			test.Fatal(operationErr)
		}
		value, operationErr = nodeRecord.ChangeNodeType(ctx, value.ID, kind)
		if operationErr != nil {
			test.Fatal(operationErr)
		}
		content := contents[kind]
		wrong := contents[wrongKinds[kind]]
		if _, operationErr = nodeRecord.SetNodeContent(ctx, value.ID, wrong.ID); operationErr == nil {
			test.Fatal("incompatible asset accepted")
		}
		value, operationErr = nodeRecord.SetNodeContent(ctx, value.ID, content.ID)
		if operationErr != nil || !value.TypeLocked {
			test.Fatal(value, operationErr)
		}
		if _, operationErr = nodeRecord.ChangeNodeType(ctx, value.ID, "text"); operationErr == nil {
			test.Fatal("changed locked type")
		}
	}
	value, operationErr := nodeRecord.CreateNode(ctx, "p", "text")
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	value, operationErr = nodeRecord.UpdateTextNodeBody(ctx, value.ID, "原文")
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	other, operationErr := nodeRecord.CreateNode(ctx, "p", "image")
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	if operationErr = nodeRecord.SetDraftAsset(ctx, other.ID, "reference", value.CurrentAssetID); operationErr != nil {
		test.Fatal(operationErr)
	}
	old := value.CurrentAssetID
	value, operationErr = nodeRecord.UpdateTextNodeBody(ctx, value.ID, "新文")
	if operationErr != nil || value.CurrentAssetID == old {
		test.Fatal(value, operationErr)
	}
	if operationErr = assetRecord.DeleteAsset(ctx, old); operationErr == nil {
		test.Fatal("draft reference ignored")
	}
	if operationErr = nodeRecord.DeleteNode(ctx, other.ID); operationErr != nil {
		test.Fatal(operationErr)
	}
	if operationErr = assetRecord.DeleteAsset(ctx, old); operationErr != nil {
		test.Fatal(operationErr)
	}
}

func TestChangeNodeTypeRejectsUnknownKind(test *testing.T) {
	ctx := context.Background()
	store, operationErr := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "db"))
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	defer store.Close()
	migrations := append(asset.Migrations(), generation.Migrations()...)
	migrations = append(migrations, node.Migrations()...)
	if operationErr = store.Migrate(ctx, migrations...); operationErr != nil {
		test.Fatal(operationErr)
	}
	assets := asset.New(store, platform.NewChanges(), testMediaServer(test))
	nodes := node.New(store, assets, platform.NewChanges(), newTestGeneration(test))
	value, operationErr := nodes.CreateNode(ctx, "project", "text")
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	if _, operationErr = nodes.ChangeNodeType(ctx, value.ID, "document"); operationErr == nil {
		test.Fatal("unknown type accepted")
	}
	current, operationErr := nodes.GetNode(ctx, value.ID)
	if operationErr != nil {
		test.Fatal(operationErr)
	}
	if current.Type != "text" {
		test.Fatalf("type changed after rejection: %#v", current)
	}
}
