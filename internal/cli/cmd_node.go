package cli

import (
	"context"
	"reflect"
	"strconv"
	"time"

	"github.com/k-azv/kurobako/internal/controlwire"
)

const nodeRequestTimeout = 30 * time.Second

func nodeCommands() []*CommandSpec {
	return []*CommandSpec{
		{
			Path:    []string{"node", "get"},
			Summary: "Read full node details, read-only media file path, prompt refs, validation, and optional schema",
			Args: []ArgSpec{
				{Name: "node_id", Description: "Node ID", Required: true},
			},
			Flags: []FlagSpec{
				{Name: "schema", Kind: FlagBool, Description: "Include trimmed evaluated parameter schema"},
				{Name: "all-options", Kind: FlagBool, Description: "Include full parameter option lists (default truncates at 20)"},
			},
			ResponseType: reflect.TypeFor[controlwire.NodeGetResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				req := controlwire.NodeGetRequest{
					NodeID:        inv.Args[0],
					IncludeSchema: inv.Bool("schema"),
					AllOptions:    inv.Bool("all-options"),
				}
				var result controlwire.NodeGetResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpNodeGet, req, &result, nodeRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return result, warnings, nil
			},
		},
		{
			Path:    []string{"node", "create"},
			Summary: "Create an empty or sourced node using viewport-independent non-overlapping auto-placement",
			Flags: []FlagSpec{
				{Name: "project", ValueName: "id", Kind: FlagString, Required: true, Description: "Project ID"},
				{Name: "type", ValueName: "kind", Kind: FlagString, Enum: []string{"text", "image", "video", "audio"}, Description: "Node type (required for empty or --source-node creation)"},
				{Name: "near", ValueName: "node_id", Kind: FlagString, Description: "Place to the right of an existing node without overlap"},
				{Name: "text", ValueName: "body", Kind: FlagString, Description: "Initial text body (creates a text node)"},
				{Name: "file", ValueName: "path", Kind: FlagString, Path: true, Description: "Local media file path (resolved relative to CLI CWD)"},
				{Name: "asset", ValueName: "id", Kind: FlagString, Description: "Existing project asset ID"},
				{Name: "library-item", ValueName: "id", Kind: FlagString, Description: "Authorized library media or text item ID"},
				{Name: "saved-prompt", ValueName: "id", Kind: FlagString, Description: "Authorized saved prompt ID"},
				{Name: "from-node", ValueName: "node_id", Kind: FlagString, Description: "Source node ID (paired with --from-version)"},
				{Name: "from-version", ValueName: "version_id", Kind: FlagString, Description: "Source version ID (paired with --from-node)"},
				{Name: "source-node", ValueName: "id1,id2", Kind: FlagStringSlice, Description: "Upstream reference node IDs to wire on creation"},
			},
			ResponseType: reflect.TypeFor[controlwire.NodeCreateResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				req := controlwire.NodeCreateRequest{
					ProjectID:     inv.String("project"),
					Type:          inv.String("type"),
					NearNodeID:    inv.String("near"),
					HasText:       inv.HasFlag("text"),
					Text:          inv.String("text"),
					FilePath:      inv.String("file"),
					AssetID:       inv.String("asset"),
					LibraryItemID: inv.String("library-item"),
					SavedPromptID: inv.String("saved-prompt"),
					FromNodeID:    inv.String("from-node"),
					FromVersionID: inv.String("from-version"),
					SourceNodeIDs: inv.StringSlice("source-node"),
				}
				var result controlwire.NodeCreateResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpNodeCreate, req, &result, nodeRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return result, warnings, nil
			},
		},
		{
			Path:    []string{"node", "delete"},
			Summary: "Preview (default dry-run) or delete canvas nodes with --apply",
			Args: []ArgSpec{
				{Name: "node_id", Description: "Node ID(s) to delete", Required: true, Variadic: true},
			},
			Flags: []FlagSpec{
				{Name: "project", ValueName: "id", Kind: FlagString, Description: "Optional project ID check"},
				{Name: "apply", Kind: FlagBool, Description: "Actually delete the specified nodes (default is dry-run)"},
			},
			ResponseType: reflect.TypeFor[controlwire.NodeDeleteResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				req := controlwire.NodeDeleteRequest{
					NodeIDs:   inv.Args,
					ProjectID: inv.String("project"),
					Apply:     inv.Bool("apply"),
				}
				var result controlwire.NodeDeleteResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpNodeDelete, req, &result, nodeRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return result, warnings, nil
			},
		},
		{
			Path:    []string{"node", "version", "list"},
			Summary: "List paginated generation versions and read-only file paths for a node",
			Args: []ArgSpec{
				{Name: "node_id", Description: "Node ID", Required: true},
			},
			Flags:        paginationFlags(),
			ResponseType: reflect.TypeFor[controlwire.NodeVersionListResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				limit, offset, err := parsePaginationFlags(inv)
				if err != nil {
					return nil, nil, err
				}
				var result controlwire.NodeVersionListResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpNodeVersionList, controlwire.NodeVersionListRequest{
					NodeID: inv.Args[0],
					Limit:  limit,
					Offset: offset,
				}, &result, nodeRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return result, warnings, nil
			},
		},
		{
			Path:    []string{"node", "version", "select"},
			Summary: "Switch a node's selected generation version",
			Flags: []FlagSpec{
				{Name: "node", ValueName: "id", Kind: FlagString, Required: true, Description: "Node ID"},
				{Name: "version", ValueName: "id", Kind: FlagString, Required: true, Description: "Generation version ID"},
			},
			ResponseType: reflect.TypeFor[controlwire.NodeVersionSelectResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				var result controlwire.NodeVersionSelectResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpNodeVersionSelect, controlwire.NodeVersionSelectRequest{
					NodeID:    inv.String("node"),
					VersionID: inv.String("version"),
				}, &result, nodeRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return result, warnings, nil
			},
		},
		{
			Path:    []string{"node", "version", "delete"},
			Summary: "Preview (default dry-run) or delete a non-selected generation version with --apply",
			Flags: []FlagSpec{
				{Name: "node", ValueName: "id", Kind: FlagString, Required: true, Description: "Node ID"},
				{Name: "version", ValueName: "id", Kind: FlagString, Required: true, Description: "Generation version ID"},
				{Name: "apply", Kind: FlagBool, Description: "Actually delete the version (default is dry-run)"},
			},
			ResponseType: reflect.TypeFor[controlwire.NodeVersionDeleteResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				var result controlwire.NodeVersionDeleteResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpNodeVersionDelete, controlwire.NodeVersionDeleteRequest{
					NodeID:    inv.String("node"),
					VersionID: inv.String("version"),
					Apply:     inv.Bool("apply"),
				}, &result, nodeRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return result, warnings, nil
			},
		},
		{
			Path:    []string{"node", "extract-frame"},
			Summary: "Extract a frame from a ready video node into an independent right-side image node",
			Args: []ArgSpec{
				{Name: "node_id", Description: "Source video node ID", Required: true},
			},
			Flags: []FlagSpec{
				{Name: "mode", ValueName: "mode", Kind: FlagString, Enum: []string{"first", "current", "last"}, Description: "Frame mode (defaults to current when --at-ms is set, else first)"},
				{Name: "at-ms", ValueName: "ms", Kind: FlagInt, Description: "Timestamp in milliseconds for mode=current (>= 0)"},
			},
			ResponseType: reflect.TypeFor[controlwire.NodeExtractFrameResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				req := controlwire.NodeExtractFrameRequest{
					NodeID: inv.Args[0],
					Mode:   inv.String("mode"),
				}
				if inv.HasFlag("at-ms") {
					vals := inv.Flags["at-ms"]
					ts, err := strconv.ParseInt(vals[len(vals)-1], 10, 64)
					if err != nil || ts < 0 {
						return nil, nil, invalidArgsError("Flag --at-ms must be a non-negative integer in milliseconds.", "")
					}
					req.TimestampMS = ts
					req.HasTimestamp = true
				}
				switch req.Mode {
				case "first":
					if req.HasTimestamp && req.TimestampMS != 0 {
						return nil, nil, invalidArgsError("Flag --mode first cannot be combined with a non-zero --at-ms.", "")
					}
				case "last":
					if req.HasTimestamp {
						return nil, nil, invalidArgsError("Flag --mode last cannot be combined with --at-ms.", "")
					}
				}
				var result controlwire.NodeExtractFrameResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpNodeExtractFrame, req, &result, nodeRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return result, warnings, nil
			},
		},
	}
}
