package main

import (
	"context"
	"encoding/json"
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

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

type liveMiniMaxSmokeConfig struct {
	APIKey, BaseURL, SiteID, TextModel string
	PollInterval, TaskTimeout          time.Duration
	BeforeRestart                      func()
	V2CreateCount                      func() int
}

type liveMiniMaxSmokeReport struct {
	ExpiredStatus, FailedValStatus, MusicStatus, CancelStatus  generation.TaskStatus
	ExpiredCode, ExpiredPrompt, FailedValCode, MusicCode, Text string
	MusicParams                                                map[string]string
	TTSAssetID, RestartRemoteID, RestartVideoAssetID           string
	Voices, TTSVer, ImgVer, MusicVers, TextVers, HailuoVer     int
	WiringV2Delta, V2BeforeRestart, V2AfterRestart             int
	MusicUnlocked, TTSRetained                                 bool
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
			{"-v", "error", "-f", "lavfi", "-i", "color=c=black:s=16x16:r=10", "-t", "0.4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", mp4},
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
	mustOK(t, smokeMediaErr)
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
	siteID, textModel := strings.TrimSpace(os.Getenv("KUROBAKO_MINIMAX_SITE")), strings.TrimSpace(os.Getenv("KUROBAKO_MINIMAX_TEXT_MODEL"))
	if siteID == "" {
		siteID = "cn"
	}
	if textModel == "" {
		textModel = "MiniMax-M3.1-Flash"
	}
	if (siteID != "cn" && siteID != "intl") || (textModel != "MiniMax-M3.1-Flash" && textModel != "MiniMax-M3") {
		t.Fatalf("invalid live config site=%q model=%q", siteID, textModel)
	}
	report := runLiveMiniMaxSmokeMatrix(t, liveMiniMaxSmokeConfig{
		APIKey: apiKey, BaseURL: strings.TrimSpace(os.Getenv("KUROBAKO_MINIMAX_BASE_URL")),
		SiteID: siteID, TextModel: textModel, PollInterval: 500 * time.Millisecond, TaskTimeout: 20 * time.Minute,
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
			srv.SetMediaBytes(nil, mp3Bytes, mp4Bytes)
			srv.SetTaskStatus("expired-smoke-task-000000", "expired")
			if tc.musicUnavailable {
				srv.SetFault("/v1/music_generation", testkit.MiniMaxFault{
					Status: http.StatusGone, ContentType: "text/plain; charset=utf-8", Body: "This Music API is no longer available to new users.",
				})
			}
			var preRestartQueries int
			r := runLiveMiniMaxSmokeMatrix(t, liveMiniMaxSmokeConfig{
				APIKey: "live-loopback-key", BaseURL: srv.URL(), SiteID: "cn", TextModel: "MiniMax-M3.1-Flash",
				PollInterval: 10 * time.Millisecond, TaskTimeout: 20 * time.Second,
				BeforeRestart: func() { preRestartQueries = srv.Count("/v2/query/video_generation/"); srv.CompleteQueued() },
				V2CreateCount: func() int { return srv.Count("/v2/video_generation") },
			})
			if srv.Count("/v1/video_generation") != 1 || srv.Count("/v2/video_generation") != 2 || srv.Count("/v1/image_generation") != 1 ||
				srv.Count("/v1/t2a_v2") != 1 || srv.Count("/v1/music_generation") != 1 || srv.Count("/v1/chat/completions") != 1 ||
				srv.Count("/v1/get_voice") != 1 || srv.Count("/v2/query/video_generation/expired-smoke-task-000000") != 1 ||
				srv.Requests("/v1/image_generation")[0].JSON["subject_reference"] == nil ||
				srv.Requests("/v1/chat/completions")[0].JSON["max_tokens"] != float64(64) ||
				r.WiringV2Delta != 0 || r.V2AfterRestart != r.V2BeforeRestart ||
				srv.Count("/v2/query/video_generation/") <= preRestartQueries || r.RestartVideoAssetID == "" {
				t.Fatalf("unexpected loopback stats/recovery: %+v", r)
			}
			if r.ExpiredStatus != generation.TaskStatusFailed || r.ExpiredPrompt != "过期任务保留的草稿提示词" ||
				r.ExpiredCode != "task_expired_or_not_found" ||
				r.FailedValStatus != generation.TaskStatusFailed || r.FailedValCode != "image_aspect_ratio_required_without_optimizer" ||
				r.TTSVer != 1 || r.ImgVer != 1 || r.HailuoVer != 1 || r.Text != "OK" || r.TextVers != 0 ||
				r.CancelStatus != generation.TaskStatusCancelled || !r.MusicUnlocked || !r.TTSRetained {
				t.Fatalf("unexpected smoke report: %+v", r)
			}
			if tc.musicUnavailable && (r.MusicStatus != generation.TaskStatusFailed || r.MusicCode != "remote_rejected_request_detail" ||
				r.MusicParams["status"] != "410" || r.MusicParams["detail"] == "" || r.MusicVers != 1) {
				t.Fatalf("music 410 report = %+v", r)
			}
			if !tc.musicUnavailable && (r.MusicStatus != generation.TaskStatusSucceeded || r.MusicVers != 2 || r.MusicCode != "") {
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
		o.Engine = generation.TaskEngineOptions{
			MaxProviderTasks: 2, MaxGlobalTasks: 4, PollInterval: cfg.PollInterval,
			RequestTimeout: 3 * time.Minute, CancelTimeout: 30 * time.Second, DownloadTimeout: 3 * time.Minute,
		}
		o.RegisterDrivers = func(c *generation.Service) error {
			if err := generation.RegisterTextDrivers(c); err != nil {
				return err
			}
			return generation.RegisterMiniMaxMediaDrivers(c)
		}
	}}
	s := openAppServicesAt(t, dataDir, dbPath, opts...)
	proj := must(s.projects.CreateProject(ctx, "MiniMax Live 冒烟"))(t)
	mediaProv := must(s.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax Live 主账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: cfg.SiteID, BaseURL: cfg.BaseURL, APIKey: cfg.APIKey,
	}))(t)
	textProv := must(s.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax Live 文本账号", Track: generation.TrackText, PresetID: "minimax", SiteID: cfg.SiteID,
		Protocol: generation.ProtocolOpenAIChat, ManualModels: []string{cfg.TextModel}, BaseURL: cfg.BaseURL, APIKey: cfg.APIKey,
	}))(t)

	expiredNode := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	expiredConfig := saveConfig(t, s, expiredNode.Node.ID, mediaProv.ID, "MiniMax-H3-Max", generation.NodeKindVideo, "text-to-video", "过期任务保留的草稿提示词", nil)
	paramsJSON := must(json.Marshal(expiredConfig.Params))(t)
	_ = closeAssembledServices(s)

	seedStore := testkit.OpenStoreAt(t, dbPath)
	now := time.Now().UnixMilli()
	promptJSON := must(asset.EncodeArchivedPromptTokens(asset.ArchivedPromptTokensFromText(generation.PromptTokensPlainText(expiredConfig.Prompt))))(t)
	mustExec(t, seedStore, sqlite.Statement{
		SQL:  `INSERT INTO generation_tasks(id,project_id,node_id,node_kind,status,provider_id,model_id,input_mode,prompt,params_json,remote_task_id,supports_cancel,progress,error_code,error_params,created_at,updated_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,'','{}',?,?,0)`,
		Args: []any{"live-smoke-expired-task-record", proj.ID, expiredNode.Node.ID, generation.NodeKindVideo, string(generation.TaskStatusRunning), mediaProv.ID, "MiniMax-H3-Max", expiredConfig.InputMode, promptJSON, string(paramsJSON), "expired-smoke-task-000000", 1, now, now},
	})
	_ = seedStore.Close()

	s = openAppServicesAt(t, dataDir, dbPath, opts...)
	expiredTask := awaitSmokeTask(t, s.catalog, "live-smoke-expired-task-record", cfg.TaskTimeout, generation.TaskStatusFailed, generation.TaskStatusUncertain)
	mustOK(t, generation.EnsureNodeWritable(ctx, s.store, expiredNode.Node.ID))
	report := liveMiniMaxSmokeReport{
		ExpiredStatus: expiredTask.Status, ExpiredCode: expiredTask.ErrorCode,
		ExpiredPrompt: generation.PromptTokensPlainText(must(s.nodes.GetNodeConfig(ctx, expiredNode.Node.ID))(t).Prompt),
	}

	voices := must(s.catalog.ListOptions(ctx, mediaProv.ID, "voice_id", true))(t)
	if len(voices.Options) == 0 || voices.RefreshError != "" || voices.FromCache {
		t.Fatalf("get_voice = %#v", voices)
	}
	report.Voices = len(voices.Options)

	audioNode := must(s.projects.CreateCanvasNode(ctx, proj.ID, "audio", 0, 0))(t)
	saveConfig(t, s, audioNode.Node.ID, mediaProv.ID, "speech-2.8-turbo", generation.NodeKindAudio, "tts", "你好，测试语音合成", nil,
		map[string]string{"voice_id": voices.Options[0].Value, "format": "mp3"})
	ttsTask := smokeSubmitAndWait(t, s, audioNode.Node.ID, cfg.TaskTimeout, generation.TaskStatusSucceeded)
	report.TTSAssetID, report.TTSVer = ttsTask.OutputAssetID, must(s.nodes.ListNodeVersions(ctx, audioNode.Node.ID))(t)[0].VersionNumber
	assertSmokeExport(t, s, report.TTSAssetID, "tts.mp3")

	refAsset := mustImportPNG(t, s, proj.ID, "reference.png", 64, 64, 10)
	imageNode := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	savedInv := saveConfig(t, s, imageNode.Node.ID, mediaProv.ID, "MiniMax-H3-Image", generation.NodeKindImage, "text-to-image", "参考图生成极简插图", nil,
		map[string]string{"aspect_ratio": "auto", "prompt_optimizer": "false"})
	invTask := smokeSubmitAndWait(t, s, imageNode.Node.ID, cfg.TaskTimeout, generation.TaskStatusFailed)
	report.FailedValStatus, report.FailedValCode = invTask.Status, invTask.ErrorCode
	if !maps.Equal(must(s.nodes.GetNodeConfig(ctx, imageNode.Node.ID))(t).Params, savedInv.Params) {
		t.Fatal("failed validation mutated config params")
	}

	saveConfig(t, s, imageNode.Node.ID, mediaProv.ID, "image-01", generation.NodeKindImage, "reference", "参考图生成极简插图",
		[]node.ReferenceSlot{{Kind: "independent_asset", AssetID: refAsset.ID, Role: "reference"}}, map[string]string{"aspect_ratio": "1:1"})
	imgTask := smokeSubmitAndWait(t, s, imageNode.Node.ID, cfg.TaskTimeout, generation.TaskStatusSucceeded)
	report.ImgVer = must(s.nodes.ListNodeVersions(ctx, imageNode.Node.ID))(t)[0].VersionNumber
	if meta := must(s.assets.GetAssetMetadata(ctx, imgTask.OutputAssetID))(t); meta == nil || len(meta.Inputs) != 1 || meta.Inputs[0].InputAssetID != refAsset.ID {
		t.Fatalf("image metadata = %#v", meta)
	}
	assertSmokeExport(t, s, imgTask.OutputAssetID, "image.png")

	lyricsNode := must(s.projects.CreateCanvasNodeWithText(ctx, proj.ID, "[verse]\n星光落在海面", 0, 0))(t)
	mustOK(t, s.nodes.AddNodeReference(ctx, lyricsNode.Node.ID, audioNode.Node.ID))
	saveConfig(t, s, audioNode.Node.ID, mediaProv.ID, "music-2.0", generation.NodeKindAudio, "music", "温暖流行短歌", nil)
	if sub, err := s.nodes.SubmitNodeTask(ctx, audioNode.Node.ID); err != nil {
		report.MusicStatus, report.MusicCode = generation.TaskStatusFailed, "submit_failed"
	} else {
		mt := awaitSmokeTask(t, s.catalog, sub.ID, cfg.TaskTimeout, generation.TaskStatusSucceeded, generation.TaskStatusFailed, generation.TaskStatusUncertain)
		report.MusicStatus, report.MusicCode, report.MusicParams = mt.Status, mt.ErrorCode, mt.ErrorParams
	}
	musicVers := must(s.nodes.ListNodeVersions(ctx, audioNode.Node.ID))(t)
	report.MusicVers = len(musicVers)
	if report.MusicStatus == generation.TaskStatusSucceeded && len(musicVers) == 2 {
		assertSmokeExport(t, s, musicVers[1].OutputAssetID, "music.mp3")
	}
	assertSmokeExport(t, s, report.TTSAssetID, "tts-v1.mp3")
	report.TTSRetained, report.MusicUnlocked = true, generation.EnsureNodeWritable(ctx, s.store, audioNode.Node.ID) == nil

	textNode, downNode := must(s.projects.CreateCanvasNodeWithText(ctx, proj.ID, "初稿正文", 0, 0))(t), must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t)
	mustOK(t, s.nodes.AddNodeReference(ctx, textNode.Node.ID, downNode.Node.ID))
	saveConfig(t, s, textNode.Node.ID, textProv.ID, cfg.TextModel, generation.NodeKindText, "script", "请直接输出：修订完成", nil)
	smokeSubmitAndWait(t, s, textNode.Node.ID, cfg.TaskTimeout, generation.TaskStatusSucceeded)
	txtDetail, downDetail := must(s.nodes.GetNode(ctx, textNode.Node.ID))(t), must(s.nodes.GetNode(ctx, downNode.Node.ID))(t)
	report.Text, report.TextVers = txtDetail.TextBody, len(must(s.nodes.ListNodeVersions(ctx, textNode.Node.ID))(t))
	if txtDetail.TextBody == "" || txtDetail.TextBody == "初稿正文" || downDetail.NodeReferences[0].CurrentAssetID != txtDetail.CurrentAssetID {
		t.Fatalf("text revision mismatch: %#v / %#v", txtDetail, downDetail)
	}

	hailuoNode := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	saveConfig(t, s, hailuoNode.Node.ID, mediaProv.ID, "MiniMax-Hailuo-02", generation.NodeKindVideo, "text-to-video", "一只小鹿穿过晨雾", nil,
		map[string]string{"resolution": "768P", "duration": "6"})
	hTask := smokeSubmitAndWait(t, s, hailuoNode.Node.ID, cfg.TaskTimeout, generation.TaskStatusSucceeded)
	report.HailuoVer = must(s.nodes.ListNodeVersions(ctx, hailuoNode.Node.ID))(t)[0].VersionNumber
	assertSmokeExport(t, s, hTask.OutputAssetID, "hailuo.mp4")

	cancelNode := must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	saveConfig(t, s, cancelNode.Node.ID, mediaProv.ID, "MiniMax-H3-Max", generation.NodeKindVideo, "text-to-video", "镜头缓慢推向远山", nil)
	cSub := must(s.nodes.SubmitNodeTask(ctx, cancelNode.Node.ID))(t)
	testkit.Eventually(t, cfg.TaskTimeout, "cancel remote id", func() bool { return must(s.catalog.GetTask(ctx, cSub.ID))(t).RemoteTaskID != "" })
	report.CancelStatus = must(s.catalog.CancelTask(ctx, cSub.ID))(t).Status

	if cfg.V2CreateCount != nil {
		report.V2BeforeRestart = cfg.V2CreateCount()
	}
	imgSrc, restartVid := must(s.projects.CreateCanvasNode(ctx, proj.ID, "image", 0, 0))(t), must(s.projects.CreateCanvasNode(ctx, proj.ID, "video", 0, 0))(t)
	must(s.nodes.SetNodeContent(ctx, imgSrc.Node.ID, refAsset.ID))(t)
	saveConfig(t, s, restartVid.Node.ID, mediaProv.ID, "MiniMax-H3-Max", generation.NodeKindVideo, "first-frame", "首帧图片缓慢推进成镜头",
		[]node.ReferenceSlot{{Kind: "node_reference", SourceNodeID: imgSrc.Node.ID, Role: "first_frame"}})
	if cfg.V2CreateCount != nil {
		report.WiringV2Delta = cfg.V2CreateCount() - report.V2BeforeRestart
	}
	rSub := must(s.nodes.SubmitNodeTask(ctx, restartVid.Node.ID))(t)
	testkit.Eventually(t, cfg.TaskTimeout, "restart remote id", func() bool {
		report.RestartRemoteID = must(s.catalog.GetTask(ctx, rSub.ID))(t).RemoteTaskID
		return report.RestartRemoteID != ""
	})
	if cfg.V2CreateCount != nil {
		report.V2BeforeRestart = cfg.V2CreateCount()
	}
	if must(s.catalog.ActiveLocalTaskCount(ctx))(t) < 1 {
		t.Fatal("ActiveLocalTaskCount < 1")
	}
	mustOK(t, s.catalog.PauseForQuit(ctx, 5*time.Second))
	_ = closeAssembledServices(s)
	if cfg.BeforeRestart != nil {
		cfg.BeforeRestart()
	}
	s = openAppServicesAt(t, dataDir, dbPath, opts...)
	recovered := awaitSmokeTask(t, s.catalog, rSub.ID, cfg.TaskTimeout, generation.TaskStatusSucceeded)
	if recovered.RemoteTaskID != report.RestartRemoteID {
		t.Fatalf("recovered remote id = %q, want %q", recovered.RemoteTaskID, report.RestartRemoteID)
	}
	report.RestartVideoAssetID = recovered.OutputAssetID
	if meta := must(s.assets.GetAssetMetadata(ctx, recovered.OutputAssetID))(t); meta == nil || len(meta.Inputs) != 1 || meta.Inputs[0].Role != "first_frame" {
		t.Fatalf("restarted metadata = %#v", meta)
	}
	assertSmokeExport(t, s, recovered.OutputAssetID, "restarted.mp4")
	if cfg.V2CreateCount != nil {
		report.V2AfterRestart = cfg.V2CreateCount()
	}
	return report
}

func smokeSubmitAndWait(t *testing.T, s *appServices, nodeID string, timeout time.Duration, want ...generation.TaskStatus) generation.TaskSummary {
	t.Helper()
	sub := must(s.nodes.SubmitNodeTask(context.Background(), nodeID))(t)
	return awaitSmokeTask(t, s.catalog, sub.ID, timeout, want...)
}

func awaitSmokeTask(t *testing.T, catalog *generation.Service, taskID string, timeout time.Duration, want ...generation.TaskStatus) generation.TaskSummary {
	t.Helper()
	allowed := map[generation.TaskStatus]bool{}
	for _, s := range want {
		allowed[s] = true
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
