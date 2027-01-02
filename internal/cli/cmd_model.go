package cli

import (
	"context"
	"reflect"
	"time"

	"github.com/k-azv/kurobako/internal/controlwire"
)

const modelRequestTimeout = 30 * time.Second

func modelCommands() []*CommandSpec {
	return []*CommandSpec{
		modelListCommand(),
		modelGetCommand(),
	}
}

func modelListCommand() *CommandSpec {
	return &CommandSpec{
		Path:    []string{"model", "list"},
		Summary: "List configured and enabled models available for generation",
		Flags: []FlagSpec{
			{Name: "kind", ValueName: "kind", Kind: FlagString, Description: "Filter by node kind", Enum: []string{"text", "image", "video", "audio"}},
			{Name: "provider", ValueName: "provider_id", Kind: FlagString, Description: "Filter by provider ID"},
		},
		ResponseType: reflect.TypeFor[controlwire.ModelListResult](),
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			var result controlwire.ModelListResult
			warnings, err := inv.Client.Call(ctx, controlwire.OpModelList, controlwire.ModelListRequest{
				Kind:       inv.String("kind"),
				ProviderID: inv.String("provider"),
			}, &result, modelRequestTimeout)
			if err != nil {
				return nil, nil, err
			}
			return result, warnings, nil
		},
	}
}

func modelGetCommand() *CommandSpec {
	return &CommandSpec{
		Path:    []string{"model", "get"},
		Summary: "Inspect static parameter schema and optionally lazy-load dynamic options for a model",
		Flags: []FlagSpec{
			{Name: "provider", ValueName: "provider_id", Kind: FlagString, Description: "Provider ID", Required: true},
			{Name: "model", ValueName: "model_id", Kind: FlagString, Description: "Model ID", Required: true},
			{Name: "mode", ValueName: "input_mode", Kind: FlagString, Description: "Evaluate overrides and constraints for a specific input mode"},
			{Name: "options", ValueName: "param_key", Kind: FlagString, Description: "Lazy-load dynamic options for the given parameter key"},
			{Name: "refresh", Kind: FlagBool, Description: "Refresh dynamic options from remote provider (requires --options)"},
			{Name: "search", ValueName: "query", Kind: FlagString, Description: "Filter dynamic options before truncation (requires --options)"},
			{Name: "all-options", Kind: FlagBool, Description: "Return all options instead of truncating at 20 items"},
		},
		ResponseType: reflect.TypeFor[controlwire.ModelDetail](),
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			optionsKey := inv.String("options")
			if optionsKey == "" && (inv.Bool("refresh") || inv.String("search") != "") {
				return nil, nil, invalidArgsError("Flags --refresh and --search require --options <param_key>.", "")
			}
			var result controlwire.ModelDetail
			warnings, err := inv.Client.Call(ctx, controlwire.OpModelGet, controlwire.ModelGetRequest{
				ProviderID: inv.String("provider"),
				ModelID:    inv.String("model"),
				Mode:       inv.String("mode"),
				OptionsKey: optionsKey,
				Refresh:    inv.Bool("refresh"),
				Search:     inv.String("search"),
				AllOptions: inv.Bool("all-options"),
			}, &result, modelRequestTimeout)
			if err != nil {
				return nil, nil, err
			}
			return result, warnings, nil
		},
	}
}
