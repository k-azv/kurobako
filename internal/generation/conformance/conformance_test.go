package conformance_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/egoist/mygo/i18n"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/conformance"
	"github.com/k-azv/kurobako/internal/platform"
)

type spyReporter struct {
	mu       sync.Mutex
	messages []string
}

func (reporter *spyReporter) Helper() {}

func (reporter *spyReporter) Errorf(format string, args ...any) {
	reporter.mu.Lock()
	reporter.messages = append(reporter.messages, fmt.Sprintf(format, args...))
	reporter.mu.Unlock()
}

func (reporter *spyReporter) join() string {
	reporter.mu.Lock()
	defer reporter.mu.Unlock()
	return strings.Join(reporter.messages, "\n")
}

func requireFailure(t *testing.T, messages string, fragments ...string) {
	t.Helper()
	if strings.TrimSpace(messages) == "" {
		t.Fatal("expected conformance failure, got none")
	}
	for _, fragment := range fragments {
		if !strings.Contains(messages, fragment) {
			t.Fatalf("failure messages missing %q:\n%s", fragment, messages)
		}
	}
}

type mediaBehavior struct {
	rawClient                 bool
	readHiddenUnconditionally bool
	localReject               bool
	localeInPayload           bool
	endpointPath              string
	extraValidator            func(generation.ExtraValidationRequest) []generation.ValidationIssue
}

type fakeMediaProtocol struct {
	spec     generation.MediaProtocolSpec
	behavior mediaBehavior
}

func (protocol *fakeMediaProtocol) Spec() generation.MediaProtocolSpec {
	return protocol.spec
}

func (protocol *fakeMediaProtocol) ValidateExtra(_ context.Context, req generation.ExtraValidationRequest) []generation.ValidationIssue {
	if protocol.behavior.extraValidator != nil {
		return protocol.behavior.extraValidator(req)
	}
	if req.Params.Declared("forbidden") {
		if forbidden, err := req.Params.Bool("forbidden"); err == nil && forbidden {
			return []generation.ValidationIssue{{Severity: "error", Code: "forbidden_combo", Field: "params.forbidden"}}
		}
	}
	return nil
}

func (protocol *fakeMediaProtocol) Submit(ctx context.Context, conn generation.Connection, req generation.SubmitRequest) (generation.SubmitOutcome, error) {
	fields := map[string]any{}
	for _, key := range []string{"duration", "aspect_ratio", "prompt_expansion_mode", "locked_param"} {
		value, err := req.Params.String(key)
		if err != nil {
			return generation.SubmitOutcome{}, err
		}
		fields[key] = value
	}
	if protocol.behavior.readHiddenUnconditionally {
		value, err := req.Params.Bool("hidden_param")
		if err != nil {
			return generation.SubmitOutcome{}, err
		}
		fields["hidden_param"] = value
	} else if req.Params.Declared("hidden_param") {
		value, err := req.Params.Bool("hidden_param")
		if err != nil {
			return generation.SubmitOutcome{}, err
		}
		fields["hidden_param"] = value
	}
	if req.Params.Declared("forbidden") {
		value, err := req.Params.Bool("forbidden")
		if err != nil {
			return generation.SubmitOutcome{}, err
		}
		fields["forbidden"] = value
	}
	prompt, err := generation.CompilePromptWithLabels(req.Prompt, req.Inputs, func(input generation.MediaInput, number int) string {
		return fmt.Sprintf("{{%s %d}}", input.Kind, number)
	})
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	payload := map[string]any{
		"model": req.ModelID, "mode": req.InputMode, "prompt": prompt, "params": fields,
	}
	if protocol.behavior.localeInPayload {
		payload["locale"] = i18n.Locale()
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	httpRequest, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(conn.BaseURL, "/")+"/v1/generate", bytes.NewReader(encoded))
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	httpRequest.Header.Set("Content-Type", "application/json")
	httpRequest.Header.Set("Authorization", "Bearer "+conn.APIKey)
	httpRequest.Header.Set("X-Api-Key", conn.APIKey)
	client := conn.Client
	if !protocol.behavior.rawClient {
		client = platform.WrapCredentialScopedClient(conn.Client, platform.CredentialScope{BaseURL: conn.BaseURL})
	}
	response, err := client.Do(httpRequest)
	if err != nil {
		return generation.SubmitOutcome{}, err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return generation.SubmitOutcome{}, &generation.TaskError{Code: "remote_error", Retryable: true}
	}
	var decoded map[string]any
	if err := json.NewDecoder(response.Body).Decode(&decoded); err != nil {
		return generation.SubmitOutcome{}, err
	}
	if protocol.behavior.localReject {
		return generation.SubmitOutcome{}, &generation.TaskError{
			Code: "local_rejected_after_validation", Retryable: false, Disposition: generation.FailureNotSent,
		}
	}
	return generation.SubmitOutcome{Remote: &generation.RemoteHandle{ID: "fake-remote"}}, nil
}

func fakeProviderCapabilities() generation.Capabilities {
	return generation.Capabilities{
		Modes: []generation.ModeSpec{
			{
				ID: "basic", Roles: map[string][]string{"reference": {"text", "image"}},
				RoleRules: map[string]generation.RoleRule{"reference": {Kinds: []string{"text", "image"}, Min: 0, Max: 2}},
				Limits:    map[string]int{"image": 1}, MaxTotalMedia: 1,
			},
			{
				ID: "edit", Roles: map[string][]string{"reference": {"text", "image", "video", "audio"}},
				RoleRules: map[string]generation.RoleRule{"reference": {Kinds: []string{"text", "image", "video", "audio"}, Min: 1, Max: 1}},
				Limits:    map[string]int{"image": 1}, MaxTotalMedia: 1,
				ParamOverrides: map[string]generation.ParamOverride{
					"hidden_param": {Hidden: true},
					"locked_param": {Locked: true, Default: "locked"},
					"aspect_ratio": {
						Options: []generation.ParamOption{{Value: "16:9", FallbackLabel: "Widescreen"}, {Value: "9:16", FallbackLabel: "Portrait"}},
						Default: "9:16",
					},
				},
			},
		},
		Parameters: []generation.ParamSpec{
			{Key: "aspect_ratio", Kind: generation.ParamKindSelect, Placement: generation.ParamPlacementPopover, Options: []generation.ParamOption{{Value: "16:9", FallbackLabel: "Widescreen"}, {Value: "9:16", FallbackLabel: "Portrait"}}, Default: "16:9"},
			{Key: "duration", Kind: generation.ParamKindSelect, Placement: generation.ParamPlacementPopover, Options: []generation.ParamOption{{Value: "5"}, {Value: "8"}}, Default: "5"},
			{
				Key: "prompt_expansion_mode", Kind: generation.ParamKindSelect, Placement: generation.ParamPlacementPopover,
				FallbackLabel: "Prompt Expansion", Labels: map[string]string{"en": "Prompt Expansion", "zh-Hans": "提示词扩写"},
				Options: []generation.ParamOption{
					{Value: "disabled", FallbackLabel: "Disabled", Labels: map[string]string{"en": "Disabled", "zh-Hans": "关闭"}},
					{Value: "balanced", FallbackLabel: "Balanced", Labels: map[string]string{"en": "Balanced", "zh-Hans": "均衡"}},
					{Value: "quality", FallbackLabel: "Quality", Labels: map[string]string{"en": "Quality", "zh-Hans": "高质"}},
				}, Default: "balanced",
			},
			{Key: "hidden_param", Kind: generation.ParamKindToggle, Placement: generation.ParamPlacementPopover, FallbackLabel: "Hidden Param", Labels: map[string]string{"en": "Hidden Param", "zh-Hans": "隐藏参数"}, Default: "false"},
			{Key: "locked_param", Kind: generation.ParamKindSelect, Placement: generation.ParamPlacementPopover, FallbackLabel: "Locked Param", Labels: map[string]string{"en": "Locked Param", "zh-Hans": "锁定参数"}, Options: []generation.ParamOption{{Value: "locked"}, {Value: "free"}}, Default: "free"},
			{Key: "forbidden", Kind: generation.ParamKindToggle, Placement: generation.ParamPlacementPopover, FallbackLabel: "Forbidden", Labels: map[string]string{"en": "Forbidden", "zh-Hans": "禁用项"}, Default: "false"},
		},
		Constraints: []generation.ParamConstraint{{
			WhenParam: "aspect_ratio", WhenValues: []string{"9:16"}, TargetParam: "duration", AllowedValues: []string{"5"}, Code: "vertical_duration",
		}},
	}
}

func fakeMediaHandler() http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.Path != "/v1/generate" {
			writer.WriteHeader(http.StatusNotFound)
			return
		}
		if !strings.HasPrefix(request.Header.Get("Authorization"), "Bearer ") || request.Header.Get("X-Api-Key") == "" {
			writer.Header().Set("Content-Type", "application/json")
			writer.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(writer, `{"error":"unauthorized"}`)
			return
		}
		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(writer, `{"ok":true}`)
	})
}

func checkFakeMediaPayload(requests []conformance.RecordedRequest) error {
	if len(requests) != 1 {
		return fmt.Errorf("request count = %d, want 1", len(requests))
	}
	request := requests[0]
	if request.Method != http.MethodPost || request.Path != "/v1/generate" {
		return fmt.Errorf("unexpected request %s %s", request.Method, request.Path)
	}
	var body struct {
		Model  string         `json:"model"`
		Mode   string         `json:"mode"`
		Prompt string         `json:"prompt"`
		Params map[string]any `json:"params"`
	}
	if err := json.Unmarshal(request.Body, &body); err != nil {
		return err
	}
	if body.Model == "" || body.Mode != "basic" || body.Prompt != "hello" {
		return fmt.Errorf("unexpected body %s", request.Body)
	}
	if body.Params["duration"] != "8" {
		return fmt.Errorf("duration = %v, want 8", body.Params["duration"])
	}
	return nil
}

func fakePayloadCase() conformance.MediaPayloadCase {
	return conformance.MediaPayloadCase{
		Name: "generate", InputMode: "basic", Params: map[string]string{"duration": "8"},
		Prompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken("hello")},
		Check:  checkFakeMediaPayload,
	}
}

func fakeProviderConfig() conformance.ProviderSuiteConfig {
	return conformance.ProviderSuiteConfig{
		Namespace: "fakeprovider",
		Handler:   fakeMediaHandler(),
		ModelPayloadChecks: map[string][]conformance.MediaPayloadCase{
			"model/fakeprovider/model-one": {fakePayloadCase()},
		},
		ProtocolPayloadChecks: map[string][]conformance.MediaPayloadCase{
			"protocol/fakeprovider/media": {fakePayloadCase()},
		},
		InvalidExtraCases: []conformance.InvalidExtraCase{{
			Name: "forbidden combo", Binding: "model/fakeprovider/model-one", InputMode: "basic",
			Params: map[string]string{"forbidden": "true"}, ExpectCode: "forbidden_combo",
		}},
		HasFileUploader: func(string) bool { return false },
	}
}

func newFakeMediaRegistry(t *testing.T, caps generation.Capabilities, behavior mediaBehavior) *generation.Registry {
	t.Helper()
	reg := generation.NewRegistry()
	endpointPath := behavior.endpointPath
	if endpointPath == "" {
		endpointPath = "/v1/generate"
	}
	protocol := &fakeMediaProtocol{
		spec: generation.MediaProtocolSpec{
			Namespace: "fakeprovider", NamespaceName: "Fake Provider", ProtocolID: "media",
			DisplayName: "Fake Media", EndpointPath: endpointPath, NodeKind: generation.NodeKindVideo, CommonCapabilities: caps,
		},
		behavior: behavior,
	}
	model := generation.BuiltinMediaModel{
		Namespace: "fakeprovider", NamespaceName: "Fake Provider", ModelID: "model-one", DisplayName: "Fake Model One",
		NodeKind: generation.NodeKindVideo, ProtocolBinding: "protocol/fakeprovider/media", Capabilities: caps,
	}
	if err := reg.RegisterMediaProtocol(protocol); err != nil {
		t.Fatalf("register protocol: %v", err)
	}
	if err := reg.RegisterBuiltinMediaModel(model); err != nil {
		t.Fatalf("register model: %v", err)
	}
	return reg
}

func runFakeProvider(t *testing.T, caps generation.Capabilities, behavior mediaBehavior, mutate func(*conformance.ProviderSuiteConfig)) string {
	t.Helper()
	reg := newFakeMediaRegistry(t, caps, behavior)
	cfg := fakeProviderConfig()
	if mutate != nil {
		mutate(&cfg)
	}
	reporter := &spyReporter{}
	conformance.RunProviderSuite(reporter, reg, cfg)
	return reporter.join()
}

func withExtraParam(caps generation.Capabilities, param generation.ParamSpec) generation.Capabilities {
	caps.Parameters = append(caps.Parameters, param)
	return caps
}

func withParamFallbackCleared(caps generation.Capabilities, key string) generation.Capabilities {
	for index := range caps.Parameters {
		if caps.Parameters[index].Key == key {
			caps.Parameters[index].FallbackLabel = ""
		}
	}
	return caps
}

// serial: ProviderSuiteConfig 双语检查会切换进程级界面语言
func TestProviderSuitePassesCompleteFakeProvider(t *testing.T) {
	messages := runFakeProvider(t, fakeProviderCapabilities(), mediaBehavior{}, nil)
	if strings.TrimSpace(messages) != "" {
		t.Fatalf("complete fake provider failed conformance:\n%s", messages)
	}
}

// serial: ProviderSuiteConfig 双语检查会切换进程级界面语言
func TestProviderSuiteBlocksUnreadDeadParameter(t *testing.T) {
	caps := withExtraParam(fakeProviderCapabilities(), generation.ParamSpec{
		Key: "dead_param", Kind: generation.ParamKindSelect, Placement: generation.ParamPlacementPopover,
		FallbackLabel: "Dead Param", Labels: map[string]string{"en": "Dead Param", "zh-Hans": "死参数"},
		Options: []generation.ParamOption{{Value: "x"}}, Default: "x",
	})
	messages := runFakeProvider(t, caps, mediaBehavior{}, nil)
	requireFailure(t, messages, "unread Submit parameters", "dead_param")
}

// serial: ProviderSuiteConfig 双语检查会切换进程级界面语言
func TestProviderSuiteBlocksValidateExtraMasking(t *testing.T) {
	caps := withExtraParam(fakeProviderCapabilities(), generation.ParamSpec{
		Key: "validate_only", Kind: generation.ParamKindToggle, Placement: generation.ParamPlacementPopover,
		FallbackLabel: "Validate Only", Labels: map[string]string{"en": "Validate Only", "zh-Hans": "仅校验参数"}, Default: "false",
	})
	behavior := mediaBehavior{
		extraValidator: func(req generation.ExtraValidationRequest) []generation.ValidationIssue {
			if _, err := req.Params.Bool("validate_only"); err != nil {
				return []generation.ValidationIssue{{Severity: "error", Code: "validate_only_unreadable"}}
			}
			if forbidden, err := req.Params.Bool("forbidden"); err == nil && forbidden {
				return []generation.ValidationIssue{{Severity: "error", Code: "forbidden_combo"}}
			}
			return nil
		},
	}
	messages := runFakeProvider(t, caps, behavior, nil)
	requireFailure(t, messages, "unread Submit parameters", "validate_only")
}

// serial: ProviderSuiteConfig 双语检查会切换进程级界面语言
func TestProviderSuiteBlocksUndeclaredHiddenParameterRead(t *testing.T) {
	messages := runFakeProvider(t, fakeProviderCapabilities(), mediaBehavior{readHiddenUnconditionally: true}, nil)
	requireFailure(t, messages, "undeclared Submit reads", "hidden_param")
}

// serial: ProviderSuiteConfig 双语检查会切换进程级界面语言
func TestProviderSuiteBlocksMissingPayloadRegistration(t *testing.T) {
	messages := runFakeProvider(t, fakeProviderCapabilities(), mediaBehavior{}, func(cfg *conformance.ProviderSuiteConfig) {
		cfg.ModelPayloadChecks = map[string][]conformance.MediaPayloadCase{}
		cfg.ProtocolPayloadChecks = map[string][]conformance.MediaPayloadCase{}
	})
	requireFailure(t, messages,
		"missing ModelPayloadChecks registration for model/fakeprovider/model-one",
		"missing ProtocolPayloadChecks registration for protocol/fakeprovider/media",
	)
}

// serial: ProviderSuiteConfig 双语检查会切换进程级界面语言
func TestProviderSuiteBlocksMissingPrivateFallbackLabel(t *testing.T) {
	caps := withParamFallbackCleared(fakeProviderCapabilities(), "prompt_expansion_mode")
	messages := runFakeProvider(t, caps, mediaBehavior{}, nil)
	requireFailure(t, messages, "prompt_expansion_mode", "requires FallbackLabel")
}

// serial: ProviderSuiteConfig 双语检查会切换进程级界面语言
func TestProviderSuiteBlocksMissingPrivateLocaleLabels(t *testing.T) {
	caps := fakeProviderCapabilities()
	for index := range caps.Parameters {
		if caps.Parameters[index].Key == "prompt_expansion_mode" {
			caps.Parameters[index].Labels = map[string]string{"en": "Prompt Expansion"}
		}
	}
	messages := runFakeProvider(t, caps, mediaBehavior{}, nil)
	requireFailure(t, messages, "prompt_expansion_mode", `missing required Labels["zh-Hans"]`)
}

// serial: ProviderSuiteConfig 双语检查会切换进程级界面语言
func TestProviderSuiteBlocksMissingOverrideOptionLocaleLabels(t *testing.T) {
	caps := fakeProviderCapabilities()
	editOverride := caps.Modes[1].ParamOverrides["aspect_ratio"]
	editOverride.Options = []generation.ParamOption{
		{Value: "16:9", FallbackLabel: "Widescreen", Labels: map[string]string{"en": "Widescreen"}},
		{Value: "9:16", FallbackLabel: "Portrait"},
	}
	caps.Modes[1].ParamOverrides["aspect_ratio"] = editOverride
	messages := runFakeProvider(t, caps, mediaBehavior{}, nil)
	requireFailure(t, messages, `mode "edit" parameter "aspect_ratio" override option "16:9"`, `missing required Labels["zh-Hans"]`)
}

// serial: ProviderSuiteConfig 双语检查会切换进程级界面语言
func TestProviderSuiteBlocksCredentialLeakOnRedirect(t *testing.T) {
	messages := runFakeProvider(t, fakeProviderCapabilities(), mediaBehavior{rawClient: true}, nil)
	requireFailure(t, messages, "credential header", "leaked to")
}

// serial: ProviderSuiteConfig 双语检查会切换进程级界面语言
func TestProviderSuiteBlocksValidateSubmitParityViolation(t *testing.T) {
	messages := runFakeProvider(t, fakeProviderCapabilities(), mediaBehavior{localReject: true}, nil)
	requireFailure(t, messages, "validate-submit parity violated", "FailureNotSent")
}

// serial: ProviderSuiteConfig 双语检查会切换进程级界面语言
func TestProviderSuiteBlocksUnrejectedInvalidExtraCase(t *testing.T) {
	messages := runFakeProvider(t, fakeProviderCapabilities(), mediaBehavior{}, func(cfg *conformance.ProviderSuiteConfig) {
		cfg.InvalidExtraCases = []conformance.InvalidExtraCase{{
			Name: "not rejected", Binding: "model/fakeprovider/model-one", InputMode: "basic",
			Params: map[string]string{"forbidden": "false"}, ExpectCode: "forbidden_combo",
		}}
	})
	requireFailure(t, messages, "not rejected by ValidateExtra")
}

// serial: ProviderSuiteConfig 双语检查会切换进程级界面语言
func TestProviderSuiteBlocksPayloadCheckFailure(t *testing.T) {
	messages := runFakeProvider(t, fakeProviderCapabilities(), mediaBehavior{}, func(cfg *conformance.ProviderSuiteConfig) {
		caseCopy := fakePayloadCase()
		caseCopy.Check = func([]conformance.RecordedRequest) error { return errors.New("boom assertion") }
		cfg.ModelPayloadChecks["model/fakeprovider/model-one"] = []conformance.MediaPayloadCase{caseCopy}
	})
	requireFailure(t, messages, "payload check failed", "boom assertion")
}

// serial: ProviderSuiteConfig 双语检查会切换进程级界面语言
func TestProviderSuiteBlocksLocaleDependentPayload(t *testing.T) {
	messages := runFakeProvider(t, fakeProviderCapabilities(), mediaBehavior{localeInPayload: true}, nil)
	requireFailure(t, messages, "locale invariance outbound body differs")
}

// serial: ProviderSuiteConfig 双语检查会切换进程级界面语言
func TestProviderSuiteBlocksMismatchedEndpointPath(t *testing.T) {
	messages := runFakeProvider(t, fakeProviderCapabilities(), mediaBehavior{endpointPath: "/v1/wrong_endpoint"}, nil)
	requireFailure(t, messages, `declared EndpointPath "/v1/wrong_endpoint" did not match any Submit request path`)
}
