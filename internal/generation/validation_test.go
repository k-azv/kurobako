package generation_test

import (
	"context"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
)

func TestValidateDraftGradesCapabilities(test *testing.T) {
	ctx := context.Background()
	service := newTestService(test, nil, test.TempDir())
	media := mediaProvider(test, service)

	h3 := mustModel(test, service, media.ID, "MiniMax-H3", generation.NodeKindVideo)
	base := generation.ValidationRequest{
		ProviderID: media.ID,
		ModelID:    "MiniMax-H3",
		NodeKind:   generation.NodeKindVideo,
		InputMode:  "text-to-video",
		Prompt:     "海边日落",
		Params:     generation.DefaultParams(h3, "text-to-video"),
		ForSubmit:  true,
	}
	validate := func(request generation.ValidationRequest) generation.ValidationResult {
		test.Helper()
		result, err := service.ValidateDraft(ctx, request)
		if err != nil {
			test.Fatal(err)
		}
		if result.Valid != (len(result.Errors) == 0) {
			test.Fatalf("valid flag mismatch: %#v", result)
		}
		return result
	}
	withChanges := func(changes func(*generation.ValidationRequest)) generation.ValidationRequest {
		request := base
		request.Params = cloneParams(base.Params)
		request.Inputs = append([]generation.Input{}, base.Inputs...)
		changes(&request)
		return request
	}

	if result := validate(base); !result.Valid || len(result.Warnings) != 0 {
		test.Fatalf("valid video request = %#v", result)
	}
	if result := validate(withChanges(func(request *generation.ValidationRequest) { request.ForSubmit = false; request.Prompt = "" })); !result.Valid {
		test.Fatalf("draft without prompt should be saveable: %#v", result)
	}
	if result := validate(withChanges(func(request *generation.ValidationRequest) { request.ProviderID = "" })); !hasIssue(result.Errors, "provider_required") {
		test.Fatalf("missing provider = %#v", result)
	}
	if result := validate(withChanges(func(request *generation.ValidationRequest) { request.ModelID = "" })); !hasIssue(result.Errors, "model_required") {
		test.Fatalf("missing model = %#v", result)
	}
	if result := validate(withChanges(func(request *generation.ValidationRequest) { request.ModelID = "unknown-model" })); !hasIssue(result.Errors, "model_unavailable") {
		test.Fatalf("unknown model = %#v", result)
	}
	if result := validate(withChanges(func(request *generation.ValidationRequest) { request.NodeKind = generation.NodeKindText })); !hasIssue(result.Errors, "node_kind_mismatch") {
		test.Fatalf("node kind mismatch = %#v", result)
	}
	if result := validate(withChanges(func(request *generation.ValidationRequest) { request.InputMode = "missing" })); !hasIssue(result.Errors, "input_mode_invalid") {
		test.Fatalf("missing mode = %#v", result)
	}
	if result := validate(withChanges(func(request *generation.ValidationRequest) { request.Prompt = "" })); !hasIssue(result.Errors, "prompt_required") {
		test.Fatalf("missing prompt = %#v", result)
	}

	firstFrame := withChanges(func(request *generation.ValidationRequest) {
		request.InputMode = "first-frame"
		request.Params = generation.DefaultParams(h3, "first-frame")
	})
	if result := validate(firstFrame); !hasIssue(result.Errors, "role_required") {
		test.Fatalf("missing first frame = %#v", result)
	}
	firstFrameInput := firstFrame
	firstFrameInput.Inputs = []generation.Input{{Kind: "image", Role: "first_frame"}}
	if result := validate(firstFrameInput); !result.Valid {
		test.Fatalf("first frame with input = %#v", result)
	}
	emptyFirstFrame := firstFrame
	emptyFirstFrame.Inputs = []generation.Input{{Kind: "image", Role: "first_frame", Empty: true}}
	if result := validate(emptyFirstFrame); result.Valid || !hasIssue(result.Errors, "role_required") ||
		hasIssue(result.Errors, "input_empty") {
		test.Fatalf("empty first frame submission = %#v", result)
	}
	emptyFirstFrameDraft := emptyFirstFrame
	emptyFirstFrameDraft.ForSubmit = false
	if result := validate(emptyFirstFrameDraft); !result.Valid || len(result.Errors) != 0 || len(result.Warnings) != 0 {
		test.Fatalf("empty first frame draft = %#v", result)
	}
	emptyRulesIgnored := firstFrameInput
	emptyRulesIgnored.Inputs = []generation.Input{
		{Kind: "image", Role: "first_frame"},
		{Kind: "video", Role: "not-a-role", Empty: true},
		{Kind: "image", Role: "first_frame", Empty: true},
	}
	if result := validate(emptyRulesIgnored); !result.Valid || len(result.Errors) != 0 {
		test.Fatalf("empty input affected type, role, or quota rules = %#v", result)
	}
	tooManyFrames := firstFrame
	tooManyFrames.Inputs = []generation.Input{
		{Kind: "image", Role: "first_frame"},
		{Kind: "image", Role: "first_frame"},
	}
	if result := validate(tooManyFrames); !hasIssue(result.Errors, "role_max_exceeded") || !hasIssue(result.Errors, "limit_exceeded") {
		test.Fatalf("duplicate first frame = %#v", result)
	}
	wrongRole := firstFrame
	wrongRole.Inputs = []generation.Input{{Kind: "image", Role: "reference"}}
	if result := validate(wrongRole); !hasIssue(result.Errors, "input_kind_incompatible") {
		test.Fatalf("image as text reference = %#v", result)
	}
	disabledAspectRatio := firstFrameInput
	disabledAspectRatio.Params = cloneParams(firstFrameInput.Params)
	disabledAspectRatio.Params["aspect_ratio"] = "unsupported-shape"
	if result := validate(disabledAspectRatio); !result.Valid {
		test.Fatalf("disabled aspect ratio value was not ignored = %#v", result)
	}

	tooLongAt2K := withChanges(func(request *generation.ValidationRequest) {
		request.Params["resolution"] = "2K"
		request.Params["duration"] = "15"
	})
	if result := validate(tooLongAt2K); !hasIssue(result.Errors, "constraint_violation") {
		test.Fatalf("2K duration 15 = %#v", result)
	}
	validAt2K := withChanges(func(request *generation.ValidationRequest) {
		request.Params["resolution"] = "2K"
		request.Params["duration"] = "10"
	})
	if result := validate(validAt2K); !result.Valid {
		test.Fatalf("2K duration 10 = %#v", result)
	}
	longAt768 := withChanges(func(request *generation.ValidationRequest) {
		request.Params["resolution"] = "768P"
		request.Params["duration"] = "15"
	})
	if result := validate(longAt768); !result.Valid {
		test.Fatalf("768P duration 15 = %#v", result)
	}
	warning := withChanges(func(request *generation.ValidationRequest) {
		request.Params["fast_pretreatment"] = "true"
		request.Params["prompt_optimizer"] = "false"
	})
	if result := validate(warning); !result.Valid || !hasIssue(result.Warnings, "constraint_violation") {
		test.Fatalf("fast pretreatment warning = %#v", result)
	}
	invalidDuration := withChanges(func(request *generation.ValidationRequest) { request.Params["duration"] = "999" })
	if result := validate(invalidDuration); !hasIssue(result.Errors, "parameter_value_invalid") {
		test.Fatalf("invalid duration = %#v", result)
	}
	unknownParameter := withChanges(func(request *generation.ValidationRequest) { request.Params["mystery"] = "x" })
	if result := validate(unknownParameter); !hasIssue(result.Errors, "parameter_unknown") {
		test.Fatalf("unknown parameter = %#v", result)
	}

	omni := withChanges(func(request *generation.ValidationRequest) { request.InputMode = "omni-reference" })
	if result := validate(omni); !hasIssue(result.Errors, "role_required") {
		test.Fatalf("omni without references = %#v", result)
	}
	emptyText := withChanges(func(request *generation.ValidationRequest) {
		request.InputMode = "omni-reference"
		request.Prompt = ""
	})
	emptyText.Inputs = []generation.Input{{Kind: "text", Role: "reference", Empty: true}}
	if result := validate(emptyText); result.Valid || hasIssue(result.Errors, "input_empty") ||
		!hasIssue(result.Errors, "prompt_required") || !hasIssue(result.Errors, "role_required") {
		test.Fatalf("empty text submission = %#v", result)
	}
	omniTooMany := omni
	omniTooMany.Inputs = []generation.Input{}
	for range 11 {
		omniTooMany.Inputs = append(omniTooMany.Inputs, generation.Input{Kind: "image", Role: "reference"})
	}
	if result := validate(omniTooMany); !hasIssue(result.Errors, "limit_exceeded") {
		test.Fatalf("omni over image limit = %#v", result)
	}

	firstLast := withChanges(func(request *generation.ValidationRequest) {
		request.InputMode = "first-last-frame"
		request.Params = generation.DefaultParams(h3, "first-last-frame")
		request.Inputs = []generation.Input{{Kind: "image", Role: "first_frame"}}
	})
	if result := validate(firstLast); !hasIssue(result.Errors, "role_required") {
		test.Fatalf("missing last frame = %#v", result)
	}
	firstLast.Inputs = append(firstLast.Inputs, generation.Input{Kind: "image", Role: "last_frame"})
	if result := validate(firstLast); !result.Valid {
		test.Fatalf("first and last frame = %#v", result)
	}

	hailuo := mustModel(test, service, media.ID, "MiniMax-Hailuo-02", generation.NodeKindVideo)
	v1 := generation.ValidationRequest{
		ProviderID: media.ID,
		ModelID:    "MiniMax-Hailuo-02",
		NodeKind:   generation.NodeKindVideo,
		InputMode:  "text-to-video",
		Prompt:     "镜头推进",
		Params:     generation.DefaultParams(hailuo, "text-to-video"),
		ForSubmit:  true,
	}
	v1.Params["resolution"] = "1080P"
	v1.Params["duration"] = "10"
	if result := validate(v1); !hasIssue(result.Errors, "constraint_violation") {
		test.Fatalf("V1 1080P duration 10 = %#v", result)
	}
	v1.Params["duration"] = "6"
	if result := validate(v1); !result.Valid {
		test.Fatalf("V1 1080P duration 6 = %#v", result)
	}

	image01 := mustModel(test, service, media.ID, "image-01", generation.NodeKindImage)
	imageRequest := generation.ValidationRequest{
		ProviderID: media.ID,
		ModelID:    "image-01",
		NodeKind:   generation.NodeKindImage,
		InputMode:  "reference",
		Prompt:     "参考生图",
		Params:     generation.DefaultParams(image01, "reference"),
		ForSubmit:  true,
		Inputs: []generation.Input{
			{Kind: "image", Role: "reference"},
			{Kind: "image", Role: "reference"},
		},
	}
	if result := validate(imageRequest); !hasIssue(result.Errors, "limit_exceeded") {
		test.Fatalf("image-01 limit = %#v", result)
	}
	imageRequest.Inputs = []generation.Input{{Kind: "image", Role: "reference"}}
	for range 20 {
		imageRequest.Inputs = append(imageRequest.Inputs, generation.Input{Kind: "image", Role: "reference", Empty: true})
	}
	if result := validate(imageRequest); !result.Valid || len(result.Errors) != 0 {
		test.Fatalf("empty image inputs counted toward limit = %#v", result)
	}

	tts := mustModel(test, service, media.ID, "speech-2.8-turbo", generation.NodeKindAudio)
	ttsRequest := generation.ValidationRequest{
		ProviderID: media.ID,
		ModelID:    "speech-2.8-turbo",
		NodeKind:   generation.NodeKindAudio,
		InputMode:  "tts",
		Prompt:     "朗读这段文字",
		Params:     generation.DefaultParams(tts, "tts"),
		ForSubmit:  true,
	}
	ttsRequest.Params["voice_id"] = "any-selected-voice"
	if result := validate(ttsRequest); !result.Valid {
		test.Fatalf("arbitrary voice id = %#v", result)
	}
	ttsRequest.Params["speed"] = "3"
	if result := validate(ttsRequest); !hasIssue(result.Errors, "parameter_value_invalid") {
		test.Fatalf("invalid speed = %#v", result)
	}
}

func TestValidateDraftRejectsDeletedProvider(test *testing.T) {
	ctx := context.Background()
	service := newTestService(test, nil, test.TempDir())
	provider := mediaProvider(test, service)
	if err := service.DeleteProvider(ctx, provider.ID); err != nil {
		test.Fatal(err)
	}
	result, err := service.ValidateDraft(ctx, generation.ValidationRequest{
		ProviderID: provider.ID, ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo,
		InputMode: "text-to-video", Prompt: "x", ForSubmit: true,
	})
	if err != nil {
		test.Fatal(err)
	}
	if result.Valid || !hasIssue(result.Errors, "provider_unavailable") {
		test.Fatalf("deleted provider validation = %#v", result)
	}
}

func TestValidateDraftTextTrackLimits(test *testing.T) {
	ctx := context.Background()
	service := newTestService(test, nil, test.TempDir())
	provider := textProvider(test, service, "自定义文本", "", generation.ProtocolOpenAIChat, "http://127.0.0.1:9")
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, Track: generation.TrackText,
		Protocol: generation.ProtocolOpenAIChat, BaseURL: "http://127.0.0.1:9",
		ManualModels: []string{"manual-alpha"},
	}); err != nil {
		test.Fatal(err)
	}
	model := mustModel(test, service, provider.ID, "manual-alpha", generation.NodeKindText)
	request := generation.ValidationRequest{
		ProviderID: provider.ID, ModelID: "manual-alpha", NodeKind: generation.NodeKindText,
		InputMode: "script", Prompt: "编写剧本", Params: generation.DefaultParams(model, "script"),
		ForSubmit: true,
	}
	result, err := service.ValidateDraft(ctx, request)
	if err != nil || !result.Valid {
		test.Fatalf("text validation = %#v, err = %v", result, err)
	}
	for range 6 {
		request.Inputs = append(request.Inputs, generation.Input{Kind: "image", Role: "reference"})
	}
	result, err = service.ValidateDraft(ctx, request)
	if err != nil || !hasIssue(result.Errors, "limit_exceeded") {
		test.Fatalf("text image limit = %#v, err = %v", result, err)
	}
}

func hasIssue(issues []generation.ValidationIssue, code string) bool {
	for _, issue := range issues {
		if issue.Code == code {
			return true
		}
	}
	return false
}

func cloneParams(params map[string]string) map[string]string {
	clone := make(map[string]string, len(params))
	for key, value := range params {
		clone[key] = value
	}
	return clone
}
