package cli

import (
	"context"
	"reflect"
	"time"

	"github.com/k-azv/kurobako/internal/controlwire"
)

const libraryRequestTimeout = 30 * time.Second

func libraryCommands() []*CommandSpec {
	return []*CommandSpec{
		{
			Path:    []string{"library", "list"},
			Summary: "List library asset items, saved prompts, and design sheets",
			Flags: append([]FlagSpec{
				{Name: "scope", ValueName: "scope", Kind: FlagString, Description: "Library scope (project or global)", Enum: []string{"project", "global"}},
				{Name: "project", ValueName: "project_id", Kind: FlagString, Description: "Project ID (implies --scope project)"},
				{Name: "kind", ValueName: "kind", Kind: FlagString, Description: "Filter by entry type", Enum: []string{"asset", "saved_prompt", "design_sheet"}},
				{Name: "search", ValueName: "query", Kind: FlagString, Description: "Filter by name, ID, or text substring"},
			}, paginationFlags()...),
			ResponseType: reflect.TypeFor[controlwire.LibraryListResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				limit, offset, err := parsePaginationFlags(inv)
				if err != nil {
					return nil, nil, err
				}
				var res controlwire.LibraryListResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpLibraryList, controlwire.LibraryListRequest{
					Scope:     inv.String("scope"),
					ProjectID: inv.String("project"),
					Kind:      inv.String("kind"),
					Search:    inv.String("search"),
					Limit:     limit,
					Offset:    offset,
				}, &res, libraryRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return res, warnings, nil
			},
		},
		{
			Path:    []string{"library", "save"},
			Summary: "Save a project asset into the project or global library",
			Flags: []FlagSpec{
				{Name: "asset", ValueName: "asset_id", Kind: FlagString, Description: "Source project asset ID", Required: true},
				{Name: "scope", ValueName: "scope", Kind: FlagString, Description: "Target library scope (project or global)", Enum: []string{"project", "global"}},
				{Name: "project", ValueName: "project_id", Kind: FlagString, Description: "Target project ID (implies --scope project)"},
				{Name: "folder", ValueName: "folder_id", Kind: FlagString, Description: "Target library folder ID"},
				{Name: "name", ValueName: "name", Kind: FlagString, Description: "Display name override"},
			},
			ResponseType: reflect.TypeFor[controlwire.LibraryAssetItemResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				var res controlwire.LibraryAssetItemResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpLibrarySave, controlwire.LibrarySaveRequest{
					AssetID:   inv.String("asset"),
					Scope:     inv.String("scope"),
					ProjectID: inv.String("project"),
					FolderID:  inv.String("folder"),
					Name:      inv.String("name"),
				}, &res, libraryRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return res, warnings, nil
			},
		},
		{
			Path:    []string{"library", "design-sheet", "list"},
			Summary: "List design sheets (global, project-scoped, or visible to a project)",
			Flags: append([]FlagSpec{
				{Name: "scope", ValueName: "scope", Kind: FlagString, Description: "Filter scope (project or global)", Enum: []string{"project", "global"}},
				{Name: "project", ValueName: "project_id", Kind: FlagString, Description: "Project ID (without --scope lists project + global sheets)"},
				{Name: "search", ValueName: "query", Kind: FlagString, Description: "Filter by name, ID, or description substring"},
			}, paginationFlags()...),
			ResponseType: reflect.TypeFor[controlwire.DesignSheetListResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				limit, offset, err := parsePaginationFlags(inv)
				if err != nil {
					return nil, nil, err
				}
				var res controlwire.DesignSheetListResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpLibraryDesignSheetList, controlwire.DesignSheetListRequest{
					Scope:     inv.String("scope"),
					ProjectID: inv.String("project"),
					Search:    inv.String("search"),
					Limit:     limit,
					Offset:    offset,
				}, &res, libraryRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return res, warnings, nil
			},
		},
		{
			Path:         []string{"library", "design-sheet", "get"},
			Summary:      "Get design sheet details and read-only disk paths for all items",
			Args:         []ArgSpec{{Name: "design_sheet_id", Description: "Design sheet ID", Required: true}},
			ResponseType: reflect.TypeFor[controlwire.DesignSheetDetail](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				var res controlwire.DesignSheetDetail
				warnings, err := inv.Client.Call(ctx, controlwire.OpLibraryDesignSheetGet, controlwire.DesignSheetGetRequest{
					DesignSheetID: inv.Args[0],
				}, &res, libraryRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return res, warnings, nil
			},
		},
		{
			Path:    []string{"library", "design-sheet", "create"},
			Summary: "Create a design sheet in the project or global library",
			Flags: append([]FlagSpec{
				{Name: "name", ValueName: "name", Kind: FlagString, Description: "Design sheet name", Required: true},
				{Name: "description", ValueName: "text", Kind: FlagString, Description: "Optional trait or reference description"},
				{Name: "scope", ValueName: "scope", Kind: FlagString, Description: "Library scope (project or global)", Enum: []string{"project", "global"}},
				{Name: "project", ValueName: "project_id", Kind: FlagString, Description: "Project ID (implies --scope project)"},
				{Name: "folder", ValueName: "folder_id", Kind: FlagString, Description: "Target library folder ID"},
			}, designSheetItemFlags()...),
			ResponseType: reflect.TypeFor[controlwire.DesignSheetDetail](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				var res controlwire.DesignSheetDetail
				warnings, err := inv.Client.Call(ctx, controlwire.OpLibraryDesignSheetCreate, controlwire.DesignSheetCreateRequest{
					Scope:       inv.String("scope"),
					ProjectID:   inv.String("project"),
					FolderID:    inv.String("folder"),
					Name:        inv.String("name"),
					Description: inv.String("description"),
					Items:       collectDesignSheetItems(inv),
				}, &res, libraryRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return res, warnings, nil
			},
		},
		{
			Path:    []string{"library", "design-sheet", "update"},
			Summary: "Update a design sheet name, description, or media items",
			Args:    []ArgSpec{{Name: "design_sheet_id", Description: "Design sheet ID", Required: true}},
			Flags: append([]FlagSpec{
				{Name: "name", ValueName: "name", Kind: FlagString, Description: "New design sheet name"},
				{Name: "description", ValueName: "text", Kind: FlagString, Description: "New description"},
				{Name: "clear-items", Kind: FlagBool, Description: "Remove all media items (requires non-empty description)"},
			}, designSheetItemFlags()...),
			ResponseType: reflect.TypeFor[controlwire.DesignSheetDetail](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				items := collectDesignSheetItems(inv)
				clearItems := inv.Bool("clear-items")
				if clearItems && len(items) > 0 {
					return nil, nil, invalidArgsError("Flag --clear-items cannot be combined with item flags.", "")
				}
				req := controlwire.DesignSheetUpdateRequest{
					DesignSheetID: inv.Args[0],
					ReplaceItems:  len(items) > 0 || clearItems,
					ClearItems:    clearItems,
					Items:         items,
				}
				if inv.HasFlag("name") {
					name := inv.String("name")
					req.Name = &name
				}
				if inv.HasFlag("description") {
					desc := inv.String("description")
					req.Description = &desc
				}
				var res controlwire.DesignSheetDetail
				warnings, err := inv.Client.Call(ctx, controlwire.OpLibraryDesignSheetUpdate, req, &res, libraryRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return res, warnings, nil
			},
		},
		{
			Path:    []string{"library", "design-sheet", "delete"},
			Summary: "Preview or delete a design sheet",
			Args:    []ArgSpec{{Name: "design_sheet_id", Description: "Design sheet ID", Required: true}},
			Flags: []FlagSpec{
				{Name: "apply", Kind: FlagBool, Description: "Apply deletion (default is read-only dry-run)"},
			},
			ResponseType: reflect.TypeFor[controlwire.DesignSheetDeleteResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				var res controlwire.DesignSheetDeleteResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpLibraryDesignSheetDelete, controlwire.DesignSheetDeleteRequest{
					DesignSheetID: inv.Args[0],
					Apply:         inv.Bool("apply"),
				}, &res, libraryRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return res, warnings, nil
			},
		},
	}
}

func designSheetItemFlags() []FlagSpec {
	return []FlagSpec{
		{Name: "asset", ValueName: "asset_id", Kind: FlagStringSlice, Description: "Repeatable project asset ID to include"},
		{Name: "library-item", ValueName: "item_id", Kind: FlagStringSlice, Description: "Repeatable library media item ID to include"},
		{Name: "blob", ValueName: "blob_id", Kind: FlagStringSlice, Description: "Repeatable existing blob ID to include"},
		{Name: "file", ValueName: "path", Kind: FlagStringSlice, Description: "Repeatable local media file path to include", Path: true},
	}
}

func collectDesignSheetItems(inv *Invocation) []controlwire.DesignSheetItemInputDTO {
	var items []controlwire.DesignSheetItemInputDTO
	for _, id := range inv.Flags["asset"] {
		items = append(items, controlwire.DesignSheetItemInputDTO{ProjectAssetID: id})
	}
	for _, id := range inv.Flags["library-item"] {
		items = append(items, controlwire.DesignSheetItemInputDTO{LibraryItemID: id})
	}
	for _, id := range inv.Flags["blob"] {
		items = append(items, controlwire.DesignSheetItemInputDTO{BlobID: id})
	}
	for _, path := range inv.Flags["file"] {
		items = append(items, controlwire.DesignSheetItemInputDTO{FilePath: path})
	}
	return items
}
