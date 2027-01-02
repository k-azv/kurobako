package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/cli"
	"github.com/k-azv/kurobako/internal/control"
	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func runCLIStatus(t *testing.T, dataDir string) (int, string, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	code := cli.Run(context.Background(), []string{"--data-dir", dataDir, "status"}, cli.Options{
		Version:     "0.1.0",
		Stdout:      &stdout,
		Stderr:      &stderr,
		RetryWindow: 150 * time.Millisecond,
	})
	return code, stdout.String(), stderr.String()
}

func TestQuitCoordinationWithControlChannel(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestQuitCoordinationWithControlChannel") {
		return
	}
	ctx := context.Background()
	fake := testkit.NewMiniMaxFakeServer(t)
	fake.SetInitialV2Status("queued")
	dataDir := t.TempDir()
	s := openDesktopServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), withFastDesktopEngine)
	shell := &desktop{}
	shell.configure(s, nil)
	shell.activeWorkspace = func(context.Context) (*controlwire.ActiveWorkspace, error) {
		return &controlwire.ActiveWorkspace{
			ProjectID:       "proj_quit",
			SelectedNodeIDs: []string{"n1"},
			ViewportCenter:  controlwire.ViewportPoint{X: 1, Y: 2},
			Zoom:            1,
		}, nil
	}
	mustOK(t, shell.startControl(dataDir, "0.1.0"))
	t.Cleanup(func() { _ = shell.shutdown(context.Background()) })

	proj := must(s.Projects.CreateProject(ctx, "退出协同"))(t)
	prov := createDesktopMediaProvider(t, s, "退出账号", fake.URL())
	nodeView := must(s.Projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	saveDesktopConfig(t, s, nodeView.Node.ID, prov.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "退出协同任务", nil)
	task := must(s.Nodes.SubmitNodeTask(ctx, nodeView.Node.ID))(t)
	waitDesktopTask(t, s.Catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusQueued && summary.RemoteTaskID != ""
	})

	// 1. Cancel quit keeps control channel online.
	shell.confirmQuit = func(int) (bool, error) { return false, nil }
	if quitting, err := shell.attemptQuit(ctx, false); quitting || err != nil {
		t.Fatalf("cancel quit = (%v, %v)", quitting, err)
	}
	if code, out, errOut := runCLIStatus(t, dataDir); code != 0 || errOut != "" || !strings.Contains(out, `"project_id":"proj_quit"`) {
		t.Fatalf("status after cancel quit = (%d, %q, %q)", code, out, errOut)
	}

	// 2. Save failure after confirm rolls back and keeps control channel online.
	shell.confirmQuit = func(int) (bool, error) { return true, nil }
	shell.coordinator = platform.NewQuitCoordinator(s.Store, s.Changes, func(context.Context) error {
		return errors.New("flush failed")
	}, s.Catalog, s.Media)
	shell.coordinator.SetPreStop(shell.stopControl)
	if quitting, err := shell.attemptQuit(ctx, false); quitting || !errors.Is(err, platform.ErrQuitSaveFailed) {
		t.Fatalf("save-fail quit = (%v, %v)", quitting, err)
	}
	if code, out, errOut := runCLIStatus(t, dataDir); code != 0 || errOut != "" {
		t.Fatalf("status after save failure = (%d, %q, %q)", code, out, errOut)
	}

	// 3. Normal irreversible quit deletes control.json and stops control channel before store close.
	preStopSawWritable := false
	shell.coordinator = platform.NewQuitCoordinator(s.Store, s.Changes, nil, s.Catalog, s.Media)
	shell.coordinator.SetPreStop(func(preCtx context.Context) error {
		_, err := s.Projects.CreateProject(preCtx, "prestop-ok")
		preStopSawWritable = err == nil
		return shell.stopControl(preCtx)
	})
	if quitting, err := shell.attemptQuit(ctx, false); !quitting || err != nil {
		t.Fatalf("normal quit = (%v, %v)", quitting, err)
	}
	if !preStopSawWritable {
		t.Fatal("control preStop ran after store writes were stopped")
	}
	if _, err := os.Stat(controlwire.DiscoveryPath(dataDir)); !os.IsNotExist(err) {
		t.Fatalf("control.json survived quit: %v", err)
	}
	if code, _, _ := runCLIStatus(t, dataDir); code != controlwire.ExitHostUnavailable {
		t.Fatalf("status after quit exit = %d, want 3", code)
	}
}

func TestSessionEndStopsControlChannelFirst(t *testing.T) {
	t.Parallel()
	if runDesktopChild(t, "TestSessionEndStopsControlChannelFirst") {
		return
	}
	ctx := context.Background()
	dataDir := t.TempDir()
	s := openDesktopServicesAt(t, dataDir, filepath.Join(dataDir, "kurobako.db"), withFastDesktopEngine)
	shell := &desktop{}
	shell.configure(s, nil)
	mustOK(t, shell.startControl(dataDir, "0.1.0"))
	shell.coordinator = platform.NewQuitCoordinator(s.Store, s.Changes, func(context.Context) error {
		if _, err := os.Stat(controlwire.DiscoveryPath(dataDir)); !os.IsNotExist(err) {
			t.Fatal("control.json still existed when session-end save ran")
		}
		return errors.New("session end save failed")
	}, s.Catalog, s.Media)
	shell.coordinator.SetPreStop(shell.stopControl)
	if quitting, err := shell.attemptQuit(ctx, true); !quitting || !errors.Is(err, platform.ErrQuitSaveFailed) {
		t.Fatalf("session end quit = (%v, %v)", quitting, err)
	}
	if _, err := os.Stat(controlwire.DiscoveryPath(dataDir)); !os.IsNotExist(err) {
		t.Fatalf("control.json survived session end: %v", err)
	}
	if code, _, _ := runCLIStatus(t, dataDir); code != controlwire.ExitHostUnavailable {
		t.Fatalf("status after session end exit = %d, want 3", code)
	}
}

func TestSingleBinaryCLIRoutesWithoutGUI(t *testing.T) {
	t.Parallel()
	root := repoRoot(t)
	binary := cachedProdBinary(t, root)
	baseDir := t.TempDir()
	flagDir := filepath.Join(baseDir, "flag-data")
	envDir := filepath.Join(baseDir, "env-data")

	// Start a live control server at flagDir to verify --data-dir beats KUROBAKO_DATA_DIR.
	srv, err := control.Start(control.Options{DataDir: flagDir, Version: "0.1.0"})
	if err != nil {
		t.Fatalf("control.Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.CloseForQuit(context.Background()) })

	// Strip DISPLAY and WAYLAND_DISPLAY to confirm zero GUI initialization on CLI paths.
	cleanEnv := envWithout(envWithout(os.Environ(), "DISPLAY"), "WAYLAND_DISPLAY")
	cleanEnv = append(envWithout(cleanEnv, "KUROBAKO_DATA_DIR"), "KUROBAKO_DATA_DIR="+envDir)

	runBin := func(args ...string) (int, string, string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, binary, args...)
		cmd.Dir = baseDir
		cmd.Env = cleanEnv
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		err := cmd.Run()
		code := 0
		if err != nil {
			var exitErr *exec.ExitError
			if !errors.As(err, &exitErr) {
				t.Fatalf("run %v: %v", args, err)
			}
			code = exitErr.ExitCode()
		}
		return code, stdout.String(), stderr.String()
	}

	if code, out, errOut := runBin("--version"); code != 0 || errOut != "" || out != "kurobako 0.1.0\n" {
		t.Fatalf("binary --version = (%d, %q, %q)", code, out, errOut)
	}
	if code, out, errOut := runBin("status", "--help"); code != 0 || errOut != "" || !strings.Contains(out, "kurobako status") {
		t.Fatalf("binary status --help = (%d, %q, %q)", code, out, errOut)
	}
	if code, out, errOut := runBin("projct"); code != controlwire.ExitInvalidArgs || errOut != "" || !strings.Contains(out, `"code":"unknown_command"`) {
		t.Fatalf("binary typo = (%d, %q, %q)", code, out, errOut)
	}
	if code, out, errOut := runBin("status"); code != controlwire.ExitHostUnavailable || errOut != "" || !strings.Contains(out, `"code":"desktop_not_running"`) {
		t.Fatalf("binary offline status = (%d, %q, %q)", code, out, errOut)
	}
	code, out, errOut := runBin("--data-dir", "flag-data", "status")
	if code != 0 || errOut != "" {
		t.Fatalf("binary online status = (%d, %q, %q)", code, out, errOut)
	}
	var env controlwire.Envelope[controlwire.StatusResult]
	if err := json.Unmarshal([]byte(out), &env); err != nil || !env.OK || env.Data == nil || env.Data.DataDir != flagDir {
		t.Fatalf("binary online status envelope = %q (err=%v)", out, err)
	}
}
