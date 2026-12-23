package node_test

import (
	"encoding/json"
	"runtime"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestNodeVersionPreviewsBatchAndLifecycle(t *testing.T) {
	t.Parallel()
	assertJSONOmitted := func(t *testing.T, record node.Node) {
		t.Helper()
		raw, err := json.Marshal(record)
		if err != nil {
			t.Fatal(err)
		}
		var payload map[string]any
		if err := json.Unmarshal(raw, &payload); err != nil {
			t.Fatal(err)
		}
		if _, exists := payload["version_previews"]; exists {
			t.Fatalf("node %s (%s, count=%d) unexpectedly serialized version_previews: %s",
				record.ID, record.Type, record.VersionCount, raw)
		}
		if len(record.VersionPreviews) != 0 {
			t.Fatalf("node %s VersionPreviews = %#v, want empty", record.ID, record.VersionPreviews)
		}
	}
	assertPreviewShape := func(t *testing.T, got []node.NodeVersionPreview, wantIDs []string, wantNumbers []int, wantThumb bool) {
		t.Helper()
		if len(got) != len(wantIDs) {
			t.Fatalf("VersionPreviews = %#v, want IDs %v", got, wantIDs)
		}
		for i, wantID := range wantIDs {
			item := got[i]
			if item.ID != wantID || item.VersionNumber != wantNumbers[i] {
				t.Fatalf("VersionPreviews[%d] = %#v, want id=%s number=%d", i, item, wantID, wantNumbers[i])
			}
			if item.Media == nil || item.Media.MediaURL == "" {
				t.Fatalf("VersionPreviews[%d].Media = %#v, want non-empty media_url", i, item.Media)
			}
			if (item.Media.ThumbnailURL != "") != wantThumb {
				t.Fatalf("VersionPreviews[%d].Media.ThumbnailURL = %q, wantNonEmpty=%v", i, item.Media.ThumbnailURL, wantThumb)
			}
			raw, err := json.Marshal(item)
			if err != nil {
				t.Fatal(err)
			}
			var fields map[string]any
			if err := json.Unmarshal(raw, &fields); err != nil {
				t.Fatal(err)
			}
			if len(fields) != 3 {
				t.Fatalf("VersionPreviews[%d] JSON fields = %#v, want only id/version_number/media", i, fields)
			}
			for _, key := range []string{"id", "version_number", "media"} {
				if _, ok := fields[key]; !ok {
					t.Fatalf("VersionPreviews[%d] JSON missing %q: %s", i, key, raw)
				}
			}
		}
	}

	t.Run("mixed_project_filters_orders_and_hydrates", func(t *testing.T) {
		t.Parallel()
		f := newTaskEngineFixture(t)
		proj, err := f.projects.CreateProject(f.ctx, "版本预览混合画布")
		if err != nil {
			t.Fatal(err)
		}
		insertProjVersion := func(nodeID, versionID string, number int, assetID string, createdAt int64) {
			t.Helper()
			if _, err := f.store.Transaction(f.ctx, []sqlite.Statement{{
				SQL:  `INSERT INTO generation_versions(id,project_id,node_id,task_id,version_number,output_asset_id,created_at) VALUES(?,?,?,NULL,?,?,?)`,
				Args: []any{versionID, proj.ID, nodeID, number, assetID, createdAt},
			}}); err != nil {
				t.Fatal(err)
			}
		}
		createCanvasNode := func(kind string, x float64) node.Node {
			t.Helper()
			cn, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, kind, x, 0)
			if err != nil {
				t.Fatal(err)
			}
			return cn.Node
		}

		img0 := createCanvasNode("image", 0)
		img1 := createCanvasNode("image", 240)
		img2 := createCanvasNode("image", 480)
		img5 := createCanvasNode("image", 720)
		vid4 := createCanvasNode("video", 960)
		aud3 := createCanvasNode("audio", 1200)
		txt2 := createCanvasNode("text", 1440)

		imgA1 := importTestImage(t, f.assets, proj.ID, "p-img-1.png", 640, 360)
		imgA2 := importTestImage(t, f.assets, proj.ID, "p-img-2.png", 640, 360)
		imgA3 := importTestImage(t, f.assets, proj.ID, "p-img-3.png", 640, 360)
		imgA4 := importTestImage(t, f.assets, proj.ID, "p-img-4.png", 640, 360)
		imgA5 := importTestImage(t, f.assets, proj.ID, "p-img-5.png", 640, 360)
		insertProjVersion(img1.ID, "img1-v1", 1, imgA1.ID, 10)
		insertProjVersion(img2.ID, "img2-v2", 2, imgA2.ID, 20)
		insertProjVersion(img2.ID, "img2-v1", 1, imgA1.ID, 10)
		// 刻意乱序插入，确保按版本号升序截断最近 3 版
		for _, v := range []struct {
			id      string
			num     int
			assetID string
			ts      int64
		}{
			{"img5-v5", 5, imgA5.ID, 50},
			{"img5-v2", 2, imgA2.ID, 20},
			{"img5-v4", 4, imgA4.ID, 40},
			{"img5-v1", 1, imgA1.ID, 10},
			{"img5-v3", 3, imgA3.ID, 30},
		} {
			insertProjVersion(img5.ID, v.id, v.num, v.assetID, v.ts)
		}

		vidAsset := importTestVideoMP4(t, f.assets, proj.ID, "clip.mp4")
		for num := 1; num <= 4; num++ {
			insertProjVersion(vid4.ID, "vid4-v"+string(rune('0'+num)), num, vidAsset.ID, int64(num*10))
		}
		audAsset := importTestAudioWAV(t, f.assets, proj.ID, "clip.wav")
		for num := 1; num <= 3; num++ {
			insertProjVersion(aud3.ID, "aud3-v"+string(rune('0'+num)), num, audAsset.ID, int64(num*10))
		}
		txtAsset, err := f.assets.CreateText(f.ctx, proj.ID, "脚本正文")
		if err != nil {
			t.Fatal(err)
		}
		insertProjVersion(txt2.ID, "txt2-v1", 1, txtAsset.ID, 10)
		insertProjVersion(txt2.ID, "txt2-v2", 2, txtAsset.ID, 20)

		wantVideoThumb := runtime.GOOS == "linux" || runtime.GOOS == "darwin"
		checkByID := func(t *testing.T, byID map[string]node.Node) {
			t.Helper()
			assertJSONOmitted(t, byID[img0.ID])
			assertJSONOmitted(t, byID[img1.ID])
			assertJSONOmitted(t, byID[aud3.ID])
			assertJSONOmitted(t, byID[txt2.ID])
			assertPreviewShape(t, byID[img2.ID].VersionPreviews, []string{"img2-v1", "img2-v2"}, []int{1, 2}, true)
			assertPreviewShape(t, byID[img5.ID].VersionPreviews, []string{"img5-v3", "img5-v4", "img5-v5"}, []int{3, 4, 5}, true)
			assertPreviewShape(t, byID[vid4.ID].VersionPreviews, []string{"vid4-v2", "vid4-v3", "vid4-v4"}, []int{2, 3, 4}, wantVideoThumb)
			if byID[img5.ID].VersionPreviews[0].Media.MediaURL != imgA3.MediaURL ||
				byID[img5.ID].VersionPreviews[0].Media.ThumbnailURL != imgA3.ThumbnailURL ||
				byID[img5.ID].VersionPreviews[2].Media.MediaURL != imgA5.MediaURL ||
				byID[img5.ID].VersionPreviews[2].Media.ThumbnailURL != imgA5.ThumbnailURL {
				t.Fatalf("img5 preview URLs mismatch: %#v", byID[img5.ID].VersionPreviews)
			}
		}

		summaries, err := f.nodes.ListProjectNodeSummaries(f.ctx, proj.ID)
		if err != nil {
			t.Fatal(err)
		}
		summaryByID := make(map[string]node.Node, len(summaries))
		for _, item := range summaries {
			summaryByID[item.ID] = item
		}
		checkByID(t, summaryByID)

		canvas, err := f.projects.GetCanvas(f.ctx, proj.ID)
		if err != nil {
			t.Fatal(err)
		}
		canvasByID := make(map[string]node.Node, len(canvas.Nodes))
		for _, cn := range canvas.Nodes {
			canvasByID[cn.Node.ID] = cn.Node
		}
		checkByID(t, canvasByID)

		detailByID := map[string]node.Node{}
		for _, id := range []string{img0.ID, img1.ID, img2.ID, img5.ID, vid4.ID, aud3.ID, txt2.ID} {
			detail, err := f.nodes.GetNode(f.ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			detailByID[id] = detail
		}
		checkByID(t, detailByID)
	})

	t.Run("lifecycle_add_select_and_delete_stay_in_sync", func(t *testing.T) {
		t.Parallel()
		fake := testkit.NewMiniMaxFakeServer(t)
		fake.SetMediaBytes(testkit.PNG(640, 360), nil, nil)
		f := newMiniMaxEnv(t, defaultEngineOptions())
		proj, err := f.projects.CreateProject(f.ctx, "版本预览生命周期")
		if err != nil {
			t.Fatal(err)
		}
		provider := createMiniMaxProvider(t, f, "预览生命周期账号", fake.URL(), "preview-key")
		created, err := f.projects.CreateCanvasNode(f.ctx, proj.ID, "image", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		nodeID := created.Node.ID
		model := f.catalog.ResolveModelForNode(f.ctx, provider.ID, "image-01", generation.NodeKindImage)
		if _, err := f.nodes.SaveNodeConfig(f.ctx, nodeID, node.NodeConfig{
			ProviderID: provider.ID, ModelID: "image-01", InputMode: "text-to-image", Prompt: promptTokens("缩略图"),
			Params: generation.DefaultParamValues(model.Capabilities, "text-to-image"),
		}); err != nil {
			t.Fatal(err)
		}

		submitAndWait := func() {
			t.Helper()
			submitted, err := f.nodes.SubmitNodeTask(f.ctx, nodeID)
			if err != nil {
				t.Fatal(err)
			}
			waitForTask(t, f.catalog, submitted.ID, func(s generation.TaskSummary) bool {
				return s.Status == generation.TaskStatusSucceeded
			})
		}
		assertAllViews := func(wantIDs []string, wantNumbers []int) {
			t.Helper()
			detail, err := f.nodes.GetNode(f.ctx, nodeID)
			if err != nil {
				t.Fatal(err)
			}
			summaries, err := f.nodes.ListProjectNodeSummaries(f.ctx, proj.ID)
			if err != nil || len(summaries) != 1 {
				t.Fatalf("summaries = %#v, err=%v", summaries, err)
			}
			canvas, err := f.projects.GetCanvas(f.ctx, proj.ID)
			if err != nil || len(canvas.Nodes) != 1 {
				t.Fatalf("canvas = %#v, err=%v", canvas, err)
			}
			for _, view := range []node.Node{detail, summaries[0], canvas.Nodes[0].Node} {
				if len(wantIDs) == 0 {
					assertJSONOmitted(t, view)
				} else {
					assertPreviewShape(t, view.VersionPreviews, wantIDs, wantNumbers, true)
				}
			}
		}

		submitAndWait()
		assertAllViews(nil, nil)

		submitAndWait()
		submitAndWait()
		submitAndWait()
		vers, err := f.nodes.ListNodeVersions(f.ctx, nodeID)
		if err != nil || len(vers) != 4 {
			t.Fatalf("versions = %#v, err=%v", vers, err)
		}
		v1, v2, v3, v4 := vers[0], vers[1], vers[2], vers[3]
		assertAllViews([]string{v2.ID, v3.ID, v4.ID}, []int{2, 3, 4})

		selected, err := f.nodes.SelectNodeVersion(f.ctx, nodeID, v2.ID)
		if err != nil {
			t.Fatal(err)
		}
		if selected.SelectedVersionID != v2.ID {
			t.Fatalf("selected version = %q, want %q", selected.SelectedVersionID, v2.ID)
		}
		assertPreviewShape(t, selected.VersionPreviews, []string{v2.ID, v3.ID, v4.ID}, []int{2, 3, 4}, true)
		assertAllViews([]string{v2.ID, v3.ID, v4.ID}, []int{2, 3, 4})

		if _, err := f.nodes.DeleteGenerationVersion(f.ctx, nodeID, v4.ID); err != nil {
			t.Fatal(err)
		}
		assertAllViews([]string{v1.ID, v2.ID, v3.ID}, []int{1, 2, 3})

		if _, err := f.nodes.DeleteGenerationVersion(f.ctx, nodeID, v1.ID); err != nil {
			t.Fatal(err)
		}
		assertAllViews([]string{v2.ID, v3.ID}, []int{2, 3})

		if _, err := f.nodes.DeleteGenerationVersion(f.ctx, nodeID, v3.ID); err != nil {
			t.Fatal(err)
		}
		assertAllViews(nil, nil)
	})
}
