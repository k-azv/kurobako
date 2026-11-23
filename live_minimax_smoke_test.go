package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/platform"
)

type liveMiniMaxSmokeConfig struct {
	APIKey        string
	BaseURL       string
	SiteID        string
	TextModel     string
	DataDir       string
	DBPath        string
	PollInterval  time.Duration
	TaskTimeout   time.Duration
	BeforeRestart func()
	V2CreateCount func() int
}

type liveMiniMaxSmokeReport struct {
	ExpiredTaskID          string
	ExpiredTaskStatus      generation.TaskStatus
	ExpiredErrorMessage    string
	ExpiredDraftPrompt     string
	VoiceOptionCount       int
	FailedValidationStatus generation.TaskStatus
	FailedValidationReason string
	TTSAssetID             string
	TTSVersionNumber       int
	ImageAssetID           string
	ImageVersionNumber     int
	MusicStatus            generation.TaskStatus
	MusicError             string
	MusicVersionCount      int
	MusicUnlocked          bool
	TTSAssetRetained       bool
	TextAssetID            string
	TextBody               string
	TextVersionCount       int
	HailuoVideoAssetID     string
	HailuoVideoVersion     int
	CancelStatus           generation.TaskStatus
	CancelError            string
	RestartRemoteTaskID    string
	RestartVideoAssetID    string
	WiringV2CreateDelta    int
	V2CreatesBeforeRestart int
	V2CreatesAfterRestart  int
}

func TestLiveMiniMaxSmoke(test *testing.T) {
	if os.Getenv("KUROBAKO_LIVE_MINIMAX") != "1" {
		test.Skip("跳过真实 MiniMax Live 冒烟：需显式设置 KUROBAKO_LIVE_MINIMAX=1")
	}
	test.Setenv("KUROBAKO_LOOPBACK_ONLY", "")
	previousGuard := platform.LoopbackGuardEnabled()
	platform.SetLoopbackGuard(false)
	test.Cleanup(func() { platform.SetLoopbackGuard(previousGuard) })

	apiKey := strings.TrimSpace(os.Getenv("KUROBAKO_MINIMAX_API_KEY"))
	if apiKey == "" {
		apiKey = strings.TrimSpace(os.Getenv("MINIMAX_API_KEY"))
	}
	if apiKey == "" {
		test.Fatal("KUROBAKO_MINIMAX_API_KEY 或 MINIMAX_API_KEY 为空")
	}
	siteID := strings.TrimSpace(os.Getenv("KUROBAKO_MINIMAX_SITE"))
	if siteID == "" {
		siteID = "cn"
	}
	if siteID != "cn" && siteID != "intl" {
		test.Fatalf("KUROBAKO_MINIMAX_SITE 只能是 cn 或 intl，实际为 %q", siteID)
	}
	textModel := strings.TrimSpace(os.Getenv("KUROBAKO_MINIMAX_TEXT_MODEL"))
	if textModel == "" {
		textModel = "MiniMax-M3.1-Flash"
	}
	switch textModel {
	case "MiniMax-M3.1-Flash", "MiniMax-M3":
	default:
		test.Fatalf("KUROBAKO_MINIMAX_TEXT_MODEL 只能是 MiniMax-M3.1-Flash 或 MiniMax-M3，实际为 %q", textModel)
	}
	report := runLiveMiniMaxSmokeMatrix(test, liveMiniMaxSmokeConfig{
		APIKey:       apiKey,
		BaseURL:      strings.TrimSpace(os.Getenv("KUROBAKO_MINIMAX_BASE_URL")),
		SiteID:       siteID,
		TextModel:    textModel,
		PollInterval: 500 * time.Millisecond,
		TaskTimeout:  20 * time.Minute,
	})
	test.Logf("Live MiniMax 冒烟结果: %+v", report)
}

func TestLiveMiniMaxSmokeHarnessLoopback(test *testing.T) {
	test.Run("full_matrix_success", func(test *testing.T) {
		test.Setenv("KUROBAKO_LOOPBACK_ONLY", "1")
		test.Setenv("KUROBAKO_LIVE_MINIMAX", "1")
		server := newLiveMiniMaxFakeServer(test, false)
		report := runLiveMiniMaxSmokeMatrix(test, liveMiniMaxSmokeConfig{
			APIKey:       "live-loopback-key",
			BaseURL:      server.URL(),
			SiteID:       "cn",
			TextModel:    "MiniMax-M3.1-Flash",
			PollInterval: 10 * time.Millisecond,
			TaskTimeout:  20 * time.Second,
			BeforeRestart: func() {
				server.CompleteQueuedV2()
				server.ResetV2Queries()
			},
			V2CreateCount: server.V2CreateCount,
		})
		counts := server.Counts()
		if counts.V1VideoCreates != 1 {
			test.Fatalf("V1 视频创建次数 = %d，期望 1", counts.V1VideoCreates)
		}
		if counts.V2VideoCreates != 2 {
			test.Fatalf("V2 视频创建次数 = %d，期望 2", counts.V2VideoCreates)
		}
		if counts.ImageCreates != 1 || counts.ImageReferenceRequests != 1 {
			test.Fatalf("图片创建/参考图请求 = %d/%d，期望 1/1", counts.ImageCreates, counts.ImageReferenceRequests)
		}
		if counts.TTSCreates != 1 {
			test.Fatalf("TTS 创建次数 = %d，期望 1", counts.TTSCreates)
		}
		if counts.MusicCreates != 1 {
			test.Fatalf("音乐创建次数 = %d，期望 1", counts.MusicCreates)
		}
		if counts.TextCreates != 1 {
			test.Fatalf("文本流创建次数 = %d，期望 1", counts.TextCreates)
		}
		if counts.TextMaxTokens != 64 {
			test.Fatalf("文本请求 max_tokens = %d，期望 64", counts.TextMaxTokens)
		}
		if counts.VoiceRequests != 1 {
			test.Fatalf("get_voice 请求次数 = %d，期望 1", counts.VoiceRequests)
		}
		if counts.ExpiredQueries != 1 {
			test.Fatalf("过期任务查询次数 = %d，期望 1", counts.ExpiredQueries)
		}
		if report.WiringV2CreateDelta != 0 {
			test.Fatalf("连线与草稿保存期间 V2 创建增量为 %d，期望 0", report.WiringV2CreateDelta)
		}
		if report.V2CreatesAfterRestart != report.V2CreatesBeforeRestart {
			test.Fatalf("重启前后 V2 创建次数 = %d/%d，期望不变", report.V2CreatesBeforeRestart, report.V2CreatesAfterRestart)
		}
		if report.RestartRemoteTaskID == "" || server.QueryCount(report.RestartRemoteTaskID) == 0 {
			test.Fatalf("重启后未查询原 RemoteTaskID: %q", report.RestartRemoteTaskID)
		}
		if report.ExpiredTaskStatus != generation.TaskStatusFailed ||
			(!strings.Contains(report.ExpiredErrorMessage, "过期") && !strings.Contains(report.ExpiredErrorMessage, "不存在")) {
			test.Fatalf("过期任务结果 = %s / %q", report.ExpiredTaskStatus, report.ExpiredErrorMessage)
		}
		if report.ExpiredDraftPrompt != "过期任务保留的草稿提示词" {
			test.Fatalf("过期任务草稿提示词 = %q", report.ExpiredDraftPrompt)
		}
		if report.FailedValidationStatus != generation.TaskStatusFailed ||
			!strings.Contains(report.FailedValidationReason, "自动比例") {
			test.Fatalf("前置参数拒收结果 = %s / %q", report.FailedValidationStatus, report.FailedValidationReason)
		}
		if report.TTSVersionNumber != 1 || report.ImageVersionNumber != 1 || report.HailuoVideoVersion != 1 {
			test.Fatalf("TTS/图片/V1 视频版本号 = %d/%d/%d，期望均为 1",
				report.TTSVersionNumber, report.ImageVersionNumber, report.HailuoVideoVersion)
		}
		if report.MusicStatus != generation.TaskStatusSucceeded || report.MusicVersionCount != 2 {
			test.Fatalf("音乐结果 = %s，版本数 = %d，期望 succeeded/2", report.MusicStatus, report.MusicVersionCount)
		}
		if report.MusicError != "" {
			test.Fatalf("音乐成功结果记录了验证错误: %q", report.MusicError)
		}
		if !report.MusicUnlocked || !report.TTSAssetRetained {
			test.Fatalf("音乐结束后节点解锁/TTS 保留 = %v/%v", report.MusicUnlocked, report.TTSAssetRetained)
		}
		if report.TextBody != "修订完成" || report.TextVersionCount != 0 {
			test.Fatalf("文本修订结果 = %q，版本数 = %d，期望 修订完成/0", report.TextBody, report.TextVersionCount)
		}
		if report.CancelStatus != generation.TaskStatusCancelled {
			test.Fatalf("远端取消结果 = %s，期望 cancelled", report.CancelStatus)
		}
	})

	test.Run("music_http_410_no_retry", func(test *testing.T) {
		test.Setenv("KUROBAKO_LOOPBACK_ONLY", "1")
		test.Setenv("KUROBAKO_LIVE_MINIMAX", "1")
		server := newLiveMiniMaxFakeServer(test, true)
		report := runLiveMiniMaxSmokeMatrix(test, liveMiniMaxSmokeConfig{
			APIKey:       "live-loopback-key",
			BaseURL:      server.URL(),
			SiteID:       "cn",
			TextModel:    "MiniMax-M3.1-Flash",
			PollInterval: 10 * time.Millisecond,
			TaskTimeout:  20 * time.Second,
			BeforeRestart: func() {
				server.CompleteQueuedV2()
				server.ResetV2Queries()
			},
			V2CreateCount: server.V2CreateCount,
		})
		counts := server.Counts()
		if counts.MusicCreates != 1 {
			test.Fatalf("音乐接口不可用时创建次数 = %d，期望严格等于 1", counts.MusicCreates)
		}
		if report.MusicStatus != generation.TaskStatusFailed {
			test.Fatalf("音乐接口不可用状态 = %s，期望 failed", report.MusicStatus)
		}
		if !strings.Contains(report.MusicError, "HTTP 410") ||
			!strings.Contains(report.MusicError, "This Music API is no longer available to new users.") {
			test.Fatalf("音乐接口不可用原因 = %q", report.MusicError)
		}
		if report.TTSAssetID == "" || !report.TTSAssetRetained {
			test.Fatal("TTS V1 成果缺失")
		}
		if !report.MusicUnlocked {
			test.Fatal("音乐失败后音频节点仍被锁定")
		}
		if report.MusicVersionCount != 1 {
			test.Fatalf("音乐失败后音频版本数 = %d，期望仅保留 TTS V1", report.MusicVersionCount)
		}
		if report.TextAssetID == "" || report.TextBody != "修订完成" || report.TextVersionCount != 0 {
			test.Fatalf("音乐失败后文本修订结果 = %q，资产 %q，版本数 %d",
				report.TextBody, report.TextAssetID, report.TextVersionCount)
		}
		if report.HailuoVideoAssetID == "" || report.HailuoVideoVersion != 1 {
			test.Fatalf("音乐失败后 V1 视频结果 = %q / V%d",
				report.HailuoVideoAssetID, report.HailuoVideoVersion)
		}
		if report.CancelStatus != generation.TaskStatusCancelled {
			test.Fatalf("音乐失败后远端取消结果 = %s，期望 cancelled", report.CancelStatus)
		}
		if report.RestartRemoteTaskID == "" || report.RestartVideoAssetID == "" {
			test.Fatalf("音乐失败后重启取回结果 = %q / %q",
				report.RestartRemoteTaskID, report.RestartVideoAssetID)
		}
		if counts.V1VideoCreates != 1 || counts.V2VideoCreates != 2 || counts.TextCreates != 1 {
			test.Fatalf("音乐失败后 V1/V2/文本创建次数 = %d/%d/%d，期望 1/2/1",
				counts.V1VideoCreates, counts.V2VideoCreates, counts.TextCreates)
		}
	})
}

func runLiveMiniMaxSmokeMatrix(test *testing.T, cfg liveMiniMaxSmokeConfig) liveMiniMaxSmokeReport {
	test.Helper()
	ctx := context.Background()
	if cfg.SiteID == "" {
		cfg.SiteID = "cn"
	}
	if cfg.TextModel == "" {
		cfg.TextModel = "MiniMax-M3.1-Flash"
	}
	if cfg.PollInterval <= 0 {
		cfg.PollInterval = 100 * time.Millisecond
	}
	if cfg.TaskTimeout <= 0 {
		cfg.TaskTimeout = 10 * time.Minute
	}
	if cfg.DataDir == "" {
		cfg.DataDir = test.TempDir()
	}
	if cfg.DBPath == "" {
		cfg.DBPath = filepath.Join(cfg.DataDir, "kurobako.db")
	}

	var services *appServices
	closeServices := func() {
		if services == nil {
			return
		}
		if err := closeLiveSmokeServices(services); err != nil {
			test.Fatalf("关闭 Live 冒烟应用: %v", err)
		}
		services = nil
	}
	defer closeServices()

	services = assembleLiveSmokeServices(test, ctx, cfg)
	projectRecord, err := services.projects.CreateProject(ctx, "MiniMax Live 冒烟")
	if err != nil {
		test.Fatal(err)
	}
	mediaProvider := createLiveSmokeProvider(test, ctx, services, cfg, "MiniMax Live 主账号", false, cfg.BaseURL)
	textProvider := createLiveSmokeProvider(test, ctx, services, cfg, "MiniMax Live 文本账号", true, cfg.BaseURL)

	expiredNode := createLiveSmokeCanvasNode(test, ctx, services, projectRecord.ID, "video")
	expiredParams := liveSmokeDefaultParams(test, ctx, services, mediaProvider.ID,
		"MiniMax-H3-Max", generation.NodeKindVideo, "text-to-video")
	expiredParams["resolution"] = "480P"
	expiredParams["duration"] = "5"
	expiredDraft := liveSmokeSaveDraft(test, ctx, services, expiredNode.ID,
		mediaProvider.ID, "MiniMax-H3-Max", "text-to-video",
		"过期任务保留的草稿提示词", expiredParams, nil)

	const expiredTaskID = "live-smoke-expired-task-record"
	const expiredRemoteTaskID = "expired-smoke-task-000000"
	paramsJSON, err := json.Marshal(expiredDraft.Params)
	if err != nil {
		test.Fatal(err)
	}
	closeServices()
	if err := insertLiveSmokeExpiredTask(ctx, cfg.DBPath, expiredTaskID, expiredRemoteTaskID,
		projectRecord.ID, expiredNode.ID, mediaProvider.ID,
		expiredDraft.InputMode, expiredDraft.Prompt, string(paramsJSON)); err != nil {
		test.Fatal(err)
	}
	services = assembleLiveSmokeServices(test, ctx, cfg)

	report := liveMiniMaxSmokeReport{ExpiredTaskID: expiredTaskID}
	expiredTask := liveSmokeAwaitStatus(test, services.catalog, expiredTaskID, cfg.TaskTimeout,
		generation.TaskStatusFailed, generation.TaskStatusUncertain)
	report.ExpiredTaskStatus = expiredTask.Status
	report.ExpiredErrorMessage = expiredTask.ErrorMessage
	if expiredTask.Status == generation.TaskStatusUncertain {
		test.Fatalf("AC-13b 过期任务查询停留在待确认态: 状态 = %s，任务错误 = %q",
			expiredTask.Status, expiredTask.ErrorMessage)
	}
	if !strings.Contains(expiredTask.ErrorMessage, "过期") && !strings.Contains(expiredTask.ErrorMessage, "不存在") {
		test.Fatalf("AC-13b 未映射到过期/不存在错误码: %q", expiredTask.ErrorMessage)
	}
	liveSmokeEnsureUnlocked(test, ctx, services, expiredNode.ID)
	expiredSavedDraft, err := services.nodes.GetNodeDraft(ctx, expiredNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	report.ExpiredDraftPrompt = expiredSavedDraft.Prompt
	test.Logf("AC-13b：任务 %s，状态 %s，原因 %q", expiredTask.RemoteTaskID, expiredTask.Status, expiredTask.ErrorMessage)

	voiceResult, err := services.catalog.ListOptions(ctx, mediaProvider.ID, "voice_id", true)
	if err != nil {
		test.Fatalf("get_voice: %v", err)
	}
	if len(voiceResult.Options) == 0 {
		test.Fatal("get_voice 未返回音色")
	}
	if voiceResult.RefreshError != "" || voiceResult.FromCache {
		test.Fatalf("get_voice 未完成在线刷新: %#v", voiceResult)
	}
	report.VoiceOptionCount = len(voiceResult.Options)
	voiceID := voiceResult.Options[0].Value

	audioNode := createLiveSmokeCanvasNode(test, ctx, services, projectRecord.ID, "audio")
	ttsParams := liveSmokeDefaultParams(test, ctx, services, mediaProvider.ID,
		"speech-2.8-turbo", generation.NodeKindAudio, "tts")
	ttsParams["voice_id"] = voiceID
	ttsParams["format"] = "mp3"
	liveSmokeSaveDraft(test, ctx, services, audioNode.ID,
		mediaProvider.ID, "speech-2.8-turbo", "tts",
		"你好，测试语音合成", ttsParams, nil)
	ttsTask, err := services.nodes.SubmitNodeTask(ctx, audioNode.ID)
	if err != nil {
		test.Fatalf("提交正式 TTS: %v", err)
	}
	ttsTask = liveSmokeAwaitStatus(test, services.catalog, ttsTask.ID, cfg.TaskTimeout,
		generation.TaskStatusSucceeded)
	report.TTSAssetID = ttsTask.OutputAssetID
	ttsVersion := liveSmokeSingleVersion(test, ctx, services, audioNode.ID, 1)
	report.TTSVersionNumber = ttsVersion.VersionNumber
	liveSmokeAssertExportNonEmpty(test, ctx, services, report.TTSAssetID, "tts.mp3")
	test.Logf("AC-09：刷新 %d 个音色，TTS 归档并导出成功", report.VoiceOptionCount)

	referenceAsset := importLiveSmokePNG(test, ctx, services, projectRecord.ID)
	imageNode := createLiveSmokeCanvasNode(test, ctx, services, projectRecord.ID, "image")
	invalidImageParams := liveSmokeDefaultParams(test, ctx, services, mediaProvider.ID,
		"MiniMax-H3-Image", generation.NodeKindImage, "text-to-image")
	invalidImageParams["aspect_ratio"] = "auto"
	invalidImageParams["prompt_optimizer"] = "false"
	liveSmokeSaveDraft(test, ctx, services, imageNode.ID,
		mediaProvider.ID, "MiniMax-H3-Image", "text-to-image",
		"参考图生成极简插图", invalidImageParams, nil)
	failedImageTask, err := services.nodes.SubmitNodeTask(ctx, imageNode.ID)
	if err != nil {
		test.Fatalf("提交前置参数校验失败图片任务: %v", err)
	}
	failedImageTask = liveSmokeAwaitStatus(test, services.catalog, failedImageTask.ID, cfg.TaskTimeout,
		generation.TaskStatusFailed)
	report.FailedValidationStatus = failedImageTask.Status
	report.FailedValidationReason = failedImageTask.ErrorMessage
	if failedImageTask.ErrorMessage == "" {
		test.Fatal("前置参数拒收未留下可读失败原因")
	}
	liveSmokeEnsureUnlocked(test, ctx, services, imageNode.ID)
	failedImageDraft, err := services.nodes.GetNodeDraft(ctx, imageNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	if failedImageDraft.Prompt != "参考图生成极简插图" ||
		failedImageDraft.ProviderID != mediaProvider.ID ||
		failedImageDraft.ModelID != "MiniMax-H3-Image" ||
		!maps.Equal(failedImageDraft.Params, invalidImageParams) {
		test.Fatalf("AC-08 失败后草稿未完整保留: %#v", failedImageDraft)
	}

	imageParams := liveSmokeDefaultParams(test, ctx, services, mediaProvider.ID,
		"image-01", generation.NodeKindImage, "reference")
	imageParams["aspect_ratio"] = "1:1"
	liveSmokeSaveDraft(test, ctx, services, imageNode.ID,
		mediaProvider.ID, "image-01", "reference",
		"参考图生成极简插图", imageParams, []node.ReferenceSlot{{
			Kind: "independent_asset", AssetID: referenceAsset.ID, Role: "reference",
		}})
	imageTask, err := services.nodes.SubmitNodeTask(ctx, imageNode.ID)
	if err != nil {
		test.Fatalf("提交 image-01: %v", err)
	}
	imageTask = liveSmokeAwaitStatus(test, services.catalog, imageTask.ID, cfg.TaskTimeout,
		generation.TaskStatusSucceeded)
	report.ImageAssetID = imageTask.OutputAssetID
	imageVersion := liveSmokeSingleVersion(test, ctx, services, imageNode.ID, 1)
	report.ImageVersionNumber = imageVersion.VersionNumber
	imageMetadata, err := services.assets.GetAssetMetadata(ctx, imageTask.OutputAssetID)
	if err != nil {
		test.Fatalf("读取图片 metadata: %v", err)
	}
	if imageMetadata == nil || imageMetadata.ModelID != "image-01" ||
		imageMetadata.Prompt != "参考图生成极简插图" ||
		len(imageMetadata.Inputs) != 1 ||
		imageMetadata.Inputs[0].Kind != "image" ||
		imageMetadata.Inputs[0].InputAssetID != referenceAsset.ID {
		test.Fatalf("图片单跳 metadata = %#v", imageMetadata)
	}
	liveSmokeAssertExportNonEmpty(test, ctx, services, imageTask.OutputAssetID, "image.png")
	test.Logf("AC-08 / AC-14：前置拒收 %q，修正后参考生图归档并导出成功", report.FailedValidationReason)

	lyricsNode, err := services.projects.CreateCanvasNodeWithText(
		ctx, projectRecord.ID, "[verse]\n星光落在海面", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	if err := services.nodes.AddNodeReference(ctx, lyricsNode.Node.ID, audioNode.ID); err != nil {
		test.Fatalf("连接歌词节点: %v", err)
	}
	musicParams := liveSmokeDefaultParams(test, ctx, services, mediaProvider.ID,
		"music-2.0", generation.NodeKindAudio, "music")
	liveSmokeSaveDraft(test, ctx, services, audioNode.ID,
		mediaProvider.ID, "music-2.0", "music",
		"温暖流行短歌", musicParams, nil)
	musicTask, submitErr := services.nodes.SubmitNodeTask(ctx, audioNode.ID)
	if submitErr != nil {
		report.MusicStatus = musicTask.Status
		if report.MusicStatus == "" {
			report.MusicStatus = generation.TaskStatusFailed
		}
		report.MusicError = fmt.Sprintf("提交 music-2.0: %v", submitErr)
	} else {
		var terminalErr error
		musicTask, terminalErr = liveSmokeAwaitTerminal(test, services.catalog, musicTask, cfg.TaskTimeout)
		report.MusicStatus = musicTask.Status
		report.MusicError = joinLiveSmokeError(musicTask.ErrorMessage, terminalErr)
	}
	musicVersions, versionErr := services.nodes.ListNodeVersions(ctx, audioNode.ID)
	if versionErr != nil {
		report.MusicError = joinLiveSmokeError(report.MusicError, versionErr)
	} else {
		report.MusicVersionCount = len(musicVersions)
	}
	if submitErr == nil && musicTask.Status == generation.TaskStatusSucceeded && versionErr == nil {
		if len(musicVersions) != 2 || musicVersions[1].VersionNumber != 2 {
			report.MusicError = joinLiveSmokeError(report.MusicError,
				fmt.Errorf("音乐成功后音频版本 = %#v", musicVersions))
		} else if err := liveSmokeExportAsset(test, ctx, services,
			musicVersions[1].OutputAssetID, "music.mp3"); err != nil {
			report.MusicError = joinLiveSmokeError(report.MusicError, err)
		}
	}
	if err := liveSmokeExportAsset(test, ctx, services, report.TTSAssetID, "tts-v1.mp3"); err != nil {
		report.TTSAssetRetained = false
		report.MusicError = joinLiveSmokeError(report.MusicError,
			fmt.Errorf("音乐结束后 TTS V1 验证: %w", err))
	} else {
		report.TTSAssetRetained = true
	}
	unlockErr := generation.EnsureNodeWritable(ctx, services.store, audioNode.ID)
	report.MusicUnlocked = unlockErr == nil
	if unlockErr != nil {
		report.MusicError = joinLiveSmokeError(report.MusicError, fmt.Errorf("音乐节点写入状态: %w", unlockErr))
	}
	test.Logf("AC-15：music-2.0 状态 %s，原因 %q", report.MusicStatus, report.MusicError)

	textNode, err := services.projects.CreateCanvasNodeWithText(
		ctx, projectRecord.ID, "初稿正文", 0, 0)
	if err != nil {
		test.Fatal(err)
	}
	downstreamNode := createLiveSmokeCanvasNode(test, ctx, services, projectRecord.ID, "image")
	if err := services.nodes.AddNodeReference(ctx, textNode.Node.ID, downstreamNode.ID); err != nil {
		test.Fatalf("连接下游节点: %v", err)
	}
	textParams := liveSmokeDefaultParams(test, ctx, services, textProvider.ID,
		cfg.TextModel, generation.NodeKindText, "script")
	liveSmokeSaveDraft(test, ctx, services, textNode.Node.ID,
		textProvider.ID, cfg.TextModel, "script",
		"请直接输出：修订完成", textParams, nil)
	textTask, err := services.nodes.SubmitNodeTask(ctx, textNode.Node.ID)
	if err != nil {
		test.Fatalf("提交文本流: %v", err)
	}
	textTask = liveSmokeAwaitStatus(test, services.catalog, textTask.ID, cfg.TaskTimeout,
		generation.TaskStatusSucceeded)
	textDetail, err := services.nodes.GetNode(ctx, textNode.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	report.TextAssetID = textDetail.CurrentAssetID
	report.TextBody = textDetail.TextBody
	textVersions, err := services.nodes.ListNodeVersions(ctx, textNode.Node.ID)
	if err != nil {
		test.Fatal(err)
	}
	report.TextVersionCount = len(textVersions)
	if textDetail.TextBody == "" || textDetail.TextBody == "初稿正文" {
		test.Fatalf("文本正文未原地更新: %q", textDetail.TextBody)
	}
	if len(textVersions) != 0 {
		test.Fatalf("文本修订产生了生成版本: %#v", textVersions)
	}
	textMetadata, err := services.assets.GetAssetMetadata(ctx, textDetail.CurrentAssetID)
	if err != nil {
		test.Fatalf("读取文本 metadata: %v", err)
	}
	if textMetadata != nil {
		test.Fatalf("文本修订产生了 Asset Metadata: %#v", textMetadata)
	}
	downstreamDetail, err := services.nodes.GetNode(ctx, downstreamNode.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(downstreamDetail.NodeReferences) != 1 ||
		downstreamDetail.NodeReferences[0].CurrentAssetID != textDetail.CurrentAssetID {
		test.Fatalf("下游引用未跟随新正文: %#v", downstreamDetail.NodeReferences)
	}
	test.Log("AC-16：文本原位修订成功，下游引用跟随，版本数为 0")

	hailuoNode := createLiveSmokeCanvasNode(test, ctx, services, projectRecord.ID, "video")
	hailuoParams := liveSmokeDefaultParams(test, ctx, services, mediaProvider.ID,
		"MiniMax-Hailuo-02", generation.NodeKindVideo, "text-to-video")
	hailuoParams["resolution"] = "768P"
	hailuoParams["duration"] = "6"
	liveSmokeSaveDraft(test, ctx, services, hailuoNode.ID,
		mediaProvider.ID, "MiniMax-Hailuo-02", "text-to-video",
		"一只小鹿穿过晨雾", hailuoParams, nil)
	hailuoTask, err := services.nodes.SubmitNodeTask(ctx, hailuoNode.ID)
	if err != nil {
		test.Fatalf("提交 MiniMax-Hailuo-02: %v", err)
	}
	hailuoTask = liveSmokeAwaitStatus(test, services.catalog, hailuoTask.ID, cfg.TaskTimeout,
		generation.TaskStatusSucceeded)
	report.HailuoVideoAssetID = hailuoTask.OutputAssetID
	hailuoVersion := liveSmokeSingleVersion(test, ctx, services, hailuoNode.ID, 1)
	report.HailuoVideoVersion = hailuoVersion.VersionNumber
	hailuoMetadata, err := services.assets.GetAssetMetadata(ctx, hailuoTask.OutputAssetID)
	if err != nil {
		test.Fatalf("读取 V1 视频 metadata: %v", err)
	}
	if hailuoMetadata == nil || hailuoMetadata.ModelID != "MiniMax-Hailuo-02" ||
		hailuoMetadata.Prompt != "一只小鹿穿过晨雾" {
		test.Fatalf("V1 视频 metadata = %#v", hailuoMetadata)
	}
	liveSmokeAssertExportNonEmpty(test, ctx, services, hailuoTask.OutputAssetID, "hailuo.mp4")
	test.Logf("AC-05：V1 文生视频任务 %s 已归档并导出", hailuoTask.RemoteTaskID)

	cancelNode := createLiveSmokeCanvasNode(test, ctx, services, projectRecord.ID, "video")
	cancelParams := liveSmokeDefaultParams(test, ctx, services, mediaProvider.ID,
		"MiniMax-H3-Max", generation.NodeKindVideo, "text-to-video")
	cancelParams["resolution"] = "480P"
	cancelParams["duration"] = "5"
	cancelParams["aspect_ratio"] = "16:9"
	liveSmokeSaveDraft(test, ctx, services, cancelNode.ID,
		mediaProvider.ID, "MiniMax-H3-Max", "text-to-video",
		"镜头缓慢推向远山", cancelParams, nil)
	cancelTask, err := services.nodes.SubmitNodeTask(ctx, cancelNode.ID)
	if err != nil {
		test.Fatalf("提交可取消 V2 视频: %v", err)
	}
	cancelTask = liveSmokeAwaitRemoteTask(test, services.catalog, cancelTask.ID, cfg.TaskTimeout)
	cancelled, cancelErr := services.catalog.CancelTask(ctx, cancelTask.ID)
	if cancelErr == nil {
		report.CancelStatus = cancelled.Status
		report.CancelError = cancelled.ErrorMessage
	} else {
		latest, getErr := services.catalog.GetTask(ctx, cancelTask.ID)
		if getErr != nil {
			test.Fatal(getErr)
		}
		report.CancelStatus = latest.Status
		report.CancelError = cancelErr.Error()
		if latest.ErrorMessage != "" {
			report.CancelError += "; " + latest.ErrorMessage
		}
	}
	if report.CancelStatus == generation.TaskStatusCancelled {
		liveSmokeEnsureUnlocked(test, ctx, services, cancelNode.ID)
	}
	test.Logf("远端排队取消：任务 %s，状态 %s，原因 %q", cancelTask.RemoteTaskID, report.CancelStatus, report.CancelError)

	if cfg.V2CreateCount != nil {
		report.V2CreatesBeforeRestart = cfg.V2CreateCount()
	}
	restartImageNode := createLiveSmokeCanvasNode(test, ctx, services, projectRecord.ID, "image")
	if _, err := services.nodes.SetNodeContent(ctx, restartImageNode.ID, referenceAsset.ID); err != nil {
		test.Fatalf("设置首帧图片节点内容: %v", err)
	}
	restartVideoNode := createLiveSmokeCanvasNode(test, ctx, services, projectRecord.ID, "video")
	restartParams := liveSmokeDefaultParams(test, ctx, services, mediaProvider.ID,
		"MiniMax-H3-Max", generation.NodeKindVideo, "first-frame")
	restartParams["resolution"] = "480P"
	restartParams["duration"] = "5"
	liveSmokeSaveDraft(test, ctx, services, restartVideoNode.ID,
		mediaProvider.ID, "MiniMax-H3-Max", "first-frame",
		"首帧图片缓慢推进成镜头", restartParams, []node.ReferenceSlot{{
			Kind: "node_reference", SourceNodeID: restartImageNode.ID, Role: "first_frame",
		}})
	if cfg.V2CreateCount != nil {
		report.WiringV2CreateDelta = cfg.V2CreateCount() - report.V2CreatesBeforeRestart
		if report.WiringV2CreateDelta != 0 {
			test.Fatalf("连线与草稿保存触发了 %d 次 V2 视频创建", report.WiringV2CreateDelta)
		}
		report.V2CreatesBeforeRestart = cfg.V2CreateCount()
	}
	restartTask, err := services.nodes.SubmitNodeTask(ctx, restartVideoNode.ID)
	if err != nil {
		test.Fatalf("提交首帧 V2 视频: %v", err)
	}
	restartTask = liveSmokeAwaitRemoteTask(test, services.catalog, restartTask.ID, cfg.TaskTimeout)
	if cfg.V2CreateCount != nil {
		report.V2CreatesBeforeRestart = cfg.V2CreateCount()
	}
	if liveSmokeTerminal(restartTask.Status) {
		test.Fatalf("重启验证任务在退出前已终结: %#v", restartTask)
	}
	report.RestartRemoteTaskID = restartTask.RemoteTaskID
	activeCount, err := services.catalog.ActiveLocalTaskCount(ctx)
	if err != nil {
		test.Fatal(err)
	}
	if activeCount < 1 {
		test.Fatalf("退出确认前活跃任务数 = %d，期望至少 1", activeCount)
	}
	if err := services.catalog.PauseForQuit(ctx, 5*time.Second); err != nil {
		test.Fatalf("PauseForQuit: %v", err)
	}
	closeServices()
	if cfg.BeforeRestart != nil {
		cfg.BeforeRestart()
	}
	services = assembleLiveSmokeServices(test, ctx, cfg)
	restartTask = liveSmokeAwaitStatus(test, services.catalog, restartTask.ID, cfg.TaskTimeout,
		generation.TaskStatusSucceeded)
	if restartTask.RemoteTaskID != report.RestartRemoteTaskID {
		test.Fatalf("重启后 RemoteTaskID = %q，期望沿用 %q",
			restartTask.RemoteTaskID, report.RestartRemoteTaskID)
	}
	report.RestartVideoAssetID = restartTask.OutputAssetID
	restartVersion := liveSmokeSingleVersion(test, ctx, services, restartVideoNode.ID, 1)
	if restartVersion.VersionNumber != 1 {
		test.Fatalf("重启取回视频版本号 = %d，期望 1", restartVersion.VersionNumber)
	}
	restartMetadata, err := services.assets.GetAssetMetadata(ctx, restartTask.OutputAssetID)
	if err != nil {
		test.Fatalf("读取重启取回 metadata: %v", err)
	}
	if restartMetadata == nil || restartMetadata.ModelID != "MiniMax-H3-Max" ||
		restartMetadata.Prompt != "首帧图片缓慢推进成镜头" ||
		restartMetadata.InputMode != "first-frame" ||
		len(restartMetadata.Inputs) != 1 ||
		restartMetadata.Inputs[0].Kind != "image" ||
		restartMetadata.Inputs[0].Role != "first_frame" ||
		restartMetadata.Inputs[0].InputAssetID != referenceAsset.ID {
		test.Fatalf("重启取回单跳 metadata = %#v", restartMetadata)
	}
	liveSmokeEnsureUnlocked(test, ctx, services, restartVideoNode.ID)
	liveSmokeAssertExportNonEmpty(test, ctx, services, restartTask.OutputAssetID, "restarted.mp4")
	if cfg.V2CreateCount != nil {
		report.V2CreatesAfterRestart = cfg.V2CreateCount()
		if report.V2CreatesAfterRestart != report.V2CreatesBeforeRestart {
			test.Fatalf("重启后重新创建了 V2 视频: %d -> %d",
				report.V2CreatesBeforeRestart, report.V2CreatesAfterRestart)
		}
	}
	test.Logf("AC-06 / AC-13a：重建服务后取回原远端任务 %s，首帧视频已归档并导出", report.RestartRemoteTaskID)
	return report
}

func assembleLiveSmokeServices(test *testing.T, ctx context.Context, cfg liveMiniMaxSmokeConfig) *appServices {
	test.Helper()
	services, err := assembleAppServices(ctx, appServiceOptions{
		DataDir: cfg.DataDir,
		DBPath:  cfg.DBPath,
		Engine: generation.TaskEngineOptions{
			MaxProviderTasks: 2,
			MaxGlobalTasks:   4,
			PollInterval:     cfg.PollInterval,
			RequestTimeout:   3 * time.Minute,
			CancelTimeout:    30 * time.Second,
			DownloadTimeout:  3 * time.Minute,
		},
		RegisterDrivers: func(catalog *generation.Service) error {
			if err := generation.RegisterTextDrivers(catalog); err != nil {
				return err
			}
			return generation.RegisterMiniMaxMediaDrivers(catalog)
		},
	})
	if err != nil {
		test.Fatalf("装配 Live 冒烟应用: %v", err)
	}
	return services
}

func closeLiveSmokeServices(services *appServices) error {
	if services == nil {
		return nil
	}
	catalogErr := services.catalog.Close()
	services.changes.Close()
	storeErr := services.store.Close()
	mediaErr := services.media.Close()
	return errors.Join(catalogErr, storeErr, mediaErr)
}

func createLiveSmokeProvider(
	test *testing.T,
	ctx context.Context,
	services *appServices,
	cfg liveMiniMaxSmokeConfig,
	name string,
	text bool,
	baseURL string,
) generation.ProviderSummary {
	test.Helper()
	input := generation.CreateProviderInput{Name: name}
	if text {
		input.Track = generation.TrackText
		input.PresetID = "minimax"
		input.SiteID = cfg.SiteID
		input.Protocol = generation.ProtocolOpenAIChat
		input.ManualModels = []string{cfg.TextModel}
	} else {
		input.Track = generation.TrackMedia
		input.PresetID = "minimax"
		input.SiteID = cfg.SiteID
	}
	input.BaseURL = baseURL
	input.APIKey = cfg.APIKey
	provider, err := services.catalog.CreateProvider(ctx, input)
	if err != nil {
		test.Fatalf("创建服务商 %s: %v", name, err)
	}
	return provider
}

func createLiveSmokeCanvasNode(
	test *testing.T,
	ctx context.Context,
	services *appServices,
	projectID, kind string,
) node.Node {
	test.Helper()
	created, err := services.projects.CreateCanvasNode(ctx, projectID, kind, 0, 0)
	if err != nil {
		test.Fatalf("创建 %s 节点: %v", kind, err)
	}
	return created.Node
}

func liveSmokeDefaultParams(
	test *testing.T,
	ctx context.Context,
	services *appServices,
	providerID, modelID, kind, modeID string,
) map[string]string {
	test.Helper()
	model, err := services.catalog.ResolveProviderModel(ctx, providerID, modelID, kind)
	if err != nil {
		test.Fatalf("解析模型 %s: %v", modelID, err)
	}
	return generation.DefaultParams(model, modeID)
}

func liveSmokeSaveDraft(
	test *testing.T,
	ctx context.Context,
	services *appServices,
	nodeID, providerID, modelID, modeID, prompt string,
	params map[string]string,
	references []node.ReferenceSlot,
) node.NodeDraft {
	test.Helper()
	draft, err := services.nodes.GetNodeDraft(ctx, nodeID)
	if err != nil {
		test.Fatalf("读取节点草稿: %v", err)
	}
	draft.ProviderID = providerID
	draft.ModelID = modelID
	draft.InputMode = modeID
	draft.Prompt = prompt
	draft.Params = params
	if references != nil {
		draft.References = references
	}
	saved, err := services.nodes.SaveNodeDraft(ctx, nodeID, draft)
	if err != nil {
		test.Fatalf("保存节点草稿: %v", err)
	}
	return saved
}

func liveSmokeEnsureUnlocked(test *testing.T, ctx context.Context, services *appServices, nodeID string) {
	test.Helper()
	if err := generation.EnsureNodeWritable(ctx, services.store, nodeID); err != nil {
		test.Fatalf("节点未解锁: %v", err)
	}
}

func liveSmokeAwaitStatus(
	test *testing.T,
	catalog *generation.Service,
	taskID string,
	timeout time.Duration,
	want ...generation.TaskStatus,
) generation.TaskSummary {
	test.Helper()
	allowed := map[generation.TaskStatus]bool{}
	for _, status := range want {
		allowed[status] = true
	}
	deadline := time.Now().Add(timeout)
	for {
		task, err := catalog.GetTask(context.Background(), taskID)
		if err != nil {
			test.Fatal(err)
		}
		if allowed[task.Status] {
			return task
		}
		if liveSmokeTerminal(task.Status) {
			test.Fatalf("任务 %s 状态 = %s，错误 = %q", taskID, task.Status, task.ErrorMessage)
		}
		if time.Now().After(deadline) {
			test.Fatalf("等待任务 %s 超时: %#v", taskID, task)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func liveSmokeAwaitTerminal(
	test *testing.T,
	catalog *generation.Service,
	last generation.TaskSummary,
	timeout time.Duration,
) (generation.TaskSummary, error) {
	test.Helper()
	deadline := time.Now().Add(timeout)
	taskID := last.ID
	for {
		task, err := catalog.GetTask(context.Background(), taskID)
		if err != nil {
			return last, fmt.Errorf("查询任务 %s: %w", taskID, err)
		}
		last = task
		if task.Status == generation.TaskStatusUncertain {
			if message := strings.TrimSpace(task.ErrorMessage); message != "" {
				return task, errors.New(message)
			}
			return task, fmt.Errorf("任务 %s 状态 uncertain", taskID)
		}
		if liveSmokeTerminal(task.Status) {
			return task, nil
		}
		if time.Now().After(deadline) {
			return last, fmt.Errorf("等待任务 %s 终结超时，最后状态 %s", taskID, last.Status)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func liveSmokeAwaitRemoteTask(
	test *testing.T,
	catalog *generation.Service,
	taskID string,
	timeout time.Duration,
) generation.TaskSummary {
	test.Helper()
	deadline := time.Now().Add(timeout)
	for {
		task, err := catalog.GetTask(context.Background(), taskID)
		if err != nil {
			test.Fatal(err)
		}
		if task.RemoteTaskID != "" {
			return task
		}
		if liveSmokeTerminal(task.Status) {
			test.Fatalf("任务在取得 RemoteTaskID 前终结: %#v", task)
		}
		if time.Now().After(deadline) {
			test.Fatalf("等待 RemoteTaskID 超时: %#v", task)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func liveSmokeSingleVersion(
	test *testing.T,
	ctx context.Context,
	services *appServices,
	nodeID string,
	wantNumber int,
) node.NodeVersion {
	test.Helper()
	versions, err := services.nodes.ListNodeVersions(ctx, nodeID)
	if err != nil {
		test.Fatal(err)
	}
	if len(versions) != 1 || versions[0].VersionNumber != wantNumber {
		test.Fatalf("节点 %s 版本 = %#v，期望单版本 V%d", nodeID, versions, wantNumber)
	}
	return versions[0]
}

func liveSmokeAssertExportNonEmpty(
	test *testing.T,
	ctx context.Context,
	services *appServices,
	assetID, name string,
) {
	test.Helper()
	if err := liveSmokeExportAsset(test, ctx, services, assetID, name); err != nil {
		test.Fatal(err)
	}
}

func liveSmokeExportAsset(
	test *testing.T,
	ctx context.Context,
	services *appServices,
	assetID, name string,
) error {
	test.Helper()
	if assetID == "" {
		return errors.New("导出素材缺少 asset id")
	}
	target := filepath.Join(test.TempDir(), name)
	if err := services.assets.ExportAssetToFile(ctx, assetID, target); err != nil {
		return fmt.Errorf("导出素材 %s: %w", assetID, err)
	}
	info, err := os.Stat(target)
	if err != nil {
		return err
	}
	if info.Size() == 0 {
		return fmt.Errorf("导出素材 %s 为空", assetID)
	}
	return nil
}

func joinLiveSmokeError(current string, err error) string {
	if err == nil {
		return current
	}
	message := err.Error()
	if strings.TrimSpace(current) == "" {
		return message
	}
	if strings.Contains(current, message) {
		return current
	}
	return current + "; " + message
}

func liveSmokeTerminal(status generation.TaskStatus) bool {
	switch status {
	case generation.TaskStatusSucceeded, generation.TaskStatusFailed,
		generation.TaskStatusCancelled, generation.TaskStatusAbandoned:
		return true
	default:
		return false
	}
}

func importLiveSmokePNG(
	test *testing.T,
	ctx context.Context,
	services *appServices,
	projectID string,
) asset.Asset {
	test.Helper()
	path := filepath.Join(test.TempDir(), "reference.png")
	if err := os.WriteFile(path, liveSmokePNG(test), 0o600); err != nil {
		test.Fatal(err)
	}
	imported, err := services.assets.ImportImageFile(ctx, projectID, path)
	if err != nil {
		test.Fatalf("导入参考图 PNG: %v", err)
	}
	return imported
}

func liveSmokePNG(test *testing.T) []byte {
	test.Helper()
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, image.NewRGBA(image.Rect(0, 0, 256, 256))); err != nil {
		test.Fatal(err)
	}
	return buffer.Bytes()
}

func insertLiveSmokeExpiredTask(
	ctx context.Context,
	dbPath, taskID, remoteTaskID, projectID, nodeID, providerID,
	inputMode, prompt, paramsJSON string,
) error {
	store, err := platform.OpenStore(ctx, dbPath)
	if err != nil {
		return err
	}
	defer store.Close()
	now := time.Now().UnixMilli()
	_, err = store.Transaction(ctx, []sqlite.Statement{{
		SQL: `INSERT INTO generation_tasks(
			id,project_id,node_id,node_kind,status,provider_id,model_id,
			input_mode,prompt,params_json,remote_task_id,supports_cancel,
			progress,error_message,created_at,updated_at,finished_at
		) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,'',?,?,0)`,
		Args: []any{
			taskID, projectID, nodeID, generation.NodeKindVideo,
			string(generation.TaskStatusRunning), providerID, "MiniMax-H3-Max",
			inputMode, prompt, paramsJSON, remoteTaskID, 1, now, now,
		},
	}})
	return err
}

type liveFakeMiniMaxCounts struct {
	V1VideoCreates         int
	V2VideoCreates         int
	ImageCreates           int
	ImageReferenceRequests int
	TTSCreates             int
	MusicCreates           int
	TextCreates            int
	TextMaxTokens          int
	VoiceRequests          int
	ExpiredQueries         int
}

type liveFakeMiniMaxServer struct {
	test             *testing.T
	server           *httptest.Server
	musicUnavailable bool
	pngBytes         []byte
	audioBytes       []byte
	videoBytes       []byte

	mu                     sync.Mutex
	v1VideoCreates         int
	v2VideoCreates         int
	imageCreates           int
	imageReferenceRequests int
	ttsCreates             int
	musicCreates           int
	textCreates            int
	textMaxTokens          int
	voiceRequests          int
	seq                    int
	files                  map[string]string
	v2Tasks                map[string]string
	v2Queries              map[string]int
	expiredQueries         int
}

func newLiveMiniMaxFakeServer(test *testing.T, musicUnavailable bool) *liveFakeMiniMaxServer {
	test.Helper()
	fake := &liveFakeMiniMaxServer{
		test:             test,
		musicUnavailable: musicUnavailable,
		pngBytes:         liveSmokePNG(test),
		audioBytes:       liveSmokeAudioSample(test),
		videoBytes:       liveSmokeVideoSample(test),
		files:            map[string]string{},
		v2Tasks:          map[string]string{},
		v2Queries:        map[string]int{},
	}
	fake.server = httptest.NewServer(http.HandlerFunc(fake.handle))
	test.Cleanup(fake.server.Close)
	return fake
}

func (fake *liveFakeMiniMaxServer) URL() string {
	return fake.server.URL
}

func (fake *liveFakeMiniMaxServer) handle(response http.ResponseWriter, request *http.Request) {
	switch {
	case request.Method == http.MethodPost && request.URL.Path == "/v1/get_voice":
		fake.mu.Lock()
		fake.voiceRequests++
		fake.mu.Unlock()
		writeLiveSmokeJSON(response, http.StatusOK, map[string]any{
			"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
			"system_voice": []map[string]string{{
				"voice_id": "live-smoke-voice", "voice_name": "Live 冒烟音色",
			}},
		})
	case request.Method == http.MethodPost && request.URL.Path == "/v1/t2a_v2":
		payload := readLiveSmokeJSONBody(fake.test, request)
		fake.mu.Lock()
		fake.ttsCreates++
		fake.mu.Unlock()
		text, _ := payload["text"].(string)
		if payload["model"] != "speech-2.8-turbo" || text != "你好，测试语音合成" ||
			utf8.RuneCountInString(text) > 20 {
			fake.test.Errorf("TTS 请求不符合最小参数: %#v", payload)
		}
		writeLiveSmokeJSON(response, http.StatusOK, map[string]any{
			"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
			"data":      map[string]any{"audio": hex.EncodeToString(fake.audioBytes)},
		})
	case request.Method == http.MethodPost && request.URL.Path == "/v1/image_generation":
		payload := readLiveSmokeJSONBody(fake.test, request)
		fake.mu.Lock()
		fake.imageCreates++
		validReference := false
		if references, ok := payload["subject_reference"].([]any); ok && len(references) == 1 {
			if reference, ok := references[0].(map[string]any); ok {
				imageFile, _ := reference["image_file"].(string)
				validReference = strings.HasPrefix(imageFile, "data:image/png;base64,")
			}
		}
		if validReference {
			fake.imageReferenceRequests++
		}
		fake.mu.Unlock()
		if payload["model"] != "image-01" || payload["prompt"] != "参考图生成极简插图" || !validReference {
			fake.test.Errorf("图片请求不符合参考图最小参数: %#v", payload)
		}
		writeLiveSmokeJSON(response, http.StatusOK, map[string]any{
			"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
			"data": map[string]any{
				"image_base64": []string{base64.StdEncoding.EncodeToString(fake.pngBytes)},
			},
		})
	case request.Method == http.MethodPost && request.URL.Path == "/v1/music_generation":
		payload := readLiveSmokeJSONBody(fake.test, request)
		fake.mu.Lock()
		fake.musicCreates++
		fake.mu.Unlock()
		lyrics, _ := payload["lyrics"].(string)
		if payload["model"] != "music-2.0" || payload["prompt"] != "温暖流行短歌" ||
			!strings.Contains(lyrics, "星光落在海面") {
			fake.test.Errorf("音乐请求不符合最小参数: %#v", payload)
		}
		if fake.musicUnavailable {
			response.Header().Set("Content-Type", "text/plain; charset=utf-8")
			response.WriteHeader(http.StatusGone)
			_, _ = io.WriteString(response, "This Music API is no longer available to new users. "+
				"Existing paying customers can continue to use the service. For new access, "+
				"please try MiniMax Audio (https://www.minimax.io/audio) or the open-source model at "+
				"https://huggingface.co/MiniMaxAI/MiniMax-Music3")
			return
		}
		writeLiveSmokeJSON(response, http.StatusOK, map[string]any{
			"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
			"data":      map[string]any{"audio": hex.EncodeToString(fake.audioBytes)},
		})
	case request.Method == http.MethodPost && request.URL.Path == "/v1/video_generation":
		payload := readLiveSmokeJSONBody(fake.test, request)
		fake.mu.Lock()
		fake.v1VideoCreates++
		taskID := fmt.Sprintf("v1-video-%d", fake.v1VideoCreates)
		fileID := fmt.Sprintf("v1-file-%d", fake.v1VideoCreates)
		fake.files[fileID] = "v1"
		fake.mu.Unlock()
		if payload["model"] != "MiniMax-Hailuo-02" || payload["resolution"] != "768P" ||
			payload["duration"] != float64(6) || payload["prompt"] != "一只小鹿穿过晨雾" {
			fake.test.Errorf("V1 视频请求不符合最小参数: %#v", payload)
		}
		writeLiveSmokeJSON(response, http.StatusOK, map[string]any{
			"task_id":   taskID,
			"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
		})
	case request.Method == http.MethodGet && request.URL.Path == "/v1/query/video_generation":
		taskID := request.URL.Query().Get("task_id")
		if taskID == "expired-smoke-task-000000" {
			fake.mu.Lock()
			fake.expiredQueries++
			fake.mu.Unlock()
			response.Header().Set("Content-Type", "application/json")
			response.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(response,
				`{"base_resp":{"status_code":2013,"status_msg":"invalid task_id"}}`)
			return
		}
		fake.mu.Lock()
		fileID := ""
		for candidate := range fake.files {
			if strings.HasPrefix(candidate, "v1-file-") {
				fileID = candidate
				break
			}
		}
		fake.mu.Unlock()
		if fileID == "" {
			http.NotFound(response, request)
			return
		}
		writeLiveSmokeJSON(response, http.StatusOK, map[string]any{
			"task_id":   taskID,
			"status":    "Success",
			"file_id":   fileID,
			"base_resp": map[string]any{"status_code": 0, "status_msg": "success"},
		})
	case request.Method == http.MethodGet && request.URL.Path == "/v1/files/retrieve":
		fileID := request.URL.Query().Get("file_id")
		fake.mu.Lock()
		kind := fake.files[fileID]
		fake.mu.Unlock()
		if kind == "" {
			http.NotFound(response, request)
			return
		}
		writeLiveSmokeJSON(response, http.StatusOK, map[string]any{
			"file": map[string]any{"download_url": fake.server.URL + "/media/v1.mp4"},
		})
	case request.Method == http.MethodPost && request.URL.Path == "/v1/files/upload":
		fake.mu.Lock()
		fake.seq++
		fileID := strconv.Itoa(fake.seq)
		fake.mu.Unlock()
		writeLiveSmokeJSON(response, http.StatusOK, map[string]any{
			"file": map[string]any{"file_id": fileID},
		})
	case request.Method == http.MethodPost && request.URL.Path == "/v2/video_generation":
		payload := readLiveSmokeJSONBody(fake.test, request)
		fake.mu.Lock()
		fake.v2VideoCreates++
		taskID := fmt.Sprintf("v2-video-%d", fake.v2VideoCreates)
		fake.v2Tasks[taskID] = "queued"
		createIndex := fake.v2VideoCreates
		fake.mu.Unlock()
		if payload["model"] != "MiniMax-H3-Max" || payload["resolution"] != "480P" ||
			payload["duration"] != float64(5) {
			fake.test.Errorf("V2 视频请求参数不符合最小配置: %#v", payload)
		}
		content, _ := payload["content"].([]any)
		switch createIndex {
		case 1:
			if len(content) != 1 {
				fake.test.Errorf("可取消 V2 视频应为纯文本请求: %#v", payload)
			}
		case 2:
			foundFirstFrame := false
			for _, item := range content {
				entry, _ := item.(map[string]any)
				if entry["type"] == "image_url" && entry["role"] == "first_frame" {
					foundFirstFrame = true
				}
			}
			if !foundFirstFrame {
				fake.test.Errorf("重启验证 V2 视频缺少首帧输入: %#v", payload)
			}
		default:
			fake.test.Errorf("意外的 V2 视频创建序号 %d", createIndex)
		}
		writeLiveSmokeJSON(response, http.StatusOK, map[string]any{"task_id": taskID})
	case request.Method == http.MethodGet &&
		strings.HasPrefix(request.URL.Path, "/v2/query/video_generation/"):
		taskID := strings.TrimPrefix(request.URL.Path, "/v2/query/video_generation/")
		if taskID == "expired-smoke-task-000000" {
			fake.mu.Lock()
			fake.expiredQueries++
			fake.mu.Unlock()
			response.Header().Set("Content-Type", "application/json")
			response.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(response,
				`{"error":{"code":"invalid params","message":"This task_id does not exist (2013)"}}`)
			return
		}
		fake.mu.Lock()
		fake.v2Queries[taskID]++
		status := fake.v2Tasks[taskID]
		fake.mu.Unlock()
		if status == "" {
			http.NotFound(response, request)
			return
		}
		payload := map[string]any{"task_id": taskID, "status": status}
		if status == "succeeded" {
			payload["content"] = map[string]any{"url": fake.server.URL + "/media/v2.mp4"}
		}
		writeLiveSmokeJSON(response, http.StatusOK, payload)
	case request.Method == http.MethodDelete &&
		strings.HasPrefix(request.URL.Path, "/v2/video_generation/"):
		taskID := strings.TrimPrefix(request.URL.Path, "/v2/video_generation/")
		fake.mu.Lock()
		if fake.v2Tasks[taskID] == "queued" {
			fake.v2Tasks[taskID] = "cancelled"
		}
		fake.mu.Unlock()
		writeLiveSmokeJSON(response, http.StatusOK, map[string]any{
			"task_id": taskID, "status": "cancelled", "action": "cancelled",
		})
	case request.Method == http.MethodPost && request.URL.Path == "/v1/chat/completions":
		payload := readLiveSmokeJSONBody(fake.test, request)
		fake.mu.Lock()
		fake.textCreates++
		if value, ok := payload["max_tokens"].(float64); ok {
			fake.textMaxTokens = int(value)
		}
		fake.mu.Unlock()
		if payload["model"] != "MiniMax-M3.1-Flash" || payload["max_tokens"] != float64(64) {
			fake.test.Errorf("文本请求不符合 Live 最小参数: %#v", payload)
		}
		if messages, ok := payload["messages"].([]any); !ok || len(messages) != 1 {
			fake.test.Errorf("文本请求消息结构异常: %#v", payload)
		} else if message, ok := messages[0].(map[string]any); !ok {
			fake.test.Errorf("文本请求消息结构异常: %#v", payload)
		} else {
			content, _ := message["content"].(string)
			if content != "请直接输出：修订完成" || utf8.RuneCountInString(content) > 30 {
				fake.test.Errorf("文本请求提示词不符合最小参数: %#v", payload)
			}
		}
		response.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(response,
			"data: {\"choices\":[{\"delta\":{\"content\":\"修订完成\"},\"finish_reason\":\"stop\"}]}\n\n")
	case request.Method == http.MethodGet && request.URL.Path == "/media/v1.mp4":
		response.Header().Set("Content-Type", "video/mp4")
		_, _ = response.Write(fake.videoBytes)
	case request.Method == http.MethodGet && request.URL.Path == "/media/v2.mp4":
		response.Header().Set("Content-Type", "video/mp4")
		_, _ = response.Write(fake.videoBytes)
	default:
		http.NotFound(response, request)
	}
}

func (fake *liveFakeMiniMaxServer) Counts() liveFakeMiniMaxCounts {
	fake.mu.Lock()
	defer fake.mu.Unlock()
	return liveFakeMiniMaxCounts{
		V1VideoCreates:         fake.v1VideoCreates,
		V2VideoCreates:         fake.v2VideoCreates,
		ImageCreates:           fake.imageCreates,
		ImageReferenceRequests: fake.imageReferenceRequests,
		TTSCreates:             fake.ttsCreates,
		MusicCreates:           fake.musicCreates,
		TextCreates:            fake.textCreates,
		TextMaxTokens:          fake.textMaxTokens,
		VoiceRequests:          fake.voiceRequests,
		ExpiredQueries:         fake.expiredQueries,
	}
}

func (fake *liveFakeMiniMaxServer) V2CreateCount() int {
	fake.mu.Lock()
	defer fake.mu.Unlock()
	return fake.v2VideoCreates
}

func (fake *liveFakeMiniMaxServer) CompleteQueuedV2() {
	fake.mu.Lock()
	defer fake.mu.Unlock()
	for taskID, status := range fake.v2Tasks {
		if status == "queued" {
			fake.v2Tasks[taskID] = "succeeded"
		}
	}
}

func (fake *liveFakeMiniMaxServer) ResetV2Queries() {
	fake.mu.Lock()
	defer fake.mu.Unlock()
	fake.v2Queries = map[string]int{}
}

func (fake *liveFakeMiniMaxServer) QueryCount(taskID string) int {
	fake.mu.Lock()
	defer fake.mu.Unlock()
	return fake.v2Queries[taskID]
}

func readLiveSmokeJSONBody(test *testing.T, request *http.Request) map[string]any {
	test.Helper()
	body, err := io.ReadAll(request.Body)
	if err != nil {
		test.Errorf("读取 Fake 请求体: %v", err)
		return map[string]any{}
	}
	payload := map[string]any{}
	if err := json.Unmarshal(body, &payload); err != nil {
		test.Errorf("解析 Fake 请求体: %v", err)
	}
	return payload
}

func writeLiveSmokeJSON(response http.ResponseWriter, status int, payload any) {
	response.Header().Set("Content-Type", "application/json")
	response.WriteHeader(status)
	_ = json.NewEncoder(response).Encode(payload)
}

func liveSmokeAudioSample(test *testing.T) []byte {
	test.Helper()
	path := filepath.Join(test.TempDir(), "sample.mp3")
	command := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi",
		"-i", "sine=frequency=440", "-t", "0.4", "-c:a", "libmp3lame", path)
	if output, err := command.CombinedOutput(); err != nil {
		test.Fatalf("生成 Fake 音频样本: %v %s", err, output)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		test.Fatal(err)
	}
	return data
}

func liveSmokeVideoSample(test *testing.T) []byte {
	test.Helper()
	path := filepath.Join(test.TempDir(), "sample.mp4")
	command := exec.Command("ffmpeg", "-v", "error", "-f", "lavfi",
		"-i", "color=c=black:s=16x16:r=10", "-t", "0.4",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", path)
	if output, err := command.CombinedOutput(); err != nil {
		test.Fatalf("生成 Fake 视频样本: %v %s", err, output)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		test.Fatal(err)
	}
	return data
}
