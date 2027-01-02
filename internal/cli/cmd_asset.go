package cli

import (
	"context"
	"reflect"
	"time"

	"github.com/k-azv/kurobako/internal/controlwire"
)

const assetRequestTimeout = 30 * time.Second

func assetCommands() []*CommandSpec {
	return []*CommandSpec{
		{
			Path:    []string{"asset", "list"},
			Summary: "List visible media assets in a project",
			Args:    []ArgSpec{{Name: "project_id", Description: "Project ID", Required: true}},
			Flags: append([]FlagSpec{
				{Name: "kind", ValueName: "kind", Kind: FlagString, Description: "Filter by media kind", Enum: []string{"image", "video", "audio"}},
				{Name: "search", ValueName: "query", Kind: FlagString, Description: "Filter by name or ID substring"},
			}, paginationFlags()...),
			ResponseType: reflect.TypeFor[controlwire.AssetListResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				limit, offset, err := parsePaginationFlags(inv)
				if err != nil {
					return nil, nil, err
				}
				var res controlwire.AssetListResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpAssetList, controlwire.AssetListRequest{
					ProjectID: inv.Args[0],
					Kind:      inv.String("kind"),
					Search:    inv.String("search"),
					Limit:     limit,
					Offset:    offset,
				}, &res, assetRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return res, warnings, nil
			},
		},
		{
			Path:         []string{"asset", "get"},
			Summary:      "Get asset details, read-only disk path or text body, usages, and provenance",
			Args:         []ArgSpec{{Name: "asset_id", Description: "Asset ID", Required: true}},
			ResponseType: reflect.TypeFor[controlwire.AssetDetail](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				var res controlwire.AssetDetail
				warnings, err := inv.Client.Call(ctx, controlwire.OpAssetGet, controlwire.AssetGetRequest{
					AssetID: inv.Args[0],
				}, &res, assetRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return res, warnings, nil
			},
		},
		{
			Path:    []string{"asset", "import"},
			Summary: "Import a local media file into a project",
			Flags: []FlagSpec{
				{Name: "project", ValueName: "project_id", Kind: FlagString, Description: "Target project ID", Required: true},
				{Name: "file", ValueName: "path", Kind: FlagString, Description: "Local media file path", Required: true, Path: true},
			},
			ResponseType: reflect.TypeFor[controlwire.AssetImportResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				var res controlwire.AssetImportResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpAssetImport, controlwire.AssetImportRequest{
					ProjectID: inv.String("project"),
					FilePath:  inv.String("file"),
				}, &res, assetRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return res, warnings, nil
			},
		},
		{
			Path:    []string{"asset", "export"},
			Summary: "Export a project media asset to a local file",
			Args:    []ArgSpec{{Name: "asset_id", Description: "Asset ID", Required: true}},
			Flags: []FlagSpec{
				{Name: "out", ValueName: "path", Kind: FlagString, Description: "Destination file path", Required: true, Path: true},
			},
			ResponseType: reflect.TypeFor[controlwire.AssetExportResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				var res controlwire.AssetExportResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpAssetExport, controlwire.AssetExportRequest{
					AssetID:    inv.Args[0],
					TargetPath: inv.String("out"),
				}, &res, assetRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return res, warnings, nil
			},
		},
		{
			Path:    []string{"asset", "delete"},
			Summary: "Preview or delete a project asset with two-tier usage protection",
			Args:    []ArgSpec{{Name: "asset_id", Description: "Asset ID", Required: true}},
			Flags: []FlagSpec{
				{Name: "apply", Kind: FlagBool, Description: "Apply deletion (default is read-only dry-run)"},
				{Name: "detach-outputs", ValueName: "ids", Kind: FlagStringSlice, Description: "Comma-separated historical output asset IDs confirmed for detaching (Tier 2)"},
			},
			ResponseType: reflect.TypeFor[controlwire.AssetDeleteResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				var res controlwire.AssetDeleteResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpAssetDelete, controlwire.AssetDeleteRequest{
					AssetID:       inv.Args[0],
					Apply:         inv.Bool("apply"),
					DetachOutputs: dedupeStrings(inv.StringSlice("detach-outputs")),
				}, &res, assetRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return res, warnings, nil
			},
		},
	}
}
