package cli

import (
	"context"
	"reflect"
	"time"

	"github.com/k-azv/kurobako/internal/controlwire"
)

const statusRequestTimeout = 5 * time.Second

func statusCommand() *CommandSpec {
	return &CommandSpec{
		Path:         []string{"status"},
		Summary:      "Check desktop control channel status and active workspace",
		ResponseType: reflect.TypeFor[controlwire.StatusResult](),
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			var result controlwire.StatusResult
			warnings, err := inv.Client.Call(ctx, controlwire.OpStatus, controlwire.StatusRequest{}, &result, statusRequestTimeout)
			if err != nil {
				return nil, nil, err
			}
			return result, warnings, nil
		},
	}
}
