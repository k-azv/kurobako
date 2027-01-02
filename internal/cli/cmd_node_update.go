package cli

import (
	"context"
	"reflect"
	"strconv"
	"strings"

	"github.com/k-azv/kurobako/internal/controlwire"
)

func parseOptionalFloatFlag(inv *Invocation, name string) (*float64, error) {
	if !inv.HasFlag(name) {
		return nil, nil
	}
	vals := inv.Flags[name]
	v, err := strconv.ParseFloat(vals[len(vals)-1], 64)
	if err != nil {
		return nil, invalidArgsError("Flag --"+name+" must be a numeric value.", "")
	}
	return &v, nil
}

func parseOptionalStringPtrFlag(inv *Invocation, name string) *string {
	if !inv.HasFlag(name) {
		return nil
	}
	v := inv.String(name)
	return &v
}

func parseParamFlags(inv *Invocation) (map[string]string, error) {
	rawVals := inv.Flags["param"]
	if len(rawVals) == 0 {
		return nil, nil
	}
	params := make(map[string]string, len(rawVals))
	for _, raw := range rawVals {
		key, val, ok := strings.Cut(raw, "=")
		if !ok || strings.TrimSpace(key) == "" {
			return nil, invalidArgsError("Flag --param must use key=value syntax.", "Example: --param style=cinematic")
		}
		params[key] = val
	}
	return params, nil
}

func nodeUpdateCommand() *CommandSpec {
	return &CommandSpec{
		Path:    []string{"node", "update"},
		Summary: "Atomically update node attributes, layout, content, and generation config in one transaction",
		Args: []ArgSpec{
			{Name: "node_id", Description: "Target node ID", Required: true},
		},
		Flags: []FlagSpec{
			{Name: "name", ValueName: "name", Kind: FlagString, Description: "[attr] New node name (empty resets to auto name)"},
			{Name: "type", ValueName: "kind", Kind: FlagString, Enum: []string{"text", "image", "video", "audio"}, Description: "[attr] Change type on an unlocked empty node"},
			{Name: "x", ValueName: "float", Kind: FlagFloat, Description: "[layout] Explicit canvas X position"},
			{Name: "y", ValueName: "float", Kind: FlagFloat, Description: "[layout] Explicit canvas Y position"},
			{Name: "width", ValueName: "float", Kind: FlagFloat, Description: "[layout] Explicit canvas width"},
			{Name: "height", ValueName: "float", Kind: FlagFloat, Description: "[layout] Explicit canvas height"},
			{Name: "text", ValueName: "body", Kind: FlagString, Description: "[content] Replace text node body"},
			{Name: "file", ValueName: "path", Kind: FlagString, Path: true, Description: "[content] Replace media content from a local file (resolved relative to CLI CWD)"},
			{Name: "asset", ValueName: "id", Kind: FlagString, Description: "[content] Replace media content from an existing project asset ID"},
			{Name: "revision", ValueName: "n", Kind: FlagInt, Description: "[config] Optional expected config revision (conflict returns exit 5)"},
			{Name: "saved-prompt", ValueName: "id", Kind: FlagString, Description: "[config] Apply a saved prompt recipe as base config"},
			{Name: "provider", ValueName: "id", Kind: FlagString, Description: "[config] Provider ID"},
			{Name: "model", ValueName: "id", Kind: FlagString, Description: "[config] Model ID"},
			{Name: "mode", ValueName: "input_mode", Kind: FlagString, Description: "[config] Input mode ID"},
			{Name: "prompt", ValueName: "text", Kind: FlagString, Description: `[config] Prompt using @{<slot_id>} inline refs and \@{ literal escape`},
			{Name: "param", ValueName: "key=value", Kind: FlagString, Description: "[config] Set parameter value (repeatable)"},
			{Name: "delete-param", ValueName: "key1,key2", Kind: FlagStringSlice, Description: "[config] Delete parameter key(s) (comma-separated or repeatable)"},
			{Name: "count", ValueName: "n", Kind: FlagInt, Description: "[config] Candidate count"},
		},
		ResponseType: reflect.TypeFor[controlwire.NodeGetResult](),
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			contentCount := 0
			for _, name := range []string{"text", "file", "asset"} {
				if inv.HasFlag(name) {
					contentCount++
				}
			}
			if contentCount > 1 {
				return nil, nil, invalidArgsError(
					"Specify at most one content flag: --text, --file, or --asset.",
					usageHint(inv.Command),
				)
			}
			x, err := parseOptionalFloatFlag(inv, "x")
			if err != nil {
				return nil, nil, err
			}
			y, err := parseOptionalFloatFlag(inv, "y")
			if err != nil {
				return nil, nil, err
			}
			width, err := parseOptionalFloatFlag(inv, "width")
			if err != nil {
				return nil, nil, err
			}
			height, err := parseOptionalFloatFlag(inv, "height")
			if err != nil {
				return nil, nil, err
			}
			rev, err := parseOptionalRevisionFlag(inv)
			if err != nil {
				return nil, nil, err
			}
			var countPtr *int
			if inv.HasFlag("count") {
				vals := inv.Flags["count"]
				v, convErr := strconv.Atoi(vals[len(vals)-1])
				if convErr != nil || v < 1 {
					return nil, nil, invalidArgsError("Flag --count must be a positive integer.", "")
				}
				countPtr = &v
			}
			params, err := parseParamFlags(inv)
			if err != nil {
				return nil, nil, err
			}

			req := controlwire.NodeUpdateRequest{
				NodeID:           inv.Args[0],
				HasName:          inv.HasFlag("name"),
				Name:             inv.String("name"),
				Type:             inv.String("type"),
				X:                x,
				Y:                y,
				Width:            width,
				Height:           height,
				HasText:          inv.HasFlag("text"),
				Text:             inv.String("text"),
				FilePath:         inv.String("file"),
				AssetID:          inv.String("asset"),
				SavedPromptID:    inv.String("saved-prompt"),
				ProviderID:       parseOptionalStringPtrFlag(inv, "provider"),
				ModelID:          parseOptionalStringPtrFlag(inv, "model"),
				InputMode:        parseOptionalStringPtrFlag(inv, "mode"),
				CandidateCount:   countPtr,
				HasPrompt:        inv.HasFlag("prompt"),
				Prompt:           inv.String("prompt"),
				Params:           params,
				DeleteParamKeys:  inv.StringSlice("delete-param"),
				ExpectedRevision: rev,
			}
			var result controlwire.NodeGetResult
			warnings, err := inv.Client.Call(ctx, controlwire.OpNodeUpdate, req, &result, nodeRequestTimeout)
			if err != nil {
				return nil, nil, err
			}
			return result, warnings, nil
		},
	}
}
