package main

import (
	"context"
	"fmt"
	"maps"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

type liveMiniMaxSmokeConfig struct {
	APIKey, BaseURL, SiteID string
	Fast                    bool
	TaskTimeout             time.Duration
	BeforeRestart           func()
	V2CreateCount           func() int
}

type liveMiniMaxSmokeReport struct {
	TTSStatus, ImageStatus, MusicStatus, HailuoStatus, RestartStatus generation.TaskStatus
	MusicCode                                                        string
	MusicParams                                                      map[string]string
	TTSAssetID, RestartRemoteID, RestartVideoAssetID                 string
	Voices, TTSVer, ImgVer, MusicVers, HailuoVer, RestartVer         int
	V2BeforeRestart, V2AfterRestart                                  int
	TTSRetained, MusicUnlocked                                       bool
}

var (
	smokeMediaOnce sync.Once
	smokeMP3Bytes  []byte
	smokeMP4Bytes  []byte
	smokeMediaErr  error
)

func cachedSmokeAVSamples(t *testing.T) ([]byte, []byte) {
	t.Helper()
	smokeMediaOnce.Do(func() {
		dir, err := os.MkdirTemp("", "kb-smoke-av-")
		if err != nil {
			smokeMediaErr = err
			return
		}
		defer os.RemoveAll(dir)
		mp3, mp4 := filepath.Join(dir, "s.mp3"), filepath.Join(dir, "s.mp4")
		for _, args := range [][]string{
			{"-v", "error", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "0.4", "-c:a", "libmp3lame", mp3},
			{"-v", "error", "-f", "lavfi", "-i", "color=c=black:s=16x16:r=10", "-t", "0.4", "-c:v", "mpeg4", mp4},
		} {
			if out, err := exec.Command("ffmpeg", args...).CombinedOutput(); err != nil {
				smokeMediaErr = fmt.Errorf("ffmpeg: %v %s", err, out)
				return
			}
		}
		if smokeMP3Bytes, smokeMediaErr = os.ReadFile(mp3); smokeMediaErr == nil {
			smokeMP4Bytes, smokeMediaErr = os.ReadFile(mp4)
		}
	})
	if smokeMediaErr != nil {
		t.Fatalf("cached smoke samples: %v", smokeMediaErr)
	}
	return smokeMP3Bytes, smokeMP4Bytes
}

// 修改环境变量与全局回环守卫，不启用 t.Parallel()
func TestLiveMiniMaxSmoke(t *testing.T) {
	if os.Getenv("KUROBAKO_LIVE_MINIMAX") != "1" {
		t.Skip("跳过真实 MiniMax Live 冒烟：需显式设置 KUROBAKO_LIVE_MINIMAX=1")
	}
	t.Setenv("KUROBAKO_LOOPBACK_ONLY", "")
	setLoopbackGuard(t, false)
	apiKey := strings.TrimSpace(os.Getenv("KUROBAKO_MINIMAX_API_KEY"))
	if apiKey == "" {
		apiKey = strings.TrimSpace(os.Getenv("MINIMAX_API_KEY"))
	}
	if apiKey == "" {
		t.Fatal("KUROBAKO_MINIMAX_API_KEY 或 MINIMAX_API_KEY 为空")
	}
	siteID := strings.TrimSpace(os.Getenv("KUROBAKO_MINIMAX_SITE"))
	if siteID == "" {
		siteID = "cn"
	}
	if siteID != "cn" && siteID != "intl" {
		t.Fatalf("invalid live config site=%q", siteID)
	}
	report := runLiveMiniMaxSmokeMatrix(t, liveMiniMaxSmokeConfig{
		APIKey: apiKey, BaseURL: strings.TrimSpace(os.Getenv("KUROBAKO_MINIMAX_BASE_URL")),
		SiteID: siteID, TaskTimeout: 20 * time.Minute,
	})
	t.Logf("Live MiniMax 冒烟结果: %+v", report)
}

// 修改环境变量，不启用 t.Parallel()
func TestLiveMiniMaxSmokeHarnessLoopback(t *testing.T) {
	mp3Bytes, mp4Bytes := cachedSmokeAVSamples(t)
	for _, tc := range []struct {
		name             string
		musicUnavailable bool
	}{{"full_matrix_success", false}, {"music_http_410_no_retry", true}} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("KUROBAKO_LOOPBACK_ONLY", "1")
			t.Setenv("KUROBAKO_LIVE_MINIMAX", "1")
			srv := testkit.NewMiniMaxFakeServer(t)
			srv.SetInitialV1Status("Success")
			srv.SetInitialV2Status("queued")
			srv.SetMediaBytes(testkit.PNG(8, 6), mp3Bytes, mp4Bytes)
			if tc.musicUnavailable {
				srv.SetFault("/v1/music_generation", testkit.MiniMaxFault{
					Status: http.StatusGone, ContentType: "text/plain; charset=utf-8", Body: "This Music API is no longer available to new users.",
				})
			}
			r := runLiveMiniMaxSmokeMatrix(t, liveMiniMaxSmokeConfig{
				APIKey: "live-loopback-key", BaseURL: srv.URL(), SiteID: "cn", Fast: true,
				TaskTimeout:   20 * time.Second,
				BeforeRestart: func() { srv.CompleteQueued() },
				V2CreateCount: func() int { return srv.Count("/v2/video_generation") },
			})
			if srv.Count("/v1/video_generation") != 1 || srv.Count("/v2/video_generation") != 1 ||
				srv.Count("/v1/image_generation") != 1 || srv.Count("/v1/t2a_v2") != 1 ||
				srv.Count("/v1/music_generation") != 1 || srv.Count("/v1/get_voice") != 1 ||
				srv.Requests("/v1/image_generation")[0].JSON["subject_reference"] == nil ||
				r.V2BeforeRestart != 1 || r.V2AfterRestart != 1 || r.RestartRemoteID == "" || r.RestartVideoAssetID == "" {
				t.Fatalf("unexpected loopback stats: counts v1=%d v2=%d image=%d tts=%d music=%d voice=%d report=%+v",
					srv.Count("/v1/video_generation"), srv.Count("/v2/video_generation"), srv.Count("/v1/image_generation"),
					srv.Count("/v1/t2a_v2"), srv.Count("/v1/music_generation"), srv.Count("/v1/get_voice"), r)
			}
			if r.TTSStatus != generation.TaskStatusSucceeded || r.ImageStatus != generation.TaskStatusSucceeded ||
				r.HailuoStatus != generation.TaskStatusSucceeded || r.RestartStatus != generation.TaskStatusSucceeded ||
				r.TTSVer != 1 || r.ImgVer != 1 || r.HailuoVer != 1 || r.RestartVer != 1 || !r.TTSRetained || !r.MusicUnlocked {
				t.Fatalf("unexpected smoke report: %+v", r)
			}
			if tc.musicUnavailable {
				if r.MusicStatus != generation.TaskStatusFailed || r.MusicCode != "remote_rejected_request" ||
					!maps.Equal(r.MusicParams, map[string]string{"status": "410"}) || r.MusicVers != 1 {
					t.Fatalf("music 410 report = %+v", r)
				}
			} else if r.MusicStatus != generation.TaskStatusSucceeded || r.MusicVers != 2 || r.MusicCode != "" {
				t.Fatalf("music success report = %+v", r)
			}
		})
	}
}

func runLiveMiniMaxSmokeMatrix(t *testing.T, cfg liveMiniMaxSmokeConfig) liveMiniMaxSmokeReport {
	t.Helper()
	ctx, dataDir := context.Background(), t.TempDir()
	dbPath := filepath.Join(dataDir, "kurobako.db")
	opts := []func(*appServiceOptions){func(o *appServiceOptions) {
		if cfg.Fast {
			withFastEngine(o)
			return
		}
		o.Engine.GlobalSlotLimit, o.Engine.PerProviderSlotLimit = 4, 4
	}}
	s := openAppServicesAt(t, dataDir, dbPath, opts...)
	proj := must(s.projects.CreateProject(ctx, "MiniMax Live 冒烟"))(t)
	provider := must(s.catalog.CreateProvider(ctx, liveMediaProviderInput("MiniMax Live 主账号", cfg)))(t)

	voices := must(s.catalog.ListOptions(ctx, provider.ID, "speech-2.8-turbo", "voice_id", true))(t)
	if len(voices.Options) == 0 || voices.RefreshError != nil {
		t.Fatalf("get_voice = %#v", voices)
	}
	report := liveMiniMaxSmokeReport{Voices: len(voices.Options)}

	audioNode := must(s.projects.CreateCanvasNode(ctx, proj.ID, "audio", 0, 0))(t)
	saveConfig(t, s, audioNode.Node.ID, provider.ID, "speech-2.8-turbo", generation.NodeKindAudio, "tts", "你好，测试语音合成", nil,
		map[string]string{"voice_id": voices.Options[0].Value, "audio_format": "mp3"})
	ttsTask := smokeSubmitAndWait(t, s, audioNode.Node.ID, cfg.TaskTimeout, generation.TaskStatusSucceeded)
	report.TTSStatus, report.TTSAssetID = ttsTask.Status, ttsTask.OutputAssetID
	report.TTSVer = must(s.nodes.ListNodeVersions(ctx, audioNode.Node.ID))(t)[0].VersionNumber
	assertSmokeExport(t, s, report.TTSAssetID, "tts.mp3")

	refAsset := mustImportPNG(t, s, proj.ID, "reference.png", 64, 64, 10)
	imageNode := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	saveConfig(t, s, imageNode.Node.ID, provider.ID, "image-01", generation.NodeKindImage, "reference", "参考图生成极简插图",
		[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: refAsset.ID, Role: "reference"}}, map[string]string{"aspect_ratio": "1:1"})
	imgTask := smokeSubmitAndWait(t, s, imageNode.Node.ID, cfg.TaskTimeout, generation.TaskStatusSucceeded)
	report.ImageStatus = imgTask.Status
	imgVersions := must(s.nodes.ListNodeVersions(ctx, imageNode.Node.ID))(t)
	if len(imgVersions) != 1 {
		t.Fatalf("image versions = %#v", imgVersions)
	}
	report.ImgVer = imgVersions[0].VersionNumber
	if meta := must(s.assets.GetAssetMetadata(ctx, imgTask.OutputAssetID))(t); meta == nil || len(meta.Inputs) != 1 || meta.Inputs[0].InputAssetID != refAsset.ID {
		t.Fatalf("image metadata = %#v", meta)
	}
	assertSmokeExport(t, s, imgTask.OutputAssetID, "image.png")

	lyricsNode := must(s.projects.CreateCanvasNodeWithText(ctx, proj.ID, "[verse]\n星光落在海面", 0, 0))(t)
	mustOK(t, s.nodes.AddNodeReference(ctx, lyricsNode.Node.ID, audioNode.Node.ID))
	saveConfig(t, s, audioNode.Node.ID, provider.ID, "music-2.0", generation.NodeKindAudio, "music", "温暖流行短歌",
		[]node.ReferenceSlot{{Kind: "node_reference", SourceNodeID: lyricsNode.Node.ID, Role: "reference"}})
	report.MusicStatus = generation.TaskStatusFailed
	report.MusicCode = "submit_failed"
	if sub, err := s.nodes.SubmitNodeTask(ctx, audioNode.Node.ID); err == nil {
		mt := smokeWaitTask(t, s.catalog, sub.ID, cfg.TaskTimeout, generation.TaskStatusSucceeded, generation.TaskStatusFailed, generation.TaskStatusUncertain)
		report.MusicStatus, report.MusicCode, report.MusicParams = mt.Status, mt.ErrorCode, mt.ErrorParams
	} else {
		report.MusicParams = map[string]string{"submit_error": err.Error()}
	}
	musicVersions := must(s.nodes.ListNodeVersions(ctx, audioNode.Node.ID))(t)
	report.MusicVers = len(musicVersions)
	if report.MusicStatus == generation.TaskStatusSucceeded && len(musicVersions) == 2 {
		assertSmokeExport(t, s, musicVersions[1].OutputAssetID, "music.mp3")
	}
	assertSmokeExport(t, s, report.TTSAssetID, "tts-v1.mp3")
	report.TTSRetained = true
	report.MusicUnlocked = generation.EnsureNodeWritable(ctx, s.store, audioNode.Node.ID) == nil

	hailuoNode := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	saveConfig(t, s, hailuoNode.Node.ID, provider.ID, "MiniMax-Hailuo-02", generation.NodeKindVideo, "text-to-video", "一只小鹿穿过晨雾", nil,
		map[string]string{"resolution": "768P", "duration": "6"})
	hTask := smokeSubmitAndWait(t, s, hailuoNode.Node.ID, cfg.TaskTimeout, generation.TaskStatusSucceeded)
	report.HailuoStatus = hTask.Status
	report.HailuoVer = must(s.nodes.ListNodeVersions(ctx, hailuoNode.Node.ID))(t)[0].VersionNumber
	assertSmokeExport(t, s, hTask.OutputAssetID, "hailuo.mp4")

	restartNode := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	saveConfig(t, s, restartNode.Node.ID, provider.ID, "MiniMax-H3", generation.NodeKindVideo, "text-to-video", "镜头缓慢推向远山", nil)
	restartTask := must(s.nodes.SubmitNodeTask(ctx, restartNode.Node.ID))(t)
	testkit.Eventually(t, cfg.TaskTimeout, "restart remote id", func() bool {
		report.RestartRemoteID = must(s.catalog.GetTask(ctx, restartTask.ID))(t).RemoteTaskID
		return report.RestartRemoteID != ""
	})
	if cfg.V2CreateCount != nil {
		report.V2BeforeRestart = cfg.V2CreateCount()
	}
	if must(s.catalog.ActiveLocalTaskCount(ctx))(t) < 1 {
		t.Fatal("ActiveLocalTaskCount < 1")
	}
	mustOK(t, s.catalog.PauseForQuit(ctx, 5*time.Second))
	mustOK(t, closeAssembledServices(s))
	if cfg.BeforeRestart != nil {
		cfg.BeforeRestart()
	}
	s = openAppServicesAt(t, dataDir, dbPath, opts...)
	recovered := smokeWaitTask(t, s.catalog, restartTask.ID, cfg.TaskTimeout, generation.TaskStatusSucceeded, generation.TaskStatusFailed, generation.TaskStatusUncertain)
	if recovered.Status != generation.TaskStatusSucceeded || recovered.RemoteTaskID != report.RestartRemoteID {
		t.Fatalf("recovered restart task = %#v, want remote %q", recovered, report.RestartRemoteID)
	}
	report.RestartStatus = recovered.Status
	report.RestartVideoAssetID = recovered.OutputAssetID
	restartVersions := must(s.nodes.ListNodeVersions(ctx, restartNode.Node.ID))(t)
	if len(restartVersions) != 1 {
		t.Fatalf("restart versions = %#v", restartVersions)
	}
	report.RestartVer = restartVersions[0].VersionNumber
	assertSmokeExport(t, s, recovered.OutputAssetID, "restarted.mp4")
	if cfg.V2CreateCount != nil {
		report.V2AfterRestart = cfg.V2CreateCount()
	}
	return report
}

func liveMediaProviderInput(name string, cfg liveMiniMaxSmokeConfig) generation.CreateProviderInput {
	input := generation.CreateProviderInput{
		Name: name, PresetID: "minimax", APIKey: cfg.APIKey, Models: allMiniMaxAssemblyModels(),
	}
	if cfg.BaseURL != "" {
		input.BaseURL = cfg.BaseURL
	} else {
		input.SiteID = cfg.SiteID
	}
	return input
}

func smokeSubmitAndWait(t *testing.T, s *appServices, nodeID string, timeout time.Duration, want ...generation.TaskStatus) generation.TaskSummary {
	t.Helper()
	sub := must(s.nodes.SubmitNodeTask(context.Background(), nodeID))(t)
	return smokeWaitTask(t, s.catalog, sub.ID, timeout, want...)
}

func smokeWaitTask(t *testing.T, catalog *generation.Service, taskID string, timeout time.Duration, want ...generation.TaskStatus) generation.TaskSummary {
	t.Helper()
	allowed := map[generation.TaskStatus]bool{}
	for _, status := range want {
		allowed[status] = true
	}
	var last generation.TaskSummary
	testkit.Eventually(t, timeout, "smoke task "+taskID, func() bool {
		last = must(catalog.GetTask(context.Background(), taskID))(t)
		if allowed[last.Status] {
			return true
		}
		if last.Status == generation.TaskStatusSucceeded || last.Status == generation.TaskStatusFailed ||
			last.Status == generation.TaskStatusCancelled || last.Status == generation.TaskStatusAbandoned {
			t.Fatalf("task %s reached unexpected terminal %s (%q %v)", taskID, last.Status, last.ErrorCode, last.ErrorParams)
		}
		return false
	})
	return last
}

func assertSmokeExport(t *testing.T, s *appServices, assetID, name string) {
	t.Helper()
	target := filepath.Join(t.TempDir(), name)
	mustOK(t, s.assets.ExportAssetToFile(context.Background(), assetID, target))
	if info := must(os.Stat(target))(t); info.Size() == 0 {
		t.Fatalf("exported %s is empty", name)
	}
}
