package conformance

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"maps"
	"slices"
	"strings"

	"github.com/egoist/mygo/i18n"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
)

func collectProviderTargets(t Reporter, reg *generation.Registry, namespace string) []capabilityTarget {
	targets := []capabilityTarget{}
	for _, model := range reg.BuiltinMediaModels() {
		if namespace != "" && model.Namespace != namespace {
			continue
		}
		binding := generation.ModelBinding(model.Namespace, model.ModelID)
		protocol, ok := reg.MediaProtocol(model.ProtocolBinding)
		if !ok {
			t.Errorf("conformance: builtin model %s references unregistered protocol %s", binding, model.ProtocolBinding)
			continue
		}
		targets = append(targets, capabilityTarget{
			Binding: binding.String(), Kind: generation.BindingKindModel, ModelID: model.ModelID,
			Caps: model.Capabilities, Protocol: protocol,
		})
	}
	for _, protocol := range reg.MediaProtocols() {
		spec := protocol.Spec()
		if namespace != "" && spec.Namespace != namespace {
			continue
		}
		binding := generation.ProtocolBinding(spec.Namespace, spec.ProtocolID)
		targets = append(targets, capabilityTarget{
			Binding: binding.String(), Kind: generation.BindingKindProtocol, ModelID: spec.ProtocolID,
			Caps: spec.CommonCapabilities, Protocol: protocol,
		})
	}
	return targets
}

func checkProviderSchema(t Reporter, reg *generation.Registry, targets []capabilityTarget) {
	for _, target := range targets {
		if _, err := reg.ResolveMedia(target.Binding); err != nil {
			t.Errorf("conformance: schema %s: binding does not resolve: %v", target.Binding, err)
		}
		validateCapabilitiesSchema(t, target.Binding, target.Caps)
	}
}

var requiredParamLocales = []string{"en", "zh-Hans"}

func validateCapabilitiesSchema(t Reporter, label string, caps generation.Capabilities) {
	fail := func(format string, args ...any) {
		t.Errorf("conformance: schema %s: "+format, append([]any{label}, args...)...)
	}
	if len(caps.Modes) == 0 {
		fail("no input modes declared")
	}
	validateOptionLabels := func(scope string, option generation.ParamOption) {
		if len(option.Labels) == 0 {
			return
		}
		for _, locale := range requiredParamLocales {
			if strings.TrimSpace(option.Labels[locale]) == "" {
				fail("%s option %q missing required Labels[%q]", scope, option.Value, locale)
			}
		}
	}
	paramKinds := map[string]generation.ParamSpec{}
	paramOptions := map[string]map[string]bool{}
	seenParams := map[string]bool{}
	for _, param := range caps.Parameters {
		key := param.Key
		if key == "" || strings.TrimSpace(key) != key {
			fail("parameter key %q is empty or untrimmed", key)
		}
		if seenParams[key] {
			fail("duplicate parameter key %q", key)
		} else {
			seenParams[key] = true
			paramKinds[key] = param
		}
		switch param.Kind {
		case generation.ParamKindSelect, generation.ParamKindToggle, generation.ParamKindSearchableSelect:
		default:
			fail("parameter %q has invalid kind %q", key, param.Kind)
		}
		switch param.Placement {
		case "", generation.ParamPlacementPrimary, generation.ParamPlacementPopover:
		default:
			fail("parameter %q has invalid placement %q", key, param.Placement)
		}
		if !isStandardParamKey(key) {
			if strings.TrimSpace(param.FallbackLabel) == "" {
				fail("private parameter %q requires FallbackLabel", key)
			}
			for _, locale := range requiredParamLocales {
				if strings.TrimSpace(param.Labels[locale]) == "" {
					fail("private parameter %q missing required Labels[%q]", key, locale)
				}
			}
		}
		if param.Default == "" || strings.TrimSpace(param.Default) != param.Default {
			fail("parameter %q default %q is missing or untrimmed", key, param.Default)
		}
		options := map[string]bool{}
		for _, option := range param.Options {
			if option.Value == "" || strings.TrimSpace(option.Value) != option.Value {
				fail("parameter %q has invalid option value %q", key, option.Value)
				continue
			}
			if options[option.Value] {
				fail("parameter %q has duplicate option %q", key, option.Value)
			}
			validateOptionLabels(fmt.Sprintf("parameter %q", key), option)
			options[option.Value] = true
		}
		if param.Kind != generation.ParamKindToggle && len(param.Options) == 0 {
			fail("parameter %q kind %q requires at least one option", key, param.Kind)
		}
		switch param.Kind {
		case generation.ParamKindToggle:
			if param.Default != "" && param.Default != "true" && param.Default != "false" {
				fail("toggle parameter %q default %q must be true or false", key, param.Default)
			}
		case generation.ParamKindSelect, generation.ParamKindSearchableSelect:
			if param.Default != "" && !options[param.Default] {
				fail("parameter %q default %q is not a declared option", key, param.Default)
			}
		}
		paramOptions[key] = options
	}

	seenModes := map[string]bool{}
	for _, mode := range caps.Modes {
		if mode.ID == "" || strings.TrimSpace(mode.ID) != mode.ID {
			fail("input mode ID %q is empty or untrimmed", mode.ID)
		}
		if seenModes[mode.ID] {
			fail("duplicate input mode ID %q", mode.ID)
		}
		seenModes[mode.ID] = true
		for _, role := range slices.Sorted(maps.Keys(mode.Roles)) {
			if strings.TrimSpace(role) == "" {
				fail("mode %q has empty role name", mode.ID)
			}
			kinds := mode.Roles[role]
			if len(kinds) == 0 {
				fail("mode %q role %q has no allowed kinds", mode.ID, role)
			}
			for _, kind := range kinds {
				if !validNodeKindName(kind) {
					fail("mode %q role %q kind %q invalid", mode.ID, role, kind)
				}
			}
		}
		for _, role := range slices.Sorted(maps.Keys(mode.RoleRules)) {
			rule := mode.RoleRules[role]
			allowed, roleKnown := mode.Roles[role]
			if !roleKnown {
				fail("mode %q role rule references unknown role %q", mode.ID, role)
			}
			for _, kind := range rule.Kinds {
				if !validNodeKindName(kind) {
					fail("mode %q role %q rule kind %q invalid", mode.ID, role, kind)
				} else if roleKnown && !slices.Contains(allowed, kind) {
					fail("mode %q role %q rule kind %q is not allowed by role", mode.ID, role, kind)
				}
			}
			if rule.Min < 0 || rule.Max < 0 || (rule.Max > 0 && rule.Min > rule.Max) {
				fail("mode %q role %q has invalid bounds min=%d max=%d", mode.ID, role, rule.Min, rule.Max)
			}
			for _, other := range rule.ExclusiveWith {
				if other == role {
					fail("mode %q role %q is exclusive with itself", mode.ID, role)
				}
				if _, ok := mode.Roles[other]; !ok {
					fail("mode %q role %q exclusiveWith unknown role %q", mode.ID, role, other)
				}
			}
		}
		for _, role := range slices.Sorted(maps.Keys(mode.RoleMeta)) {
			if _, ok := mode.Roles[role]; !ok {
				fail("mode %q role meta references unknown role %q", mode.ID, role)
			}
		}
		for _, kind := range slices.Sorted(maps.Keys(mode.Limits)) {
			if !validNodeKindName(kind) {
				fail("mode %q limit kind %q invalid", mode.ID, kind)
			}
			if mode.Limits[kind] < 0 {
				fail("mode %q limit for %q negative", mode.ID, kind)
			}
		}
		if mode.MaxTotalMedia < 0 {
			fail("mode %q MaxTotalMedia negative", mode.ID)
		}
		for _, key := range slices.Sorted(maps.Keys(mode.ParamOverrides)) {
			override := mode.ParamOverrides[key]
			baseParam, ok := paramKinds[key]
			if !ok {
				fail("mode %q overrides undeclared parameter %q", mode.ID, key)
				continue
			}
			if override.Hidden && override.Locked {
				fail("mode %q parameter %q cannot be both Hidden and Locked", mode.ID, key)
			}
			if override.Locked && strings.TrimSpace(override.Default) == "" {
				fail("mode %q locked parameter %q requires non-empty Default", mode.ID, key)
			}
			overrideOptions := map[string]bool{}
			if len(override.Options) > 0 {
				baseOptions := paramOptions[key]
				for _, option := range override.Options {
					if option.Value == "" || strings.TrimSpace(option.Value) != option.Value {
						fail("mode %q parameter %q override option %q invalid", mode.ID, key, option.Value)
						continue
					}
					if overrideOptions[option.Value] {
						fail("mode %q parameter %q duplicate override option %q", mode.ID, key, option.Value)
					}
					if len(baseOptions) > 0 && !baseOptions[option.Value] {
						fail("mode %q parameter %q override option %q is not a subset of base options", mode.ID, key, option.Value)
					}
					validateOptionLabels(fmt.Sprintf("mode %q parameter %q override", mode.ID, key), option)
					overrideOptions[option.Value] = true
				}
			}
			if !override.Hidden && override.Default != "" {
				effectiveOptions := paramOptions[key]
				if len(override.Options) > 0 {
					effectiveOptions = overrideOptions
				}
				switch baseParam.Kind {
				case generation.ParamKindToggle:
					if override.Default != "true" && override.Default != "false" {
						fail("mode %q toggle parameter %q override default %q invalid", mode.ID, key, override.Default)
					}
				case generation.ParamKindSelect, generation.ParamKindSearchableSelect:
					if !effectiveOptions[override.Default] {
						fail("mode %q parameter %q override default %q is not an effective option", mode.ID, key, override.Default)
					}
				}
			}
		}
	}

	for index, constraint := range caps.Constraints {
		label := fmt.Sprintf("constraint#%d", index)
		if constraint.WhenParam != "" {
			label = constraint.WhenParam + "->" + constraint.TargetParam
		}
		if len(constraint.ModeIDs) > 0 {
			seenConstraintModes := map[string]bool{}
			for _, modeID := range constraint.ModeIDs {
				if _, ok := seenModes[modeID]; !ok {
					fail("%s references unknown mode %q", label, modeID)
				}
				if seenConstraintModes[modeID] {
					fail("%s references duplicate mode %q", label, modeID)
				}
				seenConstraintModes[modeID] = true
			}
		}
		if _, ok := paramKinds[constraint.WhenParam]; !ok {
			fail("%s references unknown WhenParam %q", label, constraint.WhenParam)
		}
		targetParam, targetKnown := paramKinds[constraint.TargetParam]
		if !targetKnown {
			fail("%s references unknown TargetParam %q", label, constraint.TargetParam)
		}
		if len(constraint.WhenValues) == 0 {
			fail("%s requires at least one WhenValue", label)
		}
		for _, value := range constraint.WhenValues {
			if value == "" {
				fail("%s contains empty WhenValue", label)
			}
		}
		switch constraint.Severity {
		case "", "error", "warning":
		default:
			fail("%s has invalid severity %q", label, constraint.Severity)
		}
		if targetKnown && !constraint.Disabled {
			for _, value := range constraint.AllowedValues {
				if !validParamValue(targetParam, value, paramOptions[constraint.TargetParam]) {
					fail("%s allows invalid value %q for %s", label, value, constraint.TargetParam)
				}
			}
		}
	}
}

func validNodeKindName(kind string) bool {
	return slices.Contains(generation.OrderedNodeKinds, kind)
}

func validParamValue(param generation.ParamSpec, value string, options map[string]bool) bool {
	switch param.Kind {
	case generation.ParamKindToggle:
		return value == "true" || value == "false"
	case generation.ParamKindSelect, generation.ParamKindSearchableSelect:
		if value == "" {
			return false
		}
		if options[value] {
			return true
		}
		return param.AllowCustomValue && strings.TrimSpace(value) != ""
	default:
		return false
	}
}

func checkProviderRegistrations(t Reporter, reg *generation.Registry, cfg ProviderSuiteConfig, targets []capabilityTarget) {
	for _, target := range targets {
		switch target.Kind {
		case generation.BindingKindModel:
			if len(cfg.ModelPayloadChecks[target.Binding]) == 0 {
				t.Errorf("conformance: missing ModelPayloadChecks registration for %s", target.Binding)
			}
		case generation.BindingKindProtocol:
			if len(cfg.ProtocolPayloadChecks[target.Binding]) == 0 {
				t.Errorf("conformance: missing ProtocolPayloadChecks registration for %s", target.Binding)
			}
		}
	}
	for binding := range cfg.ModelPayloadChecks {
		parsed, err := generation.ParseBinding(binding)
		if err != nil || parsed.Kind != generation.BindingKindModel {
			t.Errorf("conformance: ModelPayloadChecks key %q is not a model binding", binding)
			continue
		}
		if _, ok := reg.BuiltinMediaModel(binding); !ok {
			t.Errorf("conformance: ModelPayloadChecks key %q is not a registered builtin model", binding)
		}
	}
	for binding := range cfg.ProtocolPayloadChecks {
		parsed, err := generation.ParseBinding(binding)
		if err != nil || parsed.Kind != generation.BindingKindProtocol {
			t.Errorf("conformance: ProtocolPayloadChecks key %q is not a protocol binding", binding)
			continue
		}
		if _, ok := reg.MediaProtocol(binding); !ok {
			t.Errorf("conformance: ProtocolPayloadChecks key %q is not a registered media protocol", binding)
		}
	}
}

type minimalFixture struct {
	promptTokens   []generation.PromptToken
	archivedPrompt []asset.ArchivedPromptToken
	inputs         []generation.MediaInput
	inputViews     []generation.Input
}

func buildMinimalFixture(mode generation.ModeSpec) minimalFixture {
	const promptText = "conformance prompt"
	fixture := minimalFixture{
		promptTokens:   []generation.PromptToken{{Type: generation.PromptTokenTypeText, Text: promptText}},
		archivedPrompt: []asset.ArchivedPromptToken{asset.NewArchivedTextToken(promptText)},
		inputs:         []generation.MediaInput{},
		inputViews:     []generation.Input{},
	}
	slot := 0
	for _, role := range slices.Sorted(maps.Keys(mode.RoleRules)) {
		rule := mode.RoleRules[role]
		if rule.Min <= 0 {
			continue
		}
		kind := chooseMinimalInputKind(role, mode.Roles[role], rule.Kinds)
		for range rule.Min {
			input := generation.MediaInput{SlotIndex: slot, Role: role, Kind: kind}
			if kind == generation.NodeKindText {
				input.Name = fmt.Sprintf("input-%d.txt", slot)
				input.Text = "conformance reference"
			} else {
				data := sampleMediaBytes(kind)
				input.Name = fmt.Sprintf("input-%d%s", slot, sampleMediaExtension(kind))
				input.Open = func(context.Context) (io.ReadCloser, error) {
					return io.NopCloser(bytes.NewReader(data)), nil
				}
			}
			fixture.inputs = append(fixture.inputs, input)
			fixture.inputViews = append(fixture.inputViews, generation.Input{Kind: input.Kind, Role: input.Role})
			slot++
		}
	}
	return fixture
}

func chooseMinimalInputKind(role string, allowed, ruleKinds []string) string {
	candidates := ruleKinds
	if len(candidates) == 0 {
		candidates = allowed
	}
	has := func(kind string) bool { return slices.Contains(candidates, kind) }
	if role == "first_frame" || role == "last_frame" {
		if has(generation.NodeKindImage) {
			return generation.NodeKindImage
		}
	}
	for _, kind := range []string{generation.NodeKindImage, generation.NodeKindVideo, generation.NodeKindAudio, generation.NodeKindText} {
		if has(kind) {
			return kind
		}
	}
	if len(candidates) > 0 {
		return candidates[0]
	}
	return generation.NodeKindText
}

var conformanceSamplePNG = buildConformanceSamplePNG()
var conformanceSampleWAV = buildConformanceSampleWAV()

func buildConformanceSamplePNG() []byte {
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.Set(0, 0, color.RGBA{R: 255, G: 255, B: 255, A: 255})
	var buffer bytes.Buffer
	_ = png.Encode(&buffer, img)
	return buffer.Bytes()
}

func buildConformanceSampleWAV() []byte {
	data := make([]byte, 44)
	copy(data[0:4], "RIFF")
	binary.LittleEndian.PutUint32(data[4:8], 36)
	copy(data[8:12], "WAVE")
	copy(data[12:16], "fmt ")
	binary.LittleEndian.PutUint32(data[16:20], 16)
	binary.LittleEndian.PutUint16(data[20:22], 1)
	binary.LittleEndian.PutUint16(data[22:24], 1)
	binary.LittleEndian.PutUint32(data[24:28], 8000)
	binary.LittleEndian.PutUint32(data[28:32], 8000)
	binary.LittleEndian.PutUint16(data[32:34], 1)
	binary.LittleEndian.PutUint16(data[34:36], 8)
	copy(data[36:40], "data")
	binary.LittleEndian.PutUint32(data[40:44], 0)
	return data
}

func sampleMediaBytes(kind string) []byte {
	switch kind {
	case generation.NodeKindImage:
		return conformanceSamplePNG
	case generation.NodeKindVideo:
		return []byte("\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2MP4DATA")
	case generation.NodeKindAudio:
		return conformanceSampleWAV
	default:
		return nil
	}
}

func sampleMediaExtension(kind string) string {
	switch kind {
	case generation.NodeKindImage:
		return ".png"
	case generation.NodeKindVideo:
		return ".mp4"
	case generation.NodeKindAudio:
		return ".wav"
	default:
		return ".bin"
	}
}

func findCapabilityMode(caps generation.Capabilities, modeID string) (generation.ModeSpec, bool) {
	for _, mode := range caps.Modes {
		if mode.ID == modeID {
			return mode, true
		}
	}
	return generation.ModeSpec{}, false
}

func checkProviderParamReaderAndParity(t Reporter, harness *loopbackHarness, targets []capabilityTarget, cfg ProviderSuiteConfig) {
	ctx := context.Background()
	for _, target := range targets {
		if target.Protocol == nil {
			t.Errorf("conformance: %s: media protocol is nil", target.Binding)
			continue
		}
		endpointPath := strings.TrimSpace(target.Protocol.Spec().EndpointPath)
		matchedEndpoint := false
		seenPaths := []string{}
		for _, mode := range target.Caps.Modes {
			label := fmt.Sprintf("%s mode %s", target.Binding, mode.ID)
			fixture := buildMinimalFixture(mode)
			effective := generation.EffectiveParamValues(target.Caps, mode.ID, nil)
			schemaIssues := generation.ValidateSchemaInputs(target.Caps, mode.ID, fixture.promptTokens, fixture.inputViews, effective, true)
			if blocking := blockingIssues(schemaIssues); len(blocking) > 0 {
				t.Errorf("conformance: %s: minimal combo rejected by ValidateSchemaInputs: %+v", label, blocking)
				continue
			}
			if validator, ok := target.Protocol.(generation.ExtraValidator); ok {
				extraIssues := validator.ValidateExtra(ctx, generation.ExtraValidationRequest{
					ModelID: target.ModelID, InputMode: mode.ID, Prompt: fixture.promptTokens,
					Params: generation.NewParamReader(target.Caps, mode.ID, nil), Inputs: fixture.inputViews,
					ForSubmit: true, HasFileUploader: fileUploaderFunc(cfg),
				})
				if blocking := blockingIssues(extraIssues); len(blocking) > 0 {
					t.Errorf("conformance: %s: minimal combo rejected by ValidateExtra: %+v", label, blocking)
					continue
				}
			}
			harness.setMode(harnessNormal)
			harness.reset()
			tracked := generation.NewTrackedParamReader(target.Caps, mode.ID, nil)
			_, submitErr := target.Protocol.Submit(ctx, harness.connection(), generation.SubmitRequest{
				ModelID: target.ModelID, InputMode: mode.ID, Prompt: fixture.archivedPrompt,
				Params: tracked, Inputs: fixture.inputs,
			})
			if submitErr != nil {
				var taskErr *generation.TaskError
				if errors.As(submitErr, &taskErr) && taskErr.Disposition == generation.FailureNotSent {
					t.Errorf("conformance: %s: validate-submit parity violated: Submit locally rejected validated request with FailureNotSent: %v", label, submitErr)
				} else {
					t.Errorf("conformance: %s: Submit failed: %v", label, submitErr)
				}
			}
			for _, req := range harness.originRequests() {
				if !slices.Contains(seenPaths, req.Path) {
					seenPaths = append(seenPaths, req.Path)
				}
				if endpointPath != "" && (req.Path == endpointPath || strings.HasSuffix(req.Path, endpointPath)) {
					matchedEndpoint = true
				}
			}
			if unread := tracked.UnreadKeys(); len(unread) > 0 {
				t.Errorf("conformance: %s: unread Submit parameters: %v", label, unread)
			}
			if undeclared := tracked.UndeclaredReads(); len(undeclared) > 0 {
				t.Errorf("conformance: %s: undeclared Submit reads: %v", label, undeclared)
			}
		}
		if endpointPath != "" && len(seenPaths) > 0 && !matchedEndpoint {
			t.Errorf("conformance: %s: declared EndpointPath %q did not match any Submit request path %v", target.Binding, endpointPath, seenPaths)
		}
	}
}

func defaultModelIDForResolved(resolved generation.ResolvedMediaBinding) string {
	if resolved.Binding.Kind == generation.BindingKindModel {
		return resolved.Binding.Target
	}
	return resolved.Protocol.Spec().ProtocolID
}

func checkProviderInvalidExtraCases(t Reporter, reg *generation.Registry, cfg ProviderSuiteConfig) {
	ctx := context.Background()
	for _, invalid := range cfg.InvalidExtraCases {
		label := ensureLabel("InvalidExtraCase", invalid.Name, 0)
		if strings.TrimSpace(invalid.Binding) == "" {
			t.Errorf("conformance: %s: Binding is required", label)
			continue
		}
		resolved, err := reg.ResolveMedia(invalid.Binding)
		if err != nil {
			t.Errorf("conformance: %s: binding %q does not resolve: %v", label, invalid.Binding, err)
			continue
		}
		validator, ok := resolved.Protocol.(generation.ExtraValidator)
		if !ok {
			t.Errorf("conformance: %s: protocol %s does not implement ExtraValidator", label, invalid.Binding)
			continue
		}
		if _, ok := findCapabilityMode(resolved.Capabilities, invalid.InputMode); !ok {
			t.Errorf("conformance: %s: input mode %q is not declared by %s", label, invalid.InputMode, invalid.Binding)
			continue
		}
		modelID := strings.TrimSpace(invalid.ModelID)
		if modelID == "" {
			modelID = defaultModelIDForResolved(resolved)
		}
		issues := validator.ValidateExtra(ctx, generation.ExtraValidationRequest{
			ModelID: modelID, InputMode: invalid.InputMode, Prompt: invalid.Prompt,
			Params: generation.NewParamReader(resolved.Capabilities, invalid.InputMode, invalid.Params),
			Inputs: invalid.Inputs, ForSubmit: true, HasFileUploader: fileUploaderFunc(cfg),
		})
		blocking := blockingIssues(issues)
		if len(blocking) == 0 {
			t.Errorf("conformance: %s: invalid combination was not rejected by ValidateExtra", label)
			continue
		}
		if invalid.ExpectCode != "" && !slices.ContainsFunc(blocking, func(issue generation.ValidationIssue) bool {
			return issue.Code == invalid.ExpectCode
		}) {
			t.Errorf("conformance: %s: expected rejection code %q not found in %+v", label, invalid.ExpectCode, blocking)
		}
	}
}

func payloadCasesFor(target capabilityTarget, cfg ProviderSuiteConfig) []MediaPayloadCase {
	switch target.Kind {
	case generation.BindingKindModel:
		return slices.Clone(cfg.ModelPayloadChecks[target.Binding])
	case generation.BindingKindProtocol:
		return slices.Clone(cfg.ProtocolPayloadChecks[target.Binding])
	default:
		return nil
	}
}

func buildPayloadSubmitRequest(target capabilityTarget, payloadCase MediaPayloadCase, params *generation.ParamReader) generation.SubmitRequest {
	modelID := strings.TrimSpace(payloadCase.ModelID)
	if modelID == "" {
		modelID = target.ModelID
	}
	return generation.SubmitRequest{
		ModelID: modelID, InputMode: payloadCase.InputMode, Prompt: slices.Clone(payloadCase.Prompt),
		Params: params, Inputs: slices.Clone(payloadCase.Inputs),
	}
}

func checkProviderPayloadCases(t Reporter, harness *loopbackHarness, targets []capabilityTarget, cfg ProviderSuiteConfig) {
	ctx := context.Background()
	for _, target := range targets {
		for index, payloadCase := range payloadCasesFor(target, cfg) {
			label := ensureLabel(target.Binding+" payload", payloadCase.Name, index)
			if _, ok := findCapabilityMode(target.Caps, payloadCase.InputMode); !ok {
				t.Errorf("conformance: %s: input mode %q is not declared by %s", label, payloadCase.InputMode, target.Binding)
				continue
			}
			harness.setMode(harnessNormal)
			harness.reset()
			reader := generation.NewParamReader(target.Caps, payloadCase.InputMode, payloadCase.Params)
			_, _ = target.Protocol.Submit(ctx, harness.connection(), buildPayloadSubmitRequest(target, payloadCase, reader))
			requests := harness.originRequests()
			if len(requests) == 0 {
				t.Errorf("conformance: %s: Submit emitted no outbound HTTP request", label)
			}
			if payloadCase.Check == nil {
				t.Errorf("conformance: %s: missing Check assertion callback", label)
			} else if len(requests) > 0 {
				if err := payloadCase.Check(requests); err != nil {
					t.Errorf("conformance: %s: payload check failed: %v", label, err)
				}
			}
			verifyRedirectGuard(t, harness, label, func(conn generation.Connection) {
				redirectReader := generation.NewParamReader(target.Caps, payloadCase.InputMode, payloadCase.Params)
				_, _ = target.Protocol.Submit(ctx, conn, buildPayloadSubmitRequest(target, payloadCase, redirectReader))
			})
		}
	}
}

func checkProviderLocaleInvariance(t Reporter, harness *loopbackHarness, targets []capabilityTarget, cfg ProviderSuiteConfig) {
	defer i18n.SetLocaleFunc(nil)
	type localeCase struct {
		target      capabilityTarget
		payloadCase MediaPayloadCase
		label       string
	}
	casesByKey := map[string]localeCase{}
	keys := []string{}
	for _, target := range targets {
		for index, payloadCase := range payloadCasesFor(target, cfg) {
			if _, ok := findCapabilityMode(target.Caps, payloadCase.InputMode); !ok {
				continue
			}
			key := fmt.Sprintf("%s#%d", target.Binding, index)
			keys = append(keys, key)
			casesByKey[key] = localeCase{
				target: target, payloadCase: payloadCase,
				label: ensureLabel(target.Binding+" payload", payloadCase.Name, index),
			}
		}
	}
	slices.Sort(keys)
	capture := func(locale string) map[string][][]byte {
		i18n.SetLocaleFunc(func() string { return locale })
		captured := make(map[string][][]byte, len(keys))
		for _, key := range keys {
			item := casesByKey[key]
			harness.setMode(harnessNormal)
			harness.reset()
			reader := generation.NewParamReader(item.target.Caps, item.payloadCase.InputMode, item.payloadCase.Params)
			_, _ = item.target.Protocol.Submit(context.Background(), harness.connection(), buildPayloadSubmitRequest(item.target, item.payloadCase, reader))
			requests := harness.originRequests()
			bodies := make([][]byte, 0, len(requests))
			for _, request := range requests {
				bodies = append(bodies, bytes.Clone(request.Body))
			}
			captured[key] = bodies
		}
		return captured
	}
	enBodies := capture("en")
	zhBodies := capture("zh-Hans")
	for _, key := range keys {
		en, zh := enBodies[key], zhBodies[key]
		label := casesByKey[key].label
		if len(en) != len(zh) {
			t.Errorf("conformance: %s: locale invariance request count differs between en (%d) and zh-Hans (%d)", label, len(en), len(zh))
			continue
		}
		for index := range en {
			if !bytes.Equal(en[index], zh[index]) {
				t.Errorf("conformance: %s: locale invariance outbound body differs between en and zh-Hans at request %d", label, index)
			}
		}
	}
}

func isStandardParamKey(key string) bool {
	switch key {
	case generation.ParamKeyAspectRatio, generation.ParamKeyResolution, generation.ParamKeyDuration, generation.ParamKeyVoiceID,
		generation.ParamKeySpeed, generation.ParamKeyVolume, generation.ParamKeyPitch, generation.ParamKeyAudioFormat,
		generation.ParamKeySampleRate, generation.ParamKeyBitrate, generation.ParamKeyReasoningEffort:
		return true
	default:
		return false
	}
}
