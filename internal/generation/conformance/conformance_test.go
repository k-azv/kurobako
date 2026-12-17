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
	prompt, err := generation.CompilePrompt(req.Prompt, req.Inputs)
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

func fakeVendorCapabilities() generation.Capabilities {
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
			{Key: "prompt_expansion_mode", Kind: generation.ParamKindSelect, Placement: generation.ParamPlacementPopover, FallbackLabel: "Prompt Expansion", Options: []generation.ParamOption{{Value: "disabled"}, {Value: "balanced"}, {Value: "quality"}}, Default: "balanced"},
			{Key: "hidden_param", Kind: generation.ParamKindToggle, Placement: generation.ParamPlacementPopover, FallbackLabel: "Hidden Param", Default: "false"},
			{Key: "locked_param", Kind: generation.ParamKindSelect, Placement: generation.ParamPlacementPopover, FallbackLabel: "Locked Param", Options: []generation.ParamOption{{Value: "locked"}, {Value: "free"}}, Default: "free"},
			{Key: "forbidden", Kind: generation.ParamKindToggle, Placement: generation.ParamPlacementPopover, FallbackLabel: "Forbidden", Default: "false"},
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

func fakeVendorConfig() conformance.VendorSuiteConfig {
	return conformance.VendorSuiteConfig{
		VendorID: "fakevendor",
		Handler:  fakeMediaHandler(),
		ModelPayloadChecks: map[string][]conformance.MediaPayloadCase{
			"model/fakevendor/model-one": {fakePayloadCase()},
		},
		ProtocolPayloadChecks: map[string][]conformance.MediaPayloadCase{
			"protocol/fakevendor/media": {fakePayloadCase()},
		},
		InvalidExtraCases: []conformance.InvalidExtraCase{{
			Name: "forbidden combo", Binding: "model/fakevendor/model-one", InputMode: "basic",
			Params: map[string]string{"forbidden": "true"}, ExpectCode: "forbidden_combo",
		}},
		HasFileUploader: func(string) bool { return false },
	}
}

func newFakeMediaRegistry(t *testing.T, caps generation.Capabilities, behavior mediaBehavior) *generation.Registry {
	t.Helper()
	reg := generation.NewRegistry()
	protocol := &fakeMediaProtocol{
		spec: generation.MediaProtocolSpec{
			VendorID: "fakevendor", VendorName: "Fake Vendor", ProtocolID: "media",
			DisplayName: "Fake Media", NodeKind: generation.NodeKindVideo, CommonCapabilities: caps,
		},
		behavior: behavior,
	}
	model := generation.BuiltinMediaModel{
		VendorID: "fakevendor", VendorName: "Fake Vendor", ModelID: "model-one", DisplayName: "Fake Model One",
		NodeKind: generation.NodeKindVideo, ProtocolBinding: "protocol/fakevendor/media", Capabilities: caps,
	}
	if err := reg.RegisterMediaProtocol(protocol); err != nil {
		t.Fatalf("register protocol: %v", err)
	}
	if err := reg.RegisterBuiltinMediaModel(model); err != nil {
		t.Fatalf("register model: %v", err)
	}
	return reg
}

func runFakeVendor(t *testing.T, caps generation.Capabilities, behavior mediaBehavior, mutate func(*conformance.VendorSuiteConfig)) string {
	t.Helper()
	reg := newFakeMediaRegistry(t, caps, behavior)
	cfg := fakeVendorConfig()
	if mutate != nil {
		mutate(&cfg)
	}
	reporter := &spyReporter{}
	conformance.RunVendorSuite(reporter, reg, cfg)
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

// serial: VendorSuiteConfig 双语检查会切换进程级界面语言
func TestVendorSuitePassesCompleteFakeVendor(t *testing.T) {
	messages := runFakeVendor(t, fakeVendorCapabilities(), mediaBehavior{}, nil)
	if strings.TrimSpace(messages) != "" {
		t.Fatalf("complete fake vendor failed conformance:\n%s", messages)
	}
}

// serial: VendorSuiteConfig 双语检查会切换进程级界面语言
func TestVendorSuiteBlocksUnreadDeadParameter(t *testing.T) {
	caps := withExtraParam(fakeVendorCapabilities(), generation.ParamSpec{
		Key: "dead_param", Kind: generation.ParamKindSelect, Placement: generation.ParamPlacementPopover,
		FallbackLabel: "Dead Param", Options: []generation.ParamOption{{Value: "x"}}, Default: "x",
	})
	messages := runFakeVendor(t, caps, mediaBehavior{}, nil)
	requireFailure(t, messages, "unread Submit parameters", "dead_param")
}

// serial: VendorSuiteConfig 双语检查会切换进程级界面语言
func TestVendorSuiteBlocksValidateExtraMasking(t *testing.T) {
	caps := withExtraParam(fakeVendorCapabilities(), generation.ParamSpec{
		Key: "validate_only", Kind: generation.ParamKindToggle, Placement: generation.ParamPlacementPopover,
		FallbackLabel: "Validate Only", Default: "false",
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
	messages := runFakeVendor(t, caps, behavior, nil)
	requireFailure(t, messages, "unread Submit parameters", "validate_only")
}

// serial: VendorSuiteConfig 双语检查会切换进程级界面语言
func TestVendorSuiteBlocksUndeclaredHiddenParameterRead(t *testing.T) {
	messages := runFakeVendor(t, fakeVendorCapabilities(), mediaBehavior{readHiddenUnconditionally: true}, nil)
	requireFailure(t, messages, "undeclared Submit reads", "hidden_param")
}

// serial: VendorSuiteConfig 双语检查会切换进程级界面语言
func TestVendorSuiteBlocksMissingPayloadRegistration(t *testing.T) {
	messages := runFakeVendor(t, fakeVendorCapabilities(), mediaBehavior{}, func(cfg *conformance.VendorSuiteConfig) {
		cfg.ModelPayloadChecks = map[string][]conformance.MediaPayloadCase{}
		cfg.ProtocolPayloadChecks = map[string][]conformance.MediaPayloadCase{}
	})
	requireFailure(t, messages,
		"missing ModelPayloadChecks registration for model/fakevendor/model-one",
		"missing ProtocolPayloadChecks registration for protocol/fakevendor/media",
	)
}

// serial: VendorSuiteConfig 双语检查会切换进程级界面语言
func TestVendorSuiteBlocksMissingPrivateFallbackLabel(t *testing.T) {
	caps := withParamFallbackCleared(fakeVendorCapabilities(), "prompt_expansion_mode")
	messages := runFakeVendor(t, caps, mediaBehavior{}, nil)
	requireFailure(t, messages, "prompt_expansion_mode", "requires FallbackLabel")
}

// serial: VendorSuiteConfig 双语检查会切换进程级界面语言
func TestVendorSuiteBlocksCredentialLeakOnRedirect(t *testing.T) {
	messages := runFakeVendor(t, fakeVendorCapabilities(), mediaBehavior{rawClient: true}, nil)
	requireFailure(t, messages, "credential header", "leaked to")
}

// serial: VendorSuiteConfig 双语检查会切换进程级界面语言
func TestVendorSuiteBlocksValidateSubmitParityViolation(t *testing.T) {
	messages := runFakeVendor(t, fakeVendorCapabilities(), mediaBehavior{localReject: true}, nil)
	requireFailure(t, messages, "validate-submit parity violated", "FailureNotSent")
}

// serial: VendorSuiteConfig 双语检查会切换进程级界面语言
func TestVendorSuiteBlocksUnrejectedInvalidExtraCase(t *testing.T) {
	messages := runFakeVendor(t, fakeVendorCapabilities(), mediaBehavior{}, func(cfg *conformance.VendorSuiteConfig) {
		cfg.InvalidExtraCases = []conformance.InvalidExtraCase{{
			Name: "not rejected", Binding: "model/fakevendor/model-one", InputMode: "basic",
			Params: map[string]string{"forbidden": "false"}, ExpectCode: "forbidden_combo",
		}}
	})
	requireFailure(t, messages, "not rejected by ValidateExtra")
}

// serial: VendorSuiteConfig 双语检查会切换进程级界面语言
func TestVendorSuiteBlocksPayloadCheckFailure(t *testing.T) {
	messages := runFakeVendor(t, fakeVendorCapabilities(), mediaBehavior{}, func(cfg *conformance.VendorSuiteConfig) {
		caseCopy := fakePayloadCase()
		caseCopy.Check = func([]conformance.RecordedRequest) error { return errors.New("boom assertion") }
		cfg.ModelPayloadChecks["model/fakevendor/model-one"] = []conformance.MediaPayloadCase{caseCopy}
	})
	requireFailure(t, messages, "payload check failed", "boom assertion")
}

// serial: VendorSuiteConfig 双语检查会切换进程级界面语言
func TestVendorSuiteBlocksLocaleDependentPayload(t *testing.T) {
	messages := runFakeVendor(t, fakeVendorCapabilities(), mediaBehavior{localeInPayload: true}, nil)
	requireFailure(t, messages, "locale invariance outbound body differs")
}
