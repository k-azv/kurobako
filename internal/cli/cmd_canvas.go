package cli

import (
	"context"
	"reflect"
	"time"

	"github.com/k-azv/kurobako/internal/controlwire"
)

const canvasRequestTimeout = 15 * time.Second

func canvasCommands() []*CommandSpec {
	return []*CommandSpec{
		{
			Path:    []string{"canvas", "get"},
			Summary: "Read compact canvas topology, groups, node summaries, and edges",
			Args: []ArgSpec{
				{Name: "project_id", Description: "Project ID", Required: true},
			},
			Flags: []FlagSpec{
				{Name: "group", ValueName: "id", Kind: FlagString, Description: "Filter by canvas group ID"},
				{Name: "type", ValueName: "kind", Kind: FlagString, Enum: []string{"text", "image", "video", "audio"}, Description: "Filter by node type"},
				{Name: "search", ValueName: "keyword", Kind: FlagString, Description: "Filter by node name, ID, or text body substring"},
			},
			ResponseType: reflect.TypeFor[controlwire.CanvasGetResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				req := controlwire.CanvasGetRequest{
					ProjectID: inv.Args[0],
					GroupID:   inv.String("group"),
					Type:      inv.String("type"),
					Search:    inv.String("search"),
				}
				var result controlwire.CanvasGetResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpCanvasGet, req, &result, canvasRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return result, warnings, nil
			},
		},
		{
			Path:    []string{"canvas", "group", "create"},
			Summary: "Create a canvas group containing one or more nodes",
			Flags: []FlagSpec{
				{Name: "project", ValueName: "id", Kind: FlagString, Required: true, Description: "Project ID"},
				{Name: "nodes", ValueName: "id1,id2", Kind: FlagStringSlice, Required: true, Description: "Node IDs to group (comma-separated or repeatable)"},
				{Name: "name", ValueName: "name", Kind: FlagString, Description: "Optional explicit group name"},
				{Name: "color", ValueName: "color", Kind: FlagString, Description: "Optional color (neutral|slate|amber|sage|rose|violet)"},
			},
			ResponseType: reflect.TypeFor[controlwire.CanvasGroupResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				req := controlwire.CanvasGroupCreateRequest{
					ProjectID: inv.String("project"),
					NodeIDs:   inv.StringSlice("nodes"),
					Name:      inv.String("name"),
					Color:     inv.String("color"),
				}
				var result controlwire.CanvasGroupResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpCanvasGroupCreate, req, &result, canvasRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return result, warnings, nil
			},
		},
		{
			Path:    []string{"canvas", "group", "update"},
			Summary: "Atomically rename, recolor, or update members of a canvas group",
			Args: []ArgSpec{
				{Name: "group_id", Description: "Canvas group ID", Required: true},
			},
			Flags: []FlagSpec{
				{Name: "project", ValueName: "id", Kind: FlagString, Description: "Optional project ID check"},
				{Name: "name", ValueName: "name", Kind: FlagString, Description: "New group name"},
				{Name: "color", ValueName: "color", Kind: FlagString, Description: "New color (neutral|slate|amber|sage|rose|violet)"},
				{Name: "add-nodes", ValueName: "id1,id2", Kind: FlagStringSlice, Description: "Node IDs to add to the group"},
				{Name: "remove-nodes", ValueName: "id1,id2", Kind: FlagStringSlice, Description: "Node IDs to remove from the group"},
			},
			ResponseType: reflect.TypeFor[controlwire.CanvasGroupResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				req := controlwire.CanvasGroupUpdateRequest{
					ProjectID:     inv.String("project"),
					GroupID:       inv.Args[0],
					HasName:       inv.HasFlag("name"),
					Name:          inv.String("name"),
					HasColor:      inv.HasFlag("color"),
					Color:         inv.String("color"),
					AddNodeIDs:    inv.StringSlice("add-nodes"),
					RemoveNodeIDs: inv.StringSlice("remove-nodes"),
				}
				var result controlwire.CanvasGroupResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpCanvasGroupUpdate, req, &result, canvasRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return result, warnings, nil
			},
		},
		{
			Path:    []string{"canvas", "group", "ungroup"},
			Summary: "Dissolve a canvas group and release its member nodes",
			Args: []ArgSpec{
				{Name: "group_id", Description: "Canvas group ID", Required: true},
			},
			Flags: []FlagSpec{
				{Name: "project", ValueName: "id", Kind: FlagString, Description: "Optional project ID check"},
			},
			ResponseType: reflect.TypeFor[controlwire.CanvasGroupUngroupResult](),
			Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
				req := controlwire.CanvasGroupUngroupRequest{
					ProjectID: inv.String("project"),
					GroupID:   inv.Args[0],
				}
				var result controlwire.CanvasGroupUngroupResult
				warnings, err := inv.Client.Call(ctx, controlwire.OpCanvasGroupUngroup, req, &result, canvasRequestTimeout)
				if err != nil {
					return nil, nil, err
				}
				return result, warnings, nil
			},
		},
	}
}
