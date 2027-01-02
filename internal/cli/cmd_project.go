package cli

import (
	"context"
	"reflect"
	"time"

	"github.com/k-azv/kurobako/internal/controlwire"
)

const (
	projectRequestTimeout = 30 * time.Second
	projectExportTimeout  = 5 * time.Minute
)

func projectCommands() []*CommandSpec {
	return []*CommandSpec{
		projectListCommand(),
		projectGetCommand(),
		projectCreateCommand(),
		projectUpdateCommand(),
		projectDuplicateCommand(),
		projectExportCommand(),
		projectDeleteCommand(),
	}
}

func projectListCommand() *CommandSpec {
	return &CommandSpec{
		Path:         []string{"project", "list"},
		Summary:      "List projects with pagination",
		Flags:        paginationFlags(),
		ResponseType: reflect.TypeFor[controlwire.ProjectListResult](),
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			limit, offset, err := parsePaginationFlags(inv)
			if err != nil {
				return nil, nil, err
			}
			var result controlwire.ProjectListResult
			warnings, err := inv.Client.Call(ctx, controlwire.OpProjectList, controlwire.ProjectListRequest{
				Limit:  limit,
				Offset: offset,
			}, &result, projectRequestTimeout)
			if err != nil {
				return nil, nil, err
			}
			return result, warnings, nil
		},
	}
}

func projectGetCommand() *CommandSpec {
	return &CommandSpec{
		Path:    []string{"project", "get"},
		Summary: "Get a project summary by ID",
		Args: []ArgSpec{
			{Name: "project_id", Description: "Project ID", Required: true},
		},
		ResponseType: reflect.TypeFor[controlwire.ProjectSummary](),
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			var result controlwire.ProjectSummary
			warnings, err := inv.Client.Call(ctx, controlwire.OpProjectGet, controlwire.ProjectGetRequest{
				ProjectID: inv.Args[0],
			}, &result, projectRequestTimeout)
			if err != nil {
				return nil, nil, err
			}
			return result, warnings, nil
		},
	}
}

func projectCreateCommand() *CommandSpec {
	return &CommandSpec{
		Path:    []string{"project", "create"},
		Summary: "Create a new project",
		Flags: []FlagSpec{
			{Name: "name", ValueName: "name", Kind: FlagString, Description: "Project name", Required: true},
		},
		ResponseType: reflect.TypeFor[controlwire.ProjectSummary](),
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			var result controlwire.ProjectSummary
			warnings, err := inv.Client.Call(ctx, controlwire.OpProjectCreate, controlwire.ProjectCreateRequest{
				Name: inv.String("name"),
			}, &result, projectRequestTimeout)
			if err != nil {
				return nil, nil, err
			}
			return result, warnings, nil
		},
	}
}

func projectUpdateCommand() *CommandSpec {
	return &CommandSpec{
		Path:    []string{"project", "update"},
		Summary: "Rename a project",
		Args: []ArgSpec{
			{Name: "project_id", Description: "Project ID", Required: true},
		},
		Flags: []FlagSpec{
			{Name: "name", ValueName: "name", Kind: FlagString, Description: "New project name", Required: true},
		},
		ResponseType: reflect.TypeFor[controlwire.ProjectSummary](),
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			var result controlwire.ProjectSummary
			warnings, err := inv.Client.Call(ctx, controlwire.OpProjectUpdate, controlwire.ProjectUpdateRequest{
				ProjectID: inv.Args[0],
				Name:      inv.String("name"),
			}, &result, projectRequestTimeout)
			if err != nil {
				return nil, nil, err
			}
			return result, warnings, nil
		},
	}
}

func projectDuplicateCommand() *CommandSpec {
	return &CommandSpec{
		Path:    []string{"project", "duplicate"},
		Summary: "Duplicate a project with its canvas, assets, and project library",
		Args: []ArgSpec{
			{Name: "project_id", Description: "Source project ID", Required: true},
		},
		ResponseType: reflect.TypeFor[controlwire.ProjectSummary](),
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			var result controlwire.ProjectSummary
			warnings, err := inv.Client.Call(ctx, controlwire.OpProjectDuplicate, controlwire.ProjectDuplicateRequest{
				ProjectID: inv.Args[0],
			}, &result, projectRequestTimeout)
			if err != nil {
				return nil, nil, err
			}
			return result, warnings, nil
		},
	}
}

func projectExportCommand() *CommandSpec {
	return &CommandSpec{
		Path:    []string{"project", "export"},
		Summary: "Export ready canvas nodes or project assets to a directory",
		Args: []ArgSpec{
			{Name: "project_id", Description: "Project ID", Required: true},
		},
		Flags: []FlagSpec{
			{Name: "out", ValueName: "dir", Kind: FlagString, Description: "Target output directory", Required: true, Path: true},
			{Name: "source", ValueName: "source", Kind: FlagString, Description: "Export source (default canvas_nodes)", Default: "canvas_nodes", Enum: []string{"canvas_nodes", "project_assets"}},
			{Name: "ids", ValueName: "id,...", Kind: FlagStringSlice, Description: "Comma-separated node or asset IDs to export (default: all ready candidates)"},
		},
		ResponseType: reflect.TypeFor[controlwire.ProjectExportResult](),
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			var result controlwire.ProjectExportResult
			warnings, err := inv.Client.Call(ctx, controlwire.OpProjectExport, controlwire.ProjectExportRequest{
				ProjectID: inv.Args[0],
				Source:    inv.String("source"),
				TargetDir: inv.String("out"),
				IDs:       inv.StringSlice("ids"),
			}, &result, projectExportTimeout)
			if err != nil {
				return nil, nil, err
			}
			return result, warnings, nil
		},
	}
}

func projectDeleteCommand() *CommandSpec {
	return &CommandSpec{
		Path:    []string{"project", "delete"},
		Summary: "Preview or delete a project (defaults to dry-run)",
		Args: []ArgSpec{
			{Name: "project_id", Description: "Project ID", Required: true},
		},
		Flags: []FlagSpec{
			{Name: "apply", Kind: FlagBool, Description: "Execute deletion and clear in-memory undo history for this project"},
		},
		ResponseType: reflect.TypeFor[controlwire.ProjectDeleteResult](),
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			var result controlwire.ProjectDeleteResult
			warnings, err := inv.Client.Call(ctx, controlwire.OpProjectDelete, controlwire.ProjectDeleteRequest{
				ProjectID: inv.Args[0],
				Apply:     inv.Bool("apply"),
			}, &result, projectRequestTimeout)
			if err != nil {
				return nil, nil, err
			}
			return result, warnings, nil
		},
	}
}
