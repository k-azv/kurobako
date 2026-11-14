package node_test

import (
	"context"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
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
	migrations := append(asset.Migrations(), node.Migrations()...)
	if operationErr = store.Migrate(ctx, migrations...); operationErr != nil {
		test.Fatal(operationErr)
	}
	assetRecord := asset.New(store, platform.NewChanges(), testMediaServer(test))
	nodeRecord := node.New(store, assetRecord, platform.NewChanges(), generation.New())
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
	migrations := append(asset.Migrations(), node.Migrations()...)
	if operationErr = store.Migrate(ctx, migrations...); operationErr != nil {
		test.Fatal(operationErr)
	}
	assetRecord := asset.New(store, platform.NewChanges(), testMediaServer(test))
	nodeRecord := node.New(store, assetRecord, platform.NewChanges(), generation.New())
	assetRecord.RegisterUsageChecker(nodeRecord)
	for _, kind := range []string{"text", "image", "video", "audio"} {
		value, operationErr := nodeRecord.CreateNode(ctx, "p", kind)
		if operationErr != nil {
			test.Fatal(operationErr)
		}
		value, operationErr = nodeRecord.ChangeNodeType(ctx, value.ID, kind)
		if operationErr != nil {
			test.Fatal(operationErr)
		}
		content, operationErr := assetRecord.CreateAsset(ctx, "p", kind, "")
		if operationErr != nil {
			test.Fatal(operationErr)
		}
		wrongKind := "text"
		if kind == "text" {
			wrongKind = "image"
		}
		wrong, operationErr := assetRecord.CreateAsset(ctx, "p", wrongKind, "")
		if operationErr != nil {
			test.Fatal(operationErr)
		}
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
	migrations := append(asset.Migrations(), node.Migrations()...)
	if operationErr = store.Migrate(ctx, migrations...); operationErr != nil {
		test.Fatal(operationErr)
	}
	assets := asset.New(store, platform.NewChanges(), testMediaServer(test))
	nodes := node.New(store, assets, platform.NewChanges(), generation.New())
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
