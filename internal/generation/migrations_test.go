package generation_test

import (
	"context"
	"path/filepath"
	"slices"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

func TestGenerationTaskLifecycleQueries(test *testing.T) {
	ctx := context.Background()
	store, err := platform.OpenStore(ctx, filepath.Join(test.TempDir(), "generation.db"))
	if err != nil {
		test.Fatal(err)
	}
	defer store.Close()
	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, generation.Migrations()...)
	if err := store.Migrate(ctx, migrations...); err != nil {
		test.Fatal(err)
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{
		{SQL: "INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES('p','P',0,0,1,1,1)"},
		{SQL: "INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('t','p','n','image','uncertain','provider','model','text-to-image',1,1)"},
	}); err != nil {
		test.Fatal(err)
	}
	active, err := generation.HasNonTerminalProjectTasks(ctx, store, "p")
	if err != nil {
		test.Fatal(err)
	}
	if !active {
		test.Fatal("uncertain task was not treated as non-terminal")
	}
	if _, err := store.Transaction(ctx, []sqlite.Statement{{
		SQL: "UPDATE generation_tasks SET status='succeeded' WHERE id='t'",
	}}); err != nil {
		test.Fatal(err)
	}
	active, err = generation.HasNonTerminalProjectTasks(ctx, store, "p")
	if err != nil {
		test.Fatal(err)
	}
	if active {
		test.Fatal("succeeded task was treated as non-terminal")
	}
	if statements := generation.DeleteProjectStatements("p"); len(statements) != 2 {
		test.Fatalf("delete statements = %d, want 2", len(statements))
	}
}

func TestNonTerminalTaskStatuses(test *testing.T) {
	want := []string{"local_queued", "submitting", "queued", "running", "downloading_archiving", "uncertain"}
	if !slices.Equal(generation.NonTerminalTaskStatuses, want) {
		test.Fatalf("non-terminal statuses = %v", generation.NonTerminalTaskStatuses)
	}
}
