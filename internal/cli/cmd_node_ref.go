package cli

import (
	"context"
	"reflect"
	"strconv"

	"github.com/k-azv/kurobako/internal/controlwire"
)

func parseOptionalRevisionFlag(inv *Invocation) (*int, error) {
	if !inv.HasFlag("revision") {
		return nil, nil
	}
	vals := inv.Flags["revision"]
	v, err := strconv.Atoi(vals[len(vals)-1])
	if err != nil || v < 0 {
		return nil, invalidArgsError("Flag --revision must be a non-negative integer.", "")
	}
	return &v, nil
}

func nodeRefCommands() []*CommandSpec {
	return []*CommandSpec{
		{
			Path:    []string{"node", "ref", "add"},
			Summary: "Mount a reference slot from one of five mutually exclusive sources",
			Flags: []FlagSpec{
				{Name: "node", ValueName: "id", Kind: FlagString, Required: true, Description: "Target node ID"},
				{Name: "source-node", ValueName: "id", Kind: FlagString, Description: "Upstream canvas node ID"},
				{Name: "asset", ValueName: "id", Kind: FlagString, Description: "Project media asset ID"},
				{Name: "library-item", ValueName: "id", Kind: FlagString, Description: "Authorized library media item ID"},
				{Name: "file", ValueName: "path", Kind: FlagString, Path: true, Description: "Local media file path (resolved relative to CLI CWD)"},
				{Name: "design-sheet", ValueName: "id", Kind: FlagString, Description: "Authorized design sheet ID"},
				{Name: "role", ValueName: "role", Kind: FlagString, Default: "reference", Description: "Semantic role (default \"reference\")"},
				{Name: "revision", ValueName: "n", Kind: FlagInt, Description: "Optional expected config revision (conflict returns exit 5)"},
			},
			ResponseType: reflect.TypeFor[controlwire.NodeRefResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				sourceCount := 0
				for _, name := range []string{"source-node", "asset", "library-item", "file", "design-sheet"} {
					if inv.HasFlag(name) {
						sourceCount++
					}
				}
				if sourceCount != 1 {
					return nil, nil, invalidArgsError(
						"Specify exactly one source flag: --source-node, --asset, --library-item, --file, or --design-sheet.",
						"Usage: kurobako node ref add --node <id> (--source-node|--asset|--library-item|--file|--design-sheet) <value>",
					)
				}
				rev, err := parseOptionalRevisionFlag(inv)
				if err != nil {
					return nil, nil, err
				}
				req := controlwire.NodeRefAddRequest{
					NodeID:           inv.String("node"),
					SourceNodeID:     inv.String("source-node"),
					AssetID:          inv.String("asset"),
					LibraryItemID:    inv.String("library-item"),
					FilePath:         inv.String("file"),
					DesignSheetID:    inv.String("design-sheet"),
					Role:             inv.String("role"),
					ExpectedRevision: rev,
				}
				var result controlwire.NodeRefResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpNodeRefAdd, req, &result, nodeRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return result, warnings, nil
			},
		},
		{
			Path:    []string{"node", "ref", "update"},
			Summary: "Update the semantic role of an existing reference slot",
			Flags: []FlagSpec{
				{Name: "node", ValueName: "id", Kind: FlagString, Required: true, Description: "Target node ID"},
				{Name: "slot", ValueName: "slot_id", Kind: FlagString, Required: true, Description: "Persistent reference slot ID"},
				{Name: "role", ValueName: "role", Kind: FlagString, Required: true, Description: "New semantic role"},
				{Name: "revision", ValueName: "n", Kind: FlagInt, Description: "Optional expected config revision (conflict returns exit 5)"},
			},
			ResponseType: reflect.TypeFor[controlwire.NodeRefResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				rev, err := parseOptionalRevisionFlag(inv)
				if err != nil {
					return nil, nil, err
				}
				req := controlwire.NodeRefUpdateRequest{
					NodeID:           inv.String("node"),
					SlotID:           inv.String("slot"),
					Role:             inv.String("role"),
					ExpectedRevision: rev,
				}
				var result controlwire.NodeRefResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpNodeRefUpdate, req, &result, nodeRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return result, warnings, nil
			},
		},
		{
			Path:    []string{"node", "ref", "remove"},
			Summary: "Remove an existing reference slot by node and slot ID",
			Flags: []FlagSpec{
				{Name: "node", ValueName: "id", Kind: FlagString, Required: true, Description: "Target node ID"},
				{Name: "slot", ValueName: "slot_id", Kind: FlagString, Required: true, Description: "Persistent reference slot ID"},
				{Name: "revision", ValueName: "n", Kind: FlagInt, Description: "Optional expected config revision (conflict returns exit 5)"},
			},
			ResponseType: reflect.TypeFor[controlwire.NodeRefRemoveResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				rev, err := parseOptionalRevisionFlag(inv)
				if err != nil {
					return nil, nil, err
				}
				req := controlwire.NodeRefRemoveRequest{
					NodeID:           inv.String("node"),
					SlotID:           inv.String("slot"),
					ExpectedRevision: rev,
				}
				var result controlwire.NodeRefRemoveResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpNodeRefRemove, req, &result, nodeRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return result, warnings, nil
			},
		},
	}
}
