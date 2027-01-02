package cli

import (
	"context"
	"errors"
	"os/signal"
	"reflect"

	"github.com/k-azv/kurobako/internal/controlwire"
)

func nodeSubmitCommand() *CommandSpec {
	return &CommandSpec{
		Path:    []string{"node", "submit"},
		Summary: "Submit generation for a node and return all created task IDs",
		Args: []ArgSpec{
			{Name: "node_id", Description: "Target node ID", Required: true},
		},
		Flags: []FlagSpec{
			{Name: "wait", Kind: FlagBool, Description: "Wait for all newly created tasks to converge"},
			{Name: "timeout", ValueName: "duration", Kind: FlagString, Default: defaultWaitTimeoutStr, Description: "Wait timeout (must be > 0, default 600s)"},
		},
		ResponseType: reflect.TypeFor[controlwire.NodeSubmitResult](),
		ResponseVariants: []ResponseVariant{
			{When: "--wait", Type: reflect.TypeFor[controlwire.TaskWaitResult]()},
		},
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			wait := inv.Bool("wait")
			timeout, err := parseWaitTimeout(inv)
			if (wait || inv.HasFlag("timeout")) && err != nil {
				return nil, nil, err
			}
			callCtx := ctx
			if wait {
				var stop context.CancelFunc
				callCtx, stop = signal.NotifyContext(ctx, waitInterruptSignals()...)
				defer stop()
			}
			nodeID := inv.Args[0]
			var submitted controlwire.NodeSubmitResult
			warnings, err := inv.Client.Call(
				callCtx,
				controlwire.OpNodeSubmit,
				controlwire.NodeSubmitRequest{NodeID: nodeID},
				&submitted,
				defaultTaskRequestTimeout,
			)
			if err != nil {
				var cliErr *APIError
				if errors.As(err, &cliErr) && cliErr.Payload.Code == controlwire.CodeInterrupted {
					apiErr, _ := controlwire.ResolveError(
						controlwire.CodeInterrupted,
						map[string]string{"phase": "submit", "node_id": nodeID},
						nil,
						"Command interrupted during submit before task IDs were returned; submission outcome is unknown.",
						"",
					)
					cliErr.Payload = apiErr
					cliErr.Data = nil
				}
				return nil, nil, err
			}
			if !wait {
				return submitted, warnings, nil
			}
			taskIDs := make([]string, 0, len(submitted.Tasks))
			for _, task := range submitted.Tasks {
				taskIDs = append(taskIDs, task.ID)
			}
			result, waitWarnings, err := waitForTasks(callCtx, inv, taskIDs, timeout)
			if err != nil {
				return nil, nil, err
			}
			return result, append(warnings, waitWarnings...), nil
		},
	}
}
