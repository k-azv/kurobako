package project_test

import (
	"bytes"
	"errors"
	"math"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
)

func TestProjectErrorContracts(t *testing.T) {
	t.Parallel()
	f := newProjectFixture(t)

	_, err := f.projects.CreateProject(f.ctx, "   ")
	if !errors.Is(err, project.ErrInvalidName) {
		t.Fatalf("blank name err = %v, want ErrInvalidName", err)
	}
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "name_required" {
		t.Fatalf("blank name code err = %v", err)
	}

	_, err = f.projects.GetProject(f.ctx, "missing")
	if !errors.Is(err, project.ErrProjectNotFound) {
		t.Fatalf("missing project err = %v, want ErrProjectNotFound", err)
	}
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "project_not_found" {
		t.Fatalf("missing project code err = %v", err)
	}

	created, err := f.projects.CreateProject(f.ctx, "错误契约")
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.projects.UpdateViewport(f.ctx, created.ID, project.Viewport{Zoom: 0})
	if !errors.Is(err, project.ErrInvalidViewport) {
		t.Fatalf("invalid viewport err = %v, want ErrInvalidViewport", err)
	}
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "invalid_viewport" {
		t.Fatalf("invalid viewport code err = %v", err)
	}

	_, err = f.projects.CreateCanvasNodeFromMediaReader(f.ctx, created.ID, "x.png", "image/png", bytes.NewReader(nil), math.NaN(), 0)
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "invalid_canvas_position" {
		t.Fatalf("invalid canvas position err = %v", err)
	}
}
