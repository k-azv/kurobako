package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

type libAuthOp int

const (
	authOpCreate libAuthOp = iota
	authOpFill
	authOpAddRef
	authOpApplyPrompt
)

type libraryAuthEnv struct {
	ctx                                        context.Context
	services                                   *Services
	source, target, shared                     project.Project
	sourceImg, wireImg                         asset.Asset
	projItem, globItem, projTxt, globTxt, tgtI library.AssetItem
	targetNode, wireSource                     node.Node
	configRevision                             int
}

type libraryAuthSnapshot struct {
	node          node.Node
	config        node.NodeConfig
	canvas        project.Canvas
	projectAssets []asset.Asset
	rows          map[string][][]any
	blobHolders   []asset.BlobHolder
}

func newLibraryAuthEnv(t *testing.T) *libraryAuthEnv {
	t.Helper()
	s := openAppServices(t)
	ctx := context.Background()
	e := &libraryAuthEnv{ctx: ctx, services: s}
	e.source = must(s.Projects.CreateProject(ctx, "来源项目"))(t)
	e.target = must(s.Projects.CreateProject(ctx, "目标项目"))(t)
	e.shared = must(s.Projects.CreateProject(ctx, "共享项目"))(t)
	e.sourceImg = mustImportPNG(t, s, e.source.ID, "auth-src.png", 6, 4, 10)
	e.wireImg = mustImportPNG(t, s, e.target.ID, "auth-wire.png", 6, 4, 20)
	saveM := func(scope, pid, aid, name string) library.AssetItem {
		return must(s.Libraries.SaveProjectAssetToLibrary(ctx, library.SaveAssetToLibraryInput{Scope: scope, ProjectID: pid, AssetID: aid, Name: name}))(t)
	}
	saveT := func(scope, pid, name string) library.AssetItem {
		return must(s.Libraries.SaveTextToLibrary(ctx, library.SaveTextToLibraryInput{Scope: scope, ProjectID: pid, Name: name, TextBody: "文本条目"}))(t)
	}
	e.projItem = saveM(library.ScopeProject, e.source.ID, e.sourceImg.ID, "项目媒体")
	e.globItem = saveM(library.ScopeGlobal, "", e.sourceImg.ID, "全局媒体")
	e.projTxt = saveT(library.ScopeProject, e.source.ID, "项目文本")
	e.globTxt = saveT(library.ScopeGlobal, "", "全局文本")
	e.tgtI = saveM(library.ScopeProject, e.target.ID, e.wireImg.ID, "目标媒体")
	e.wireSource = must(s.Projects.CreateCanvasNode(ctx, e.target.ID, "image", 0, 0))(t).Node
	must(s.Nodes.FillEmptyNodeFromAsset(ctx, e.wireSource.ID, e.wireImg.ID))(t)
	e.targetNode = must(s.Projects.CreateCanvasNode(ctx, e.target.ID, "image", 120, 0))(t).Node
	mustOK(t, s.Nodes.AddNodeReference(ctx, e.wireSource.ID, e.targetNode.ID))
	e.configRevision = must(s.Nodes.GetNodeConfig(ctx, e.targetNode.ID))(t).Revision
	return e
}

func (e *libraryAuthEnv) insertPrompt(t *testing.T, id, scope, pid, prompt string, slots ...struct {
	slot int
	role string
}) {
	t.Helper()
	var storedPID any
	if pid != "" {
		storedPID = pid
	}
	encodedPrompt := must(asset.EncodeArchivedPromptTokens(asset.ArchivedPromptTokensFromText(prompt)))(t)
	stmts := []sqlite.Statement{{
		SQL:  `INSERT INTO saved_prompts(id,scope,project_id,name,node_kind,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at) VALUES(?,?,?,?,'image','provider','model','reference',?,'{"seed":"1"}',1,1)`,
		Args: []any{id, scope, storedPID, id, encodedPrompt},
	}}
	for _, s := range slots {
		stmts = append(stmts, sqlite.Statement{
			SQL:  `INSERT INTO saved_prompt_attachments(id,saved_prompt_id,slot_index,role,kind,name,blob_id) VALUES(?,?,?,?,'image',?,?)`,
			Args: []any{fmt.Sprintf("%s-att-%d-%s", id, s.slot, s.role), id, s.slot, s.role, s.role + " 参考图", e.sourceImg.BlobID},
		})
	}
	mustExec(t, e.services.Store, stmts...)
}

func (e *libraryAuthEnv) captureState(t *testing.T, nodeID, projectID string) libraryAuthSnapshot {
	t.Helper()
	queries := map[string]string{
		"blobs":                    `SELECT id,kind,mime_type,relative_path,size_bytes,width,height,duration_ms,video_duration_ms,fps,created_at FROM blobs ORDER BY id`,
		"project_assets":           `SELECT id,project_id,kind,COALESCE(blob_id,''),text_body,name FROM project_assets ORDER BY id`,
		"node_config_assets":       `SELECT node_id,slot,asset_id FROM node_config_assets ORDER BY node_id,slot`,
		"node_references":          `SELECT source_node_id,target_node_id FROM node_references ORDER BY source_node_id,target_node_id`,
		"nodes":                    `SELECT id,project_id,type,type_locked,COALESCE(current_asset_id,''),COALESCE(selected_version_id,''),next_version_number FROM nodes ORDER BY id`,
		"canvas_nodes":             `SELECT node_id,project_id,x,y,width,height,z_index FROM canvas_nodes ORDER BY node_id`,
		"library_asset_items":      `SELECT id,scope,COALESCE(project_id,''),kind,COALESCE(blob_id,'') FROM library_asset_items ORDER BY id`,
		"saved_prompt_attachments": `SELECT id,saved_prompt_id,slot_index,role,kind,name,blob_id FROM saved_prompt_attachments ORDER BY id`,
	}
	rows := make(map[string][][]any, len(queries))
	for k, q := range queries {
		rows[k] = must(e.services.Store.Query(e.ctx, q))(t).Values
	}
	return libraryAuthSnapshot{
		node:          must(e.services.Nodes.GetNode(e.ctx, nodeID))(t),
		config:        must(e.services.Nodes.GetNodeConfig(e.ctx, nodeID))(t),
		canvas:        must(e.services.Projects.GetCanvas(e.ctx, projectID))(t),
		projectAssets: must(e.services.Assets.ListProjectAssets(e.ctx, projectID))(t),
		rows:          rows,
		blobHolders:   must(e.services.Libraries.BlobHolders(e.ctx, e.sourceImg.BlobID))(t),
	}
}

func TestSavedPromptAdapterEnforcesScopeAndMapsRecipe(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := testkit.OpenStore(t, append(asset.Migrations(), library.Migrations()...)...)
	globalPromptJSON := must(asset.EncodeArchivedPromptTokens(asset.ArchivedPromptTokensFromText("全局正文")))(t)
	projectPromptJSON := must(asset.EncodeArchivedPromptTokens(asset.ArchivedPromptTokensFromText("项目正文")))(t)
	mustExec(t, store,
		sqlite.Statement{SQL: `INSERT INTO blobs(id,kind,mime_type,relative_path,size_bytes,created_at) VALUES('blob','image','image/png','shared.png',12,1)`},
		sqlite.Statement{SQL: `INSERT INTO saved_prompts(id,scope,name,node_kind,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at) VALUES('global-prompt','global','全局提示词','image','provider','model','reference',?,'{"seed":"1"}',1,1)`, Args: []any{globalPromptJSON}},
		sqlite.Statement{SQL: `INSERT INTO saved_prompt_attachments(id,saved_prompt_id,slot_index,role,kind,name,blob_id) VALUES('global-attachment','global-prompt',0,'first_frame','image','首帧','blob')`},
		sqlite.Statement{SQL: `INSERT INTO saved_prompts(id,scope,project_id,name,node_kind,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at) VALUES('project-prompt','project','project-a','项目提示词','image','provider','model','reference',?,'{}',1,1)`, Args: []any{projectPromptJSON}},
	)
	changes := testkit.NewChanges(t)
	adapter := savedPromptAdapter{library: library.New(store, asset.New(store, changes, testkit.NewMediaServer(t)), changes)}

	recipe := must(adapter.GetSavedPromptRecipe(ctx, "global-prompt", "project-b"))(t)
	if recipe.Scope != library.ScopeGlobal || !reflect.DeepEqual(recipe.Prompt, asset.ArchivedPromptTokensFromText("全局正文")) || len(recipe.Attachments) != 1 || recipe.Attachments[0].BlobID != "blob" {
		t.Fatalf("global recipe = %#v", recipe)
	}
	must(adapter.GetSavedPromptRecipe(ctx, "project-prompt", "project-a"))(t)
	if _, err := adapter.GetSavedPromptRecipe(ctx, "project-prompt", "project-b"); !errors.Is(err, library.ErrScopeMismatch) {
		t.Fatalf("cross-project prompt = %v", err)
	}
	if _, err := adapter.GetSavedPromptRecipe(ctx, "missing", "project-a"); !errors.Is(err, library.ErrPromptNotFound) {
		t.Fatalf("missing prompt = %v", err)
	}
}

func TestLibraryAuthorizationMatrix(t *testing.T) {
	t.Parallel()

	t.Run("rejections preserve state and publish no write changes", func(t *testing.T) {
		t.Parallel()
		e := newLibraryAuthEnv(t)
		e.insertPrompt(t, "prompt-project", library.ScopeProject, e.source.ID, "项目提示词", struct {
			slot int
			role string
		}{0, "reference"})

		videoNode := must(e.services.Projects.CreateCanvasNode(e.ctx, e.target.ID, "video", 0, 0))(t).Node
		filledNode := must(e.services.Projects.CreateCanvasNode(e.ctx, e.target.ID, "image", 0, 0))(t).Node
		must(e.services.Nodes.FillEmptyNodeFromLibraryItem(e.ctx, filledNode.ID, e.globItem.ID))(t)
		lockedNode := must(e.services.Projects.CreateCanvasNode(e.ctx, e.target.ID, "image", 0, 0))(t).Node
		mustExec(t, e.services.Store, sqlite.Statement{
			SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,created_at,updated_at) VALUES('auth-lock',?,?,'image','queued','provider','model','reference',1,1)`,
			Args: []any{e.target.ID, lockedNode.ID},
		})
		lockedRev := must(e.services.Nodes.GetNodeConfig(e.ctx, lockedNode.ID))(t).Revision
		prov := createMediaProvider(t, e.services, "配额账号")
		quotaNode := must(e.services.Projects.CreateCanvasNode(e.ctx, e.target.ID, "image", 0, 0))(t).Node
		expectedRev, providerID, modelID, inputMode := 0, prov.ID, "image-01", "reference"
		refs := []node.ReferenceSlot{{Kind: "independent_asset", AssetID: e.wireImg.ID, Role: "reference"}}
		quotaRev := must(e.services.Nodes.UpdateNodeConfig(e.ctx, quotaNode.ID, node.NodeConfigPatch{
			ExpectedRevision: &expectedRev, ProviderID: &providerID, ModelID: &modelID, InputMode: &inputMode,
			References: &refs,
		}))(t).Revision

		cases := []struct {
			name, pid, nid, target string
			op                     libAuthOp
			rev                    int
			wantErr                error
			wantCode               string
		}{
			{"create/cross-project media", e.target.ID, e.targetNode.ID, e.projItem.ID, authOpCreate, 0, library.ErrScopeMismatch, ""},
			{"create/missing project", "missing-project", e.targetNode.ID, e.projItem.ID, authOpCreate, 0, project.ErrProjectNotFound, ""},
			{"create/same-project text", e.source.ID, e.targetNode.ID, e.projTxt.ID, authOpCreate, 0, nil, "library_non_media_item"},
			{"create/global text", e.target.ID, e.targetNode.ID, e.globTxt.ID, authOpCreate, 0, nil, "library_non_media_item"},
			{"create/cross-project text", e.target.ID, e.targetNode.ID, e.projTxt.ID, authOpCreate, 0, library.ErrScopeMismatch, ""},
			{"create/missing item", e.target.ID, e.targetNode.ID, "missing-item", authOpCreate, 0, library.ErrItemNotFound, ""},
			{"create/blob id", e.target.ID, e.targetNode.ID, e.sourceImg.BlobID, authOpCreate, 0, library.ErrItemNotFound, ""},

			{"fill/cross-project media", e.target.ID, e.targetNode.ID, e.projItem.ID, authOpFill, 0, library.ErrScopeMismatch, ""},
			{"fill/global text", e.target.ID, e.targetNode.ID, e.globTxt.ID, authOpFill, 0, nil, "library_non_media_item"},
			{"fill/cross-project text", e.target.ID, e.targetNode.ID, e.projTxt.ID, authOpFill, 0, library.ErrScopeMismatch, ""},
			{"fill/missing item", e.target.ID, e.targetNode.ID, "missing-item", authOpFill, 0, library.ErrItemNotFound, ""},
			{"fill/blob id", e.target.ID, e.targetNode.ID, e.sourceImg.BlobID, authOpFill, 0, library.ErrItemNotFound, ""},
			{"fill/empty video cross-project", e.target.ID, videoNode.ID, e.projItem.ID, authOpFill, 0, library.ErrScopeMismatch, ""},
			{"fill/non-empty precedes scope", e.target.ID, filledNode.ID, e.projItem.ID, authOpFill, 0, node.ErrNodeNotEmpty, ""},
			{"fill/task lock precedes non-empty", e.target.ID, lockedNode.ID, e.projItem.ID, authOpFill, 0, generation.ErrNodeLocked, ""},

			{"add_ref/cross-project media", e.target.ID, e.targetNode.ID, e.projItem.ID, authOpAddRef, e.configRevision, library.ErrScopeMismatch, ""},
			{"add_ref/global text", e.target.ID, e.targetNode.ID, e.globTxt.ID, authOpAddRef, e.configRevision, nil, "library_non_media_item"},
			{"add_ref/cross-project text", e.target.ID, e.targetNode.ID, e.projTxt.ID, authOpAddRef, e.configRevision, library.ErrScopeMismatch, ""},
			{"add_ref/missing item", e.target.ID, e.targetNode.ID, "missing-item", authOpAddRef, e.configRevision, library.ErrItemNotFound, ""},
			{"add_ref/blob id", e.target.ID, e.targetNode.ID, e.sourceImg.BlobID, authOpAddRef, e.configRevision, library.ErrItemNotFound, ""},
			{"add_ref/quota limit", e.target.ID, quotaNode.ID, e.tgtI.ID, authOpAddRef, quotaRev, nil, "reference_kind_limit_exceeded"},
			{"add_ref/scope before quota", e.target.ID, quotaNode.ID, e.projItem.ID, authOpAddRef, quotaRev, library.ErrScopeMismatch, ""},
			{"add_ref/stale revision", e.target.ID, e.targetNode.ID, e.projItem.ID, authOpAddRef, e.configRevision - 1, node.ErrConfigRevisionConflict, ""},
			{"add_ref/task lock", e.target.ID, lockedNode.ID, e.projItem.ID, authOpAddRef, lockedRev - 1, generation.ErrNodeLocked, ""},

			{"apply_prompt/cross-project", e.target.ID, e.targetNode.ID, "prompt-project", authOpApplyPrompt, e.configRevision, library.ErrScopeMismatch, ""},
			{"apply_prompt/missing id", e.target.ID, e.targetNode.ID, "missing-prompt", authOpApplyPrompt, e.configRevision, library.ErrPromptNotFound, ""},
			{"apply_prompt/blob id", e.target.ID, e.targetNode.ID, e.sourceImg.BlobID, authOpApplyPrompt, e.configRevision, library.ErrPromptNotFound, ""},
			{"apply_prompt/stale revision", e.target.ID, e.targetNode.ID, "prompt-project", authOpApplyPrompt, e.configRevision - 1, node.ErrConfigRevisionConflict, ""},
			{"apply_prompt/task lock", e.target.ID, lockedNode.ID, "prompt-project", authOpApplyPrompt, lockedRev - 1, generation.ErrNodeLocked, ""},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				statePID := tc.pid
				if statePID == "missing-project" {
					statePID = e.target.ID
				}
				before := e.captureState(t, tc.nid, statePID)
				rec := testkit.NewChangeRecorder(t, e.services.Changes)
				var err error
				config := must(e.services.Nodes.GetNodeConfig(e.ctx, tc.nid))(t)
				switch tc.op {
				case authOpCreate:
					_, err = e.services.Projects.CreateCanvasNodeFromLibraryItem(e.ctx, tc.pid, tc.target, 30, 40)
				case authOpFill:
					_, err = e.services.Nodes.FillEmptyNodeFromLibraryItem(e.ctx, tc.nid, tc.target)
				case authOpAddRef:
					_, err = e.services.Nodes.AddConfigLibraryReference(e.ctx, tc.nid, tc.rev, tc.target, "reference")
				case authOpApplyPrompt:
					_, err = e.services.Nodes.ApplySavedPrompt(e.ctx, tc.nid, int64(tc.rev), testWireSignature(config.References), tc.target)
				}
				if tc.wantErr != nil && !errors.Is(err, tc.wantErr) {
					t.Fatalf("err = %v, want %v", err, tc.wantErr)
				}
				if tc.wantErr == nil {
					appErr, ok := platform.AsAppError(err)
					if err == nil || !ok || appErr.Code != tc.wantCode {
						t.Fatalf("err = %v, want app error code %q", err, tc.wantCode)
					}
					if appErr.Code == "reference_kind_limit_exceeded" &&
						(appErr.Params["kind"] != "image" || appErr.Params["max"] != "1") {
						t.Fatalf("quota params = %#v", appErr.Params)
					}
				}
				if tc.pid == "missing-project" && errors.Is(err, library.ErrScopeMismatch) {
					t.Fatalf("missing project leaked scope mismatch: %v", err)
				}
				if after := e.captureState(t, tc.nid, statePID); !reflect.DeepEqual(before, after) {
					t.Fatalf("rejection mutated state:\nbefore=%#v\nafter=%#v", before, after)
				}
				for _, ch := range rec.Snapshot() {
					if ((ch.Resource == platform.AssetResource || ch.Resource == platform.NodeResource) && (ch.Kind == "created" || ch.Kind == "updated")) ||
						(ch.Resource == platform.ProjectResource && ch.Kind == "canvas-updated") {
						t.Fatalf("rejected operation published change %#v", ch)
					}
				}
			})
		}
	})

	t.Run("same-project and global operations share blobs and preserve wires", func(t *testing.T) {
		t.Parallel()
		e := newLibraryAuthEnv(t)
		e.insertPrompt(t, "prompt-project", library.ScopeProject, e.source.ID, "项目提示词", struct {
			slot int
			role string
		}{0, "reference"})
		e.insertPrompt(t, "prompt-global", library.ScopeGlobal, "", "全局提示词",
			struct {
				slot int
				role string
			}{1, "last_frame"},
			struct {
				slot int
				role string
			}{0, "reference"},
		)

		createdSame := must(e.services.Projects.CreateCanvasNodeFromLibraryItem(e.ctx, e.source.ID, e.projItem.ID, 10, 20))(t)
		g1 := must(e.services.Projects.CreateCanvasNodeFromLibraryItem(e.ctx, e.shared.ID, e.globItem.ID, 1, 2))(t)
		g2 := must(e.services.Projects.CreateCanvasNodeFromLibraryItem(e.ctx, e.shared.ID, e.globItem.ID, 3, 4))(t)
		if createdSame.Node.CurrentAssetID != e.sourceImg.ID || g1.Node.CurrentAssetID == "" || g1.Node.CurrentAssetID != g2.Node.CurrentAssetID || g2.ZIndex != 2 {
			t.Fatalf("create nodes = %#v / %#v / %#v", createdSame, g1, g2)
		}
		if got := testkit.RowCount(t, e.services.Store, "SELECT COUNT(*) FROM project_assets WHERE project_id=? AND blob_id=?", e.shared.ID, e.sourceImg.BlobID); got != 1 {
			t.Fatalf("shared project assets = %d, want 1", got)
		}

		srcEmpty := must(e.services.Projects.CreateCanvasNode(e.ctx, e.source.ID, "image", 0, 0))(t).Node
		if filled := must(e.services.Nodes.FillEmptyNodeFromLibraryItem(e.ctx, srcEmpty.ID, e.projItem.ID))(t); filled.CurrentAssetID != e.sourceImg.ID {
			t.Fatalf("same-project fill = %#v", filled)
		}
		tgtA, tgtB := must(e.services.Projects.CreateCanvasNode(e.ctx, e.target.ID, "image", 0, 0))(t).Node, must(e.services.Projects.CreateCanvasNode(e.ctx, e.target.ID, "image", 0, 0))(t).Node
		fA, fB := must(e.services.Nodes.FillEmptyNodeFromLibraryItem(e.ctx, tgtA.ID, e.globItem.ID))(t), must(e.services.Nodes.FillEmptyNodeFromLibraryItem(e.ctx, tgtB.ID, e.globItem.ID))(t)
		if fA.CurrentAssetID == "" || fA.CurrentAssetID != fB.CurrentAssetID {
			t.Fatalf("global fill = %#v / %#v", fA, fB)
		}

		added := must(e.services.Nodes.AddConfigLibraryReference(e.ctx, e.targetNode.ID, e.configRevision, e.globItem.ID, "reference"))(t)
		if len(added.References) != 2 || added.References[0].SourceNodeID != e.wireSource.ID || added.References[1].Media == nil {
			t.Fatalf("global add ref = %#v", added)
		}

		srcWireImg := mustImportPNG(t, e.services, e.source.ID, "src-wire.png", 6, 4, 30)
		srcWire, srcTarget := must(e.services.Projects.CreateCanvasNode(e.ctx, e.source.ID, "image", 0, 0))(t).Node, must(e.services.Projects.CreateCanvasNode(e.ctx, e.source.ID, "image", 0, 0))(t).Node
		must(e.services.Nodes.FillEmptyNodeFromAsset(e.ctx, srcWire.ID, srcWireImg.ID))(t)
		mustOK(t, e.services.Nodes.AddNodeReference(e.ctx, srcWire.ID, srcTarget.ID))
		srcConfig := must(e.services.Nodes.GetNodeConfig(e.ctx, srcTarget.ID))(t)
		if applied := must(e.services.Nodes.ApplySavedPrompt(e.ctx, srcTarget.ID, int64(srcConfig.Revision), testWireSignature(srcConfig.References), "prompt-project"))(t); !generation.PromptTokensEqual(applied.Prompt, generation.PromptTokensFromText("项目提示词")) || len(applied.References) != 2 || applied.References[0].SourceNodeID != srcWire.ID {
			t.Fatalf("same-project apply prompt = %#v", applied)
		}

		appliedGlobal := must(e.services.Nodes.ApplySavedPrompt(e.ctx, e.targetNode.ID, int64(added.Revision), testWireSignature(added.References), "prompt-global"))(t)
		if !generation.PromptTokensEqual(appliedGlobal.Prompt, generation.PromptTokensFromText("全局提示词")) || len(appliedGlobal.References) != 3 ||
			appliedGlobal.References[0].SourceNodeID != e.wireSource.ID ||
			appliedGlobal.References[1].Role != "reference" || appliedGlobal.References[2].Role != "last_frame" ||
			appliedGlobal.References[1].AssetID == "" || appliedGlobal.References[1].AssetID != appliedGlobal.References[2].AssetID {
			t.Fatalf("global apply prompt = %#v", appliedGlobal)
		}
		var locs []string
		for _, u := range must(e.services.Assets.AssetUsages(e.ctx, appliedGlobal.References[1].AssetID))(t) {
			if u.NodeID == e.targetNode.ID && u.Kind == "node_config" && u.Tier == asset.UsageTierBlocking {
				locs = append(locs, u.Location)
			}
		}
		slices.Sort(locs)
		if !slices.Equal(locs, []string{"config:reference:1:reference", "config:reference:2:last_frame"}) {
			t.Fatalf("global prompt usages = %v", locs)
		}
		if got := testkit.RowCount(t, e.services.Store, "SELECT COUNT(*) FROM blobs WHERE id=?", e.sourceImg.BlobID); got != 1 {
			t.Fatalf("shared blob rows = %d, want 1", got)
		}
	})
}

func testWireSignature(references []node.ReferenceSlot) string {
	type entry struct {
		SourceNodeID string `json:"source_node_id"`
		AssetID      string `json:"asset_id"`
		Role         string `json:"role"`
	}
	entries := make([]entry, 0, len(references))
	for _, slot := range references {
		if slot.Kind != "node_reference" {
			continue
		}
		role := slot.Role
		if role == "" {
			role = "reference"
		}
		entries = append(entries, entry{SourceNodeID: slot.SourceNodeID, AssetID: slot.AssetID, Role: role})
	}
	raw, _ := json.Marshal(entries)
	return string(raw)
}
