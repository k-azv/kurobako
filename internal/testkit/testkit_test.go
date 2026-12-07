package testkit_test

import (
	"bytes"
	"context"
	"encoding/json"
	"image/png"
	"io"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestStoreHelpers(t *testing.T) {
	t.Parallel()
	store := testkit.OpenStore(t, platform.Migration{
		Version: 1,
		Statements: []sqlite.Statement{
			{SQL: "CREATE TABLE parents (id TEXT PRIMARY KEY)"},
			{SQL: "CREATE TABLE children (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES parents(id))"},
		},
	})
	if _, err := store.Transaction(context.Background(), []sqlite.Statement{
		{SQL: "INSERT INTO parents(id) VALUES ('p1')"},
		{SQL: "INSERT INTO children(id, parent_id) VALUES ('c1', 'p1')"},
	}); err != nil {
		t.Fatal(err)
	}
	if got := testkit.RowCount(t, store, "SELECT COUNT(*) FROM children WHERE parent_id = ?", "p1"); got != 1 {
		t.Fatalf("RowCount = %d, want 1", got)
	}
	testkit.AssertForeignKeys(t, store)
	if testkit.NewMediaServer(t).Root() == "" || testkit.NewChanges(t) == nil {
		t.Fatal("NewMediaServer or NewChanges failed")
	}
}

func TestMediaBuilders(t *testing.T) {
	t.Parallel()
	cfg, err := png.DecodeConfig(bytes.NewReader(testkit.PNG(7, 5)))
	if err != nil || cfg.Width != 7 || cfg.Height != 5 {
		t.Fatalf("PNG decode config = %+v, err = %v", cfg, err)
	}
	if bytes.Equal(testkit.PNGShade(4, 4, 10), testkit.PNGShade(4, 4, 200)) {
		t.Fatal("PNGShade produced identical bytes for different shades")
	}
	path := testkit.WritePNG(t, "", "sample.png", 3, 2)
	if diskBytes, err := os.ReadFile(path); err != nil || !bytes.Equal(diskBytes, testkit.PNG(3, 2)) {
		t.Fatalf("WritePNG mismatch: err=%v len=%d", err, len(diskBytes))
	}
	wav := testkit.MinimalWAV()
	if len(wav) <= 44 || string(wav[0:4]) != "RIFF" || string(wav[8:12]) != "WAVE" {
		t.Fatalf("invalid MinimalWAV header: len=%d", len(wav))
	}
}

func TestWaitAndChangeRecorder(t *testing.T) {
	t.Parallel()
	var ready atomic.Bool
	go func() {
		time.Sleep(15 * time.Millisecond)
		ready.Store(true)
	}()
	testkit.Eventually(t, time.Second, "atomic flag", ready.Load)

	changes := testkit.NewChanges(t)
	rec := testkit.NewChangeRecorder(t, changes)
	go func() {
		time.Sleep(10 * time.Millisecond)
		changes.Publish(platform.Change{Resource: platform.NodeResource, ID: "n-1", Kind: "updated"})
	}()
	got := rec.WaitFor(t, time.Second, "node n-1", func(c platform.Change) bool {
		return c.Resource == platform.NodeResource && c.ID == "n-1"
	})
	if got.Kind != "updated" || len(rec.Snapshot()) != 1 {
		t.Fatalf("ChangeRecorder got=%+v snapshot=%v", got, rec.Snapshot())
	}
	rec.Reset()
	if len(rec.Snapshot()) != 0 {
		t.Fatal("Reset did not clear events")
	}
}

func TestMiniMaxFakeServerRoutesAndFaults(t *testing.T) {
	t.Parallel()
	srv := testkit.NewMiniMaxFakeServer(t)
	client := &http.Client{Timeout: 2 * time.Second}
	doReq := func(method, path, body string) (int, map[string]any) {
		t.Helper()
		req, _ := http.NewRequest(method, srv.URL()+path, bytes.NewBufferString(body))
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var parsed map[string]any
		raw, _ := io.ReadAll(resp.Body)
		_ = json.Unmarshal(raw, &parsed)
		return resp.StatusCode, parsed
	}

	srv.SetFault("/v1/image_generation", testkit.MiniMaxFault{
		Status: http.StatusServiceUnavailable, Body: `{"error":"busy"}`, Delay: 10 * time.Millisecond, Remaining: 1,
	})
	if code, _ := doReq(http.MethodPost, "/v1/image_generation", `{"model":"image-01"}`); code != http.StatusServiceUnavailable {
		t.Fatalf("first fault status = %d, want 503", code)
	}
	if code, body := doReq(http.MethodPost, "/v1/image_generation", `{"model":"image-01"}`); code != http.StatusOK || body["data"] == nil {
		t.Fatalf("recovered image status = %d, body = %v", code, body)
	}

	code, created := doReq(http.MethodPost, "/v2/video_generation", `{"model":"MiniMax-H3"}`)
	taskID, _ := created["task_id"].(string)
	if code != http.StatusOK || taskID == "" {
		t.Fatalf("v2 create = %d %v", code, created)
	}
	if delCode, _ := doReq(http.MethodDelete, "/v2/video_generation/"+taskID, ""); delCode != http.StatusOK {
		t.Fatalf("v2 delete = %d", delCode)
	}
	if _, qBody := doReq(http.MethodGet, "/v2/query/video_generation/"+taskID, ""); qBody["status"] != "cancelled" {
		t.Fatalf("v2 query after cancel = %v", qBody)
	}

	srv.SetTaskStatus("v1-expired-1", "expired")
	if expCode, _ := doReq(http.MethodGet, "/v1/query/video_generation?task_id=v1-expired-1", ""); expCode != http.StatusNotFound {
		t.Fatalf("expired v1 query = %d, want 404", expCode)
	}
	if srv.Count("/v1/image_generation") != 2 || srv.Count("/v2/query/video_generation/") != 1 {
		t.Fatalf("counts mismatch: img=%d v2q=%d", srv.Count("/v1/image_generation"), srv.Count("/v2/query/video_generation/"))
	}
}

func TestMiniMaxFakeServerConcurrentTaskStatus(t *testing.T) {
	t.Parallel()
	srv := testkit.NewMiniMaxFakeServer(t)
	srv.SetInitialV1Status("Processing")
	srv.SetInitialV2Status("queued")
	client := &http.Client{Timeout: 2 * time.Second}

	createTask := func(path string) string {
		t.Helper()
		resp, err := client.Post(srv.URL()+path, "application/json", bytes.NewBufferString(`{"model":"MiniMax-Hailuo-02"}`))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var body map[string]any
		if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		id, _ := body["task_id"].(string)
		if id == "" {
			t.Fatalf("empty task_id from %s: %v", path, body)
		}
		return id
	}
	v1ID := createTask("/v1/video_generation")
	v2ID := createTask("/v2/video_generation")

	var wg sync.WaitGroup
	query := func(url string) {
		defer wg.Done()
		for range 20 {
			resp, err := client.Get(url)
			if err != nil {
				t.Errorf("GET %s: %v", url, err)
				return
			}
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				t.Errorf("GET %s status = %d", url, resp.StatusCode)
				return
			}
		}
	}
	wg.Add(3)
	go query(srv.URL() + "/v1/query/video_generation?task_id=" + v1ID)
	go query(srv.URL() + "/v2/query/video_generation/" + v2ID)
	go func() {
		defer wg.Done()
		for i := range 20 {
			if i%2 == 0 {
				srv.CompleteQueued()
			} else {
				srv.SetTaskStatus(v1ID, "Processing")
				srv.SetTaskStatus(v2ID, "running")
			}
		}
	}()
	wg.Wait()
}
