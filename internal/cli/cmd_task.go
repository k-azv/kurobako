package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/signal"
	"reflect"
	"strings"
	"time"

	"github.com/k-azv/kurobako/internal/controlwire"
)

const (
	defaultTaskRequestTimeout = 30 * time.Second
	defaultWaitTimeout        = 600 * time.Second
	defaultWaitTimeoutStr     = "600s"
	waitReadTimeoutPadding    = 15 * time.Second
	interruptSnapshotTimeout  = 500 * time.Millisecond
)

var validTaskStatuses = []string{
	"pending", "submitting", "queued", "running", "archiving",
	"uncertain", "succeeded", "failed", "cancelled", "abandoned",
}

func taskCommands() []*CommandSpec {
	return []*CommandSpec{
		taskListCommand(),
		taskGetCommand(),
		taskWaitCommand(),
		taskCancelCommand(),
		taskAbandonCommand(),
	}
}

func taskListCommand() *CommandSpec {
	return &CommandSpec{
		Path:    []string{"task", "list"},
		Summary: "List tasks ordered by creation time descending",
		Flags: append([]FlagSpec{
			{Name: "project", ValueName: "id", Kind: FlagString, Description: "Filter by project ID"},
			{Name: "node", ValueName: "id", Kind: FlagString, Description: "Filter by node ID"},
			{Name: "status", ValueName: "status", Kind: FlagString, Enum: validTaskStatuses, Description: "Filter by task status"},
		}, paginationFlags()...),
		ResponseType: reflect.TypeFor[controlwire.TaskListResult](),
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			limit, offset, err := parsePaginationFlags(inv)
			if err != nil {
				return nil, nil, err
			}
			var result controlwire.TaskListResult
			warnings, err := inv.Client.Call(ctx, controlwire.OpTaskList, controlwire.TaskListRequest{
				ProjectID: inv.String("project"),
				NodeID:    inv.String("node"),
				Status:    inv.String("status"),
				Limit:     limit,
				Offset:    offset,
			}, &result, defaultTaskRequestTimeout)
			if err != nil {
				return nil, nil, err
			}
			return result, warnings, nil
		},
	}
}

func taskGetCommand() *CommandSpec {
	return &CommandSpec{
		Path:    []string{"task", "get"},
		Summary: "Get task detail and inline deliverables",
		Args: []ArgSpec{
			{Name: "task_id", Description: "Task ID", Required: true},
		},
		Flags: []FlagSpec{
			{Name: "refresh", Kind: FlagBool, Description: "Trigger a read-only remote refresh before returning"},
		},
		ResponseType: reflect.TypeFor[controlwire.TaskDetail](),
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			var result controlwire.TaskDetail
			warnings, err := inv.Client.Call(ctx, controlwire.OpTaskGet, controlwire.TaskGetRequest{
				TaskID:  inv.Args[0],
				Refresh: inv.Bool("refresh"),
			}, &result, defaultTaskRequestTimeout)
			if err != nil {
				return nil, nil, err
			}
			return result, warnings, nil
		},
	}
}

func taskWaitCommand() *CommandSpec {
	return &CommandSpec{
		Path:    []string{"task", "wait"},
		Summary: "Wait for tasks to converge without cancelling on timeout or interrupt",
		Args: []ArgSpec{
			{Name: "task_id", Description: "Task ID(s) to wait for", Required: true, Variadic: true},
		},
		Flags: []FlagSpec{
			{Name: "timeout", ValueName: "duration", Kind: FlagString, Default: defaultWaitTimeoutStr, Description: "Wait timeout (must be > 0, default 600s)"},
		},
		ResponseType: reflect.TypeFor[controlwire.TaskWaitResult](),
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			timeout, err := parseWaitTimeout(inv)
			if err != nil {
				return nil, nil, err
			}
			return waitForTasks(ctx, inv, inv.Args, timeout)
		},
	}
}

func taskCancelCommand() *CommandSpec {
	return &CommandSpec{
		Path:    []string{"task", "cancel"},
		Summary: "Cancel pending, streaming text, or cancelable remote tasks",
		Args: []ArgSpec{
			{Name: "task_id", Description: "Task ID(s) to cancel", Required: true, Variadic: true},
		},
		ResponseType: reflect.TypeFor[controlwire.TaskCancelResult](),
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			var result controlwire.TaskCancelResult
			warnings, err := inv.Client.Call(ctx, controlwire.OpTaskCancel, controlwire.TaskControlRequest{
				TaskIDs: dedupeStrings(inv.Args),
			}, &result, defaultTaskRequestTimeout)
			if err != nil {
				return nil, nil, err
			}
			return result, warnings, nil
		},
	}
}

func taskAbandonCommand() *CommandSpec {
	return &CommandSpec{
		Path:    []string{"task", "abandon"},
		Summary: "Stop local tracking for eligible tasks without sending remote requests",
		Args: []ArgSpec{
			{Name: "task_id", Description: "Task ID(s) to abandon", Required: true, Variadic: true},
		},
		ResponseType: reflect.TypeFor[controlwire.TaskAbandonResult](),
		Run: func(ctx context.Context, inv *Invocation) (any, []string, error) {
			var result controlwire.TaskAbandonResult
			warnings, err := inv.Client.Call(ctx, controlwire.OpTaskAbandon, controlwire.TaskControlRequest{
				TaskIDs: dedupeStrings(inv.Args),
			}, &result, defaultTaskRequestTimeout)
			if err != nil {
				return nil, nil, err
			}
			return result, warnings, nil
		},
	}
}

func parseWaitTimeout(inv *Invocation) (time.Duration, error) {
	if !inv.HasFlag("timeout") {
		return defaultWaitTimeout, nil
	}
	raw := strings.TrimSpace(inv.String("timeout"))
	d, err := time.ParseDuration(raw)
	if err != nil {
		return 0, invalidArgsError(fmt.Sprintf("Flag --timeout has invalid duration %q.", raw), "")
	}
	if d <= 0 {
		return 0, invalidArgsError("Flag --timeout must be greater than zero.", "")
	}
	return d, nil
}

func waitForTasks(
	ctx context.Context,
	inv *Invocation,
	rawIDs []string,
	timeout time.Duration,
) (controlwire.TaskWaitResult, []string, error) {
	taskIDs := dedupeStrings(rawIDs)
	if len(taskIDs) == 0 {
		return controlwire.TaskWaitResult{}, nil, invalidArgsError("At least one task_id is required.", "")
	}
	waitCtx, stop := signal.NotifyContext(ctx, waitInterruptSignals()...)
	defer stop()

	timeoutMS := max(int64(1), int64((timeout+time.Millisecond-1)/time.Millisecond))
	var result controlwire.TaskWaitResult
	warnings, err := inv.Client.Call(
		waitCtx,
		controlwire.OpTaskWait,
		controlwire.TaskWaitRequest{TaskIDs: taskIDs, TimeoutMS: timeoutMS},
		&result,
		timeout+waitReadTimeoutPadding,
	)
	if err == nil {
		return result, warnings, nil
	}
	var cliErr *APIError
	if errors.As(err, &cliErr) && len(cliErr.Data) == 0 {
		switch cliErr.Payload.Code {
		case controlwire.CodeInterrupted:
			fetched, unavailableIDs := fetchInterruptSnapshot(inv.Client, taskIDs)
			if len(fetched) > 0 {
				snap := controlwire.SummarizeWaitTasks(fetched, false, 0)
				if len(unavailableIDs) > 0 {
					snap.Completed = false
					setErrorParam(cliErr, "unavailable_task_ids", strings.Join(unavailableIDs, ","))
				}
				if encoded, marshalErr := json.Marshal(snap); marshalErr == nil {
					cliErr.Data = encoded
				}
			} else {
				setSnapshotUnavailableParams(cliErr, taskIDs)
			}
		case controlwire.CodeDesktopShuttingDown:
			setSnapshotUnavailableParams(cliErr, taskIDs)
		}
	}
	return controlwire.TaskWaitResult{}, nil, err
}

func fetchInterruptSnapshot(client *Client, taskIDs []string) ([]controlwire.TaskDetail, []string) {
	snapCtx, cancel := context.WithTimeout(context.Background(), interruptSnapshotTimeout)
	defer cancel()
	var fetched []controlwire.TaskDetail
	var unavailableIDs []string
	for _, id := range taskIDs {
		var detail controlwire.TaskDetail
		if _, err := client.Call(snapCtx, controlwire.OpTaskGet, controlwire.TaskGetRequest{TaskID: id}, &detail, interruptSnapshotTimeout); err == nil && detail.ID != "" {
			fetched = append(fetched, detail)
			continue
		}
		unavailableIDs = append(unavailableIDs, id)
	}
	return fetched, unavailableIDs
}

func setErrorParam(cliErr *APIError, key, value string) {
	if cliErr.Payload.Params == nil {
		cliErr.Payload.Params = make(map[string]string)
	}
	cliErr.Payload.Params[key] = value
}

func setSnapshotUnavailableParams(cliErr *APIError, taskIDs []string) {
	setErrorParam(cliErr, "task_ids", strings.Join(taskIDs, ","))
	setErrorParam(cliErr, "snapshot_unavailable", "true")
}
