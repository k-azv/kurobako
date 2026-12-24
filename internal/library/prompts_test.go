package library_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestSavePromptFromAssetValidation(t *testing.T) {
	t.Parallel()
	f := openLibraryFixture(t)
	plain := f.projectImage(t, "project", "plain.png")
	derived := f.projectImage(t, "project", "derived-crop.png")
	output := f.projectImage(t, "project", "output.png")
	live := f.projectImage(t, "project", "live.png")
	removed := f.projectImage(t, "project", "removed.png")
	delOut := f.projectImage(t, "project", "del-out.png")
	delIn := f.projectImage(t, "project", "del-in.png")

	f.attachNodeContents(map[string]string{"n-plain": plain.ID, "n-derived": derived.ID, "n-out": output.ID, "n-del": delOut.ID})
	if err := f.store.WithWrite(f.ctx, func(ctx context.Context) error {
		stmts, err := f.assets.PreparedAssetDerivationStatements(ctx, derived, asset.AssetDerivation{
			AssetID:    derived.ID,
			ProjectID:  "project",
			Operation:  "image_crop",
			ParamsJSON: `{"x":0,"y":0,"width":1,"height":1,"source_width":1,"source_height":1,"aspect_ratio":"free"}`,
			Inputs: []asset.AssetDerivationInput{{
				SlotIndex: 0, Role: "source", Kind: "image", Name: plain.Name,
				InputAssetID: plain.ID, InputBlobID: plain.BlobID,
			}},
		})
		if err != nil {
			return err
		}
		_, err = f.store.Transaction(ctx, stmts)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	f.recordMetadata(t, output, []asset.AssetMetadataInput{
		{SlotIndex: 0, Role: "reference", Kind: "image", Name: "live.png", InputAssetID: live.ID, InputBlobID: live.BlobID},
		{SlotIndex: 1, Role: "reference", Kind: "image", Name: "removed.png", InputAssetID: removed.ID, InputBlobID: removed.BlobID, Removed: true},
	})
	f.recordMetadata(t, delOut, []asset.AssetMetadataInput{
		{SlotIndex: 0, Role: "reference", Kind: "image", Name: "del-in.png", InputAssetID: delIn.ID, InputBlobID: delIn.BlobID},
	})
	if res, err := f.assets.DeleteProjectAsset(f.ctx, delIn.ID, nil, true); err != nil || !res.ScopeExpanded {
		t.Fatalf("first detach = %#v, %v", res, err)
	}
	if res, err := f.assets.DeleteProjectAsset(f.ctx, delIn.ID, []string{delOut.ID}, true); err != nil || !res.Deleted {
		t.Fatalf("confirmed detach = %#v, %v", res, err)
	}

	prompt, err := f.service.SavePromptFromAsset(f.ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "n-out",
		SourceAssetID: output.ID, Name: "提示词", SelectedSlotIndices: []int{0, 0},
	})
	if err != nil || len(prompt.Attachments) != 1 || prompt.Attachments[0].BlobID != live.BlobID || prompt.Attachments[0].Media == nil {
		t.Fatalf("SavePromptFromAsset = %#v, err=%v", prompt, err)
	}

	for _, tc := range []struct {
		name    string
		in      library.SavePromptFromAssetInput
		wantErr error
	}{
		{"missing_metadata", library.SavePromptFromAssetInput{Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "n-plain", SourceAssetID: plain.ID, Name: "无"}, library.ErrNoAssetMetadata},
		{"derived_asset_no_metadata", library.SavePromptFromAssetInput{Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "n-derived", SourceAssetID: derived.ID, Name: "裁剪"}, library.ErrNoAssetMetadata},
		{"removed_slot", library.SavePromptFromAssetInput{Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "n-out", SourceAssetID: output.ID, Name: "移", SelectedSlotIndices: []int{1}}, library.ErrAttachmentRemoved},
		{"missing_slot", library.SavePromptFromAssetInput{Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "n-out", SourceAssetID: output.ID, Name: "缺", SelectedSlotIndices: []int{99}}, library.ErrAttachmentRemoved},
		{"deleted_input", library.SavePromptFromAssetInput{Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "n-del", SourceAssetID: delOut.ID, Name: "删", SelectedSlotIndices: []int{0}}, library.ErrAttachmentRemoved},
		{"kind_mismatch", library.SavePromptFromAssetInput{Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "n-out", SourceAssetID: output.ID, Name: "错", NodeKind: "text", SelectedSlotIndices: []int{0}}, nil},
		{"empty_name", library.SavePromptFromAssetInput{Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "n-out", SourceAssetID: output.ID, Name: "  ", SelectedSlotIndices: []int{0}}, nil},
		{"empty_node_id", library.SavePromptFromAssetInput{Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: " ", SourceAssetID: output.ID, Name: "空"}, nil},
		{"unknown_node", library.SavePromptFromAssetInput{Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "n-missing", SourceAssetID: output.ID, Name: "未"}, nil},
		{"stale_content", library.SavePromptFromAssetInput{Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "n-plain", SourceAssetID: output.ID, Name: "旧"}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := f.service.SavePromptFromAsset(f.ctx, tc.in)
			if err == nil || (tc.wantErr != nil && !errors.Is(err, tc.wantErr)) {
				t.Fatalf("err = %v, want %v", err, tc.wantErr)
			}
		})
	}

	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{SQL: "UPDATE project_assets SET name=X'00' WHERE id=?", Args: []any{live.ID}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.SavePromptFromAsset(f.ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "n-out",
		SourceAssetID: output.ID, Name: "损坏", SelectedSlotIndices: []int{0},
	}); err == nil {
		t.Fatal("malformed attachment lookup accepted")
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{SQL: "UPDATE asset_metadata SET params_json='[]' WHERE asset_id=?", Args: []any{output.ID}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.SavePromptFromAsset(f.ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "n-out", SourceAssetID: output.ID, Name: "参数",
	}); err == nil {
		t.Fatal("non-object params accepted")
	}

	t.Run("requires_node_content_verifier", func(t *testing.T) {
		t.Parallel()
		fx := openLibraryFixture(t)
		out := fx.projectImage(t, "project", "unverified.png")
		fx.recordMetadata(t, out, nil)
		if _, err := fx.service.SavePromptFromAsset(fx.ctx, library.SavePromptFromAssetInput{
			Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "n1", SourceAssetID: out.ID, Name: "无校验器",
		}); err == nil {
			t.Fatal("succeeded without AttachNodeContent")
		}
		if snap, err := fx.service.ListLibrary(fx.ctx, library.ScopeProject, "project"); err != nil || len(snap.Prompts) != 0 {
			t.Fatalf("unexpected prompts = %#v, err=%v", snap.Prompts, err)
		}
	})
}

func TestSavedPromptCRUDAndBlobLifecycle(t *testing.T) {
	t.Parallel()
	f := openLibraryFixture(t)
	folder, err := f.service.CreateFolder(f.ctx, library.CreateFolderInput{Scope: library.ScopeProject, ProjectID: "project", Name: "目录"})
	if err != nil {
		t.Fatal(err)
	}
	globFolder, err := f.service.CreateFolder(f.ctx, library.CreateFolderInput{Scope: library.ScopeGlobal, Name: "全局"})
	if err != nil {
		t.Fatal(err)
	}
	out := f.projectImage(t, "project", "out.png")
	in := f.projectImage(t, "project", "in.png")
	f.recordMetadata(t, out, []asset.AssetMetadataInput{{SlotIndex: 0, Role: "reference", Kind: "image", Name: "in.png", InputAssetID: in.ID, InputBlobID: in.BlobID}})
	f.attachNodeContents(map[string]string{"n-crud": out.ID})

	prompt, err := f.service.SavePromptFromAsset(f.ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "n-crud",
		SourceAssetID: out.ID, Name: "提示词", SelectedSlotIndices: []int{0},
	})
	if err != nil {
		t.Fatal(err)
	}
	if renamed, err := f.service.RenameSavedPrompt(f.ctx, prompt.ID, " 新名称 "); err != nil || renamed.Name != "新名称" {
		t.Fatalf("RenameSavedPrompt = %#v, %v", renamed, err)
	}
	if _, err := f.service.RenameSavedPrompt(f.ctx, prompt.ID, " "); err == nil {
		t.Fatal("empty name accepted")
	}
	if _, err := f.service.RenameSavedPrompt(f.ctx, "missing", "名称"); !errors.Is(err, library.ErrPromptNotFound) {
		t.Fatalf("rename missing = %v", err)
	}
	if moved, err := f.service.MoveSavedPrompt(f.ctx, prompt.ID, folder.ID); err != nil || moved.FolderID != folder.ID {
		t.Fatalf("MoveSavedPrompt = %#v, %v", moved, err)
	}
	if _, err := f.service.MoveSavedPrompt(f.ctx, prompt.ID, globFolder.ID); !errors.Is(err, library.ErrScopeMismatch) {
		t.Fatalf("cross-scope move = %v", err)
	}
	if _, err := f.service.MoveSavedPrompt(f.ctx, prompt.ID, "missing"); !errors.Is(err, library.ErrFolderNotFound) {
		t.Fatalf("missing folder move = %v", err)
	}
	if got, err := f.service.GetSavedPrompt(f.ctx, prompt.ID); err != nil || len(got.Attachments) != 1 || got.Attachments[0].Media == nil {
		t.Fatalf("GetSavedPrompt = %#v, %v", got, err)
	}
	if snap, err := f.service.ListLibrary(f.ctx, library.ScopeProject, "project"); err != nil || len(snap.Prompts) != 1 {
		t.Fatalf("ListLibrary prompts = %#v, %v", snap.Prompts, err)
	}

	if res, err := f.assets.DeleteProjectAsset(f.ctx, in.ID, nil, true); err != nil || !res.ScopeExpanded {
		t.Fatalf("first detach = %#v, err=%v", res, err)
	}
	if res, err := f.assets.DeleteProjectAsset(f.ctx, in.ID, []string{out.ID}, true); err != nil || !res.Deleted {
		t.Fatalf("confirmed detach = %#v, err=%v", res, err)
	}
	if _, err := f.assets.GetBlob(f.ctx, in.BlobID); err != nil {
		t.Fatalf("prompt attachment blob deleted prematurely: %v", err)
	}
	managedPath := filepath.Join(f.media.Root(), filepath.FromSlash(in.RelativePath))
	if err := f.service.DeleteSavedPrompt(f.ctx, prompt.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.assets.GetBlob(f.ctx, in.BlobID); err == nil {
		t.Fatal("prompt blob remains after last holder deleted")
	}
	if _, err := os.Stat(managedPath); !os.IsNotExist(err) {
		t.Fatalf("prompt blob file remains: %v", err)
	}
	if _, err := f.service.GetSavedPrompt(f.ctx, prompt.ID); !errors.Is(err, library.ErrPromptNotFound) {
		t.Fatalf("deleted lookup = %v", err)
	}
	if err := f.service.DeleteSavedPrompt(f.ctx, prompt.ID); !errors.Is(err, library.ErrPromptNotFound) {
		t.Fatalf("second delete = %v", err)
	}
}

func TestAuthorizedSavedPromptReads(t *testing.T) {
	t.Parallel()
	f := openLibraryFixture(t)
	first := f.projectImage(t, "project", "ap1.png")
	second := f.projectImage(t, "project", "ap2.png")

	insertPrompt := func(id, scope, projID, text string, slots [][2]string) {
		var storedProj any
		if projID != "" {
			storedProj = projID
		}
		encodedPrompt, err := asset.EncodeArchivedPromptTokens(asset.ArchivedPromptTokensFromText(text))
		if err != nil {
			t.Fatal(err)
		}
		stmts := []sqlite.Statement{{
			SQL:  `INSERT INTO saved_prompts(id,scope,project_id,name,node_kind,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at) VALUES(?,?,?,?,'image','provider','model','reference',?,'{"seed":"1"}',1,1)`,
			Args: []any{id, scope, storedProj, id, encodedPrompt},
		}}
		for i, s := range slots {
			stmts = append(stmts, sqlite.Statement{
				SQL:  `INSERT INTO saved_prompt_attachments(id,saved_prompt_id,slot_index,role,kind,name,blob_id) VALUES(?,?,?,?, 'image',?,?)`,
				Args: []any{fmt.Sprintf("%s-att-%d", id, i), id, i, s[0], s[0] + "参考", s[1]},
			})
		}
		if _, err := f.store.Transaction(f.ctx, stmts); err != nil {
			t.Fatal(err)
		}
	}
	insertPrompt("proj-p", library.ScopeProject, "project", "项目提示词", [][2]string{{"first_frame", first.BlobID}, {"last_frame", second.BlobID}})
	insertPrompt("glob-p", library.ScopeGlobal, "", "全局提示词", [][2]string{{"reference", first.BlobID}})

	for _, tc := range []struct {
		name, id, projID, wantScope string
		wantAtts                    int
		wantErr                     error
	}{
		{"same_project", "proj-p", "project", library.ScopeProject, 2, nil},
		{"global_other_project", "glob-p", "other-project", library.ScopeGlobal, 1, nil},
		{"cross_project", "proj-p", "other-project", "", 0, library.ErrScopeMismatch},
		{"empty_project", "proj-p", "", "", 0, library.ErrScopeMismatch},
		{"missing", "missing-p", "project", "", 0, library.ErrPromptNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := f.service.GetAuthorizedSavedPrompt(f.ctx, tc.id, tc.projID)
			if tc.wantErr != nil {
				if !errors.Is(err, tc.wantErr) {
					t.Fatalf("err = %v, want %v", err, tc.wantErr)
				}
				return
			}
			if err != nil || got.Scope != tc.wantScope || len(got.Attachments) != tc.wantAtts {
				t.Fatalf("got = %#v, err = %v", got, err)
			}
		})
	}

	if _, err := library.New(f.store, nil, f.changes).GetAuthorizedSavedPrompt(f.ctx, "proj-p", "project"); err == nil {
		t.Fatal("without assets unexpectedly succeeded")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "asset_service_unavailable" {
		t.Fatalf("without assets = %v", err)
	}
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
		{SQL: "INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at) VALUES('bad-pb','image','image/png','bad.png',1,'bad',1,0,0,1)"},
		{SQL: "INSERT INTO saved_prompts(id,scope,project_id,name,node_kind,created_at,updated_at) VALUES('bad-p','project','project','坏','image',1,1)"},
		{SQL: "INSERT INTO saved_prompt_attachments(id,saved_prompt_id,slot_index,role,kind,name,blob_id) VALUES('bad-att','bad-p',0,'reference','image','坏','bad-pb')"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.GetAuthorizedSavedPrompt(f.ctx, "bad-p", "project"); err == nil || err.Error() != "asset: stored blob has unexpected column types" {
		t.Fatalf("malformed prompt = %v", err)
	}
}

func TestSavePromptFromAssetRemapsArchivedSlotsAndDetachesOthers(t *testing.T) {
	t.Parallel()
	f := openLibraryFixture(t)
	output := f.projectImage(t, "project", "output.png")
	img0 := f.projectImage(t, "project", "bg-unselected.png")
	img1 := f.projectImage(t, "project", "hero-face.png")
	txt2, err := f.assets.CreateText(f.ctx, "project", "旁白正文")
	if err != nil {
		t.Fatal(err)
	}
	img3 := f.projectImage(t, "project", "costume.png")
	if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{
		{SQL: "INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,fps,created_at) VALUES('video-blob-4','video','video/mp4','motion.mp4',1,16,16,1000,24,1),('audio-blob-5','audio','audio/mpeg','bgm.mp3',1,0,0,1000,0,1)"},
		{SQL: "INSERT INTO project_assets(id,project_id,kind,name,blob_id,created_at) VALUES('video-asset-4','project','video','motion.mp4','video-blob-4',1),('audio-asset-5','project','audio','bgm.mp3','audio-blob-5',1)"},
	}); err != nil {
		t.Fatal(err)
	}
	f.attachNodeContents(map[string]string{"n-out": output.ID})

	if err := f.assets.RecordAssetMetadata(f.ctx, asset.AssetMetadata{
		AssetID: output.ID, ProjectID: "project", ProviderID: "provider",
		ModelID: "model", InputMode: "omni-reference",
		Prompt: []asset.ArchivedPromptToken{
			asset.NewArchivedTextToken("镜头 "),
			asset.NewArchivedRefToken(1, "主角正脸"),
			asset.NewArchivedTextToken(" 背景 "),
			asset.NewArchivedRefToken(0, "背景图"),
			asset.NewArchivedTextToken(" 台词 "),
			asset.NewArchivedRefToken(2, "旁白脚本"),
			asset.NewArchivedTextToken(" 服装 "),
			asset.NewArchivedRefToken(3, ""),
			asset.NewArchivedRefToken(4, "动作参考"),
			asset.NewArchivedRefToken(5, "配乐参考"),
			asset.NewArchivedRefToken(-1, "早已失效"),
		},
		ParamsJSON: `{"duration":"5"}`,
		Inputs: []asset.AssetMetadataInput{
			{SlotIndex: 0, Role: "reference", Kind: "image", Name: "bg-unselected.png", InputAssetID: img0.ID, InputBlobID: img0.BlobID},
			{SlotIndex: 1, Role: "reference", Kind: "image", Name: "hero-face.png", InputAssetID: img1.ID, InputBlobID: img1.BlobID},
			{SlotIndex: 2, Role: "reference", Kind: "text", Name: "script.txt", InputAssetID: txt2.ID},
			{SlotIndex: 3, Role: "reference", Kind: "image", Name: "costume.png", InputAssetID: img3.ID, InputBlobID: img3.BlobID},
			{SlotIndex: 4, Role: "reference", Kind: "video", Name: "motion.mp4", InputAssetID: "video-asset-4", InputBlobID: "video-blob-4"},
			{SlotIndex: 5, Role: "reference", Kind: "audio", Name: "bgm.mp3", InputAssetID: "audio-asset-5", InputBlobID: "audio-blob-5"},
		},
	}); err != nil {
		t.Fatal(err)
	}

	saved, err := f.service.SavePromptFromAsset(f.ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: "project", SourceNodeID: "n-out",
		SourceAssetID: output.ID, Name: "重映射提示词", SelectedSlotIndices: []int{1, 3},
	})
	if err != nil {
		t.Fatal(err)
	}
	wantTokens := []asset.ArchivedPromptToken{
		asset.NewArchivedTextToken("镜头 "),
		asset.NewArchivedRefToken(0, "主角正脸"),
		asset.NewArchivedTextToken(" 背景 "),
		asset.NewArchivedRefToken(-1, "背景图"),
		asset.NewArchivedTextToken(" 台词 "),
		asset.NewArchivedRefToken(-1, "旁白脚本"),
		asset.NewArchivedTextToken(" 服装 "),
		asset.NewArchivedRefToken(1, "costume"),
		asset.NewArchivedRefToken(-1, "动作参考"),
		asset.NewArchivedRefToken(-1, "配乐参考"),
		asset.NewArchivedRefToken(-1, "早已失效"),
	}
	if !asset.ArchivedPromptTokensEqual(saved.Prompt, wantTokens) {
		t.Fatalf("saved.Prompt = %#v, want %#v", saved.Prompt, wantTokens)
	}
	if len(saved.Attachments) != 2 ||
		saved.Attachments[0].SlotIndex != 0 || saved.Attachments[0].BlobID != img1.BlobID ||
		saved.Attachments[1].SlotIndex != 1 || saved.Attachments[1].BlobID != img3.BlobID {
		t.Fatalf("saved.Attachments = %#v", saved.Attachments)
	}
	reloaded, err := f.service.GetSavedPrompt(f.ctx, saved.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !asset.ArchivedPromptTokensEqual(reloaded.Prompt, wantTokens) {
		t.Fatalf("reloaded.Prompt = %#v, want %#v", reloaded.Prompt, wantTokens)
	}
	snap, err := f.service.ListLibrary(f.ctx, library.ScopeProject, "project")
	if err != nil || len(snap.Prompts) != 1 || !asset.ArchivedPromptTokensEqual(snap.Prompts[0].Prompt, wantTokens) {
		t.Fatalf("ListLibrary prompt = %#v, err=%v", snap.Prompts, err)
	}
}
