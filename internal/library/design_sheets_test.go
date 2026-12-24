package library_test

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func insertProjectRow(t *testing.T, f *libraryFixture, projectID string, updatedAt int64) {
	t.Helper()
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO projects(id,name,viewport_x,viewport_y,viewport_zoom,created_at,updated_at) VALUES(?,?,0,0,1,?,?)`,
		Args: []any{projectID, projectID, updatedAt, updatedAt},
	}}); err != nil {
		t.Fatal(err)
	}
}

func projectUpdatedAt(t *testing.T, f *libraryFixture, projectID string) int64 {
	t.Helper()
	rows, err := f.store.Query(f.ctx, `SELECT updated_at FROM projects WHERE id=?`, projectID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		t.Fatalf("expected 1 project updated_at row for %s, got %#v", projectID, rows.Values)
	}
	updatedAt, ok := rows.Values[0][0].(int64)
	if !ok {
		t.Fatalf("updated_at has type %T", rows.Values[0][0])
	}
	return updatedAt
}

func insertMediaBlob(t *testing.T, f *libraryFixture, blobID, kind, relPath string) string {
	t.Helper()
	fullPath := filepath.Join(f.media.Root(), filepath.FromSlash(relPath))
	if err := os.MkdirAll(filepath.Dir(fullPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fullPath, []byte("media-bytes-"+blobID), 0o644); err != nil {
		t.Fatal(err)
	}
	mimeType := "video/mp4"
	width, height, durationMS, fps := int64(16), int64(9), int64(1000), float64(24)
	if kind == "audio" {
		mimeType = "audio/wav"
		width, height, fps = 0, 0, 0
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
		SQL:  `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at) VALUES(?,?,?,?,?,?,?,?,?,1)`,
		Args: []any{blobID, kind, mimeType, relPath, int64(len("media-bytes-" + blobID)), width, height, durationMS, fps},
	}}); err != nil {
		t.Fatal(err)
	}
	return fullPath
}

func TestDesignSheetCRUDValidationAndSources(t *testing.T) {
	t.Parallel()
	f := openLibraryFixture(t)
	insertProjectRow(t, f, "project", 10)
	insertProjectRow(t, f, "other-project", 20)

	projFolder, err := f.service.CreateFolder(f.ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: "project", Name: "角色设定",
	})
	if err != nil {
		t.Fatal(err)
	}
	globFolder, err := f.service.CreateFolder(f.ctx, library.CreateFolderInput{
		Scope: library.ScopeGlobal, Name: "通用设定",
	})
	if err != nil {
		t.Fatal(err)
	}

	projImg := f.projectImage(t, "project", "front.png")
	libImg, err := f.service.ImportMediaFile(f.ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, FolderID: globFolder.ID,
		SourcePath: testkit.WritePNG(t, "", "side.png", 6, 4), Name: "侧视图",
	})
	if err != nil {
		t.Fatal(err)
	}
	libText, err := f.service.SaveTextToLibrary(f.ctx, library.SaveTextToLibraryInput{
		Scope: library.ScopeGlobal, Name: "纯文本", TextBody: "不能作为设定卡媒体",
	})
	if err != nil {
		t.Fatal(err)
	}
	insertMediaBlob(t, f, "video-blob-1", "video", "design/walk.mp4")
	audioPath := filepath.Join(t.TempDir(), "voice.wav")
	if err := os.WriteFile(audioPath, testkit.MinimalWAV(), 0o644); err != nil {
		t.Fatal(err)
	}

	// 支持多模态 4 种来源混排，并按提交顺序从 0 连续编号
	sheet, err := f.service.CreateDesignSheet(f.ctx, library.CreateDesignSheetInput{
		Scope:       library.ScopeProject,
		ProjectID:   "project",
		FolderID:    projFolder.ID,
		Name:        "  林夏  ",
		Description: "  银发红瞳，深蓝水手服  ",
		Items: []library.DesignSheetItemInput{
			{ProjectAssetID: projImg.ID, Name: "正视图"},
			{LibraryItemID: libImg.ID},
			{BlobID: "video-blob-1", Kind: "video", Name: "步态参考"},
			{SourcePath: audioPath, Name: "声线参考"},
		},
	})
	if err != nil {
		t.Fatalf("CreateDesignSheet = %v", err)
	}
	if sheet.Name != "林夏" || sheet.Description != "银发红瞳，深蓝水手服" || sheet.FolderID != projFolder.ID {
		t.Fatalf("unexpected sheet header = %#v", sheet)
	}
	if len(sheet.Items) != 4 {
		t.Fatalf("len(items) = %d, want 4", len(sheet.Items))
	}
	wantKinds := []string{"image", "image", "video", "audio"}
	wantNames := []string{"正视图", "侧视图", "步态参考", "声线参考"}
	for index, item := range sheet.Items {
		if item.ItemIndex != index || item.Kind != wantKinds[index] || item.Name != wantNames[index] || item.Media == nil {
			t.Fatalf("item[%d] = %#v, want index=%d kind=%s name=%s with media", index, item, index, wantKinds[index], wantNames[index])
		}
	}

	// 允许纯文字设定卡（0 媒体 + 非空描述）与纯媒体设定卡（>=1 媒体 + 空描述）
	textOnly, err := f.service.CreateDesignSheet(f.ctx, library.CreateDesignSheetInput{
		Scope:       library.ScopeGlobal,
		FolderID:    globFolder.ID,
		Name:        "赛博雨夜",
		Description: "霓虹倒影与湿润沥青路面",
	})
	if err != nil || len(textOnly.Items) != 0 || textOnly.Description != "霓虹倒影与湿润沥青路面" {
		t.Fatalf("text-only design sheet = %#v, err=%v", textOnly, err)
	}
	mediaOnly, err := f.service.CreateDesignSheet(f.ctx, library.CreateDesignSheetInput{
		Scope: library.ScopeGlobal,
		Name:  "纯图设定",
		Items: []library.DesignSheetItemInput{{BlobID: projImg.BlobID}},
	})
	if err != nil || len(mediaOnly.Items) != 1 || mediaOnly.Description != "" {
		t.Fatalf("media-only design sheet = %#v, err=%v", mediaOnly, err)
	}

	// 列表读取：ListLibrary 仅含对应作用域，ListDesignSheets 合并本项目 + 全局
	projSnap, err := f.service.ListLibrary(f.ctx, library.ScopeProject, "project")
	if err != nil || len(projSnap.DesignSheets) != 1 || projSnap.DesignSheets[0].ID != sheet.ID {
		t.Fatalf("project snapshot design sheets = %#v, err=%v", projSnap.DesignSheets, err)
	}
	globalSnap, err := f.service.ListLibrary(f.ctx, library.ScopeGlobal, "")
	if err != nil || len(globalSnap.DesignSheets) != 2 {
		t.Fatalf("global snapshot design sheets = %#v, err=%v", globalSnap.DesignSheets, err)
	}
	merged, err := f.service.ListDesignSheets(f.ctx, "project")
	if err != nil || len(merged) != 3 {
		t.Fatalf("ListDesignSheets(project) = %#v, err=%v", merged, err)
	}
	otherMerged, err := f.service.ListDesignSheets(f.ctx, "other-project")
	if err != nil || len(otherMerged) != 2 {
		t.Fatalf("ListDesignSheets(other-project) = %#v, err=%v", otherMerged, err)
	}

	// 校验拦截：空名称、空壳（0 媒体 + 空白描述）、17 项超上限、类型不匹配、非媒体库项、跨作用域目录、无效本地文件不留孤儿
	sixteen := make([]library.DesignSheetItemInput, library.MaxDesignSheetItems)
	seventeen := make([]library.DesignSheetItemInput, library.MaxDesignSheetItems+1)
	for i := range seventeen {
		seventeen[i] = library.DesignSheetItemInput{BlobID: projImg.BlobID}
		if i < len(sixteen) {
			sixteen[i] = library.DesignSheetItemInput{BlobID: projImg.BlobID}
		}
	}
	if _, err := f.service.CreateDesignSheet(f.ctx, library.CreateDesignSheetInput{
		Scope: library.ScopeGlobal, Name: "刚好十六项", Items: sixteen,
	}); err != nil {
		t.Fatalf("16 items should succeed, got %v", err)
	}
	badLocal := filepath.Join(t.TempDir(), "broken.png")
	if err := os.WriteFile(badLocal, []byte("not-a-png"), 0o644); err != nil {
		t.Fatal(err)
	}
	validLocal := testkit.WritePNG(t, "", "rollback.png", 3, 3)
	beforeBlobs := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs")
	beforeSheets := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM library_design_sheets")
	beforeMediaEntries, err := os.ReadDir(f.media.Root())
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name     string
		in       library.CreateDesignSheetInput
		wantErr  error
		wantCode string
	}{
		{"blank_name", library.CreateDesignSheetInput{Scope: library.ScopeGlobal, Name: "  ", Description: "x"}, nil, "name_required"},
		{"empty_shell", library.CreateDesignSheetInput{Scope: library.ScopeGlobal, Name: "空壳", Description: " \n\t "}, library.ErrDesignSheetEmpty, "design_sheet_empty"},
		{"over_limit", library.CreateDesignSheetInput{Scope: library.ScopeGlobal, Name: "超限", Items: seventeen}, library.ErrDesignSheetLimitExceeded, "design_sheet_limit_exceeded"},
		{"kind_mismatch", library.CreateDesignSheetInput{Scope: library.ScopeGlobal, Name: "错型", Items: []library.DesignSheetItemInput{{BlobID: "video-blob-1", Kind: "image"}}}, nil, "media_type_mismatch"},
		{"library_text_item", library.CreateDesignSheetInput{Scope: library.ScopeGlobal, Name: "文本项", Items: []library.DesignSheetItemInput{{LibraryItemID: libText.ID}}}, nil, "library_non_media_item"},
		{"multiple_sources", library.CreateDesignSheetInput{Scope: library.ScopeGlobal, Name: "双源", Items: []library.DesignSheetItemInput{{BlobID: projImg.BlobID, LibraryItemID: libImg.ID}}}, nil, "invalid_design_sheet_item"},
		{"empty_source", library.CreateDesignSheetInput{Scope: library.ScopeGlobal, Name: "无源", Items: []library.DesignSheetItemInput{{Name: "orphan"}}}, nil, "invalid_design_sheet_item"},
		{"cross_scope_folder", library.CreateDesignSheetInput{Scope: library.ScopeProject, ProjectID: "project", FolderID: globFolder.ID, Name: "越界", Description: "desc"}, library.ErrScopeMismatch, "library_scope_mismatch"},
		{"missing_folder_rollback_local", library.CreateDesignSheetInput{Scope: library.ScopeProject, ProjectID: "project", FolderID: "missing", Name: "回滚", Items: []library.DesignSheetItemInput{{SourcePath: validLocal}}}, library.ErrFolderNotFound, "folder_not_found"},
		{"bad_local_file", library.CreateDesignSheetInput{Scope: library.ScopeGlobal, Name: "坏文件", Items: []library.DesignSheetItemInput{{SourcePath: badLocal}}}, nil, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := f.service.CreateDesignSheet(f.ctx, tc.in)
			if err == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
			if tc.wantErr != nil && !errors.Is(err, tc.wantErr) {
				t.Fatalf("err = %v, want %v", err, tc.wantErr)
			}
			if tc.wantCode != "" {
				appErr, ok := platform.AsAppError(err)
				if !ok || appErr.Code != tc.wantCode {
					t.Fatalf("err = %v, want code %q", err, tc.wantCode)
				}
			}
		})
	}
	if got := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM blobs"); got != beforeBlobs {
		t.Fatalf("blobs leaked on failed create: got %d, want %d", got, beforeBlobs)
	}
	if got := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM library_design_sheets"); got != beforeSheets {
		t.Fatalf("sheets leaked on failed create: got %d, want %d", got, beforeSheets)
	}
	afterMediaEntries, err := os.ReadDir(f.media.Root())
	if err != nil {
		t.Fatal(err)
	}
	if len(afterMediaEntries) != len(beforeMediaEntries) {
		t.Fatalf("media files leaked on failed create: got %d, want %d", len(afterMediaEntries), len(beforeMediaEntries))
	}
}

func TestDesignSheetAuthorizedReadsFoldersAndBlobLifecycle(t *testing.T) {
	t.Parallel()
	f := openLibraryFixture(t)
	insertProjectRow(t, f, "project", 100)
	insertProjectRow(t, f, "other-project", 200)
	rec := testkit.NewChangeRecorder(t, f.changes)

	folderA, err := f.service.CreateFolder(f.ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: "project", Name: "A"})
	if err != nil {
		t.Fatal(err)
	}
	folderB, err := f.service.CreateFolder(f.ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: "project", Name: "B"})
	if err != nil {
		t.Fatal(err)
	}
	globFolder, err := f.service.CreateFolder(f.ctx, library.CreateFolderInput{Scope: library.ScopeGlobal, Name: "G"})
	if err != nil {
		t.Fatal(err)
	}

	exclusivePath := testkit.WritePNG(t, "", "exclusive.png", 4, 4)
	sharedAsset := f.projectImage(t, "project", "shared.png")
	secondPath := testkit.WritePNG(t, "", "second.png", 5, 5)
	rec.Reset()

	projSheet, err := f.service.CreateDesignSheet(f.ctx, library.CreateDesignSheetInput{
		Scope:       library.ScopeProject,
		ProjectID:   "project",
		FolderID:    folderA.ID,
		Name:        "角色甲",
		Description: "初始描述",
		Items: []library.DesignSheetItemInput{
			{SourcePath: exclusivePath, Name: "独占图"},
			{ProjectAssetID: sharedAsset.ID, Name: "共享图"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	exclusiveBlobID := projSheet.Items[0].BlobID
	exclusiveBlob, err := f.assets.GetBlob(f.ctx, exclusiveBlobID)
	if err != nil {
		t.Fatal(err)
	}
	exclusiveDiskPath := filepath.Join(f.media.Root(), filepath.FromSlash(exclusiveBlob.RelativePath))
	if _, err := os.Stat(exclusiveDiskPath); err != nil {
		t.Fatalf("exclusive blob missing right after CreateDesignSheet: %v", err)
	}

	projTouchAfterCreate := projectUpdatedAt(t, f, "project")
	if projTouchAfterCreate <= 100 {
		t.Fatalf("project updated_at not bumped after CreateDesignSheet: %d", projTouchAfterCreate)
	}
	if got := projectUpdatedAt(t, f, "other-project"); got != 200 {
		t.Fatalf("other-project updated_at changed: %d", got)
	}

	globSheet, err := f.service.CreateDesignSheet(f.ctx, library.CreateDesignSheetInput{
		Scope:       library.ScopeGlobal,
		FolderID:    globFolder.ID,
		Name:        "全局角色",
		Description: "全局描述",
		Items:       []library.DesignSheetItemInput{{SourcePath: secondPath, Name: "全局图"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	secondBlobID := globSheet.Items[0].BlobID
	secondBlob, err := f.assets.GetBlob(f.ctx, secondBlobID)
	if err != nil {
		t.Fatal(err)
	}
	secondDiskPath := filepath.Join(f.media.Root(), filepath.FromSlash(secondBlob.RelativePath))
	if got := projectUpdatedAt(t, f, "project"); got != projTouchAfterCreate {
		t.Fatalf("global CreateDesignSheet bumped project updated_at: got %d, want %d", got, projTouchAfterCreate)
	}

	// 授权读取（单条与批量）
	if _, err := f.service.GetAuthorizedDesignSheet(f.ctx, projSheet.ID, "project"); err != nil {
		t.Fatalf("same project auth read failed: %v", err)
	}
	if _, err := f.service.GetAuthorizedDesignSheet(f.ctx, globSheet.ID, "other-project"); err != nil {
		t.Fatalf("global auth read failed: %v", err)
	}
	if _, err := f.service.GetAuthorizedDesignSheet(f.ctx, projSheet.ID, "other-project"); !errors.Is(err, library.ErrScopeMismatch) {
		t.Fatalf("cross project auth read = %v, want ErrScopeMismatch", err)
	}
	if _, err := f.service.GetAuthorizedDesignSheet(f.ctx, "missing", "project"); !errors.Is(err, library.ErrDesignSheetNotFound) {
		t.Fatalf("missing auth read = %v, want ErrDesignSheetNotFound", err)
	}
	batch, err := f.service.GetAuthorizedDesignSheets(f.ctx, []string{projSheet.ID, globSheet.ID, "missing", projSheet.ID}, "other-project")
	if err != nil {
		t.Fatalf("GetAuthorizedDesignSheets = %v", err)
	}
	if len(batch) != 1 || batch[globSheet.ID].ID != globSheet.ID || len(batch[globSheet.ID].Items) != 1 || batch[globSheet.ID].Items[0].Media == nil {
		t.Fatalf("unexpected authorized batch = %#v", batch)
	}

	// 非空文件夹删除拦截
	if err := f.service.DeleteFolder(f.ctx, folderA.ID); !errors.Is(err, library.ErrFolderNotEmpty) {
		t.Fatalf("delete folder with design sheet = %v, want ErrFolderNotEmpty", err)
	}

	// 删除本项目素材不阻塞也不破坏设定卡底层媒体（ADR 0005）
	if err := f.assets.DeleteAsset(f.ctx, sharedAsset.ID); err != nil {
		t.Fatalf("delete project asset blocked by design sheet: %v", err)
	}
	if _, err := f.assets.GetBlob(f.ctx, sharedAsset.BlobID); err != nil {
		t.Fatalf("shared blob deleted while design sheet still holds it: %v", err)
	}

	// 重命名与移动目录
	renamed, err := f.service.RenameDesignSheet(f.ctx, projSheet.ID, "角色甲-新")
	if err != nil || renamed.Name != "角色甲-新" {
		t.Fatalf("RenameDesignSheet = %#v, err=%v", renamed, err)
	}
	moved, err := f.service.MoveDesignSheet(f.ctx, projSheet.ID, folderB.ID)
	if err != nil || moved.FolderID != folderB.ID {
		t.Fatalf("MoveDesignSheet = %#v, err=%v", moved, err)
	}
	if _, err := f.service.MoveDesignSheet(f.ctx, projSheet.ID, globFolder.ID); !errors.Is(err, library.ErrScopeMismatch) {
		t.Fatalf("cross-scope MoveDesignSheet = %v, want ErrScopeMismatch", err)
	}
	if err := f.service.DeleteFolder(f.ctx, folderA.ID); err != nil {
		t.Fatalf("delete emptied folderA failed: %v", err)
	}

	// 更新设定卡：移除独占媒体并调整顺序，提交后回收独占 Blob 且保留共享 Blob
	updated, err := f.service.UpdateDesignSheet(f.ctx, library.UpdateDesignSheetInput{
		ID:          projSheet.ID,
		Name:        "角色甲-定妆",
		Description: "更新后描述",
		Items: []library.DesignSheetItemInput{
			{BlobID: sharedAsset.BlobID, Name: "共享主图"},
		},
	})
	if err != nil {
		t.Fatalf("UpdateDesignSheet = %v", err)
	}
	if updated.Name != "角色甲-定妆" || updated.Description != "更新后描述" || len(updated.Items) != 1 || updated.Items[0].ItemIndex != 0 {
		t.Fatalf("unexpected updated sheet = %#v", updated)
	}
	if _, err := f.assets.GetBlob(f.ctx, exclusiveBlobID); err == nil {
		t.Fatal("exclusive blob was not reclaimed after UpdateDesignSheet removed it")
	}
	if _, err := os.Stat(exclusiveDiskPath); !os.IsNotExist(err) {
		t.Fatalf("exclusive blob file still exists: %v", err)
	}
	if _, err := f.assets.GetBlob(f.ctx, sharedAsset.BlobID); err != nil {
		t.Fatalf("retained blob missing after update: %v", err)
	}

	// 更新拒绝空壳且不破坏已有项
	if _, err := f.service.UpdateDesignSheet(f.ctx, library.UpdateDesignSheetInput{
		ID: projSheet.ID, Name: "空", Description: "   ", Items: nil,
	}); !errors.Is(err, library.ErrDesignSheetEmpty) {
		t.Fatalf("empty update err = %v, want ErrDesignSheetEmpty", err)
	}

	// 删除设定卡并回收归零 Blob
	if err := f.service.DeleteDesignSheet(f.ctx, projSheet.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.assets.GetBlob(f.ctx, sharedAsset.BlobID); err == nil {
		t.Fatal("last holder blob not reclaimed after DeleteDesignSheet")
	}
	if _, err := f.service.GetDesignSheet(f.ctx, projSheet.ID); !errors.Is(err, library.ErrDesignSheetNotFound) {
		t.Fatalf("deleted lookup = %v, want ErrDesignSheetNotFound", err)
	}
	if err := f.service.DeleteDesignSheet(f.ctx, projSheet.ID); !errors.Is(err, library.ErrDesignSheetNotFound) {
		t.Fatalf("second delete = %v, want ErrDesignSheetNotFound", err)
	}

	// 共享给另一张设定卡时，删除其中一张不应回收共享 Blob
	globClone, err := f.service.CreateDesignSheet(f.ctx, library.CreateDesignSheetInput{
		Scope: library.ScopeGlobal, Name: "共享卡", Items: []library.DesignSheetItemInput{{BlobID: secondBlobID, Name: "复用图"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.service.DeleteDesignSheet(f.ctx, globSheet.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(secondDiskPath); err != nil {
		t.Fatalf("shared design sheet blob deleted prematurely: %v", err)
	}
	if err := f.service.DeleteDesignSheet(f.ctx, globClone.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(secondDiskPath); !os.IsNotExist(err) {
		t.Fatalf("shared design sheet blob survived last holder: %v", err)
	}

	// 验证 LibraryResource 变更事件发布顺序
	var libKinds []string
	for _, ev := range rec.Snapshot() {
		if ev.Resource == platform.LibraryResource {
			libKinds = append(libKinds, ev.Kind)
		}
	}
	wantKinds := []string{"created", "created", "updated", "updated", "deleted", "updated", "deleted", "created", "deleted", "deleted"}
	if !slices.Equal(libKinds, wantKinds) {
		t.Fatalf("library change kinds = %v, want %v", libKinds, wantKinds)
	}
}

func TestDesignSheetBlobHoldersProjectDeleteAndClone(t *testing.T) {
	t.Parallel()
	f := openLibraryFixture(t)
	insertProjectRow(t, f, "project", 10)
	insertProjectRow(t, f, "cloned", 20)

	folder, err := f.service.CreateFolder(f.ctx, library.CreateFolderInput{
		Scope: library.ScopeProject, ProjectID: "project", Name: "主角",
	})
	if err != nil {
		t.Fatal(err)
	}
	insertMediaBlob(t, f, "shared-ds-blob", "video", "design/shared.mp4")
	img := f.projectImage(t, "project", "portrait.png")

	projSheet, err := f.service.CreateDesignSheet(f.ctx, library.CreateDesignSheetInput{
		Scope:       library.ScopeProject,
		ProjectID:   "project",
		FolderID:    folder.ID,
		Name:        "项目角色",
		Description: "项目专属特征",
		Items: []library.DesignSheetItemInput{
			{BlobID: img.BlobID, Name: "立绘"},
			{BlobID: "shared-ds-blob", Kind: "video", Name: "动作"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	globSheet, err := f.service.CreateDesignSheet(f.ctx, library.CreateDesignSheetInput{
		Scope:       library.ScopeGlobal,
		Name:        "全局角色",
		Description: "全局特征",
		Items:       []library.DesignSheetItemInput{{BlobID: "shared-ds-blob", Kind: "video", Name: "全局动作"}},
	})
	if err != nil {
		t.Fatal(err)
	}

	holders, err := f.service.BlobHolders(f.ctx, "shared-ds-blob")
	if err != nil {
		t.Fatal(err)
	}
	wantHolders := []asset.BlobHolder{
		{Scope: "design_sheet_item", HolderID: projSheet.Items[1].ID, ProjectID: "project"},
		{Scope: "design_sheet_item", HolderID: globSheet.Items[0].ID, ProjectID: ""},
	}
	slices.SortFunc(wantHolders, func(a, b asset.BlobHolder) int {
		if a.HolderID < b.HolderID {
			return -1
		}
		if a.HolderID > b.HolderID {
			return 1
		}
		return 0
	})
	if !slices.Equal(holders, wantHolders) {
		t.Fatalf("BlobHolders = %#v, want %#v", holders, wantHolders)
	}

	// 项目克隆：返回 designSheetIDMap，仅克隆项目设定卡并共享不可变 Blob，不触碰全局设定卡
	cloneStmts, sheetIDMap, err := f.service.CloneProjectStatements(f.ctx, "project", "cloned", 999)
	if err != nil {
		t.Fatalf("CloneProjectStatements = %v", err)
	}
	if _, err := f.store.Transaction(f.ctx, cloneStmts); err != nil {
		t.Fatal(err)
	}
	clonedID, ok := sheetIDMap[projSheet.ID]
	if !ok || clonedID == "" || clonedID == projSheet.ID {
		t.Fatalf("sheetIDMap = %#v, missing distinct clone id for %s", sheetIDMap, projSheet.ID)
	}
	if _, leaked := sheetIDMap[globSheet.ID]; leaked {
		t.Fatalf("global design sheet leaked into sheetIDMap: %#v", sheetIDMap)
	}
	clonedSheet, err := f.service.GetAuthorizedDesignSheet(f.ctx, clonedID, "cloned")
	if err != nil {
		t.Fatalf("GetAuthorizedDesignSheet(cloned) = %v", err)
	}
	if clonedSheet.Name != "项目角色" || clonedSheet.Description != "项目专属特征" ||
		clonedSheet.FolderID == "" || clonedSheet.FolderID == folder.ID ||
		clonedSheet.CreatedAt != 999 || clonedSheet.UpdatedAt != 999 ||
		len(clonedSheet.Items) != 2 ||
		clonedSheet.Items[0].BlobID != img.BlobID || clonedSheet.Items[0].Name != "立绘" ||
		clonedSheet.Items[1].BlobID != "shared-ds-blob" || clonedSheet.Items[1].Name != "动作" {
		t.Fatalf("unexpected clonedSheet = %#v", clonedSheet)
	}

	// 项目删除语句：收集设定卡媒体 Blob 并仅删除本项目设定卡，保留克隆项目与全局设定卡
	delStmts, delBlobIDs, err := f.service.DeleteProjectStatements(f.ctx, "project")
	if err != nil {
		t.Fatal(err)
	}
	wantBlobIDs := []string{img.BlobID, "shared-ds-blob"}
	slices.Sort(wantBlobIDs)
	if !slices.Equal(delBlobIDs, wantBlobIDs) {
		t.Fatalf("DeleteProjectStatements blobIDs = %v, want %v", delBlobIDs, wantBlobIDs)
	}
	if _, err := f.store.Transaction(f.ctx, delStmts); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.GetDesignSheet(f.ctx, projSheet.ID); !errors.Is(err, library.ErrDesignSheetNotFound) {
		t.Fatalf("source project sheet survived deletion: %v", err)
	}
	if _, err := f.service.GetDesignSheet(f.ctx, clonedID); err != nil {
		t.Fatalf("cloned sheet deleted with source project: %v", err)
	}
	if _, err := f.service.GetDesignSheet(f.ctx, globSheet.ID); err != nil {
		t.Fatalf("global sheet deleted with source project: %v", err)
	}
	if count := testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM library_design_sheet_items WHERE design_sheet_id=?", projSheet.ID); count != 0 {
		t.Fatalf("cascade delete left %d design sheet items", count)
	}
	if got := fmt.Sprintf("%d", testkit.RowCount(t, f.store, "SELECT COUNT(*) FROM library_design_sheets WHERE scope='global'")); got != "1" {
		t.Fatalf("global design sheet count = %s, want 1", got)
	}
}
