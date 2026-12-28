package mediajob_test

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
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
		ffmpegPath:  "ffmpeg",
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

func runFFmpegTest(t *testing.T, args ...string) {
	t.Helper()
	out, err := exec.Command("ffmpeg", append([]string{"-y", "-v", "error"}, args...)...).CombinedOutput()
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
