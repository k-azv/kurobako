package library_test

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestLibraryBlobHoldersAndProjectDeletion(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "library.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	if err := store.Migrate(ctx, append(asset.Migrations(), library.Migrations()...)...); err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: "INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('blob','image','image/png','blob.png',1,1)"},
		{SQL: "INSERT INTO library_asset_items(id,scope,project_id,kind,name,blob_id,created_at,updated_at) VALUES('item','project','p','image','项目素材','blob',1,1)"},
		{SQL: "INSERT INTO saved_prompts(id,scope,project_id,name,node_kind,created_at,updated_at) VALUES('prompt','project','p','提示词','image',1,1)"},
		{SQL: "INSERT INTO saved_prompt_attachments(id,saved_prompt_id,slot_index,role,kind,name,blob_id) VALUES('attachment','prompt',0,'reference','image','参考','blob')"},
		{SQL: "INSERT INTO library_folders(id,scope,project_id,name,created_at,updated_at) VALUES('folder','project','p','项目目录',1,1)"},
		{SQL: "INSERT INTO library_folders(id,scope,name,created_at,updated_at) VALUES('global','global','全局目录',1,1)"},
	}); err != nil {
		test.Fatal(err)
	}
	service := library.New(store)
	holders, err := service.BlobHolders(ctx, "blob")
	if err != nil {
		test.Fatal(err)
	}
	if len(holders) != 2 {
		test.Fatalf("holders = %#v, want two", holders)
	}
	statements, blobIDs, err := service.DeleteProjectStatements(ctx, "p")
	if err != nil {
		test.Fatal(err)
	}
	if len(blobIDs) != 1 || blobIDs[0] != "blob" || len(statements) != 4 {
		test.Fatalf("cleanup = %#v %#v", statements, blobIDs)
	}
	if _, err := store.Transaction(ctx, statements); err != nil {
		test.Fatal(err)
	}
	rows, err := store.Query(ctx, "SELECT id,scope FROM library_folders ORDER BY id")
	if err != nil {
		test.Fatal(err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0] != "global" || rows.Values[0][1] != "global" {
		test.Fatalf("global folder was not preserved: %#v", rows.Values)
	}
}
