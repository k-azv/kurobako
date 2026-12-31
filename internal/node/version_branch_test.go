package node_test

import (
	"context"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/node"
)

// serial: 修改全局界面语言存储，禁止并行执行
func TestPrepareNodeFromVersionBlankSourceNameFollowsLocale(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		tag  string
		want string
	}{
		{tag: "en", want: "Image V3"},
		{tag: "zh-Hans", want: "图片 V3"},
	} {
		t.Run(tc.tag, func(t *testing.T) {
			setNodeTestLocale(t, tc.tag)
			store, assets, _, nodes, _ := newTestNodeStore(t)
			source, err := nodes.CreateNodeForTest(ctx, "project", "image")
			if err != nil {
				t.Fatal(err)
			}
			// 模拟数据库内源节点名称为空白字符
			if _, err := store.Transaction(ctx, []sqlite.Statement{{
				SQL: "UPDATE nodes SET name='   ' WHERE id=?", Args: []any{source.ID},
			}}); err != nil {
				t.Fatal(err)
			}
			out := importTestImage(t, assets, "project", "blank-src.png", 4, 4)
			insertVersion(t, store, source.ID, "blank-v3", 3, out.ID, 100)

			var prepared node.PreparedNodeFromVersion
			if err := store.WithWrite(ctx, func(ctx context.Context) error {
				var prepErr error
				prepared, prepErr = nodes.PrepareNodeFromVersionStatements(ctx, "project", source.ID, "blank-v3")
				return prepErr
			}); err != nil {
				t.Fatal(err)
			}
			if prepared.Node.Name != tc.want || !prepared.Node.NameIsAuto ||
				prepared.ConfigRestored || prepared.ConfigFallbackReason != node.VersionBranchConfigFallbackMissing {
				t.Fatalf("prepared = %#v, want name %q", prepared, tc.want)
			}
		})
	}
}
