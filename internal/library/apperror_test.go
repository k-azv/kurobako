package library_test

import (
	"errors"
	"testing"

	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestLibraryErrorContracts(t *testing.T) {
	t.Parallel()
	f := openLibraryFixture(t)

	_, err := f.service.ListLibrary(f.ctx, library.ScopeProject, "")
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "project_id_required" {
		t.Fatalf("missing project id err = %v", err)
	}

	_, err = f.service.CreateFolder(f.ctx, library.CreateFolderInput{Scope: library.ScopeGlobal, ProjectID: "project", Name: "越界"})
	if !errors.Is(err, library.ErrScopeMismatch) {
		t.Fatalf("scope mismatch err = %v, want ErrScopeMismatch", err)
	}
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "library_scope_mismatch" {
		t.Fatalf("scope mismatch code err = %v", err)
	}

	_, err = f.service.CreateFolder(f.ctx, library.CreateFolderInput{Scope: library.ScopeGlobal, Name: "  "})
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "name_required" {
		t.Fatalf("blank name err = %v", err)
	}

	_, err = f.service.RenameFolder(f.ctx, "missing-folder", "名称")
	if !errors.Is(err, library.ErrFolderNotFound) {
		t.Fatalf("missing folder err = %v, want ErrFolderNotFound", err)
	}
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "folder_not_found" {
		t.Fatalf("missing folder code err = %v", err)
	}

	_, err = f.service.GetSavedPrompt(f.ctx, "missing-prompt")
	if !errors.Is(err, library.ErrPromptNotFound) {
		t.Fatalf("missing prompt err = %v, want ErrPromptNotFound", err)
	}
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "saved_prompt_not_found" {
		t.Fatalf("missing prompt code err = %v", err)
	}

	_, err = f.service.GetDesignSheet(f.ctx, "missing-sheet")
	if !errors.Is(err, library.ErrDesignSheetNotFound) {
		t.Fatalf("missing design sheet err = %v, want ErrDesignSheetNotFound", err)
	}
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "design_sheet_not_found" {
		t.Fatalf("missing design sheet code err = %v", err)
	}

	_, err = f.service.CreateDesignSheet(f.ctx, library.CreateDesignSheetInput{
		Scope: library.ScopeGlobal, Name: "空", Description: "  ",
	})
	if !errors.Is(err, library.ErrDesignSheetEmpty) {
		t.Fatalf("empty design sheet err = %v, want ErrDesignSheetEmpty", err)
	}
	if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "design_sheet_empty" {
		t.Fatalf("empty design sheet code err = %v", err)
	}
}
