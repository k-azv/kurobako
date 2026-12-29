package mediajob_test

import (
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

type execResult struct {
	ProjectID     string
	Operation     string
	OutputKind    string
	ArchiveSuffix string
	ParamsJSON    string
	PreparedMedia *asset.PreparedMedia
	Inputs        []asset.AssetDerivationInput
}

type fakeCommitter struct {
	mu    sync.Mutex
	calls []execResult
}

type testFixture struct {
	ctx         context.Context
	store       *platform.Store
	media       *platform.MediaServer
	assets      *asset.Service
	tempRoot    string
	ffmpegPath  string
	ffprobePath string
	committer   *fakeCommitter
}

func newTestFixture(t *testing.T, mutate func(f *testFixture)) *testFixture {
	t.Helper()
	store := testkit.OpenStore(t, asset.Migrations()...)
	if _, err := store.Transaction(context.Background(), []sqlite.Statement{
		{SQL: "CREATE TABLE projects(id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL DEFAULT 0)"},
	}); err != nil {
		t.Fatalf("create minimal projects table: %v", err)
	}
	media := testkit.NewMediaServer(t)
	changes := testkit.NewChanges(t)
	assets := asset.New(store, changes, media)
	tempRoot := filepath.Join(t.TempDir(), "tmp", "local-tasks")
	if err := os.MkdirAll(tempRoot, 0o700); err != nil {
		t.Fatalf("create temp root: %v", err)
	}
	f := &testFixture{
		ctx:         context.Background(),
		store:       store,
		media:       media,
		assets:      assets,
		tempRoot:    tempRoot,
		ffmpegPath:  defaultFFmpegWrapperPath(t),
		ffprobePath: "ffprobe",
		committer:   &fakeCommitter{},
	}
	if mutate != nil {
		mutate(f)
	}
	return f
}

func (f *testFixture) validate(operation string, inputs []mediajob.InputRef, params any) (mediajob.OperationPlan, error) {
	exec, ok := mediajob.LookupExecutor(operation)
	if !ok {
		return mediajob.OperationPlan{}, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil)
	}
	return exec.Validate(inputs, params)
}

func (f *testFixture) run(t *testing.T, ctx context.Context, projectID, operation string, inputs []mediajob.InputRef, params any) (execResult, string, error) {
	t.Helper()
	exec, ok := mediajob.LookupExecutor(operation)
	if !ok {
		return execResult{}, mediajob.CodeLocalTranscodeFailed, platform.NewAppError(mediajob.CodeLocalTranscodeFailed, nil)
	}
	opPlan, err := exec.Validate(inputs, params)
	if err != nil {
		if appErr, ok := platform.AsAppError(err); ok {
			return execResult{}, appErr.Code, err
		}
		return execResult{}, mediajob.CodeLocalTranscodeFailed, err
	}
	frozen := make([]mediajob.FrozenInput, len(inputs))
	for i, input := range inputs {
		path, err := f.assets.ResolveBlobPath(ctx, input.BlobID)
		if err != nil {
			if appErr, ok := platform.AsAppError(err); ok {
				return execResult{}, appErr.Code, err
			}
			return execResult{}, mediajob.CodeLocalTranscodeFailed, err
		}
		frozen[i] = mediajob.FrozenInput{
			SlotIndex: input.SlotIndex,
			Role:      input.Role,
			Kind:      input.Kind,
			AssetID:   input.AssetID,
			BlobID:    input.BlobID,
			Name:      input.Name,
			Path:      path,
		}
	}
	workDir, err := os.MkdirTemp(f.tempRoot, "run-*")
	if err != nil {
		t.Fatalf("create work dir: %v", err)
	}
	defer func() {
		_ = os.RemoveAll(workDir)
	}()

	plan, _, err := exec.Execute(ctx, mediajob.ExecuteRequest{
		Inputs:           frozen,
		ParamsJSON:       opPlan.ParamsJSON,
		WorkDir:          workDir,
		FFmpegPath:       f.ffmpegPath,
		FFprobePath:      f.ffprobePath,
		ProgressThrottle: time.Nanosecond,
		TermGrace:        100 * time.Millisecond,
	})
	if err != nil {
		if appErr, ok := platform.AsAppError(err); ok {
			return execResult{}, appErr.Code, err
		}
		return execResult{}, mediajob.CodeLocalTranscodeFailed, err
	}
	prepared, err := f.assets.PrepareMediaFromFile(ctx, projectID, plan.OutputPath)
	if err != nil {
		if appErr, ok := platform.AsAppError(err); ok {
			return execResult{}, appErr.Code, err
		}
		return execResult{}, mediajob.CodeLocalTranscodeFailed, err
	}
	outKind := opPlan.OutputKind
	outSuffix := opPlan.ArchiveSuffix
	outParams := opPlan.ParamsJSON
	if exec.Finalize != nil {
		spec, err := exec.Finalize(ctx, f.ffprobePath, plan, prepared)
		if err != nil {
			prepared.Release()
			if appErr, ok := platform.AsAppError(err); ok {
				return execResult{}, appErr.Code, err
			}
			return execResult{}, mediajob.CodeLocalTranscodeFailed, err
		}
		if spec.OutputKind != "" {
			outKind = spec.OutputKind
		}
		if spec.ArchiveSuffix != "" {
			outSuffix = spec.ArchiveSuffix
		}
		if spec.ParamsJSON != "" {
			outParams = spec.ParamsJSON
		}
	}
	derivInputs := make([]asset.AssetDerivationInput, len(inputs))
	for i, input := range inputs {
		derivInputs[i] = asset.AssetDerivationInput{
			SlotIndex:    input.SlotIndex,
			Role:         input.Role,
			Kind:         input.Kind,
			Name:         input.Name,
			InputAssetID: input.AssetID,
			InputBlobID:  input.BlobID,
		}
	}
	res := execResult{
		ProjectID:     projectID,
		Operation:     operation,
		OutputKind:    outKind,
		ArchiveSuffix: outSuffix,
		ParamsJSON:    outParams,
		PreparedMedia: prepared,
		Inputs:        derivInputs,
	}
	f.committer.mu.Lock()
	f.committer.calls = append(f.committer.calls, res)
	f.committer.mu.Unlock()
	prepared.Commit()
	return res, "", nil
}

var (
	ffmpegWrapperOnce sync.Once
	ffmpegWrapperDir  string
	ffmpegWrapperPath string
	ffmpegWrapperErr  error
)

const (
	ffmpegWrapperExeBase = "kurobako-test-ffmpeg-1t"
	stdoutFixtureExeBase = "kurobako-test-stdout"
)

func TestMain(m *testing.M) {
	if code, handled := dispatchHelperExecutable(); handled {
		os.Exit(code)
	}
	code := m.Run()
	if ffmpegWrapperDir != "" {
		_ = os.RemoveAll(ffmpegWrapperDir)
	}
	os.Exit(code)
}

func platformExeSuffix() string {
	if runtime.GOOS == "windows" {
		return ".exe"
	}
	return ""
}

func linkOrCopySelf(dst string) error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	if err := os.Link(self, dst); err == nil {
		return nil
	}
	srcFile, err := os.Open(self)
	if err != nil {
		return err
	}
	defer srcFile.Close()
	dstFile, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o700)
	if err != nil {
		return err
	}
	if _, err := io.Copy(dstFile, srcFile); err != nil {
		_ = dstFile.Close()
		_ = os.Remove(dst)
		return err
	}
	return dstFile.Close()
}

func insertSingleThreadFFmpegArgs(args []string) []string {
	if len(args) == 0 {
		return []string{"-threads", "1"}
	}
	out := make([]string, 0, len(args)+4)
	out = append(out, "-threads", "1")
	out = append(out, args[:len(args)-1]...)
	out = append(out, "-threads", "1", args[len(args)-1])
	return out
}

func dispatchHelperExecutable() (int, bool) {
	if len(os.Args) == 0 {
		return 0, false
	}
	base := strings.TrimSuffix(strings.ToLower(filepath.Base(os.Args[0])), ".exe")
	if base != ffmpegWrapperExeBase && base != stdoutFixtureExeBase {
		return 0, false
	}
	selfPath := os.Args[0]
	if !filepath.IsAbs(selfPath) {
		if resolved, err := exec.LookPath(selfPath); err == nil {
			selfPath = resolved
		}
	}
	switch base {
	case ffmpegWrapperExeBase:
		targetBytes, err := os.ReadFile(selfPath + ".target")
		if err != nil {
			_, _ = os.Stderr.WriteString("read ffmpeg wrapper target: " + err.Error() + "\n")
			return 127, true
		}
		return execOrRunFFmpeg(strings.TrimSpace(string(targetBytes)), insertSingleThreadFFmpegArgs(os.Args[1:])), true
	case stdoutFixtureExeBase:
		payload, err := os.ReadFile(selfPath + ".stdout")
		if err != nil {
			_, _ = os.Stderr.WriteString("read stdout fixture: " + err.Error() + "\n")
			return 127, true
		}
		if _, err := os.Stdout.Write(payload); err != nil {
			_, _ = os.Stderr.WriteString("write stdout fixture: " + err.Error() + "\n")
			return 1, true
		}
		return 0, true
	}
	return 0, false
}

func writeStdoutFixtureBinary(t *testing.T, dir, content string) string {
	t.Helper()
	exePath := filepath.Join(dir, stdoutFixtureExeBase+platformExeSuffix())
	if err := linkOrCopySelf(exePath); err != nil {
		t.Fatalf("create stdout fixture binary: %v", err)
	}
	if err := os.WriteFile(exePath+".stdout", []byte(content), 0o600); err != nil {
		t.Fatalf("write stdout fixture payload: %v", err)
	}
	return exePath
}

// 跨平台通过 TestMain 自执行包装将编码线程限制为 1，避免依赖 POSIX /bin/sh 且不改动生产编码参数
func defaultFFmpegWrapperPath(t *testing.T) string {
	t.Helper()
	ffmpegWrapperOnce.Do(func() {
		realFFmpeg, err := exec.LookPath("ffmpeg")
		if err != nil {
			ffmpegWrapperPath = "ffmpeg"
			return
		}
		dir, err := os.MkdirTemp("", "kurobako-mediajob-ffmpeg-*")
		if err != nil {
			ffmpegWrapperErr = err
			return
		}
		ffmpegWrapperDir = dir
		wrapper := filepath.Join(dir, ffmpegWrapperExeBase+platformExeSuffix())
		if err := linkOrCopySelf(wrapper); err != nil {
			ffmpegWrapperErr = err
			return
		}
		if err := os.WriteFile(wrapper+".target", []byte(realFFmpeg), 0o600); err != nil {
			ffmpegWrapperErr = err
			return
		}
		ffmpegWrapperPath = wrapper
	})
	if ffmpegWrapperErr != nil {
		t.Fatalf("create ffmpeg wrapper: %v", ffmpegWrapperErr)
	}
	return ffmpegWrapperPath
}

func ffmpegFixtureArgs(args []string) []string {
	hasPreset := slices.Contains(args, "-preset")
	hasDeadline := slices.Contains(args, "-deadline")
	out := make([]string, 0, len(args)+10)
	out = append(out, "-y", "-v", "error", "-threads", "1")
	for i, arg := range args {
		if i == len(args)-1 {
			out = append(out, "-threads", "1", arg)
			break
		}
		out = append(out, arg)
		if i > 0 && (args[i-1] == "-c:v" || args[i-1] == "-codec:v" || args[i-1] == "-vcodec" || strings.HasPrefix(args[i-1], "-c:v:")) {
			switch arg {
			case "libx264":
				if !hasPreset {
					out = append(out, "-preset", "ultrafast")
					hasPreset = true
				}
			case "libvpx-vp9":
				if !hasDeadline {
					out = append(out, "-deadline", "realtime", "-cpu-used", "8")
					hasDeadline = true
				}
			}
		}
	}
	return out
}

func runFFmpegTest(t *testing.T, args ...string) {
	t.Helper()
	out, err := exec.Command("ffmpeg", ffmpegFixtureArgs(args)...).CombinedOutput()
	if err != nil {
		t.Fatalf("ffmpeg %v: %v %s", args, err, out)
	}
}

func countRegularFiles(t *testing.T, root string) int {
	t.Helper()
	count := 0
	if err := filepath.WalkDir(root, func(_ string, entry os.DirEntry, err error) error {
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return err
		}
		if !entry.IsDir() {
			count++
		}
		return nil
	}); err != nil {
		t.Fatalf("walk %s: %v", root, err)
	}
	return count
}
