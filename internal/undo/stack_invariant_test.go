package undo

import (
	"context"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
)

type nilInverseCommand struct{}

func (nilInverseCommand) kind() string { return "probe" }

func (nilInverseCommand) apply(context.Context, *Service) (applyOutcome, error) {
	return applyOutcome{applied: true}, nil
}

func TestSettlementRejectsAppliedCommandWithoutInverse(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		redo bool
	}{
		{name: "undo"},
		{name: "redo", redo: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			stack := &projectStack{}
			entry := stackEntry{id: "cmd-1", cmd: nilInverseCommand{}}
			if tc.redo {
				stack.redoEntries = []stackEntry{entry}
			} else {
				stack.entries = []stackEntry{entry}
			}
			service := &Service{
				stacks:   map[string]*projectStack{"project-1": stack},
				maxDepth: DefaultMaxDepth,
			}
			var (
				result UndoResult
				err    error
			)
			if tc.redo {
				result, err = service.Redo(context.Background(), "project-1")
			} else {
				result, err = service.Undo(context.Background(), "project-1")
			}
			appErr, ok := platform.AsAppError(err)
			if !ok || appErr.Code != platform.CodeInternalError || result.Applied {
				t.Fatalf("%s outcome = %#v err=%v, want internal_error", tc.name, result, err)
			}
			if len(stack.entries) != 0 || len(stack.redoEntries) != 0 {
				t.Fatalf("%s stacks after failure = entries=%d redo=%d, want both empty", tc.name, len(stack.entries), len(stack.redoEntries))
			}
			if result.State.CanUndo || result.State.CanRedo || result.State.Depth != 0 || result.State.RedoDepth != 0 {
				t.Fatalf("%s state = %#v, want empty", tc.name, result.State)
			}
		})
	}
}
