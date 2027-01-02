package cli_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/cli"
	"github.com/k-azv/kurobako/internal/control"
	"github.com/k-azv/kurobako/internal/controlwire"
)

func TestShouldRunCLIRouting(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name    string
		goos    string
		args    []string
		wantCLI bool
		wantDir string
	}{
		{"empty opens gui", "linux", nil, false, ""},
		{"only data dir space", "linux", []string{"--data-dir", "/tmp/kb"}, false, "/tmp/kb"},
		{"only data dir equals", "linux", []string{"--data-dir=/tmp/kb"}, false, "/tmp/kb"},
		{"macos psn opens gui", "darwin", []string{"-psn_0_12345"}, false, ""},
		{"macos psn with data dir", "darwin", []string{"-psn_0_12345", "--data-dir", "/tmp/kb"}, false, "/tmp/kb"},
		{"linux psn goes to cli", "linux", []string{"-psn_0_12345"}, true, ""},
		{"missing data dir value goes to cli", "linux", []string{"--data-dir"}, true, ""},
		{"subcommand goes to cli", "linux", []string{"status"}, true, ""},
		{"data dir plus subcommand goes to cli", "linux", []string{"--data-dir", "/tmp/kb", "status"}, true, ""},
		{"typo goes to cli", "linux", []string{"projct"}, true, ""},
		{"help goes to cli", "linux", []string{"--help"}, true, ""},
		{"version goes to cli", "linux", []string{"--version"}, true, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := cli.ShouldRunCLIForOS(tc.args, tc.goos); got != tc.wantCLI {
				t.Fatalf("ShouldRunCLIForOS(%v, %q) = %v, want %v", tc.args, tc.goos, got, tc.wantCLI)
			}
			if !tc.wantCLI {
				if got := cli.ExtractDesktopDataDirForOS(tc.args, tc.goos); got != tc.wantDir {
					t.Fatalf("ExtractDesktopDataDirForOS(%v, %q) = %q, want %q", tc.args, tc.goos, got, tc.wantDir)
				}
			}
		})
	}
}

func TestOfflineVersionHelpAndParseErrors(t *testing.T) {
	t.Parallel()
	run := func(args ...string) (int, string, string) {
		var stdout, stderr bytes.Buffer
		code := cli.Run(context.Background(), args, cli.Options{
			Version: "0.1.0",
			Stdout:  &stdout,
			Stderr:  &stderr,
		})
		return code, stdout.String(), stderr.String()
	}

	if code, out, errOut := run("--version"); code != 0 || errOut != "" || out != "kurobako 0.1.0\n" {
		t.Fatalf("--version = (%d, %q, %q)", code, out, errOut)
	}
	if code, out, errOut := run("--help"); code != 0 || errOut != "" || !strings.Contains(out, "status") || !strings.Contains(out, "--data-dir") {
		t.Fatalf("--help = (%d, %q, %q)", code, out, errOut)
	}
	if code, out, errOut := run("status", "--help"); code != 0 || errOut != "" || !strings.Contains(out, "kurobako status") {
		t.Fatalf("status --help = (%d, %q, %q)", code, out, errOut)
	}

	for _, tc := range []struct {
		name     string
		args     []string
		wantCode string
	}{
		{"unknown command", []string{"projct"}, controlwire.CodeUnknownCommand},
		{"unknown flag", []string{"status", "--bogus"}, controlwire.CodeInvalidArgs},
		{"unexpected arg", []string{"status", "extra"}, controlwire.CodeInvalidArgs},
		{"missing data-dir value", []string{"--data-dir"}, controlwire.CodeInvalidArgs},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, out, errOut := run(tc.args...)
			if code != controlwire.ExitInvalidArgs || errOut != "" {
				t.Fatalf("args %v = code %d stderr %q stdout %q", tc.args, code, errOut, out)
			}
			if strings.Count(strings.TrimSuffix(out, "\n"), "\n") != 0 {
				t.Fatalf("default JSON output must be single-line: %q", out)
			}
			var env controlwire.ErrorEnvelope
			if err := json.Unmarshal([]byte(out), &env); err != nil || env.OK || env.Schema != controlwire.EnvelopeSchema || env.Error == nil || env.Error.Code != tc.wantCode {
				t.Fatalf("unexpected error envelope: %q (err=%v)", out, err)
			}
		})
	}
}

// serial: 使用 t.Setenv 修改 HTTP/HTTPS/ALL_PROXY 与 KUROBAKO_DATA_DIR 环境变量
func TestCLIStatusOnlineRelativeDataDirAndProxyBypass(t *testing.T) {
	base := t.TempDir()
	relDir := filepath.Join("nested", "data")
	absDir := filepath.Join(base, relDir)
	groupID := "grp_42"
	srv, err := control.Start(control.Options{
		DataDir: absDir,
		Version: "0.9.9",
		ActiveWorkspace: func(context.Context) (*controlwire.ActiveWorkspace, error) {
			return &controlwire.ActiveWorkspace{
				ProjectID:       "proj_7",
				SelectedNodeIDs: []string{},
				SelectedGroupID: &groupID,
				ViewportCenter:  controlwire.ViewportPoint{X: 10, Y: 20},
				Zoom:            2,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("control.Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.CloseForQuit(context.Background()) })

	// Set bogus system proxies and a decoy KUROBAKO_DATA_DIR to verify both proxy bypass and --data-dir precedence.
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	t.Setenv("ALL_PROXY", "http://127.0.0.1:1")
	t.Setenv("KUROBAKO_DATA_DIR", filepath.Join(base, "wrong"))

	var stdout, stderr bytes.Buffer
	code := cli.Run(context.Background(), []string{"--data-dir", relDir, "status"}, cli.Options{
		Version: "0.9.9",
		Cwd:     base,
		Stdout:  &stdout,
		Stderr:  &stderr,
	})
	if code != controlwire.ExitOK || stderr.Len() != 0 {
		t.Fatalf("status = (%d, out=%q, err=%q)", code, stdout.String(), stderr.String())
	}
	if strings.Count(strings.TrimSuffix(stdout.String(), "\n"), "\n") != 0 {
		t.Fatalf("default output must be single-line JSON: %q", stdout.String())
	}
	var env controlwire.Envelope[controlwire.StatusResult]
	if err := json.Unmarshal(stdout.Bytes(), &env); err != nil || !env.OK || env.Data == nil {
		t.Fatalf("decode status: %q (err=%v)", stdout.String(), err)
	}
	if !env.Data.Online || env.Data.Version != "0.9.9" || env.Data.DataDir != absDir {
		t.Fatalf("unexpected status meta: %+v", env.Data)
	}
	if env.Data.ActiveWorkspace == nil || env.Data.ActiveWorkspace.ProjectID != "proj_7" || *env.Data.ActiveWorkspace.SelectedGroupID != groupID {
		t.Fatalf("unexpected active_workspace: %+v", env.Data.ActiveWorkspace)
	}

	// --pretty prints indented JSON, and --debug writes diagnostics to stderr.
	stdout.Reset()
	stderr.Reset()
	code = cli.Run(context.Background(), []string{"status", "--data-dir", absDir, "--pretty", "--debug"}, cli.Options{
		Version: "0.9.9",
		Stdout:  &stdout,
		Stderr:  &stderr,
	})
	if code != controlwire.ExitOK || !strings.Contains(stdout.String(), "\n  \"ok\": true") || stderr.Len() == 0 {
		t.Fatalf("pretty+debug = (%d, out=%q, err=%q)", code, stdout.String(), stderr.String())
	}
}

func TestCLIStatusOfflineStaleCleanupStartupRetryAndAuthFailure(t *testing.T) {
	t.Parallel()

	t.Run("stale_discovery_cleaned_when_unlocked", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		if err := controlwire.WriteDiscoveryAtomic(dir, controlwire.Discovery{
			SchemaVersion: controlwire.DiscoverySchemaVersion,
			Addr:          "127.0.0.1:1",
			Token:         "stale-token",
			DataDir:       dir,
		}); err != nil {
			t.Fatalf("write stale discovery: %v", err)
		}
		var stdout, stderr bytes.Buffer
		code := cli.Run(context.Background(), []string{"--data-dir", dir, "status"}, cli.Options{
			Stdout: &stdout, Stderr: &stderr, RetryWindow: 200 * time.Millisecond,
		})
		if code != controlwire.ExitHostUnavailable || stderr.Len() != 0 {
			t.Fatalf("offline = (%d, out=%q, err=%q)", code, stdout.String(), stderr.String())
		}
		var env controlwire.ErrorEnvelope
		if err := json.Unmarshal(stdout.Bytes(), &env); err != nil || env.Error == nil || env.Error.Code != controlwire.CodeDesktopNotRunning {
			t.Fatalf("want desktop_not_running, got %q", stdout.String())
		}
		if _, err := os.Stat(controlwire.DiscoveryPath(dir)); !os.IsNotExist(err) {
			t.Fatalf("stale discovery was not lazily removed: %v", err)
		}
	})

	t.Run("startup_race_retries_while_lock_held", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		lockPath := filepath.Join(dir, controlwire.LockFileName)
		lockFile, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
		if err != nil {
			t.Fatalf("open lock: %v", err)
		}
		if err := controlwire.LockFile(lockFile); err != nil {
			_ = lockFile.Close()
			t.Fatalf("LockFile: %v", err)
		}
		defer func() { _ = controlwire.UnlockFile(lockFile); _ = lockFile.Close() }()

		var startedSrv *control.Server
		defer func() {
			if startedSrv != nil {
				_ = startedSrv.CloseForQuit(context.Background())
			}
		}()
		srvReady := make(chan struct{})
		go func() {
			time.Sleep(80 * time.Millisecond)
			s, sErr := control.Start(control.Options{DataDir: dir, Version: "0.1.0"})
			if sErr == nil {
				startedSrv = s
			}
			close(srvReady)
		}()

		var stdout, stderr bytes.Buffer
		code := cli.Run(context.Background(), []string{"--data-dir", dir, "status"}, cli.Options{
			Stdout:      &stdout,
			Stderr:      &stderr,
			RetryWindow: 2500 * time.Millisecond,
			RetryDelay:  15 * time.Millisecond,
		})
		<-srvReady
		if code != controlwire.ExitOK || stderr.Len() != 0 {
			t.Fatalf("startup retry = (%d, out=%q, err=%q)", code, stdout.String(), stderr.String())
		}
	})

	t.Run("auth_failure_maps_exit_3_and_preserves_discovery", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"schema":"kurobako.cli/v1","ok":false,"error":{"code":"control_auth_failed","message":"unauthorized","retryable":false}}`))
		}))
		t.Cleanup(srv.Close)
		addr := strings.TrimPrefix(srv.URL, "http://")
		if err := controlwire.WriteDiscoveryAtomic(dir, controlwire.Discovery{
			SchemaVersion: controlwire.DiscoverySchemaVersion,
			Addr:          addr,
			Token:         "wrong-token",
			DataDir:       dir,
		}); err != nil {
			t.Fatalf("write discovery: %v", err)
		}

		var stdout, stderr bytes.Buffer
		code := cli.Run(context.Background(), []string{"--data-dir", dir, "status"}, cli.Options{
			Stdout: &stdout, Stderr: &stderr,
		})
		if code != controlwire.ExitHostUnavailable || stderr.Len() != 0 {
			t.Fatalf("auth fail = (%d, out=%q, err=%q)", code, stdout.String(), stderr.String())
		}
		var env controlwire.ErrorEnvelope
		if err := json.Unmarshal(stdout.Bytes(), &env); err != nil || env.Error == nil || env.Error.Code != controlwire.CodeControlAuthFailed {
			t.Fatalf("want control_auth_failed, got %q", stdout.String())
		}
		if _, err := os.Stat(controlwire.DiscoveryPath(dir)); err != nil {
			t.Fatalf("401 unexpectedly removed discovery file: %v", err)
		}
	})

	t.Run("non_wait_body_read_failure_returns_control_connection_broken", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			hj, ok := w.(http.Hijacker)
			if !ok {
				return
			}
			conn, bufrw, err := hj.Hijack()
			if err != nil {
				return
			}
			_, _ = bufrw.WriteString("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{")
			_ = bufrw.Flush()
			_ = conn.Close()
		}))
		t.Cleanup(srv.Close)
		if err := controlwire.WriteDiscoveryAtomic(dir, controlwire.Discovery{
			SchemaVersion: controlwire.DiscoverySchemaVersion,
			Addr:          strings.TrimPrefix(srv.URL, "http://"),
			Token:         "trunc-token",
			DataDir:       dir,
		}); err != nil {
			t.Fatalf("write discovery: %v", err)
		}

		var stdout, stderr bytes.Buffer
		code := cli.Run(context.Background(), []string{"--data-dir", dir, "status"}, cli.Options{
			Stdout: &stdout, Stderr: &stderr,
		})
		if code != controlwire.ExitHostUnavailable || stderr.Len() != 0 {
			t.Fatalf("truncated body = (%d, out=%q, err=%q)", code, stdout.String(), stderr.String())
		}
		var env controlwire.ErrorEnvelope
		if err := json.Unmarshal(stdout.Bytes(), &env); err != nil || env.OK || env.Error == nil ||
			env.Error.Code != controlwire.CodeControlConnectionBroken || !env.Error.Retryable || env.Error.Hint != "" {
			t.Fatalf("want control_connection_broken, got %q (err=%v)", stdout.String(), err)
		}
	})
}
