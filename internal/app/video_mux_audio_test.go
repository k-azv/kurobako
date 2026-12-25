package app

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/library"
	"github.com/k-azv/kurobako/internal/mediajob"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
	"github.com/k-azv/kurobako/internal/undo"
)

func writeAppAudioWAV(t *testing.T, durationSec string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "track.wav")
	cmd := exec.Command("ffmpeg", "-v", "error", "-y",
		"-f", "lavfi", "-i", "sine=frequency=520:duration="+durationSec,
		"-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", path)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg audio: %v %s", err, out)
	}
	return path
}

func writeAppSilentVideo(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "silent.mp4")
	cmd := exec.Command("ffmpeg", "-v", "error", "-y",
		"-f", "lavfi", "-i", "color=c=green:s=64x48:r=10:d=1.0",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", path)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg silent video: %v %s", err, out)
	}
	return path
}

func writeGatedRealFFmpeg(t *testing.T, startedFile, releaseFile string) string {
	t.Helper()
	realFFmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Fatalf("lookpath ffmpeg: %v", err)
	}
	script := filepath.Join(t.TempDir(), "gated-ffmpeg.sh")
	body := fmt.Sprintf(`#!/bin/sh
set -eu
: > %q
while [ ! -f %q ]; do
  sleep 0.02
done
exec %q "$@"
`, startedFile, releaseFile, realFFmpeg)
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
		t.Fatalf("write gated ffmpeg: %v", err)
	}
	return script
}

func TestProbeVideoAudioAssembly(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)
	proj := must(s.Projects.CreateProject(ctx, "探测项目"))(t)
	other := must(s.Projects.CreateProject(ctx, "他处项目"))(t)

	withAudio := must(s.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
	silent := must(s.Assets.ImportMediaFile(ctx, proj.ID, writeAppSilentVideo(t)))(t)
	audio := must(s.Assets.ImportAudioFile(ctx, proj.ID, writeAppAudioWAV(t, "0.6")))(t)
	pending := must(s.Assets.BeginPendingUpload(ctx, proj.ID, "video", "pending.mp4"))(t)

	if got := must(s.ProbeVideoAudio(ctx, proj.ID, withAudio.ID))(t); !got.HasAudio || got.DisplayWidth <= 0 || got.DisplayHeight <= 0 {
		t.Fatalf("ProbeVideoAudio(withAudio) = %+v, want HasAudio=true and positive display size", got)
	}
	if got := must(s.ProbeVideoAudio(ctx, proj.ID, silent.ID))(t); got.HasAudio || got.DisplayWidth <= 0 || got.DisplayHeight <= 0 {
		t.Fatalf("ProbeVideoAudio(silent) = %+v, want HasAudio=false and positive display size", got)
	}

	if _, err := s.ProbeVideoAudio(ctx, "missing-proj", withAudio.ID); !errors.Is(err, project.ErrProjectNotFound) {
		t.Fatalf("missing project err = %v, want ErrProjectNotFound", err)
	}
	if _, err := s.ProbeVideoAudio(ctx, other.ID, withAudio.ID); !errors.Is(err, asset.ErrAssetNotFound) {
		t.Fatalf("cross-project asset err = %v, want ErrAssetNotFound", err)
	}
	var appErr *platform.AppError
	if _, err := s.ProbeVideoAudio(ctx, proj.ID, pending.ID); !errors.As(err, &appErr) || appErr.Code != "asset_not_ready" {
		t.Fatalf("pending asset err = %v, want asset_not_ready", err)
	}
	if _, err := s.ProbeVideoAudio(ctx, proj.ID, audio.ID); !errors.As(err, &appErr) || appErr.Code != "invalid_media_kind" {
		t.Fatalf("audio asset err = %v, want invalid_media_kind", err)
	}

	// ffprobe 未返回有效视频流时返回 CodeLocalTranscodeFailed
	fakeProbeDir := t.TempDir()
	fakeProbe := filepath.Join(fakeProbeDir, "ffprobe")
	mustOK(t, os.WriteFile(fakeProbe, []byte("#!/bin/sh\nprintf '%s\\n' '{\"streams\":[{\"index\":0,\"codec_type\":\"audio\",\"duration\":\"1.0\"}]}'\n"), 0o700))
	sNoVideo := openAppServices(t, func(opts *Options) {
		opts.MediaJobs.FFprobePath = fakeProbe
	})
	proj2 := must(sNoVideo.Projects.CreateProject(ctx, "无视频流"))(t)
	vid2 := must(sNoVideo.Assets.ImportMediaFile(ctx, proj2.ID, writeAppSilentVideo(t)))(t)
	if _, err := sNoVideo.ProbeVideoAudio(ctx, proj2.ID, vid2.ID); !errors.As(err, &appErr) || appErr.Code != mediajob.CodeLocalTranscodeFailed {
		t.Fatalf("no-video-stream ProbeVideoAudio err = %v, want %s", err, mediajob.CodeLocalTranscodeFailed)
	}
}

func TestSubmitVideoMuxAudioProjectAudioDerivationEdgesAndDuplication(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	s := openAppServices(t)

	proj := must(s.Projects.CreateProject(ctx, "合音衍生与复制"))(t)
	video := must(s.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
	audio := must(s.Assets.ImportAudioFile(ctx, proj.ID, writeAppAudioWAV(t, "0.6")))(t)
	source := must(s.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, video.ID, 10, 20))(t)
	audioNode := must(s.Undo.CreateCanvasNodeFromAsset(ctx, proj.ID, audio.ID, 10, 260))(t)
	must(s.Undo.RenameNode(ctx, source.Node.ID, "MuxSource"))(t)
	mustOK(t, s.Undo.UpdateNodePositions(ctx, proj.ID, []project.Position{
		{ID: source.Node.ID, X: 40, Y: 60, ZIndex: source.ZIndex},
	}))
	undone := must(s.Undo.Undo(ctx, proj.ID))(t)
	if !undone.Applied || !undone.State.CanRedo || undone.State.NextRedoKind != undo.KindMoveNodes {
		t.Fatalf("undo before mux = %#v", undone)
	}

	queued := must(s.SubmitVideoMuxAudio(ctx, SubmitVideoMuxAudioRequest{
		ProjectID:         proj.ID,
		SourceNodeID:      source.Node.ID,
		SourceAssetID:     video.ID,
		AudioAssetID:      audio.ID,
		Mode:              mediajob.VideoMuxModeMix,
		OriginalVolumePct: 80,
		AudioVolumePct:    90,
		AudioOffsetMS:     100,
		DurationPolicy:    mediajob.VideoMuxDurationMatchVideo,
		SourceBounds:      mediajob.SourceBounds{X: 10, Y: 20, Width: source.Width, Height: source.Height, Valid: true},
	}))(t)
	if queued.Status != mediajob.StatusQueued || queued.Operation != mediajob.OperationVideoMuxAudio {
		t.Fatalf("queued mux job = %#v", queued)
	}

	var terminal mediajob.JobSummary
	testkit.Eventually(t, 15*time.Second, "video mux succeeded", func() bool {
		jobs := s.MediaJobs.ListProjectJobs(proj.ID)
		if len(jobs) == 1 && jobs[0].Status.IsTerminal() {
			terminal = jobs[0]
			return true
		}
		return false
	})
	if terminal.Status != mediajob.StatusSucceeded || terminal.OutputNodeID == "" || terminal.OutputAssetID == "" {
		t.Fatalf("terminal mux job = %#v", terminal)
	}

	canvas := must(s.Projects.GetCanvas(ctx, proj.ID))(t)
	var outCanvasNode project.CanvasNode
	for _, cn := range canvas.Nodes {
		if cn.Node.ID == terminal.OutputNodeID {
			outCanvasNode = cn
		}
	}
	if outCanvasNode.Node.ID == "" || outCanvasNode.X <= 10+source.Width || outCanvasNode.Y != 20 {
		t.Fatalf("mux canvas node placement = %#v (source width=%v)", outCanvasNode, source.Width)
	}
	outNode := must(s.Nodes.GetNode(ctx, terminal.OutputNodeID))(t)
	if outNode.Media == nil || !outNode.Media.HasDerivation || outNode.Media.HasMetadata {
		t.Fatalf("mux node media flags = %#v", outNode.Media)
	}
	if !strings.Contains(outNode.Name, "MuxSource") {
		t.Fatalf("mux node name = %q, want containing MuxSource", outNode.Name)
	}
	if len(outNode.NodeReferences) != 1 || outNode.NodeReferences[0].SourceNodeID != source.Node.ID {
		t.Fatalf("mux node references = %#v, want single edge from %s (not %s)", outNode.NodeReferences, source.Node.ID, audioNode.Node.ID)
	}
	if _, err := s.Libraries.SavePromptFromAsset(ctx, library.SavePromptFromAssetInput{
		Scope: library.ScopeProject, ProjectID: proj.ID, SourceNodeID: outNode.ID,
		SourceAssetID: terminal.OutputAssetID, Name: "reject mux", NodeKind: "video",
	}); !errors.Is(err, library.ErrNoAssetMetadata) {
		t.Fatalf("SavePromptFromAsset err = %v, want ErrNoAssetMetadata", err)
	}

	deriv := must(s.Assets.GetAssetDerivation(ctx, terminal.OutputAssetID))(t)
	if deriv == nil || deriv.Operation != mediajob.OperationVideoMuxAudio || len(deriv.Inputs) != 2 ||
		deriv.Inputs[0].SlotIndex != 0 || deriv.Inputs[0].Role != "source" || deriv.Inputs[0].Kind != "video" || deriv.Inputs[0].InputAssetID != video.ID ||
		deriv.Inputs[1].SlotIndex != 1 || deriv.Inputs[1].Role != "audio" || deriv.Inputs[1].Kind != "audio" || deriv.Inputs[1].InputAssetID != audio.ID {
		t.Fatalf("mux derivation = %#v", deriv)
	}

	// 异步合音落盘不得清空重做栈
	undoState := must(s.Undo.State(ctx, proj.ID))(t)
	if !undoState.CanRedo || undoState.RedoDepth != 1 || undoState.NextRedoKind != undo.KindMoveNodes {
		t.Fatalf("undo state after async mux = %#v", undoState)
	}

	// 项目复制完整保留双输入衍生记录并重映射素材 ID
	cloned := must(s.Projects.DuplicateProject(ctx, proj.ID, " 副本"))(t)
	_, assetMap := pairedReadyAssets(t, s, proj.ID, cloned.ID)
	cloneDeriv := must(s.Assets.GetAssetDerivation(ctx, assetMap[terminal.OutputAssetID]))(t)
	if cloneDeriv == nil || cloneDeriv.Operation != mediajob.OperationVideoMuxAudio ||
		cloneDeriv.ProjectID != cloned.ID || len(cloneDeriv.Inputs) != 2 ||
		cloneDeriv.Inputs[0].SlotIndex != 0 || cloneDeriv.Inputs[0].Role != "source" || cloneDeriv.Inputs[0].Kind != "video" || cloneDeriv.Inputs[0].InputAssetID != assetMap[video.ID] ||
		cloneDeriv.Inputs[1].SlotIndex != 1 || cloneDeriv.Inputs[1].Role != "audio" || cloneDeriv.Inputs[1].Kind != "audio" || cloneDeriv.Inputs[1].InputAssetID != assetMap[audio.ID] {
		t.Fatalf("cloned mux derivation = %#v", cloneDeriv)
	}

	// 删除源节点后，原视频与原音频均触发二级断链保护且槽位分别为 0:source 与 1:audio
	mustOK(t, s.Projects.DeleteCanvasNodes(ctx, proj.ID, []string{source.Node.ID, audioNode.Node.ID}))
	vidTier2 := must(s.Assets.DeleteProjectAsset(ctx, video.ID, nil, false))(t)
	if vidTier2.Deleted || vidTier2.BlockedTier != asset.UsageTierDetachable ||
		!slices.ContainsFunc(vidTier2.Usages, func(u asset.AssetUsage) bool {
			return u.Kind == "derivation_input" && u.Location == "derivation_input:0:source" && u.OutputAssetID == terminal.OutputAssetID
		}) {
		t.Fatalf("video Tier 2 delete = %#v", vidTier2)
	}
	audTier2 := must(s.Assets.DeleteProjectAsset(ctx, audio.ID, nil, false))(t)
	if audTier2.Deleted || audTier2.BlockedTier != asset.UsageTierDetachable ||
		!slices.ContainsFunc(audTier2.Usages, func(u asset.AssetUsage) bool {
			return u.Kind == "derivation_input" && u.Location == "derivation_input:1:audio" && u.OutputAssetID == terminal.OutputAssetID
		}) {
		t.Fatalf("audio Tier 2 delete = %#v", audTier2)
	}
	if confirmed := must(s.Assets.DeleteProjectAsset(ctx, audio.ID, []string{terminal.OutputAssetID}, true))(t); !confirmed.Deleted {
		t.Fatalf("confirmed audio Tier 2 delete = %#v", confirmed)
	}
	if confirmed := must(s.Assets.DeleteProjectAsset(ctx, video.ID, []string{terminal.OutputAssetID}, true))(t); !confirmed.Deleted {
		t.Fatalf("confirmed video Tier 2 delete = %#v", confirmed)
	}
}

func TestSubmitVideoMuxAudioLibraryReuseAtomicityGuardsAndDeletedSource(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	gate := t.TempDir()
	startedFile := filepath.Join(gate, "started")
	releaseFile := filepath.Join(gate, "release")
	s := openAppServices(t, func(opts *Options) {
		opts.MediaJobs.FFmpegPath = writeGatedRealFFmpeg(t, startedFile, releaseFile)
		opts.MediaJobs.MaxConcurrency = 1
		opts.MediaJobs.TermGrace = 200 * time.Millisecond
	})

	var (
		mu          sync.Mutex
		assetEvents []platform.Change
	)
	unsub := s.Changes.Subscribe(func(ch platform.Change) {
		if ch.Resource == platform.AssetResource {
			mu.Lock()
			assetEvents = append(assetEvents, ch)
			mu.Unlock()
		}
	})
	defer unsub()
	createdCountFor := func(assetID string) int {
		mu.Lock()
		defer mu.Unlock()
		n := 0
		for _, ch := range assetEvents {
			if ch.Kind == "created" && (assetID == "" || ch.ID == assetID) {
				n++
			}
		}
		return n
	}

	proj := must(s.Projects.CreateProject(ctx, "库音频复用原子性"))(t)
	other := must(s.Projects.CreateProject(ctx, "越权源项目"))(t)
	video := must(s.Assets.ImportMediaFile(ctx, proj.ID, writeAppTrimVideo(t)))(t)
	source := must(s.Projects.CreateCanvasNodeFromAsset(ctx, proj.ID, video.ID, 30, 40))(t)
	otherAudio := must(s.Assets.ImportAudioFile(ctx, other.ID, writeAppAudioWAV(t, "0.5")))(t)
	otherLibAudio := must(s.Libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeProject, ProjectID: other.ID, Name: "他处音频", SourcePath: writeAppAudioWAV(t, "0.5"),
	}))(t)
	globalLibImage := must(s.Libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, Name: "全局图片", SourcePath: testkit.WritePNG(t, "", "img.png", 8, 8),
	}))(t)
	globalLibAudio := must(s.Libraries.ImportMediaFile(ctx, library.ImportLibraryMediaInput{
		Scope: library.ScopeGlobal, Name: "共享背景音乐", SourcePath: writeAppAudioWAV(t, "0.6"),
	}))(t)

	// 等待前面导入的 created 事件投递稳定后归零快照
	testkit.Eventually(t, 3*time.Second, "initial asset events drained", func() bool {
		return createdCountFor("") >= 2
	})
	mu.Lock()
	assetEvents = nil
	mu.Unlock()

	var appErr *platform.AppError
	// 1. 互斥校验、跨项目越权与非音频类型拒绝
	for _, tc := range []struct {
		name string
		req  SubmitVideoMuxAudioRequest
		code string
		err  error
	}{
		{
			name: "neither_audio_source",
			req: SubmitVideoMuxAudioRequest{
				ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
				Mode: mediajob.VideoMuxModeReplace, AudioVolumePct: 100, DurationPolicy: mediajob.VideoMuxDurationMatchVideo,
			},
			code: mediajob.CodeVideoMuxInvalidParams,
		},
		{
			name: "both_audio_sources",
			req: SubmitVideoMuxAudioRequest{
				ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
				AudioAssetID: otherAudio.ID, AudioLibraryItemID: globalLibAudio.ID,
				Mode: mediajob.VideoMuxModeReplace, AudioVolumePct: 100, DurationPolicy: mediajob.VideoMuxDurationMatchVideo,
			},
			code: mediajob.CodeVideoMuxInvalidParams,
		},
		{
			name: "cross_project_audio_asset",
			req: SubmitVideoMuxAudioRequest{
				ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
				AudioAssetID: otherAudio.ID,
				Mode:         mediajob.VideoMuxModeReplace, AudioVolumePct: 100, DurationPolicy: mediajob.VideoMuxDurationMatchVideo,
			},
			err: asset.ErrAssetNotFound,
		},
		{
			name: "cross_project_library_audio",
			req: SubmitVideoMuxAudioRequest{
				ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
				AudioLibraryItemID: otherLibAudio.ID,
				Mode:               mediajob.VideoMuxModeReplace, AudioVolumePct: 100, DurationPolicy: mediajob.VideoMuxDurationMatchVideo,
			},
			code: "library_scope_mismatch",
		},
		{
			name: "non_audio_library_item",
			req: SubmitVideoMuxAudioRequest{
				ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
				AudioLibraryItemID: globalLibImage.ID,
				Mode:               mediajob.VideoMuxModeReplace, AudioVolumePct: 100, DurationPolicy: mediajob.VideoMuxDurationMatchVideo,
			},
			code: "invalid_media_kind",
		},
	} {
		_, err := s.SubmitVideoMuxAudio(ctx, tc.req)
		if tc.err != nil && !errors.Is(err, tc.err) {
			t.Fatalf("%s err = %v, want %v", tc.name, err, tc.err)
		}
		if tc.code != "" && (!errors.As(err, &appErr) || appErr.Code != tc.code) {
			t.Fatalf("%s err = %v, want code %s", tc.name, err, tc.code)
		}
	}

	baseUpdatedAt := must(s.Projects.GetProject(ctx, proj.ID))(t).UpdatedAt
	time.Sleep(5 * time.Millisecond)

	// 2. 参数校验失败（无效偏移）零残留素材、不更新 updated_at、零事件
	_, err := s.SubmitVideoMuxAudio(ctx, SubmitVideoMuxAudioRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		AudioLibraryItemID: globalLibAudio.ID,
		Mode:               mediajob.VideoMuxModeReplace,
		AudioVolumePct:     100,
		AudioOffsetMS:      video.DurationMS + 500,
		DurationPolicy:     mediajob.VideoMuxDurationMatchVideo,
	})
	if !errors.As(err, &appErr) || appErr.Code != mediajob.CodeVideoMuxInvalidOffset {
		t.Fatalf("invalid offset err = %v, want %s", err, mediajob.CodeVideoMuxInvalidOffset)
	}
	if assets := must(s.Assets.ListProjectAssets(ctx, proj.ID))(t); len(assets) != 1 {
		t.Fatalf("assets leaked on invalid offset: %#v", assets)
	}
	if got := must(s.Projects.GetProject(ctx, proj.ID))(t).UpdatedAt; got != baseUpdatedAt {
		t.Fatalf("updated_at changed on invalid offset: got=%d want=%d", got, baseUpdatedAt)
	}

	// 3. 队列暂停拦截（PauseForQuit）零残留素材、不更新 updated_at、零事件
	mustOK(t, s.MediaJobs.PauseForQuit(ctx))
	_, err = s.SubmitVideoMuxAudio(ctx, SubmitVideoMuxAudioRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		AudioLibraryItemID: globalLibAudio.ID,
		Mode:               mediajob.VideoMuxModeReplace,
		AudioVolumePct:     100,
		DurationPolicy:     mediajob.VideoMuxDurationMatchVideo,
	})
	if !errors.As(err, &appErr) || appErr.Code != mediajob.CodeLocalTranscodeInterrupted {
		t.Fatalf("paused submit err = %v, want %s", err, mediajob.CodeLocalTranscodeInterrupted)
	}
	if assets := must(s.Assets.ListProjectAssets(ctx, proj.ID))(t); len(assets) != 1 {
		t.Fatalf("assets leaked on paused submit: %#v", assets)
	}
	if got := must(s.Projects.GetProject(ctx, proj.ID))(t).UpdatedAt; got != baseUpdatedAt {
		t.Fatalf("updated_at changed on paused submit: got=%d want=%d", got, baseUpdatedAt)
	}
	s.MediaJobs.ResumeFromQuit()
	time.Sleep(5 * time.Millisecond)

	// 3b. 资源库复用事务（commitFn）失败时零残留素材、零任务注册、不更新 updated_at、零事件
	mustExec(t, s.Store, sqlite.Statement{
		SQL: `CREATE TRIGGER fail_mux_audio_reuse BEFORE INSERT ON project_assets WHEN NEW.kind='audio' BEGIN SELECT RAISE(ABORT, 'simulated commit failure'); END`,
	})
	_, err = s.SubmitVideoMuxAudio(ctx, SubmitVideoMuxAudioRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		AudioLibraryItemID: globalLibAudio.ID,
		Mode:               mediajob.VideoMuxModeReplace,
		AudioVolumePct:     100,
		DurationPolicy:     mediajob.VideoMuxDurationMatchVideo,
	})
	mustExec(t, s.Store, sqlite.Statement{SQL: `DROP TRIGGER fail_mux_audio_reuse`})
	if err == nil || !strings.Contains(err.Error(), "simulated commit failure") {
		t.Fatalf("commitFn failure err = %v, want simulated commit failure", err)
	}
	if assets := must(s.Assets.ListProjectAssets(ctx, proj.ID))(t); len(assets) != 1 {
		t.Fatalf("assets leaked on commitFn failure: %#v", assets)
	}
	if jobs := s.MediaJobs.ListProjectJobs(proj.ID); len(jobs) != 0 {
		t.Fatalf("jobs leaked on commitFn failure: %#v", jobs)
	}
	if got := must(s.Projects.GetProject(ctx, proj.ID))(t).UpdatedAt; got != baseUpdatedAt {
		t.Fatalf("updated_at changed on commitFn failure: got=%d want=%d", got, baseUpdatedAt)
	}
	if got := createdCountFor(""); got != 0 {
		t.Fatalf("created events leaked before successful reuse: %d", got)
	}

	// 4. 首次复用全局资源库音频：新增 1 条项目素材、更新 updated_at、发 1 次 created 事件、双输入一级硬阻断且不锁源节点
	job1 := must(s.SubmitVideoMuxAudio(ctx, SubmitVideoMuxAudioRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		AudioLibraryItemID: globalLibAudio.ID,
		Mode:               mediajob.VideoMuxModeReplace,
		AudioVolumePct:     100,
		DurationPolicy:     mediajob.VideoMuxDurationMatchVideo,
		SourceBounds:       mediajob.SourceBounds{X: 30, Y: 40, Width: source.Width, Height: source.Height, Valid: true},
	}))(t)
	testkit.Eventually(t, 5*time.Second, "gated ffmpeg started", func() bool {
		_, err := os.Stat(startedFile)
		return err == nil
	})
	assetsAfterFirst := must(s.Assets.ListProjectAssets(ctx, proj.ID))(t)
	if len(assetsAfterFirst) != 2 {
		t.Fatalf("assets after first reuse = %#v, want 2", assetsAfterFirst)
	}
	var reusedAudio asset.Asset
	for _, a := range assetsAfterFirst {
		if a.Kind == "audio" {
			reusedAudio = a
		}
	}
	if reusedAudio.ID == "" || reusedAudio.BlobID != globalLibAudio.BlobID {
		t.Fatalf("reusedAudio = %#v, want blob %s", reusedAudio, globalLibAudio.BlobID)
	}
	updatedAfterFirst := must(s.Projects.GetProject(ctx, proj.ID))(t).UpdatedAt
	if updatedAfterFirst <= baseUpdatedAt {
		t.Fatalf("updated_at did not advance on first reuse: before=%d after=%d", baseUpdatedAt, updatedAfterFirst)
	}
	testkit.Eventually(t, 3*time.Second, "reused audio created event", func() bool {
		return createdCountFor(reusedAudio.ID) == 1
	})

	// 活跃期双输入一级硬删除拦截
	blockedVid := must(s.Assets.DeleteProjectAsset(ctx, video.ID, nil, true))(t)
	if blockedVid.Deleted || blockedVid.BlockedTier != asset.UsageTierBlocking ||
		!slices.ContainsFunc(blockedVid.Usages, func(u asset.AssetUsage) bool {
			return u.Kind == mediajob.UsageKindLocalMediaJobInput && u.Location == fmt.Sprintf("local_media_job:%s:0:source", job1.ID)
		}) {
		t.Fatalf("blocked video during active mux = %#v", blockedVid)
	}
	blockedAud := must(s.Assets.DeleteProjectAsset(ctx, reusedAudio.ID, nil, true))(t)
	if blockedAud.Deleted || blockedAud.BlockedTier != asset.UsageTierBlocking ||
		!slices.ContainsFunc(blockedAud.Usages, func(u asset.AssetUsage) bool {
			return u.Kind == mediajob.UsageKindLocalMediaJobInput && u.Location == fmt.Sprintf("local_media_job:%s:1:audio", job1.ID)
		}) {
		t.Fatalf("blocked audio during active mux = %#v", blockedAud)
	}

	// 5. 重复复用同一资源库音频：零新增素材、零额外 updated_at 更新、零额外 created 事件
	time.Sleep(5 * time.Millisecond)
	job2 := must(s.SubmitVideoMuxAudio(ctx, SubmitVideoMuxAudioRequest{
		ProjectID: proj.ID, SourceNodeID: source.Node.ID, SourceAssetID: video.ID,
		AudioLibraryItemID: globalLibAudio.ID,
		Mode:               mediajob.VideoMuxModeReplace,
		AudioVolumePct:     80,
		DurationPolicy:     mediajob.VideoMuxDurationMatchVideo,
		SourceBounds:       mediajob.SourceBounds{X: 30, Y: 40, Width: source.Width, Height: source.Height, Valid: true},
	}))(t)
	if assetsAfterSecond := must(s.Assets.ListProjectAssets(ctx, proj.ID))(t); len(assetsAfterSecond) != 2 {
		t.Fatalf("assets duplicated on second reuse: %#v", assetsAfterSecond)
	}
	if updatedAfterSecond := must(s.Projects.GetProject(ctx, proj.ID))(t).UpdatedAt; updatedAfterSecond != updatedAfterFirst {
		t.Fatalf("updated_at changed on repeated reuse: first=%d second=%d", updatedAfterFirst, updatedAfterSecond)
	}
	// 中途删除源节点（证明任务未锁画布节点），再放行 ffmpeg 验证回退按冻结边界落盘且无悬空连线
	mustOK(t, s.Projects.DeleteCanvasNodes(ctx, proj.ID, []string{source.Node.ID}))
	must(s.MediaJobs.CancelJob(job2.ID))(t)
	mustOK(t, os.WriteFile(releaseFile, []byte("go"), 0o600))

	var finished mediajob.JobSummary
	testkit.Eventually(t, 15*time.Second, "deleted-source mux succeeded", func() bool {
		for _, item := range s.MediaJobs.ListProjectJobs(proj.ID) {
			if item.ID == job1.ID && item.Status.IsTerminal() {
				finished = item
				return true
			}
		}
		return false
	})
	if finished.Status != mediajob.StatusSucceeded || finished.OutputNodeID == "" {
		t.Fatalf("finished job1 = %#v", finished)
	}
	outNode := must(s.Nodes.GetNode(ctx, finished.OutputNodeID))(t)
	if len(outNode.NodeReferences) != 0 {
		t.Fatalf("dangling node references after source deleted mid-job: %#v", outNode.NodeReferences)
	}
	canvas := must(s.Projects.GetCanvas(ctx, proj.ID))(t)
	var outCN project.CanvasNode
	for _, cn := range canvas.Nodes {
		if cn.Node.ID == finished.OutputNodeID {
			outCN = cn
		}
	}
	if outCN.X <= 30+source.Width || outCN.Y != 40 {
		t.Fatalf("deleted-source fallback placement = %#v (frozen x=30 y=40 w=%v)", outCN, source.Width)
	}
	if got := createdCountFor(reusedAudio.ID); got != 1 {
		t.Fatalf("created events for reusedAudio = %d, want exactly 1", got)
	}
}
