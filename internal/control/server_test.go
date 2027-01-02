package control

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/app"
	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func doRequest(t *testing.T, method, url, authHeader string, body io.Reader) (*http.Response, []byte) {
	t.Helper()
	req, err := http.NewRequest(method, url, body)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	if authHeader != "" {
		req.Header.Set("Authorization", authHeader)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := controlwire.NewLoopbackClient(3 * time.Second).Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	raw, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return resp, raw
}

func TestControlServerDiscoveryAuthAndBoundaries(t *testing.T) {
	t.Parallel()
	dir := filepath.Join(t.TempDir(), "ctl")
	srv, err := Start(Options{DataDir: dir, Version: "0.1.0"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.CloseForQuit(context.Background()) })

	disc, err := controlwire.ReadDiscovery(dir)
	if err != nil {
		t.Fatalf("ReadDiscovery: %v", err)
	}
	if disc.Addr != srv.listener.Addr().String() || disc.Token != srv.token || disc.DataDir != dir || disc.Version != "0.1.0" || disc.PID != os.Getpid() {
		t.Fatalf("unexpected discovery: %+v", disc)
	}
	if runtime.GOOS != "windows" {
		if info, err := os.Stat(controlwire.DiscoveryPath(dir)); err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("discovery mode = %v, err = %v", info, err)
		}
	}

	baseURL := "http://" + disc.Addr
	bearer := "Bearer " + disc.Token
	cases := []struct {
		name       string
		method     string
		path       string
		auth       string
		body       io.Reader
		wantStatus int
		wantCode   string
	}{
		{"health missing token", http.MethodGet, controlwire.HealthPath, "", nil, http.StatusUnauthorized, controlwire.CodeControlAuthFailed},
		{"health wrong token", http.MethodGet, controlwire.HealthPath, "Bearer wrong-token", nil, http.StatusUnauthorized, controlwire.CodeControlAuthFailed},
		{"query token rejected", http.MethodGet, controlwire.HealthPath + "?token=" + disc.Token, "", nil, http.StatusUnauthorized, controlwire.CodeControlAuthFailed},
		{"oversized body rejected", http.MethodPost, controlwire.OpsPrefix + controlwire.OpStatus, bearer, bytes.NewReader(bytes.Repeat([]byte("a"), controlwire.MaxRequestBytes+1)), http.StatusRequestEntityTooLarge, controlwire.CodeRequestTooLarge},
		{"invalid json rejected", http.MethodPost, controlwire.OpsPrefix + controlwire.OpStatus, bearer, strings.NewReader("{bad"), http.StatusBadRequest, controlwire.CodeInvalidJSON},
		{"wrong method rejected", http.MethodGet, controlwire.OpsPrefix + controlwire.OpStatus, bearer, nil, http.StatusMethodNotAllowed, controlwire.CodeMethodNotAllowed},
		{"unknown op rejected", http.MethodPost, controlwire.OpsPrefix + "no_such_op", bearer, strings.NewReader("{}"), http.StatusNotFound, controlwire.CodeUnknownOp},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp, raw := doRequest(t, tc.method, baseURL+tc.path, tc.auth, tc.body)
			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("status = %d, want %d, body = %s", resp.StatusCode, tc.wantStatus, raw)
			}
			if acao := resp.Header.Get("Access-Control-Allow-Origin"); acao != "" {
				t.Fatalf("unexpected ACAO header %q", acao)
			}
			var env controlwire.ErrorEnvelope
			if err := json.Unmarshal(raw, &env); err != nil || env.OK || env.Schema != controlwire.EnvelopeSchema || env.Error == nil || env.Error.Code != tc.wantCode {
				t.Fatalf("unexpected error envelope: %s (err=%v)", raw, err)
			}
		})
	}

	resp, raw := doRequest(t, http.MethodGet, baseURL+controlwire.HealthPath, bearer, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("health status = %d, body = %s", resp.StatusCode, raw)
	}
	var healthEnv controlwire.Envelope[controlwire.HealthResult]
	if err := json.Unmarshal(raw, &healthEnv); err != nil || !healthEnv.OK || healthEnv.Data == nil || !healthEnv.Data.OK || healthEnv.Data.PID != os.Getpid() {
		t.Fatalf("unexpected health envelope: %s (err=%v)", raw, err)
	}
}

func TestControlStatusActiveWorkspaceAndTimeout(t *testing.T) {
	t.Parallel()
	groupID := "grp_1"
	wantWS := &controlwire.ActiveWorkspace{
		ProjectID:       "proj_1",
		SelectedNodeIDs: []string{},
		SelectedGroupID: &groupID,
		ViewportCenter:  controlwire.ViewportPoint{X: 120.5, Y: -40},
		Zoom:            1.25,
	}
	for _, tc := range []struct {
		name string
		fn   func(context.Context) (*controlwire.ActiveWorkspace, error)
		want *controlwire.ActiveWorkspace
	}{
		{"workspace_present", func(context.Context) (*controlwire.ActiveWorkspace, error) { return wantWS, nil }, wantWS},
		{"workspace_nil", func(context.Context) (*controlwire.ActiveWorkspace, error) { return nil, nil }, nil},
		{"workspace_timeout", func(ctx context.Context) (*controlwire.ActiveWorkspace, error) {
			<-ctx.Done()
			return wantWS, ctx.Err()
		}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			dir := t.TempDir()
			srv, err := Start(Options{
				DataDir:          dir,
				Version:          "0.2.0",
				WorkspaceTimeout: 60 * time.Millisecond,
				ActiveWorkspace:  tc.fn,
			})
			if err != nil {
				t.Fatalf("Start: %v", err)
			}
			t.Cleanup(func() { _ = srv.CloseForQuit(context.Background()) })

			resp, raw := doRequest(t, http.MethodPost, "http://"+srv.listener.Addr().String()+controlwire.OpsPrefix+controlwire.OpStatus, "Bearer "+srv.token, strings.NewReader("{}"))
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("status = %d, body = %s", resp.StatusCode, raw)
			}
			if strings.Contains(string(raw), "window_visible") {
				t.Fatalf("status leaked window_visible: %s", raw)
			}
			var env controlwire.Envelope[controlwire.StatusResult]
			if err := json.Unmarshal(raw, &env); err != nil || !env.OK || env.Data == nil {
				t.Fatalf("decode status: %s (err=%v)", raw, err)
			}
			if !env.Data.Online || env.Data.Version != "0.2.0" || env.Data.DataDir != dir {
				t.Fatalf("status meta = %+v", env.Data)
			}
			if tc.want == nil {
				if env.Data.ActiveWorkspace != nil || !strings.Contains(string(raw), `"active_workspace":null`) {
					t.Fatalf("want explicit active_workspace:null, got %s", raw)
				}
			} else {
				got := env.Data.ActiveWorkspace
				if got == nil || got.ProjectID != tc.want.ProjectID || got.SelectedGroupID == nil || *got.SelectedGroupID != groupID || got.Zoom != tc.want.Zoom {
					t.Fatalf("active_workspace = %+v, want %+v", got, tc.want)
				}
			}
		})
	}
}

func TestControlServerCloseForQuitWakesWaitWithFreshSnapshotCtx(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	srv, err := Start(Options{DataDir: dir, Version: "0.1.0", ShutdownTimeout: 250 * time.Millisecond})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	entered := make(chan struct{})
	snapshotCtxAlive := make(chan bool, 1)
	registerOp(srv, "test_wait", func(ctx context.Context, _ struct{}) (struct{}, error) {
		close(entered)
		select {
		case <-srv.WaitDone():
			snapCtx, cancel := srv.SnapshotContext()
			defer cancel()
			snapshotCtxAlive <- snapCtx.Err() == nil && srv.IsClosing()
			return struct{}{}, ErrDesktopShuttingDown
		case <-ctx.Done():
			return struct{}{}, ctx.Err()
		}
	})

	respCh := make(chan int, 1)
	codeCh := make(chan string, 1)
	go func() {
		resp, raw := doRequest(t, http.MethodPost, "http://"+srv.listener.Addr().String()+controlwire.OpsPrefix+"test_wait", "Bearer "+srv.token, strings.NewReader("{}"))
		respCh <- resp.StatusCode
		var env controlwire.ErrorEnvelope
		_ = json.Unmarshal(raw, &env)
		if env.Error != nil {
			codeCh <- env.Error.Code
		} else {
			codeCh <- ""
		}
	}()
	<-entered

	// Replace discovery token on disk before closing to confirm token-verified delete won't remove successor file.
	other := controlwire.Discovery{
		SchemaVersion: controlwire.DiscoverySchemaVersion,
		Addr:          "127.0.0.1:49999",
		Token:         "successor-token",
		DataDir:       dir,
	}
	if err := controlwire.WriteDiscoveryAtomic(dir, other); err != nil {
		t.Fatalf("WriteDiscoveryAtomic successor: %v", err)
	}

	if err := srv.CloseForQuit(context.Background()); err != nil {
		t.Fatalf("CloseForQuit: %v", err)
	}
	// Second call must be idempotent.
	if err := srv.CloseForQuit(context.Background()); err != nil {
		t.Fatalf("second CloseForQuit: %v", err)
	}
	if alive := <-snapshotCtxAlive; !alive {
		t.Fatal("snapshot context was cancelled on wait wake-up")
	}
	if status := <-respCh; status != http.StatusServiceUnavailable {
		t.Fatalf("awakened wait status = %d, want 503", status)
	}
	if code := <-codeCh; code != controlwire.CodeDesktopShuttingDown {
		t.Fatalf("awakened wait code = %q, want %q", code, controlwire.CodeDesktopShuttingDown)
	}
	if disc, err := controlwire.ReadDiscovery(dir); err != nil || disc.Token != "successor-token" {
		t.Fatalf("successor discovery file was clobbered: %+v, err=%v", disc, err)
	}
}

func TestControlServerTranslatesAppErrorWithoutLeakingRawText(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	srv, err := Start(Options{DataDir: dir, Version: "0.1.0"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.CloseForQuit(context.Background()) })

	registerOp(srv, "test_conflict", func(context.Context, struct{}) (struct{}, error) {
		return struct{}{}, platform.NewAppError(controlwire.CodeConfigRevisionConflict, map[string]string{"expected": "2", "actual": "3"})
	})
	registerOp(srv, "test_secret_err", func(context.Context, struct{}) (struct{}, error) {
		return struct{}{}, io.ErrUnexpectedEOF
	})

	resp, raw := doRequest(t, http.MethodPost, "http://"+srv.listener.Addr().String()+controlwire.OpsPrefix+"test_conflict", "Bearer "+srv.token, strings.NewReader("{}"))
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("conflict status = %d, body = %s", resp.StatusCode, raw)
	}
	var env controlwire.ErrorEnvelope
	if err := json.Unmarshal(raw, &env); err != nil || env.Error == nil || env.Error.Code != controlwire.CodeConfigRevisionConflict || env.Error.Params["actual"] != "3" {
		t.Fatalf("unexpected conflict envelope: %s (err=%v)", raw, err)
	}

	resp, raw = doRequest(t, http.MethodPost, "http://"+srv.listener.Addr().String()+controlwire.OpsPrefix+"test_secret_err", "Bearer "+srv.token, strings.NewReader("{}"))
	if resp.StatusCode != http.StatusInternalServerError || strings.Contains(string(raw), "EOF") {
		t.Fatalf("unexpected internal error response: %d %s", resp.StatusCode, raw)
	}
}

func TestTaskDetailOmitsAdoptedAsCurrentWhenNodeMissing(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	services, err := app.Assemble(ctx, app.Options{
		DataDir: dataDir,
		DBPath:  filepath.Join(dataDir, "kurobako.db"),
	})
	if err != nil {
		t.Fatalf("app.Assemble: %v", err)
	}
	t.Cleanup(func() { _ = services.Close() })

	proj, err := services.Projects.CreateProject(ctx, "Missing Node Task Projection")
	if err != nil {
		t.Fatalf("CreateProject: %v", err)
	}
	imgPath := filepath.Join(t.TempDir(), "img.png")
	if err := os.WriteFile(imgPath, testkit.PNG(4, 4), 0o600); err != nil {
		t.Fatalf("write png: %v", err)
	}
	imgAsset, err := services.Assets.ImportMediaFile(ctx, proj.ID, imgPath)
	if err != nil {
		t.Fatalf("ImportMediaFile: %v", err)
	}
	if _, err := services.Store.Transaction(ctx, []sqlite.Statement{
		{
			SQL: `INSERT INTO generation_tasks(
				id,project_id,node_id,node_kind,target_kind,driver_kind,status,provider_id,model_id,input_mode,
				output_asset_id,created_at,updated_at,finished_at
			) VALUES('t-missing-node',?,'missing-node','image','node','cloud','succeeded','prov','model','text-to-image',?,1,2,2)`,
			Args: []any{proj.ID, imgAsset.ID},
		},
		{
			SQL: `INSERT INTO generation_versions(
				id,project_id,node_id,task_id,version_number,output_asset_id,created_at
			) VALUES('ver-missing-node',?,'missing-node','t-missing-node',2,?,2)`,
			Args: []any{proj.ID, imgAsset.ID},
		},
	}); err != nil {
		t.Fatalf("insert task/version: %v", err)
	}

	srv, err := Start(Options{Services: services, DataDir: dataDir, Version: "0.1.0"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.CloseForQuit(context.Background()) })

	resp, raw := doRequest(t, http.MethodPost, "http://"+srv.listener.Addr().String()+controlwire.OpsPrefix+controlwire.OpTaskGet, "Bearer "+srv.token, strings.NewReader(`{"task_id":"t-missing-node"}`))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("task.get status = %d, body = %s", resp.StatusCode, raw)
	}
	var env controlwire.Envelope[map[string]json.RawMessage]
	if err := json.Unmarshal(raw, &env); err != nil || !env.OK || env.Data == nil {
		t.Fatalf("decode raw task detail: %s (err=%v)", raw, err)
	}
	if _, exists := (*env.Data)["adopted_as_current"]; exists {
		t.Fatalf("adopted_as_current must be omitted when node lookup fails, got %s", raw)
	}
	var detailEnv controlwire.Envelope[controlwire.TaskDetail]
	if err := json.Unmarshal(raw, &detailEnv); err != nil || detailEnv.Data == nil ||
		detailEnv.Data.VersionID != "ver-missing-node" || detailEnv.Data.VersionNumber == nil || *detailEnv.Data.VersionNumber != 2 {
		t.Fatalf("unexpected task detail: %s (err=%v)", raw, err)
	}
}
