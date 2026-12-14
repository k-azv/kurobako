package generation_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestMiniMaxCatalogMatrix(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	service := newTestService(t, nil, t.TempDir())
	provider := mediaProvider(t, service)

	listIDs := func(kind string) ([]string, []generation.ModelCapabilities) {
		t.Helper()
		models, err := service.ListModels(ctx, kind)
		noErr(t, err)
		b, err := json.Marshal(models)
		noErr(t, err)
		for _, nf := range []string{`"limits":null`, `"roles":null`, `"role_rules":null`, `"role_meta":null`, `"parameter_overrides":null`, `"options":null`, `"constraints":null`} {
			if strings.Contains(string(b), nf) {
				t.Fatalf("%s models marshal %s: %s", kind, nf, b)
			}
		}
		for _, m := range models {
			for _, mode := range m.Modes {
				for role := range mode.Roles {
					meta, ok := mode.RoleMeta[role]
					if !ok || meta.Fixed != (role == "first_frame" || role == "last_frame") {
						t.Fatalf("%s/%s role_meta for role %q = %#v", m.ID, mode.ID, role, meta)
					}
				}
			}
		}
		ids := make([]string, len(models))
		for i, m := range models {
			ids[i] = m.ID
		}
		return ids, models
	}

	vIDs, videos := listIDs(generation.NodeKindVideo)
	iIDs, _ := listIDs(generation.NodeKindImage)
	aIDs, _ := listIDs(generation.NodeKindAudio)
	tIDs, _ := listIDs(generation.NodeKindText)
	if !slices.Equal(vIDs, []string{"MiniMax-H3", "MiniMax-H3-Max", "MiniMax-H3-Lite", "MiniMax-H3-Highspeed", "MiniMax-Hailuo-02", "MiniMax-Hailuo-2.3", "MiniMax-Hailuo-2.3-Fast"}) ||
		!slices.Equal(iIDs, []string{"MiniMax-H3-Image", "image-01", "image-01-live"}) ||
		!slices.Equal(aIDs, []string{"speech-2.8-turbo", "speech-2.8-hd", "speech-2.6-turbo", "speech-2.6-hd", "speech-02-turbo", "speech-02-hd", "music-3.0", "music-2.6", "music-2.5", "music-2.0"}) ||
		!slices.Equal(tIDs, []string{"MiniMax-M3.1-Flash", "MiniMax-M3"}) {
		t.Fatalf("model IDs mismatch: v=%v i=%v a=%v t=%v", vIDs, iIDs, aIDs, tIDs)
	}
	for _, m := range videos {
		want := []string{"omni-reference", "first-frame", "first-last-frame", "text-to-video"}
		switch m.ID {
		case "MiniMax-Hailuo-02":
			want = []string{"first-frame", "first-last-frame", "text-to-video"}
		case "MiniMax-Hailuo-2.3", "MiniMax-Hailuo-2.3-Fast":
			want = []string{"first-frame", "text-to-video"}
		}
		if got := modeIDs(m); !slices.Equal(got, want) {
			t.Fatalf("%s modes = %v, want %v", m.ID, got, want)
		}
	}

	h3 := mustModel(t, service, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	ff, _ := findMode(h3, "first-frame")
	fl, _ := findMode(h3, "first-last-frame")
	omni, _ := findMode(h3, "omni-reference")
	ov := ff.ParameterOverrides["aspect_ratio"]
	if !h3.SupportsCancel || h3.ProviderName != provider.Name || h3.Protocol != "" || h3.PresetID != "minimax" ||
		!slices.Equal(ff.Roles["first_frame"], []string{"image"}) || ff.RoleRules["first_frame"].Min != 1 || ff.Limits["image"] != 1 ||
		ff.RoleMeta["first_frame"] != (generation.RoleMetadata{Fixed: true}) ||
		ff.RoleMeta["reference"] != (generation.RoleMetadata{Fixed: false}) ||
		!ov.Disabled || ov.Default != "adaptive" || len(ov.Options) != 1 || ov.Options[0].Value != "adaptive" || ov.Options[0].Label != "" ||
		fl.Limits["image"] != 2 || fl.RoleRules["last_frame"].Min != 1 ||
		fl.RoleMeta["first_frame"] != (generation.RoleMetadata{Fixed: true}) ||
		fl.RoleMeta["last_frame"] != (generation.RoleMetadata{Fixed: true}) ||
		fl.RoleMeta["reference"] != (generation.RoleMetadata{Fixed: false}) ||
		!slices.Equal(omni.Roles["reference"], []string{"text", "image", "video", "audio"}) ||
		omni.RoleMeta["reference"] != (generation.RoleMetadata{Fixed: false}) ||
		omni.Limits["image"] != 9 || omni.Limits["video"] != 3 || omni.Limits["audio"] != 3 || omni.MaxTotalMedia != 12 || omni.RoleRules["reference"].Min != 1 {
		t.Fatalf("H3 capabilities mismatch: %#v", h3)
	}
	lite := mustModel(t, service, provider.ID, "MiniMax-H3-Lite", generation.NodeKindVideo)
	defaults := generation.DefaultParams(h3, "first-frame")
	if !slices.Equal(paramKeys(h3), []string{"duration", "resolution", "aspect_ratio", "prompt_optimizer", "fast_pretreatment"}) ||
		!slices.Equal(optionValues(h3, "resolution"), []string{"480P", "768P", "1080P", "2K"}) ||
		!slices.Equal(optionValues(mustModel(t, service, provider.ID, "MiniMax-H3-Max", generation.NodeKindVideo), "resolution"), []string{"480P", "768P", "1080P", "2K"}) ||
		!slices.Equal(optionValues(lite, "resolution"), []string{"480P", "768P", "1080P"}) ||
		len(h3.Constraints) != 2 || len(lite.Constraints) != 1 || h3.Constraints[0].Severity != "error" ||
		h3.Constraints[0].Code != generation.ConstraintCodeDuration2K ||
		!slices.Equal(h3.Constraints[0].WhenValues, []string{"2K"}) || !slices.Equal(h3.Constraints[0].AllowedValues, []string{"5", "8", "10"}) ||
		h3.Constraints[1].Severity != "warning" || h3.Constraints[1].WhenParam != "fast_pretreatment" ||
		h3.Constraints[1].Code != generation.ConstraintCodeFastPretreatmentRequiresOptimizer ||
		defaults["aspect_ratio"] != "" || defaults["duration"] != "5" || defaults["resolution"] != "768P" || defaults["prompt_optimizer"] != "false" {
		t.Fatalf("H3 params/constraints/defaults mismatch")
	}
	assertParam(t, h3, "prompt_optimizer", "false", generation.ParameterGroupGenerateOptimization, true)
	assertParam(t, h3, "fast_pretreatment", "false", generation.ParameterGroupGenerateOptimization, true)

	hailuo := mustModel(t, service, provider.ID, "MiniMax-Hailuo-02", generation.NodeKindVideo)
	if hailuo.SupportsCancel || !slices.Equal(optionValues(hailuo, "duration"), []string{"6", "10"}) ||
		!slices.Equal(optionValues(hailuo, "resolution"), []string{"512P", "768P", "1080P"}) ||
		hailuo.Constraints[0].Code != generation.ConstraintCodeDuration1080P ||
		!slices.Equal(hailuo.Constraints[0].WhenValues, []string{"1080P"}) || !slices.Equal(hailuo.Constraints[0].AllowedValues, []string{"6"}) {
		t.Fatalf("Hailuo-02 = %#v", hailuo)
	}
	assertParam(t, hailuo, "prompt_optimizer", "false", generation.ParameterGroupGenerateOptimization, true)

	h3Img := mustModel(t, service, provider.ID, "MiniMax-H3-Image", generation.NodeKindImage)
	img01 := mustModel(t, service, provider.ID, "image-01", generation.NodeKindImage)
	if m1, _ := findMode(h3Img, "reference"); m1.Limits["image"] != 16 || m1.RoleRules["reference"].Min != 1 ||
		!slices.Equal(optionValues(h3Img, "aspect_ratio"), []string{"auto", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"}) {
		t.Fatalf("H3-Image mismatch")
	}
	if m2, _ := findMode(img01, "reference"); m2.Limits["image"] != 1 ||
		!slices.Equal(optionValues(img01, "aspect_ratio"), []string{"16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "3:2", "2:3"}) {
		t.Fatalf("image-01 mismatch")
	}
	for _, im := range []generation.ModelCapabilities{h3Img, img01} {
		assertParam(t, im, "prompt_optimizer", "false", generation.ParameterGroupGenerateOptimization, true)
		assertParam(t, im, "aigc_watermark", "false", generation.ParameterGroupOutputSpec, true)
	}

	tts := mustModel(t, service, provider.ID, "speech-2.8-turbo", generation.NodeKindAudio)
	voice, _ := findParam(tts, "voice_id")
	emotion, _ := findParam(tts, "emotion")
	music := mustModel(t, service, provider.ID, "music-3.0", generation.NodeKindAudio)
	inst, _ := findParam(music, "instrumental")
	if tts.Modes[0].ID != "tts" || voice.Kind != "dynamic_option" || !voice.DynamicOptions ||
		voice.Default != "male-qn-qingse" || len(emotion.Options) != 10 || music.Modes[0].ID != "music" ||
		inst.Key != "instrumental" || inst.Kind != "toggle" ||
		!slices.Equal(optionValues(music, "sample_rate"), []string{"44100", "32000", "24000", "16000"}) {
		t.Fatal("audio capabilities mismatch")
	}
	for _, k := range []string{"emotion", "english_normalization"} {
		assertParam(t, tts, k, "", generation.ParameterGroupExpression, true)
	}
	assertParam(t, tts, "format", "", generation.ParameterGroupOutputSpec, true)
	for _, k := range []string{"format", "sample_rate", "bitrate"} {
		assertParam(t, music, k, "", generation.ParameterGroupOutputSpec, true)
	}

	m3Flash := mustModel(t, service, provider.ID, "MiniMax-M3.1-Flash", generation.NodeKindText)
	if script, _ := findMode(m3Flash, "script"); m3Flash.Protocol != generation.ProtocolOpenAIChat || !slices.Equal(script.Roles["reference"], []string{"text", "image"}) || script.Limits["image"] != 5 {
		t.Fatalf("M3.1-Flash = %#v", m3Flash)
	}
	assertParam(t, m3Flash, "temperature", "0.7", generation.ParameterGroupGeneration, true)
}

func TestCatalogTextModelsAndResolveErrors(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	service := newTestService(t, nil, t.TempDir())
	mmText := textProvider(t, service, "MiniMax 文本预设", "minimax", generation.ProtocolOpenAIChat, "")
	mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: mmText.ID, Name: mmText.Name, Track: generation.TrackText, PresetID: "minimax", SiteID: "cn",
		Protocol: generation.ProtocolOpenAIChat, ManualModels: []string{"manual-alpha", "MiniMax-M3"},
	})
	custom := textProvider(t, service, "自定义文本", "", generation.ProtocolOpenAIResponses, "http://127.0.0.1:9")
	mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: custom.ID, Name: custom.Name, Track: generation.TrackText, Protocol: generation.ProtocolOpenAIResponses,
		BaseURL: "http://127.0.0.1:9", ManualModels: []string{"manual-alpha", "manual-beta"},
	})
	models, err := service.ListModels(ctx, generation.NodeKindText)
	noErr(t, err)
	var mmIDs, customIDs []string
	for _, m := range models {
		if m.ProviderID == mmText.ID {
			mmIDs = append(mmIDs, m.ID)
		} else if m.ProviderID == custom.ID {
			customIDs = append(customIDs, m.ID)
		}
	}
	if !slices.Equal(mmIDs, []string{"MiniMax-M3.1-Flash", "MiniMax-M3", "manual-alpha"}) || !slices.Equal(customIDs, []string{"manual-alpha", "manual-beta"}) {
		t.Fatalf("text ids mm=%v custom=%v", mmIDs, customIDs)
	}

	media := mediaProvider(t, service)
	for _, tc := range []struct {
		name, pid, mid, kind string
		wantErr              error
	}{
		{"missing provider", "missing", "MiniMax-H3", generation.NodeKindVideo, generation.ErrProviderNotFound},
		{"missing model", media.ID, "unknown", generation.NodeKindVideo, generation.ErrModelNotFound},
		{"kind mismatch", media.ID, "MiniMax-H3", generation.NodeKindText, generation.ErrModelNodeKind},
		{"empty kind resolves", media.ID, "MiniMax-H3", "", nil},
	} {
		model, err := service.ResolveProviderModel(ctx, tc.pid, tc.mid, tc.kind)
		if tc.wantErr != nil {
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("%s: err=%v, want %v", tc.name, err, tc.wantErr)
			}
		} else if err != nil || model.NodeKind != generation.NodeKindVideo {
			t.Fatalf("%s: model=%#v err=%v", tc.name, model, err)
		}
	}
}

func TestDiscoverProviderModels(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer text-api-key-0123456789" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = io.WriteString(w, `{"data":[{"id":"MiniMax-M3"},{"id":"custom-alpha"},{"id":"custom-beta"},{"id":"custom-alpha"}]}`)
	}))
	t.Cleanup(srv.Close)
	dir := t.TempDir()
	service := newTestService(t, nil, dir)
	p := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "MiniMax 文本", Track: generation.TrackText, PresetID: "minimax", SiteID: "cn",
		Protocol: generation.ProtocolOpenAIChat, BaseURL: srv.URL, APIKey: "text-api-key-0123456789", ManualModels: []string{"manual-model", "custom-alpha"},
	})
	res, err := service.DiscoverProviderModels(ctx, p.ID)
	noErr(t, err)
	want := []string{"MiniMax-M3.1-Flash", "MiniMax-M3", "manual-model", "custom-alpha", "custom-beta"}
	if !res.Supported || !slices.Equal(res.DiscoveredModels, []string{"MiniMax-M3", "custom-alpha", "custom-beta"}) || !slices.Equal(res.Models, want) {
		t.Fatalf("discovery = %#v", res)
	}
	if summaries, err := newTestService(t, nil, dir).ListProviders(ctx); err != nil || len(summaries) != 1 || !slices.Contains(summaries[0].DiscoveredModels, "custom-beta") {
		t.Fatalf("reloaded = %#v, %v", summaries, err)
	}

	for _, tc := range []struct {
		name, body, wantReason string
		status                 int
	}{
		{"not found", "", "endpoint_unsupported", http.StatusNotFound},
		{"empty", `{"data":[]}`, "empty_list", http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			t.Cleanup(s.Close)
			svc := newTestService(t, nil, t.TempDir())
			tp := mustCreateProvider(t, svc, generation.CreateProviderInput{
				Name: tc.name, Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat, BaseURL: s.URL, ManualModels: []string{"manual-only"},
			})
			r, err := svc.DiscoverProviderModels(ctx, tp.ID)
			if err != nil || r.Supported || r.ReasonCode != tc.wantReason || !slices.Contains(r.Models, "manual-only") || len(r.DiscoveredModels) != 0 {
				t.Fatalf("result = %#v, %v", r, err)
			}
		})
	}
	media := mediaProvider(t, service)
	if r, err := service.DiscoverProviderModels(ctx, media.ID); err != nil || r.Supported || r.ReasonCode != "media_preset_unsupported" || !slices.Contains(r.Models, "MiniMax-H3") {
		t.Fatalf("media discovery = %#v, %v", r, err)
	}
	ext := textProvider(t, service, "外网", "", generation.ProtocolOpenAIChat, "https://example.com")
	if _, err := service.DiscoverProviderModels(ctx, ext.ID); !errors.Is(err, platform.ErrLoopbackOnly) {
		t.Fatalf("non-loopback err = %v", err)
	}

	// 配置在途变更时拒绝写入过期发现结果
	started, release := make(chan struct{}), make(chan struct{})
	raceSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		close(started)
		<-release
		_, _ = io.WriteString(w, `{"data":[{"id":"a"}]}`)
	}))
	t.Cleanup(raceSrv.Close)
	rp := textProvider(t, service, "竞态", "", generation.ProtocolOpenAIChat, raceSrv.URL)
	done := make(chan error, 1)
	go func() { _, err := service.DiscoverProviderModels(context.Background(), rp.ID); done <- err }()
	<-started
	mustUpdateProvider(t, service, generation.UpdateProviderInput{ID: rp.ID, Name: rp.Name, Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat, BaseURL: "http://127.0.0.1:1"})
	close(release)
	if err := <-done; !errors.Is(err, generation.ErrProviderChanged) {
		t.Fatalf("race discovery err = %v", err)
	}
	if s, err := service.GetProviderSummary(ctx, rp.ID); err != nil || len(s.DiscoveredModels) != 0 {
		t.Fatalf("stale discovery: %#v, %v", s, err)
	}
}

func TestValidateConfigMatrix(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	service := newTestService(t, nil, t.TempDir())
	media := mediaProvider(t, service)
	h3 := mustModel(t, service, media.ID, "MiniMax-H3", generation.NodeKindVideo)
	hailuo := mustModel(t, service, media.ID, "MiniMax-Hailuo-02", generation.NodeKindVideo)
	img01 := mustModel(t, service, media.ID, "image-01", generation.NodeKindImage)
	tts := mustModel(t, service, media.ID, "speech-2.8-turbo", generation.NodeKindAudio)

	mkReq := func(model, kind, mode, prompt string, m generation.ModelCapabilities, fn func(*generation.ValidationRequest)) generation.ValidationRequest {
		r := generation.ValidationRequest{ProviderID: media.ID, ModelID: model, NodeKind: kind, InputMode: mode, Prompt: generation.PromptTokensFromText(prompt), Params: generation.DefaultParams(m, mode), ForSubmit: true}
		if fn != nil {
			fn(&r)
		}
		return r
	}
	h3Req := func(mode string, fn func(*generation.ValidationRequest)) generation.ValidationRequest {
		return mkReq("MiniMax-H3", generation.NodeKindVideo, mode, "海边日落", h3, fn)
	}
	ff := func(fn func(*generation.ValidationRequest)) generation.ValidationRequest {
		return h3Req("first-frame", fn)
	}

	for _, tc := range []struct {
		name      string
		req       generation.ValidationRequest
		wantValid bool
		wantErrs  []string
		forbidErr []string
		wantWarn  string
	}{
		{"valid h3", h3Req("text-to-video", nil), true, nil, nil, ""},
		{"config empty prompt", h3Req("text-to-video", func(r *generation.ValidationRequest) { r.ForSubmit, r.Prompt = false, nil }), true, nil, nil, ""},
		{"missing provider", h3Req("text-to-video", func(r *generation.ValidationRequest) { r.ProviderID = "" }), false, []string{"provider_required"}, nil, ""},
		{"missing model", h3Req("text-to-video", func(r *generation.ValidationRequest) { r.ModelID = "" }), false, []string{"model_required"}, nil, ""},
		{"unknown model", h3Req("text-to-video", func(r *generation.ValidationRequest) { r.ModelID = "unknown-model" }), false, []string{"model_unavailable"}, nil, ""},
		{"kind mismatch", h3Req("text-to-video", func(r *generation.ValidationRequest) { r.NodeKind = generation.NodeKindText }), false, []string{"node_kind_mismatch"}, nil, ""},
		{"invalid mode", h3Req("missing", nil), false, []string{"input_mode_invalid"}, nil, ""},
		{"missing prompt", h3Req("text-to-video", func(r *generation.ValidationRequest) { r.Prompt = nil }), false, []string{"prompt_required"}, nil, ""},
		{"missing first frame", ff(nil), false, []string{"role_required"}, nil, ""},
		{"valid first frame", ff(func(r *generation.ValidationRequest) {
			r.Inputs = []generation.Input{{Kind: "image", Role: "first_frame"}}
		}), true, nil, nil, ""},
		{"empty first frame submit", ff(func(r *generation.ValidationRequest) {
			r.Inputs = []generation.Input{{Kind: "image", Role: "first_frame", Empty: true}}
		}), false, []string{"role_required"}, []string{"input_empty"}, ""},
		{"empty first frame config", ff(func(r *generation.ValidationRequest) {
			r.ForSubmit, r.Inputs = false, []generation.Input{{Kind: "image", Role: "first_frame", Empty: true}}
		}), true, nil, nil, ""},
		{"empty inputs ignored", ff(func(r *generation.ValidationRequest) {
			r.Inputs = []generation.Input{{Kind: "image", Role: "first_frame"}, {Kind: "video", Role: "not-a-role", Empty: true}, {Kind: "image", Role: "first_frame", Empty: true}}
		}), true, nil, nil, ""},
		{"duplicate first frame", ff(func(r *generation.ValidationRequest) {
			r.Inputs = []generation.Input{{Kind: "image", Role: "first_frame"}, {Kind: "image", Role: "first_frame"}}
		}), false, []string{"role_max_exceeded", "limit_exceeded"}, nil, ""},
		{"wrong role", ff(func(r *generation.ValidationRequest) {
			r.Inputs = []generation.Input{{Kind: "image", Role: "reference"}}
		}), false, []string{"input_kind_incompatible"}, nil, ""},
		{"disabled aspect ignored", ff(func(r *generation.ValidationRequest) {
			r.Inputs, r.Params["aspect_ratio"] = []generation.Input{{Kind: "image", Role: "first_frame"}}, "unsupported-shape"
		}), true, nil, nil, ""},
		{"2K duration 15", h3Req("text-to-video", func(r *generation.ValidationRequest) { r.Params["resolution"], r.Params["duration"] = "2K", "15" }), false, []string{generation.ConstraintCodeDuration2K}, nil, ""},
		{"2K duration 10", h3Req("text-to-video", func(r *generation.ValidationRequest) { r.Params["resolution"], r.Params["duration"] = "2K", "10" }), true, nil, nil, ""},
		{"768P duration 15", h3Req("text-to-video", func(r *generation.ValidationRequest) { r.Params["resolution"], r.Params["duration"] = "768P", "15" }), true, nil, nil, ""},
		{"fast pretreatment warn", h3Req("text-to-video", func(r *generation.ValidationRequest) {
			r.Params["fast_pretreatment"], r.Params["prompt_optimizer"] = "true", "false"
		}), true, nil, nil, generation.ConstraintCodeFastPretreatmentRequiresOptimizer},
		{"invalid param value", h3Req("text-to-video", func(r *generation.ValidationRequest) { r.Params["duration"] = "999" }), false, []string{"parameter_value_invalid"}, nil, ""},
		{"unknown param", h3Req("text-to-video", func(r *generation.ValidationRequest) { r.Params["mystery"] = "x" }), false, []string{"parameter_unknown"}, nil, ""},
		{"omni missing ref", h3Req("omni-reference", nil), false, []string{"role_required"}, nil, ""},
		{"omni empty text", h3Req("omni-reference", func(r *generation.ValidationRequest) {
			r.Prompt, r.Inputs = nil, []generation.Input{{Kind: "text", Role: "reference", Empty: true}}
		}), false, []string{"prompt_required", "role_required"}, []string{"input_empty"}, ""},
		{"omni over image limit", h3Req("omni-reference", func(r *generation.ValidationRequest) {
			r.Inputs = slices.Repeat([]generation.Input{{Kind: "image", Role: "reference"}}, 10)
		}), false, []string{"limit_exceeded"}, nil, ""},
		{"omni over video limit", h3Req("omni-reference", func(r *generation.ValidationRequest) {
			r.Inputs = slices.Repeat([]generation.Input{{Kind: "video", Role: "reference"}}, 4)
		}), false, []string{"limit_exceeded"}, nil, ""},
		{"omni over audio limit", h3Req("omni-reference", func(r *generation.ValidationRequest) {
			r.Inputs = slices.Repeat([]generation.Input{{Kind: "audio", Role: "reference"}}, 4)
		}), false, []string{"limit_exceeded"}, nil, ""},
		{"omni over total media limit", h3Req("omni-reference", func(r *generation.ValidationRequest) {
			r.Inputs = append(
				slices.Repeat([]generation.Input{{Kind: "image", Role: "reference"}}, 9),
				append(
					slices.Repeat([]generation.Input{{Kind: "video", Role: "reference"}}, 3),
					generation.Input{Kind: "audio", Role: "reference"},
				)...,
			)
		}), false, []string{"limit_exceeded"}, nil, ""},
		{"omni at total media limit with text", h3Req("omni-reference", func(r *generation.ValidationRequest) {
			r.Inputs = append(
				slices.Repeat([]generation.Input{{Kind: "image", Role: "reference"}}, 9),
				append(
					slices.Repeat([]generation.Input{{Kind: "video", Role: "reference"}}, 3),
					generation.Input{Kind: "text", Role: "reference"},
					generation.Input{Kind: "text", Role: "reference"},
				)...,
			)
		}), true, nil, nil, ""},
		{"first-last missing last", h3Req("first-last-frame", func(r *generation.ValidationRequest) {
			r.Inputs = []generation.Input{{Kind: "image", Role: "first_frame"}}
		}), false, []string{"role_required"}, nil, ""},
		{"first-last valid", h3Req("first-last-frame", func(r *generation.ValidationRequest) {
			r.Inputs = []generation.Input{{Kind: "image", Role: "first_frame"}, {Kind: "image", Role: "last_frame"}}
		}), true, nil, nil, ""},
		{"hailuo 1080P 10s", mkReq("MiniMax-Hailuo-02", generation.NodeKindVideo, "text-to-video", "镜头推进", hailuo, func(r *generation.ValidationRequest) { r.Params["resolution"], r.Params["duration"] = "1080P", "10" }), false, []string{generation.ConstraintCodeDuration1080P}, nil, ""},
		{"hailuo 1080P 6s", mkReq("MiniMax-Hailuo-02", generation.NodeKindVideo, "text-to-video", "镜头推进", hailuo, func(r *generation.ValidationRequest) { r.Params["resolution"], r.Params["duration"] = "1080P", "6" }), true, nil, nil, ""},
		{"image-01 over limit", mkReq("image-01", generation.NodeKindImage, "reference", "参考生图", img01, func(r *generation.ValidationRequest) {
			r.Inputs = []generation.Input{{Kind: "image", Role: "reference"}, {Kind: "image", Role: "reference"}}
		}), false, []string{"limit_exceeded"}, nil, ""},
		{"image-01 empty ignored", mkReq("image-01", generation.NodeKindImage, "reference", "参考生图", img01, func(r *generation.ValidationRequest) {
			r.Inputs = append([]generation.Input{{Kind: "image", Role: "reference"}}, slices.Repeat([]generation.Input{{Kind: "image", Role: "reference", Empty: true}}, 20)...)
		}), true, nil, nil, ""},
		{"tts arbitrary voice", mkReq("speech-2.8-turbo", generation.NodeKindAudio, "tts", "朗读这段文字", tts, func(r *generation.ValidationRequest) { r.Params["voice_id"] = "any-selected-voice" }), true, nil, nil, ""},
		{"tts invalid speed", mkReq("speech-2.8-turbo", generation.NodeKindAudio, "tts", "朗读这段文字", tts, func(r *generation.ValidationRequest) { r.Params["speed"] = "3" }), false, []string{"parameter_value_invalid"}, nil, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			res, err := service.ValidateConfig(ctx, tc.req)
			noErr(t, err)
			if res.Valid != tc.wantValid || res.Valid != (len(res.Errors) == 0) {
				t.Fatalf("valid=%v want %v; res=%#v", res.Valid, tc.wantValid, res)
			}
			for _, code := range tc.wantErrs {
				if !hasIssue(res.Errors, code) {
					t.Fatalf("missing error %q in %#v", code, res.Errors)
				}
			}
			for _, code := range tc.forbidErr {
				if hasIssue(res.Errors, code) {
					t.Fatalf("unexpected error %q in %#v", code, res.Errors)
				}
			}
			if tc.wantWarn != "" && !hasIssue(res.Warnings, tc.wantWarn) {
				t.Fatalf("missing warning %q in %#v", tc.wantWarn, res.Warnings)
			}
		})
	}
}

func TestValidateConfigStructuredIssueParams(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	service := newTestService(t, nil, t.TempDir())
	media := mediaProvider(t, service)
	h3 := mustModel(t, service, media.ID, "MiniMax-H3", generation.NodeKindVideo)
	base := func(mode string) generation.ValidationRequest {
		return generation.ValidationRequest{
			ProviderID: media.ID, ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo,
			InputMode: mode, Prompt: generation.PromptTokensFromText("海边日落"), Params: generation.DefaultParams(h3, mode), ForSubmit: true,
		}
	}
	findIssue := func(req generation.ValidationRequest, code string) generation.ValidationIssue {
		t.Helper()
		res, err := service.ValidateConfig(ctx, req)
		noErr(t, err)
		for _, issue := range res.Errors {
			if issue.Code == code {
				return issue
			}
		}
		t.Fatalf("missing %s in %#v", code, res.Errors)
		return generation.ValidationIssue{}
	}
	assertParams := func(got, want map[string]string) {
		t.Helper()
		if len(got) != len(want) {
			t.Fatalf("params = %#v, want %#v", got, want)
		}
		for key, value := range want {
			if got[key] != value {
				t.Fatalf("params = %#v, want %#v", got, want)
			}
		}
	}

	knownRole := base("first-frame")
	knownRole.Inputs = []generation.Input{{Kind: "image", Role: "last_frame"}}
	if issue := findIssue(knownRole, "input_role_invalid"); issue.Severity != "error" || issue.Field != "references" {
		t.Fatalf("known role issue = %#v", issue)
	} else {
		assertParams(issue.Params, map[string]string{"slot": "1", "role": "last_frame"})
	}
	unknownRole := base("first-frame")
	unknownRole.Inputs = []generation.Input{{Kind: "image", Role: "mystery-role"}}
	if issue := findIssue(unknownRole, "input_role_invalid"); issue.Field != "references" {
		t.Fatalf("unknown role issue = %#v", issue)
	} else {
		assertParams(issue.Params, map[string]string{"slot": "1"})
	}
	incompatible := base("first-frame")
	incompatible.Inputs = []generation.Input{{Kind: "audio", Role: "first_frame"}}
	if issue := findIssue(incompatible, "input_kind_incompatible"); issue.Field != "references" {
		t.Fatalf("kind issue = %#v", issue)
	} else {
		assertParams(issue.Params, map[string]string{"slot": "1", "kind": "audio", "role": "first_frame"})
	}
	badValue := base("text-to-video")
	badValue.Params["duration"] = "999"
	if issue := findIssue(badValue, "parameter_value_invalid"); issue.Field != "params.duration" {
		t.Fatalf("value issue = %#v", issue)
	} else {
		assertParams(issue.Params, map[string]string{"param": "duration", "kind": "select"})
	}
	badToggle := base("text-to-video")
	badToggle.Params["prompt_optimizer"] = "maybe"
	if issue := findIssue(badToggle, "parameter_value_invalid"); issue.Field != "params.prompt_optimizer" {
		t.Fatalf("toggle issue = %#v", issue)
	} else {
		assertParams(issue.Params, map[string]string{"param": "prompt_optimizer", "kind": "toggle"})
	}
	unknownParams := base("text-to-video")
	unknownParams.Params["mystery-one"], unknownParams.Params["mystery-two"] = "x", "y"
	res, err := service.ValidateConfig(ctx, unknownParams)
	noErr(t, err)
	count := 0
	for _, issue := range res.Errors {
		if issue.Code != "parameter_unknown" {
			continue
		}
		count++
		if issue.Field != "params.mystery-one" || len(issue.Params) != 0 {
			t.Fatalf("unknown param issue = %#v", issue)
		}
	}
	if count != 1 {
		t.Fatalf("unknown param count = %d in %#v", count, res.Errors)
	}
	constraint := base("text-to-video")
	constraint.Params["resolution"], constraint.Params["duration"] = "2K", "15"
	if issue := findIssue(constraint, generation.ConstraintCodeDuration2K); issue.Field != "params.duration" || issue.Severity != "error" {
		t.Fatalf("constraint issue = %#v", issue)
	}
	warning := base("text-to-video")
	warning.Params["fast_pretreatment"], warning.Params["prompt_optimizer"] = "true", "false"
	warnRes, err := service.ValidateConfig(ctx, warning)
	noErr(t, err)
	foundWarning := false
	for _, issue := range warnRes.Warnings {
		if issue.Code == generation.ConstraintCodeFastPretreatmentRequiresOptimizer &&
			issue.Field == "params.prompt_optimizer" && issue.Severity == "warning" {
			foundWarning = true
		}
	}
	if !foundWarning {
		t.Fatalf("warning issues = %#v", warnRes.Warnings)
	}
}

func TestValidateConfigDeletedProviderAndTextLimits(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	service := newTestService(t, nil, t.TempDir())
	media := mediaProvider(t, service)
	noErr(t, service.DeleteProvider(ctx, media.ID))
	if res, err := service.ValidateConfig(ctx, generation.ValidationRequest{
		ProviderID: media.ID, ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, InputMode: "text-to-video", Prompt: generation.PromptTokensFromText("x"), ForSubmit: true,
	}); err != nil || res.Valid || !hasIssue(res.Errors, "provider_unavailable") {
		t.Fatalf("deleted provider = %#v, %v", res, err)
	}

	tp := textProvider(t, service, "自定义文本", "", generation.ProtocolOpenAIChat, "http://127.0.0.1:9")
	mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: tp.ID, Name: tp.Name, Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat, BaseURL: "http://127.0.0.1:9", ManualModels: []string{"manual-alpha"},
	})
	model := mustModel(t, service, tp.ID, "manual-alpha", generation.NodeKindText)
	req := generation.ValidationRequest{
		ProviderID: tp.ID, ModelID: "manual-alpha", NodeKind: generation.NodeKindText,
		InputMode: "script", Prompt: generation.PromptTokensFromText("编写剧本"), Params: generation.DefaultParams(model, "script"), ForSubmit: true,
	}
	if res, err := service.ValidateConfig(ctx, req); err != nil || !res.Valid {
		t.Fatalf("text validation = %#v, %v", res, err)
	}
	req.Inputs = slices.Repeat([]generation.Input{{Kind: "image", Role: "reference"}}, 6)
	if res, err := service.ValidateConfig(ctx, req); err != nil || !hasIssue(res.Errors, "limit_exceeded") {
		t.Fatalf("text image limit = %#v, %v", res, err)
	}
}

func mustModel(t *testing.T, s *generation.Service, pid, mid, kind string) generation.ModelCapabilities {
	t.Helper()
	m, err := s.ResolveProviderModel(context.Background(), pid, mid, kind)
	noErr(t, err)
	return m
}

func findMode(m generation.ModelCapabilities, id string) (generation.InputMode, bool) {
	for _, mode := range m.Modes {
		if mode.ID == id {
			return mode, true
		}
	}
	return generation.InputMode{}, false
}

func findParam(m generation.ModelCapabilities, key string) (generation.Parameter, bool) {
	for _, p := range m.Parameters {
		if p.Key == key {
			return p, true
		}
	}
	return generation.Parameter{}, false
}

func assertParam(t *testing.T, m generation.ModelCapabilities, key, wantDefault, wantGroup string, wantAdv bool) {
	t.Helper()
	if p, ok := findParam(m, key); !ok || (wantDefault != "" && p.Default != wantDefault) || p.Group != wantGroup || p.Advanced != wantAdv {
		t.Fatalf("%s param %s = %#v (ok=%v)", m.ID, key, p, ok)
	}
}

func optionValues(m generation.ModelCapabilities, key string) (vals []string) {
	p, _ := findParam(m, key)
	for _, o := range p.Options {
		vals = append(vals, o.Value)
	}
	return vals
}

func modeIDs(m generation.ModelCapabilities) (ids []string) {
	for _, mode := range m.Modes {
		ids = append(ids, mode.ID)
	}
	return ids
}

func paramKeys(m generation.ModelCapabilities) (keys []string) {
	for _, p := range m.Parameters {
		keys = append(keys, p.Key)
	}
	return keys
}

func hasIssue(issues []generation.ValidationIssue, code string) bool {
	return slices.ContainsFunc(issues, func(i generation.ValidationIssue) bool { return i.Code == code })
}
