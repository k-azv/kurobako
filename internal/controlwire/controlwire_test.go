package controlwire_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/controlwire"
)

// serial: 使用 t.Setenv 修改 XDG_CONFIG_HOME 与 KUROBAKO_DATA_DIR 环境变量
func TestResolveDataDirPrecedenceAndAbs(t *testing.T) {
	base := t.TempDir()
	flagRel := filepath.Join("rel", "flag-data")
	envDir := filepath.Join(base, "env-data")
	configHome := filepath.Join(base, "cfg")
	t.Setenv("XDG_CONFIG_HOME", configHome)
	t.Setenv("KUROBAKO_DATA_DIR", envDir)

	got, err := controlwire.ResolveDataDirFrom(flagRel, "Kurobako", base)
	if err != nil {
		t.Fatalf("ResolveDataDirFrom flag: %v", err)
	}
	wantFlag := filepath.Join(base, flagRel)
	if got != wantFlag {
		t.Fatalf("flag precedence = %q, want %q", got, wantFlag)
	}

	got, err = controlwire.ResolveDataDirFrom("", "Kurobako", base)
	if err != nil {
		t.Fatalf("ResolveDataDirFrom env: %v", err)
	}
	if got != envDir {
		t.Fatalf("env precedence = %q, want %q", got, envDir)
	}

	t.Setenv("KUROBAKO_DATA_DIR", "")
	t.Setenv("KUROBAKO_USER_DATA_DIR", filepath.Join(base, "legacy"))
	got, err = controlwire.ResolveDataDirFrom("", "Kurobako Dev", base)
	if err != nil {
		t.Fatalf("ResolveDataDirFrom default: %v", err)
	}
	cfgDir, err := os.UserConfigDir()
	if err != nil {
		t.Fatalf("os.UserConfigDir: %v", err)
	}
	wantDefault := filepath.Join(cfgDir, "Kurobako Dev")
	if got != wantDefault {
		t.Fatalf("default data dir = %q, want %q", got, wantDefault)
	}
}

func TestDiscoveryAtomicPermissionsAndTokenRemove(t *testing.T) {
	t.Parallel()
	dir := filepath.Join(t.TempDir(), "data")
	first := controlwire.Discovery{
		SchemaVersion: controlwire.DiscoverySchemaVersion,
		Addr:          "127.0.0.1:41234",
		Token:         "token-a",
		PID:           100,
		Version:       "0.1.0",
		DataDir:       dir,
		StartedAt:     time.Now().UTC().Format(time.RFC3339Nano),
	}
	if err := controlwire.WriteDiscoveryAtomic(dir, first); err != nil {
		t.Fatalf("WriteDiscoveryAtomic: %v", err)
	}
	if runtime.GOOS != "windows" {
		dirInfo, err := os.Stat(dir)
		if err != nil {
			t.Fatalf("stat dir: %v", err)
		}
		if perm := dirInfo.Mode().Perm(); perm != 0o700 {
			t.Fatalf("data dir perm = %04o, want 0700", perm)
		}
		fileInfo, err := os.Stat(controlwire.DiscoveryPath(dir))
		if err != nil {
			t.Fatalf("stat discovery: %v", err)
		}
		if perm := fileInfo.Mode().Perm(); perm != 0o600 {
			t.Fatalf("discovery perm = %04o, want 0600", perm)
		}
	}

	got, err := controlwire.ReadDiscovery(dir)
	if err != nil {
		t.Fatalf("ReadDiscovery: %v", err)
	}
	if got.Addr != first.Addr || got.Token != first.Token || got.Version != first.Version {
		t.Fatalf("ReadDiscovery = %+v, want %+v", got, first)
	}

	// Token mismatch must NOT remove successor discovery file.
	if err := controlwire.RemoveDiscoveryIfTokenMatches(dir, "wrong-token"); err != nil {
		t.Fatalf("RemoveDiscoveryIfTokenMatches mismatch: %v", err)
	}
	if _, err := os.Stat(controlwire.DiscoveryPath(dir)); err != nil {
		t.Fatalf("discovery removed on token mismatch: %v", err)
	}
	if err := controlwire.RemoveDiscoveryIfTokenMatches(dir, "token-a"); err != nil {
		t.Fatalf("RemoveDiscoveryIfTokenMatches match: %v", err)
	}
	if _, err := os.Stat(controlwire.DiscoveryPath(dir)); !os.IsNotExist(err) {
		t.Fatalf("discovery still exists after matching remove: %v", err)
	}

	// Schema mismatch is rejected.
	bad, _ := json.Marshal(controlwire.Discovery{
		SchemaVersion: 99,
		Addr:          "127.0.0.1:41234",
		Token:         "token-b",
		DataDir:       dir,
	})
	if err := os.WriteFile(controlwire.DiscoveryPath(dir), bad, 0o600); err != nil {
		t.Fatalf("write bad schema: %v", err)
	}
	if _, err := controlwire.ReadDiscovery(dir); err == nil {
		t.Fatal("ReadDiscovery accepted mismatched schema_version")
	}
}

func TestProbeLockHeldDoesNotCreateFileAndDetectsLock(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	held, err := controlwire.ProbeLockHeld(dir)
	if err != nil || held {
		t.Fatalf("ProbeLockHeld missing = (%v, %v), want (false, nil)", held, err)
	}
	if _, err := os.Stat(filepath.Join(dir, controlwire.LockFileName)); !os.IsNotExist(err) {
		t.Fatalf("ProbeLockHeld unexpectedly created lock file: %v", err)
	}

	lockPath := filepath.Join(dir, controlwire.LockFileName)
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		t.Fatalf("open lock: %v", err)
	}
	if err := controlwire.LockFile(f); err != nil {
		_ = f.Close()
		t.Fatalf("LockFile: %v", err)
	}
	held, err = controlwire.ProbeLockHeld(dir)
	if err != nil || !held {
		_ = controlwire.UnlockFile(f)
		_ = f.Close()
		t.Fatalf("ProbeLockHeld held = (%v, %v), want (true, nil)", held, err)
	}
	_ = controlwire.UnlockFile(f)
	_ = f.Close()

	held, err = controlwire.ProbeLockHeld(dir)
	if err != nil || held {
		t.Fatalf("ProbeLockHeld released = (%v, %v), want (false, nil)", held, err)
	}
}

// serial: 使用 t.Setenv 修改 HTTP/HTTPS/ALL_PROXY 与 NO_PROXY 环境变量
func TestLoopbackClientBypassesProxyAndRejectsNonLoopback(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(srv.Close)

	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	t.Setenv("ALL_PROXY", "http://127.0.0.1:1")
	t.Setenv("NO_PROXY", "")

	client := controlwire.NewLoopbackClient(2 * time.Second)
	resp, err := client.Get(srv.URL)
	if err != nil {
		t.Fatalf("loopback GET failed despite bypassing proxy: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if _, err := client.Get("http://192.0.2.1:1234/v1/health"); err == nil {
		t.Fatal("loopback client allowed non-loopback IP")
	}
}

func TestPublicErrorRegistryContracts(t *testing.T) {
	t.Parallel()
	specs := controlwire.ErrorSpecs()
	if len(specs) == 0 {
		t.Fatal("ErrorSpecs returned empty list")
	}
	seen := map[string]bool{}
	validExit := map[int]bool{
		controlwire.ExitOK:              true,
		controlwire.ExitFailed:          true,
		controlwire.ExitInvalidArgs:     true,
		controlwire.ExitHostUnavailable: true,
		controlwire.ExitTimeout:         true,
		controlwire.ExitConflict:        true,
		controlwire.ExitInterrupted:     true,
	}
	for _, spec := range specs {
		if spec.Code == "" || spec.Message == "" {
			t.Fatalf("incomplete error spec: %+v", spec)
		}
		if seen[spec.Code] {
			t.Fatalf("duplicate error code %q", spec.Code)
		}
		seen[spec.Code] = true
		if !validExit[spec.ExitCode] {
			t.Fatalf("error %q has invalid exit code %d", spec.Code, spec.ExitCode)
		}
	}
	specByCode := make(map[string]controlwire.ErrorSpec, len(specs))
	for _, spec := range specs {
		specByCode[spec.Code] = spec
	}
	for code, wantExit := range map[string]int{
		controlwire.CodeDesktopNotRunning:      controlwire.ExitHostUnavailable,
		controlwire.CodeDesktopShuttingDown:    controlwire.ExitHostUnavailable,
		controlwire.CodeControlAuthFailed:      controlwire.ExitHostUnavailable,
		controlwire.CodeInvalidArgs:            controlwire.ExitInvalidArgs,
		controlwire.CodeConfigValidationFailed: controlwire.ExitInvalidArgs,
		controlwire.CodeConfigRevisionConflict: controlwire.ExitConflict,
		controlwire.CodeTaskEnginePaused:       controlwire.ExitFailed,
		controlwire.CodeTimeout:                controlwire.ExitTimeout,
		controlwire.CodeInterrupted:            controlwire.ExitInterrupted,
	} {
		spec, ok := specByCode[code]
		if !ok || spec.ExitCode != wantExit {
			t.Fatalf("error spec %q = (%+v, %v), want exit %d", code, spec, ok, wantExit)
		}
	}
}

func TestSummarizeWaitTasksUnknownStatus(t *testing.T) {
	t.Parallel()
	empty := controlwire.SummarizeWaitTasks(nil, false, 0)
	if empty.Completed || empty.Summary.Total != 0 || empty.Summary.Active != 0 || empty.Tasks == nil {
		t.Fatalf("empty summary = %+v", empty)
	}
	unknown := controlwire.SummarizeWaitTasks([]controlwire.TaskDetail{{ID: "t-drop"}}, false, 0)
	if unknown.Completed || unknown.Summary != (controlwire.TaskWaitSummary{Total: 1}) {
		t.Fatalf("unknown summary = %+v", unknown)
	}
	mixed := controlwire.SummarizeWaitTasks([]controlwire.TaskDetail{
		{ID: "t-ok", Status: "succeeded"},
		{ID: "t-drop"},
	}, false, 0)
	if mixed.Completed || mixed.Summary != (controlwire.TaskWaitSummary{Total: 2, Succeeded: 1}) {
		t.Fatalf("mixed summary = %+v", mixed)
	}
	queued := controlwire.SummarizeWaitTasks([]controlwire.TaskDetail{{ID: "t-q", Status: "queued"}}, false, 0)
	if queued.Completed || queued.Summary != (controlwire.TaskWaitSummary{Total: 1, Active: 1}) {
		t.Fatalf("queued summary = %+v", queued)
	}
}
