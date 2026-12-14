package undo_test

import (
	"context"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/undo"
)

func TestUndoRequestErrorCodes(t *testing.T) {
	t.Parallel()
	service := undo.New(nil, nil, nil, nil, nil)
	ctx := context.Background()

	for _, tc := range []struct {
		name     string
		call     func() error
		wantCode string
	}{
		{"state missing project", func() error { _, err := service.State(ctx, ""); return err }, "project_id_required"},
		{"clear missing project", func() error { return service.ClearProject(ctx, "") }, "project_id_required"},
		{"undo missing project", func() error { _, err := service.Undo(ctx, ""); return err }, "project_id_required"},
		{"undo config missing node", func() error { _, err := service.UndoNodeConfig(ctx, "p", ""); return err }, "node_id_required"},
		{"undo command missing project", func() error {
			_, err := service.UndoCommand(ctx, "", undo.ScopeCanvas, "", "cmd")
			return err
		}, "project_id_required"},
		{"undo command missing id", func() error {
			_, err := service.UndoCommand(ctx, "p", undo.ScopeCanvas, "", "")
			return err
		}, "undo_command_id_required"},
		{"undo command invalid scope", func() error {
			_, err := service.UndoCommand(ctx, "p", "bad", "", "cmd")
			return err
		}, "undo_invalid_scope"},
		{"undo command config missing node", func() error {
			_, err := service.UndoCommand(ctx, "p", undo.ScopeConfig, "", "cmd")
			return err
		}, "node_id_required"},
	} {
		err := tc.call()
		appErr, ok := platform.AsAppError(err)
		if err == nil || !ok || appErr.Code != tc.wantCode {
			t.Fatalf("%s err = %v, want code %q", tc.name, err, tc.wantCode)
		}
	}
}
